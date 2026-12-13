import {
  formatRelayInstanceStateReason,
  gitCommitShaSchema,
  httpsBrickSource,
  imageDigestSchema,
  instanceKind,
  instancePagePath,
  securityImageIdSchema,
  type InstanceInventoryRequest,
  type InstanceInventoryResult,
  type RelayApp,
  type RelayManagedDatabase,
  type ResourceKind,
} from "@workspace/contracts"
import { logException } from "@workspace/telemetry"
import { Effect } from "effect"
import type { RowDataPacket } from "mysql2/promise"

import { latestSuccessfulAppDeploymentEffect } from "@/effect/app-deployments"
import { Database } from "@/effect/database"
import {
  PermissionDeniedError,
  RelayUnavailableError,
  ResourceNotFoundError,
  type DatabaseError,
} from "@/effect/errors"
import {
  InstanceNotFoundError,
  locateInstanceEffect,
  type InstanceLocation,
} from "@/effect/instance-ids"
import { instanceGroupOfEffect } from "@/effect/instance-groups"
import { promiseEffect } from "@/effect/promise"
import type { Asker } from "@/operations/operation"
import { requireRelayPermissionEffect } from "@/lib/access-control"
import type { AuthenticatedUser } from "@/lib/auth-session"
import { databaseTable } from "@/lib/database-config"
import { getAppDirectoryHandler } from "@/server/app-access"
import {
  getAppDeployStatesHandler,
  readAppSourceAndLimits,
} from "@/server/app-deployments.server"
import { readInfraServerDirectory } from "@/server/infra-directory.server"
import { cliDomain, instanceDomains } from "@/server/instance-domains.server"
import {
  InstanceInventorySourceLive,
  readInstanceInventory,
} from "@/server/instance-inventory.server"
import { readManagedDatabaseDirectory } from "@/server/managed-database-access"
import { readServerWorkspace } from "@/server/relay-snapshots.server"
import { appVolumesFor } from "@/server/relay-volumes.server"
import { requireTunnelVisible } from "@/server/tunnel-access.server"
import { readTunnels } from "@/server/tunnels.server"

// Every kind of instance a person can see, and one of them by its ID alone,
// composed from the reads each kind's pages use: the game server, App and
// database directories Hearth keeps, the instance inventory for what each is
// doing, and the tunnels with their gateways. Nothing here asks a Relay once
// per instance: the inventory asks each Relay once for its Apps or its
// databases, and holds game servers from what their Relays push.

type ListKind = ResourceKind | "tunnel"

const observe = (
  user: AuthenticatedUser,
  requests: ReadonlyArray<InstanceInventoryRequest>
) =>
  requests.length === 0
    ? Effect.succeed(new Map<string, InstanceInventoryResult>())
    : readInstanceInventory(user, requests).pipe(
        Effect.provide(InstanceInventorySourceLive),
        Effect.map(
          (results) =>
            new Map(
              results.map((result) => [
                `${result.request.reference.kind}:${result.request.reference.id}`,
                result,
              ])
            )
        )
      )

/**
 * An App as its Relay reports it now, as its pages read it: its containers
 * and deployment, or null while its Relay is away or didn't say.
 */
export const observeApp = (
  user: AuthenticatedUser,
  app: { readonly id: string; readonly relayId: string }
) =>
  observe(user, [
    {
      reference: { kind: "app", relayId: app.relayId, id: app.id },
      view: "detail",
    },
  ]).pipe(
    Effect.map((results) => {
      const detail = results.get(`app:${app.id}`)
      const relayApp =
        detail &&
        "value" in detail &&
        detail.value.kind === "app" &&
        detail.value.view === "detail" &&
        detail.value.data?.id === app.id
          ? detail.value.data
          : null
      return { detail, relayApp }
    })
  )

// Neither URL credentials nor arbitrary text belong in a CLI image reference.
// Only a digest can follow @, and only an explicit pin identifies a manifest.
export function cliAppImage(reference: string) {
  const [name, pin, extra] = reference.split("@")
  if (
    !name ||
    !/^[a-zA-Z0-9][\w.:-]*(?:\/[\w.:-]+)*$/u.test(name) ||
    extra !== undefined
  )
    return null
  if (pin === undefined) return { image: reference, imageDigest: null }
  const digest = imageDigestSchema.safeParse(pin)
  return digest.success ? { image: reference, imageDigest: digest.data } : null
}

// The newest containers can still be undergoing health checks. Match the
// successful deployment by its ID on this Relay, including after a rollback.
export const deployedApp = Effect.fnUntraced(function* (
  relayApp: RelayApp | null,
  relayId: string
) {
  if (!relayApp?.containers.length) return null
  const latest = relayApp.deployment
  let id: string
  let commitSha: string | null
  if (latest?.state === "succeeded") {
    id = latest.id
    commitSha = latest.commit
  } else {
    const succeeded = yield* latestSuccessfulAppDeploymentEffect(relayApp.id)
    if (
      succeeded?.relayId !== relayId ||
      !succeeded.relayDeploymentId ||
      succeeded.relayDeploymentId === latest?.id
    )
      return null
    id = succeeded.relayDeploymentId
    commitSha = gitCommitShaSchema.safeParse(succeeded.commitSha).data ?? null
  }
  const images = relayApp.containers
    .filter(({ labels }) => labels["kiln.app.deployment"] === id)
    .map(({ service, running, imageReference, imageId }) => ({
      service,
      running,
      imageId: securityImageIdSchema.safeParse(imageId).data ?? null,
      ...(cliAppImage(imageReference) ?? { image: null, imageDigest: null }),
    }))
  return images.length ? { commitSha, images } : null
})

// What it is doing, or null when its Relay is away or didn't say.
const stateOf = (result: InstanceInventoryResult | undefined) =>
  result && "value" in result ? result.value.observation.runtime : null

/**
 * The instances a person can see, of every kind or `kind` alone, on every
 * Relay or `relayId` alone. One on a Relay that is away is listed with no
 * state, rather than hidden.
 */
export const readInstanceList = Effect.fn("Instances.list")(function* (
  user: AuthenticatedUser,
  filter: { readonly kind?: ListKind; readonly relayId?: string }
) {
  const wants = (kind: ListKind) => !filter.kind || filter.kind === kind
  const onRelay = (row: { readonly relayId: string }) =>
    !filter.relayId || row.relayId === filter.relayId
  const [servers, apps, databases, tunnels] = yield* Effect.all(
    [
      wants("server") ? readInfraServerDirectory(user) : Effect.succeed([]),
      wants("app")
        ? promiseEffect(() => getAppDirectoryHandler(user))
        : Effect.succeed([]),
      wants("database")
        ? promiseEffect(() => readManagedDatabaseDirectory(user))
        : Effect.succeed([]),
      wants("tunnel")
        ? promiseEffect(() => readTunnels(user)).pipe(
            Effect.map((result) => result.tunnels)
          )
        : Effect.succeed([]),
    ],
    { concurrency: "unbounded" }
  )
  const rows = {
    server: servers.filter(onRelay),
    app: apps.filter(onRelay),
    database: databases.filter(onRelay),
  }
  const states = yield* observe(
    user,
    (["server", "app", "database"] as const).flatMap((kind) =>
      rows[kind].map(
        (row) =>
          ({
            reference: { kind, relayId: row.relayId, id: row.id },
            view: "status",
          }) as InstanceInventoryRequest
      )
    )
  )
  const located = <K extends ResourceKind>(
    kind: K,
    row: { id: string; name: string; relayId: string; relayName: string }
  ) => ({
    kind,
    id: row.id,
    name: row.name,
    relayId: row.relayId,
    relayName: row.relayName,
    state: stateOf(states.get(`${kind}:${row.id}`)),
  })
  return [
    ...rows.server.map((row) => located("server", row)),
    ...rows.app.map((row) => located("app", row)),
    ...rows.database.map((row) => ({
      ...located("database", row),
      engine: row.engine,
    })),
    // A tunnel is on a Relay through its gateways, so one with none is
    // listed unless only one Relay's are asked for.
    ...tunnels.flatMap((tunnel) =>
      !filter.relayId || tunnel.gateways.some(onRelay)
        ? [
            {
              kind: "tunnel" as const,
              id: tunnel.id,
              name: tunnel.name,
              gateways: tunnel.gateways.map((gateway) => ({
                id: gateway.id,
                name: gateway.name,
                relayId: gateway.relayId,
                relayName: gateway.relayName,
                state: gateway.observedState,
              })),
            },
          ]
        : []
    ),
  ]
})

// The permission that reads each kind, checked on its own scope.
const readsKind = (
  user: AuthenticatedUser,
  target: InstanceLocation
): Effect.Effect<void, DatabaseError | PermissionDeniedError, Database> => {
  switch (target.kind) {
    case "server":
      return requireRelayPermissionEffect({
        user,
        relayId: target.relayId,
        permission: "instance.read",
        instanceId: target.id,
      })
    case "app":
      return requireRelayPermissionEffect({
        user,
        relayId: target.relayId,
        permission: "app.read",
        appId: target.id,
      })
    case "database":
      return requireRelayPermissionEffect({
        user,
        relayId: target.relayId,
        permission: "database.read",
        databaseId: target.id,
      })
    // A tunnel and its gateways are seen as the Tunnels page shows them,
    // their owner's whatever their Relays.
    case "gateway":
    case "tunnel": {
      const { id, kind } = target
      return promiseEffect(() => requireTunnelVisible(user, { id, kind })).pipe(
        Effect.catch((cause) =>
          cause instanceof ResourceNotFoundError
            ? Effect.fail(
                new PermissionDeniedError({ message: "Not one they may see" })
              )
            : Effect.die(cause)
        )
      )
    }
    // A Relay is read as one, not as an instance.
    case "relay":
      return Effect.fail(
        new PermissionDeniedError({ message: "A Relay isn't an instance" })
      )
  }
}

/**
 * What an ID names, for a person who may read it. One they may not read is
 * not found, just as one that doesn't exist, so an ID never tells them that
 * something they can't see is there.
 */
export const locateReadableInstance = Effect.fn("Instances.locate")(function* (
  user: AuthenticatedUser,
  id: string
) {
  const target = yield* locateInstanceEffect(id)
  yield* readsKind(user, target).pipe(
    Effect.catchTag("PermissionDeniedError", () =>
      Effect.fail(new InstanceNotFoundError({ id }))
    )
  )
  yield* Effect.annotateCurrentSpan({
    "instance.id": target.id,
    "instance.kind": target.kind,
  })
  return target
})

// How long info waits on its Relay for domains and volumes.
const detailsWait = "5 seconds"

// Null when its Relay can't say soon, or the asker may not read its network.
const domainsOf = (
  asker: Asker,
  kind: ResourceKind,
  target: { readonly id: string; readonly relayId: string },
  details: boolean
) =>
  details
    ? instanceDomains(asker, {
        id: target.id,
        kind,
        relayId: target.relayId,
      }).pipe(
        Effect.timeout(detailsWait),
        Effect.map((domains) => domains.map(cliDomain)),
        Effect.catch((cause) =>
          cause instanceof PermissionDeniedError
            ? Effect.succeed(null)
            : Effect.logWarning(
                "An instance's domains couldn't be read",
                cause
              ).pipe(Effect.as(null))
        )
      )
    : Effect.succeed(null)

/** The same App state for info and the watch that wait follows. */
export const readAppStatus = Effect.fnUntraced(function* (
  user: AuthenticatedUser,
  app: { readonly id: string; readonly relayId: string }
) {
  // Read Hearth first. If a deploy ends during the read, we mustn't pair
  // the Relay's previous result with a queue that has since emptied.
  const states = yield* promiseEffect(() =>
    getAppDeployStatesHandler(user, app)
  )
  const pending = states[app.id]
  const { detail, relayApp } = yield* observeApp(user, app)
  const reported = relayApp && "containers" in relayApp ? relayApp : null
  const runtime = stateOf(detail)
  const awaitingRelay = pending && reported?.deployment?.state !== "running"
  const starting =
    awaitingRelay && runtime !== null && runtime !== "provisioning"
  return {
    state: starting ? "starting" : runtime,
    reason: starting
      ? pending.deploying
        ? "Deploying"
        : "Deployment queued"
      : reported?.status,
    relayApp:
      awaitingRelay && reported ? { ...reported, deployment: null } : reported,
    pendingDeployment: pending
      ? { started: pending.deploying, queued: pending.queuedId !== null }
      : null,
  }
})

/**
 * One instance a person may read, by its ID alone, as its kind shows it.
 * Without `details`, its domains and an App's volumes are left out.
 */
export const readInstanceInfo = Effect.fn("Instances.info")(function* (
  asker: Asker,
  id: string,
  options: { readonly details: boolean }
) {
  const user = asker.person
  const target = yield* locateReadableInstance(user, id)
  const notFound = new InstanceNotFoundError({ id })
  // The group it is in, as its Info page names it: anyone who may read a
  // member may read its group's name.
  const group =
    target.kind === "server" ||
    target.kind === "app" ||
    target.kind === "database"
      ? yield* Effect.map(instanceGroupOfEffect(id), (found) =>
          found ? { id: found.id, name: found.name } : null
        )
      : null
  switch (target.kind) {
    case "server": {
      const [workspace, domains] = yield* Effect.all(
        [
          promiseEffect(() => readServerWorkspace(user, id)),
          domainsOf(asker, "server", target, options.details),
        ],
        { concurrency: "unbounded" }
      )
      const server =
        workspace.status === "found" ? workspace.snapshot.instances[0] : null
      if (!server) return yield* notFound
      return {
        kind: "server" as const,
        id: server.id,
        name: server.name,
        relay: { id: server.relayId, name: server.relayName },
        state: server.relayStatus === "connected" ? server.observedState : null,
        group,
        desiredState: server.desiredState,
        stateReason: server.stateReason
          ? formatRelayInstanceStateReason(server.stateReason)
          : null,
        game: server.game,
        implementation: server.implementation,
        version: server.version,
        javaVersion: server.javaVersion,
        brickId: server.brickId ?? null,
        brickSource: httpsBrickSource(server.brickSource),
        connectAddress: server.connectAddress,
        publicAddress:
          server.publicHost && server.publicPort
            ? `${server.publicHost}:${server.publicPort}`
            : null,
        // What's saved, as its page shows them: limits changed since it
        // last started are its pending ones until it next restarts.
        limits: server.pendingLimits ?? server.limits,
        resources: server.resources
          ? {
              cpuPercent: server.resources.cpu.percent,
              memoryUsedBytes: server.resources.memory.usedBytes,
              storageUsedBytes: server.resources.storage.usedBytes,
              sampledAt: server.resources.sampledAt,
            }
          : null,
        domains,
      }
    }
    case "app": {
      const app = (yield* promiseEffect(() =>
        getAppDirectoryHandler(user)
      )).find((row) => row.id === id)
      if (!app) return yield* notFound
      const where = { appId: id, relayId: app.relayId }
      const [
        { state, relayApp, pendingDeployment },
        { source, serviceLimits },
        domains,
        volumes,
      ] = yield* Effect.all(
        [
          readAppStatus(user, target),
          promiseEffect(() => readAppSourceAndLimits(user, where)),
          domainsOf(asker, "app", target, options.details),
          // What it is is known without them: a Relay that can't say
          // soon, or doesn't know yet which volumes its Apps name, leaves
          // them unknown rather than holding up the rest or showing too few.
          // Given up on, it stops asking, so it holds none of the Relay's
          // requests.
          options.details
            ? Effect.tryPromise({
                try: (signal) => appVolumesFor(user, where, signal),
                catch: (cause) => cause,
              }).pipe(
                Effect.timeout(detailsWait),
                Effect.map(({ referencesKnown, volumes }) =>
                  referencesKnown
                    ? volumes.map((volume) => ({
                        id: volume.id,
                        name: volume.name,
                        sizeBytes: volume.sizeBytes,
                      }))
                    : null
                ),
                Effect.tapError((cause) =>
                  Effect.logWarning("An App's volumes couldn't be read", cause)
                ),
                Effect.orElseSucceed(() => null)
              )
            : Effect.succeed(null),
        ],
        { concurrency: "unbounded" }
      )
      return {
        kind: "app" as const,
        id,
        name: app.name,
        relay: { id: app.relayId, name: app.relayName },
        state,
        createdAt: app.createdAt,
        group,
        deployed: options.details
          ? yield* deployedApp(relayApp, app.relayId)
          : null,
        deployment: relayApp?.deployment
          ? {
              commitSha: relayApp.deployment.commit,
              state: relayApp.deployment.state,
              startedAt: relayApp.deployment.startedAt,
              finishedAt: relayApp.deployment.finishedAt,
            }
          : null,
        containers: relayApp
          ? {
              total: relayApp.containers.length,
              running: relayApp.containers.filter(({ running }) => running)
                .length,
            }
          : null,
        source,
        volumes,
        serviceLimits,
        pendingDeployment,
        domains,
      }
    }
    case "database": {
      const [directory, detail, domains] = yield* Effect.all(
        [
          promiseEffect(() => readManagedDatabaseDirectory(user)),
          observe(user, [
            {
              reference: { kind: "database", relayId: target.relayId, id },
              view: "detail",
            },
          ]).pipe(Effect.map((results) => results.get(`database:${id}`))),
          domainsOf(asker, "database", target, options.details),
        ],
        { concurrency: "unbounded" }
      )
      const database = directory.find((row) => row.id === id)
      if (!database) return yield* notFound
      const relayDatabase =
        detail && "value" in detail && detail.value.kind === "database"
          ? detail.value.data
          : null
      return {
        kind: "database" as const,
        id,
        name: database.name,
        relay: { id: database.relayId, name: database.relayName },
        state: stateOf(detail),
        createdAt: database.createdAt,
        group,
        brickId: database.brickId,
        // The directory shows it as it may be shown.
        brickSource: database.brickSource,
        engine: database.engine,
        image: database.image,
        databaseName: database.databaseName,
        limits: relayDatabase?.limits ?? null,
        diskUsedBytes: relayDatabase?.diskUsedBytes ?? null,
        domains,
      }
    }
    case "gateway":
    case "tunnel": {
      const { tunnels } = yield* promiseEffect(() => readTunnels(user))
      if (target.kind === "tunnel") {
        const tunnel = tunnels.find((candidate) => candidate.id === id)
        if (!tunnel) return yield* notFound
        return {
          kind: "tunnel" as const,
          id,
          name: tunnel.name,
          domains: tunnel.domains,
          gateways: tunnel.gateways.map((gateway) => ({
            id: gateway.id,
            name: gateway.name,
            relayId: gateway.relayId,
            relayName: gateway.relayName,
            state: gateway.observedState,
          })),
        }
      }
      for (const tunnel of tunnels) {
        const gateway = tunnel.gateways.find((candidate) => candidate.id === id)
        if (gateway) {
          return {
            kind: "gateway" as const,
            id,
            name: gateway.name,
            relay: { id: gateway.relayId, name: gateway.relayName },
            state: gateway.observedState,
            tunnel: { id: tunnel.id, name: tunnel.name },
          }
        }
      }
      return yield* notFound
    }
    case "relay":
      return yield* notFound
  }
})

// Where each kind of member's name is kept, as its own pages name it.
const memberNameColumns = {
  instance: {
    table: "instance",
    id: "instance_id",
    name: "COALESCE(display_name, source_name)",
  },
  app: { table: "app", id: "app_id", name: "name" },
  database: { table: "database", id: "database_id", name: "name" },
} as const satisfies Record<
  RelayManagedDatabase["members"][number]["kind"],
  { table: string; id: string; name: string }
>

interface MemberNameRow extends RowDataPacket {
  id: string
  name: string | null
}

// The names of the members asked for alone, from their own records on the
// database's Relay. A name only names one: who sees it was decided before,
// so one that can't be named is shown by its ID, and a failed read names
// none rather than failing an answer, a change's included.
const memberNames = Effect.fn("Databases.connections.names")(
  function* (
    relayId: string,
    members: ReadonlyArray<{
      readonly id: string
      readonly kind: keyof typeof memberNameColumns
    }>
  ) {
    const database = yield* Database
    const found = yield* Effect.forEach(
      Object.keys(memberNameColumns) as Array<keyof typeof memberNameColumns>,
      (kind) => {
        const ids = members
          .filter((member) => member.kind === kind)
          .map((member) => member.id)
        if (ids.length === 0) return Effect.succeed([])
        const column = memberNameColumns[kind]
        return database
          .queryRows<MemberNameRow>(
            `databases.connections.names.${kind}`,
            `SELECT ${column.id} AS id, ${column.name} AS name
               FROM ${databaseTable(column.table)}
              WHERE relay_id = ? AND ${column.id} IN (${ids.map(() => "?").join(", ")})`,
            [relayId, ...ids]
          )
          .pipe(
            Effect.map((rows) =>
              rows.flatMap((row) =>
                row.name ? [[`${kind}:${row.id}`, row.name] as const] : []
              )
            )
          )
      },
      { concurrency: "unbounded" }
    )
    return new Map<string, string>(found.flat())
  },
  (effect, relayId) =>
    Effect.catch(effect, (error) =>
      logException(error, {
        operation: "Databases.connections.names",
        attributes: { "relay.id": relayId },
      }).pipe(Effect.as(new Map<string, string>()))
    )
)

/**
 * What a database is connected to, as its Network page lists it: each game
 * server, App or database its Relay keeps connected or holds on its
 * network now, and whether it has joined. `database` is the database as
 * its Relay answered, from a read or a change, already as the person may
 * see it (`withVisibleDatabaseMembers`): every member left is shown, by its
 * name, or by its ID when it has none, as the page shows it.
 */
export const databaseConnections = Effect.fn("Databases.connections")(
  function* (
    target: { readonly id: string; readonly relayId: string },
    database: RelayManagedDatabase
  ) {
    const connected = database.members.filter(
      (member) => member.saved || member.attached
    )
    const names = yield* memberNames(target.relayId, [
      ...connected,
      { id: target.id, kind: "database" },
    ])
    return {
      id: target.id,
      name: names.get(`database:${target.id}`) ?? database.name,
      connections: connected.map((member) => ({
        kind: instanceKind(member.kind),
        id: member.id,
        name: names.get(`${member.kind}:${member.id}`) ?? member.id,
        // On its network under its name; until then it joins when it next
        // deploys, starts or restarts.
        joined: member.attached && member.hostnames.length > 0,
      })),
    }
  }
)

/**
 * What a database is connected to, for someone who may read its network,
 * from its Relay, as its Network page reads it. Anyone else is refused,
 * rather than told nothing is connected.
 */
export const readDatabaseConnections = Effect.fn("Databases.connections.read")(
  function* (
    user: AuthenticatedUser,
    target: { readonly id: string; readonly relayId: string }
  ) {
    yield* requireRelayPermissionEffect({
      user,
      relayId: target.relayId,
      permission: "database.network.read",
      databaseId: target.id,
    })
    const detail = (yield* observe(user, [
      {
        reference: { kind: "database", relayId: target.relayId, id: target.id },
        view: "detail",
      },
    ])).get(`database:${target.id}`)
    const database =
      detail &&
      "value" in detail &&
      detail.value.kind === "database" &&
      detail.value.view === "detail"
        ? detail.value.data
        : null
    if (!database) {
      return yield* new RelayUnavailableError({
        message: "The database's Relay didn't say what it is connected to.",
      })
    }
    return yield* databaseConnections(target, database)
  }
)

/**
 * Where an instance's pages are in Hearth, for a person who may see it,
 * from its ID alone; null for an ID that names nothing they may see, so a
 * guessed URL tells them no more than any other unknown page would. A
 * Relay is read as a Relay, and a gateway opens its tunnel's pages.
 */
export const instancePageEffect = Effect.fn("Instances.page")(
  function* (user: AuthenticatedUser, id: string) {
    const target = yield* locateInstanceEffect(id)
    switch (target.kind) {
      case "relay":
        yield* requireRelayPermissionEffect({
          user,
          relayId: target.id,
          permission: "relay.read",
        })
        return instancePagePath("relay", target.id)
      case "gateway": {
        // Only tunnels they may see are read, so finding it is the check.
        const { tunnels } = yield* promiseEffect(() => readTunnels(user))
        const tunnel = tunnels.find((candidate) =>
          candidate.gateways.some((gateway) => gateway.id === id)
        )
        return tunnel ? instancePagePath("tunnel", tunnel.id) : null
      }
      default:
        yield* readsKind(user, target)
        return instancePagePath(target.kind, target.id)
    }
  },
  Effect.catchTags({
    InstanceNotFoundError: () => Effect.succeed(null),
    PermissionDeniedError: () => Effect.succeed(null),
  })
)
