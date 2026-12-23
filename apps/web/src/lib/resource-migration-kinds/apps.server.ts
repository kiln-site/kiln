import { createHash } from "node:crypto"

import {
  instanceCreatePermissions,
  RELAY_VOLUME_NAME_MAX_LENGTH,
  appEnvironmentWith,
  appFileRootId,
  appVolumeFileRootId,
  imageDigestSchema,
  relayAppSchema,
  relayInstanceWebRouteStateSchema,
  type AppConfig,
  type RelayApp,
} from "@workspace/contracts"
import { logException } from "@workspace/telemetry"
import { Effect, Schema } from "effect"
import { Activity } from "effect/workflow"
import type { RowDataPacket } from "mysql2/promise"
import { z } from "zod"

import {
  latestAppDeploymentsEffect,
  loadAppGitHubSourceEffect,
  saveAppGitHubSourceEffect,
} from "@/effect/app-deployments"
import {
  storageForCopy,
  storageTargetProblem,
  storageCopyTargets,
  transferAppStorage,
} from "@/effect/app-destinations"
import { reserveInstanceIdEffect } from "@/effect/instance-ids"
import { loadAppConfigEffect } from "@/effect/managed-apps"
import { promiseEffect } from "@/effect/promise"
import {
  listAppRegistryLoginsEffect,
  registryLoginsForCopyEffect,
} from "@/effect/registry-logins"
import { runAppEffect } from "@/effect/runtime"
import { copyUptimeSettingsEffect, moveUptimeEffect } from "@/effect/uptime"
import type { AuthenticatedUser } from "@/lib/auth-session"
import { databaseTable } from "@/lib/database-config"
import type { PersistedRelay } from "@/lib/relay-registry"
import {
  copyWebRoutes,
  fail,
  moveWebRoutes,
  ownerHandOver,
  recordedIn,
  relay,
  relayRequest,
  relays,
  schedulesHandOver,
  warns,
  webRouteHostnames,
  webRoutesServed,
  type MigratedKind,
  type Migration,
  type MigrationPart,
  type MigrationSide,
} from "@/lib/resource-migration-kinds/kind.server"
import { resolveScopeAuthorization } from "@/lib/scope-authorization.server"
import { readRelayVolumes } from "@/lib/volume-reads.server"

// An App is its configuration, which Hearth keeps, the folder its Relay
// keeps for it, and the volumes it writes to. Its copy is made with the
// same configuration and never deployed: its folder is filled from the old
// one's, and each volume the old one keeps data on is copied into a volume
// of the copy's own, which its configuration mounts in the old one's place.
// A volume other Apps share is copied too, and stays where it is for them.
export const apps: MigratedKind = {
  kind: "app",
  noun: "App",
  nameLimit: 120,
  powered: true,
  copiedRunning: false,
  // Nothing of its own to back up: what it keeps is on its volumes, which
  // deleting it leaves.
  finalBackup: false,
  permissions: {
    // Its configuration carries its secrets, and its files are read as
    // they are anywhere.
    copy: ["app.manage", "instance.files.read"],
    create: instanceCreatePermissions.app,
    delete: "app.delete",
    deploy: "instance.deploy",
    network: "instance.network.write",
    // Owning an App doesn't carry it, so the copy's Relay has to.
    networkThere: true,
  },
  // What making an App with its configuration takes on its Relay, as
  // saving its settings does: a path on the node reaches anything there.
  createNeeds: Effect.fnUntraced(function* (source) {
    const record = yield* loadAppConfigEffect(source.relayId, source.id)
    if (!record) return []
    const { config } = record
    return config.mounts.some((mount) => mount.source.type === "host")
      ? ["relay.files.write"]
      : []
  }),
  reserveId: (createKey) =>
    reserveInstanceIdEffect("app", `app.copy:${createKey}`),
  describe: async (source, id, subject) => {
    const [app, record] = await Promise.all([
      relayApp(source, id, subject),
      appForCopy(source.id, id),
    ])
    const targets =
      subject && record?.storage_owner === subject
        ? await runAppEffect(
            "resourceMigrations.storageTargets",
            storageCopyTargets(subject, { relayId: source.id, id })
          )
        : null
    return (
      app && {
        ...(targets
          ? {
              targetProblem: (relayId: string) =>
                targets.get(relayId) ? null : storageTargetProblem,
            }
          : {}),
        // One connected to a database would start without it: its copy's
        // connections are its owner's to make.
        deploys: !stopped(app) && app.savedDatabaseIds.length === 0,
        // Its services' limits are part of its configuration, which the
        // copy takes whole.
        limits: null,
        name: record?.name ?? app.id,
        provisioning: Boolean(app.provisioning),
        running: !stopped(app),
        unbuildable: !record
          ? "Hearth has no record of this App to copy"
          : record.holds_destination
            ? separateStorage
            : !record.gateway_active
              ? storageMoved
              : record.storage_owner && record.storage_owner !== subject
                ? "Only the storage owner can move or duplicate this App."
                : null,
        usedBytes: null,
        usedFrom: "running" as const,
      }
    )
  },
  takenNames: async (destination) => {
    const { databasePool } = await import("@/lib/database")
    const [rows] = await databasePool.query<
      Array<RowDataPacket & { name: string }>
    >(`SELECT name FROM ${databaseTable("app")} WHERE relay_id = ?`, [
      destination.id,
    ])
    return rows.map((row) => row.name)
  },
  state: (source, id, subject) =>
    promiseEffect(() => relayApp(source, id, subject)).pipe(
      Effect.map(
        (app) =>
          app && {
            provisioning: app.provisioning
              ? {
                  error: app.provisioning.error ?? null,
                  failed: app.provisioning.phase === "failed",
                }
              : null,
            // A new App is made with nothing deployed.
            ready: !app.provisioning,
            stopped: stopped(app),
          }
      )
    ),
  recorded: recordedIn("app"),
  prepare: Effect.fnUntraced(function* (
    { destination, source },
    migration,
    actor,
    _options
  ) {
    const record = yield* loadAppConfigEffect(
      migration.source.relayId,
      migration.source.id
    )
    if (!record) {
      return yield* fail(`${migration.source.name} is no longer on its Relay`)
    }
    if (record.holdsDestination) return yield* fail(separateStorage)
    if (record.storageInactive) return yield* fail(storageMoved)
    const [github, carried] = yield* Effect.all(
      [
        loadAppGitHubSourceEffect(migration.source.id),
        promiseEffect(() =>
          carriedVolumes(source, migration.source.id, record.config, actor.id)
        ),
      ],
      { concurrency: 2 }
    )
    // Those its new Relay's Apps may use too; the others stay behind.
    const registryLogins = yield* registryLoginsForCopyEffect(
      migration.source.id,
      destination.id
    )
    const storage = record.storageGateway
      ? yield* storageForCopy(
          actor.id,
          migration.source,
          migration.destination,
          migration.mode === "migrate"
        )
      : null
    const { environment, mounts, ...deploys } = record.config
    const names = new Map(
      carried.mounted.map((volume) => [volume.id, volume.name])
    )
    const sameRelay = source.id === destination.id
    return Effect.gen(function* () {
      // Made already, by this step before it was cut short: its Relay
      // carries on creating it.
      if (
        !(yield* recordedIn("app")(
          migration.destination.relayId,
          migration.destination.id
        ))
      ) {
        const { provisionConfiguredApp } = yield* promiseEffect(
          () => import("@/server/app-create.server")
        )
        yield* promiseEffect(() =>
          provisionConfiguredApp({ user: actor }, destination, {
            brick: record.brick ?? undefined,
            // Its databases aren't the copy's: connecting to one is asked
            // for, and one on another Relay can't be reached at all.
            databaseIds: [],
            deploys,
            environment: storage
              ? appEnvironmentWith(
                  environment,
                  Object.keys(storage.environment),
                  storage.environment
                )
              : environment,
            gatewayGrant: storage?.grant,
            id: migration.destination.id,
            mounts: mounts.map((mount) =>
              mount.source.type === "volume"
                ? {
                    ...mount,
                    source: {
                      type: "volume" as const,
                      volumeId: copiedVolumeId(
                        migration.destination.id,
                        mount.source.volumeId
                      ),
                    },
                  }
                : mount
            ),
            name: migration.destination.name,
            registryLogins,
            // One for each volume its configuration mounts, the old one
            // there or not: the copy mounts none of the old one's.
            volumes: mountedVolumeIds(record.config).map((volumeId) => ({
              id: copiedVolumeId(migration.destination.id, volumeId),
              name: copiedVolumeName(
                names.get(volumeId) ?? migration.destination.name,
                sameRelay
              ),
            })),
          })
        )
      }
      // The repository it builds, which it doesn't deploy from by itself:
      // a push would deploy both. A move hands that over at its end.
      if (github) {
        yield* saveAppGitHubSourceEffect({
          ...github,
          appId: migration.destination.id,
          autoDeploy: false,
          createdBy: actor.id,
        })
      }
    })
  }),
  // The volumes its Compose file declares, which its Relay keeps under IDs
  // made from the App's own: the copy's are made before its first
  // deployment, to be filled.
  settled: Effect.fnUntraced(function* (migration, actor) {
    const [source, destination] = yield* relays(migration)
    const carried = yield* sourceVolumes(source, migration, actor.id)
    if (carried.declared.length === 0) return
    yield* promiseEffect(async () => {
      const { relayRpc } = await import("@/lib/relay-connection")
      await relayRpc(
        destination,
        "app.volumes.keep",
        {
          appId: migration.destination.id,
          keys: carried.declared.map(({ key }) => key),
          name: migration.destination.name,
        },
        30_000,
        actor.id
      )
    })
  }),
  sourceRoots: Effect.fnUntraced(function* (relayId, id) {
    const record = yield* loadAppConfigEffect(relayId, id)
    if (!record) return [appFileRootId(id)]
    const source = yield* relay(relayId)
    const carried = yield* promiseEffect(() =>
      carriedVolumes(source, id, record.config, undefined)
    )
    return [
      appFileRootId(id),
      ...[
        ...carried.mounted,
        ...carried.declared.map(({ volume }) => volume),
      ].map((volume) => appVolumeFileRootId(id, volume.id)),
    ]
  }),
  parts: Effect.fnUntraced(function* (migration) {
    const [source, destination] = yield* relays(migration)
    const carried = yield* sourceVolumes(source, migration, undefined)
    const from = migration.source.id
    const to = migration.destination.id
    const parts: Array<MigrationPart> = [
      { destination: appFileRootId(to), source: appFileRootId(from) },
      ...carried.mounted.map((volume) => ({
        destination: appVolumeFileRootId(to, copiedVolumeId(to, volume.id)),
        source: appVolumeFileRootId(from, volume.id),
      })),
    ]
    if (carried.declared.length === 0) return parts
    // Each key's volume as the copy's Relay kept it.
    const { volumes: there } = yield* promiseEffect(() =>
      readRelayVolumes(destination)
    )
    for (const { key, volume } of carried.declared) {
      const kept = there.find((candidate) =>
        candidate.users.some(
          (user) => user.appId === to && user.composeKey === key
        )
      )
      if (!kept?.id) {
        return yield* fail(
          `${destination.name} has no volume for "${key}" of ${migration.destination.name}'s Compose file`
        )
      }
      parts.push({
        destination: appVolumeFileRootId(to, kept.id),
        source: appVolumeFileRootId(from, volume.id),
      })
    }
    return parts
  }),
  // The copy's own volumes go with a copy that's undone, for someone who
  // may delete volumes there; otherwise they stay, for whoever may.
  copyVolumes: Effect.fnUntraced(function* (migration, actor) {
    const [, destination] = yield* relays(migration)
    const mayDelete = yield* promiseEffect(() =>
      resolveScopeAuthorization({
        scope: {
          relayId: destination.id,
          resourceId: destination.id,
          resourceType: "relay",
        },
        user: actor,
      })
    ).pipe(Effect.map((there) => there.allows("relay.configure")))
    if (!mayDelete) return []
    const { volumes: there } = yield* promiseEffect(() =>
      readRelayVolumes(destination)
    )
    return there.flatMap((volume) =>
      volume.id !== null &&
      volume.users.length > 0 &&
      volume.users.every((user) => user.appId === migration.destination.id)
        ? [volume.id]
        : []
    )
  }),
  transferStorage: transferAppStorage,
  // As the old one last deployed: the commit it was built from, or the
  // digest its image is run by, so a move never also updates it.
  deploy: {
    start: Effect.fnUntraced(function* (migration, actorId, id, named) {
      const { deployHeldApp } = yield* deployments
      const runs = yield* Activity.make({
        name: named("runs"),
        success: Runs,
        error: VersionUnread,
        execute: runningVersion(
          migration.source,
          migration.destination.id
        ).pipe(
          Effect.mapError(
            (cause) =>
              new VersionUnread({
                message: `Which version ${migration.source.name} runs couldn't be read: ${cause instanceof Error ? cause.message : String(cause)}`,
              })
          )
        ),
      })
      yield* deployHeldApp(
        {
          appId: migration.destination.id,
          id,
          relayId: migration.destination.relayId,
          userId: actorId,
          ...runs,
        },
        named
      )
    }),
    state: Effect.fnUntraced(function* (id) {
      const { heldAppDeploymentEffect } = yield* deployments
      const deployment = yield* heldAppDeploymentEffect(id)
      if (!deployment) return { failed: "there was nothing to deploy" }
      if (deployment.status === "running") return "running" as const
      if (deployment.status === "succeeded") return "ready" as const
      return { failed: deployment.error ?? "its deployment failed" }
    }),
    serve: (migration, actor) => copyWebRoutes("app", migration, actor),
    served: (migration) => webRoutesServed("app", migration),
    after: Effect.fnUntraced(function* (id, named) {
      const { afterHeldAppDeployment } = yield* deployments
      yield* afterHeldAppDeployment(id, named)
    }),
  },
  handOver: {
    owner: ownerHandOver("app"),
    schedules: schedulesHandOver("app"),
    routes: (migration, actor) =>
      moveWebRoutes("app", migration, actor).pipe(
        Effect.andThen(
          // They're the copy's already: one that couldn't be asked to apply
          // them says so on its Network page.
          applyRoutes(migration, actor).pipe(
            Effect.catch((cause) =>
              logException(cause, {
                attributes: { "app.id": migration.destination.id },
                operation: "resourceMigrations.applyRoutes",
              })
            )
          )
        )
      ),
    // Of one that leaves its domains, which the copy may get later. They
    // take it along otherwise.
    uptime: ({ destination, source }) =>
      Effect.andThen(
        copyUptimeSettingsEffect(source.id, destination.id),
        moveUptimeEffect(source.id, destination, false)
      ),
    // Deploying on a push becomes the copy's, as the old one had it, and
    // stops for the old one, which would otherwise start again by itself.
    deploys: Effect.fnUntraced(function* (migration, actor) {
      const [old, copy] = yield* Effect.all([
        loadAppGitHubSourceEffect(migration.source.id),
        loadAppGitHubSourceEffect(migration.destination.id),
      ])
      if (!old?.autoDeploy) return
      if (copy) {
        yield* saveAppGitHubSourceEffect({
          ...copy,
          autoDeploy: true,
          createdBy: actor.id,
        })
      }
      yield* saveAppGitHubSourceEffect({ ...old, autoDeploy: false })
    }),
  },
  handOverCounts: async (source, id, user, allowed) => ({
    access: 0,
    backups: { anywhere: 0, here: 0, total: 0 },
    domains: { managed: false, names: [] },
    webRoutes: allowed.network
      ? await webRouteHostnames("app", source, id, user.id)
      : [],
  }),
  warnings: async (source, id, subject) => {
    const [app, record, github, logins] = await Promise.all([
      relayApp(source, id, subject),
      runAppEffect(
        "resourceMigrations.app.config",
        loadAppConfigEffect(source.id, id)
      ),
      runAppEffect(
        "resourceMigrations.app.source",
        loadAppGitHubSourceEffect(id)
      ),
      runAppEffect(
        "resourceMigrations.app.registryLogins",
        listAppRegistryLoginsEffect(source.id, id)
      ),
    ])
    if (!app || !record) return { duplicate: [], migrate: [] }
    const { config } = record
    const carried = await carriedVolumes(source, id, config, subject)
    const count = (many: number, one: string, more: string) =>
      many === 1 ? one : `${many} ${more}`
    const copied = carried.mounted.length + carried.declared.length
    const shared = [
      ...carried.mounted,
      ...carried.declared.map(({ volume }) => volume),
    ].filter((volume) => volume.users.some((user) => user.appId !== id))
    const hostPaths = config.mounts.filter(
      (mount) => mount.source.type === "host"
    ).length
    const databases = app.savedDatabaseIds.length
    const both = [
      ...(copied > 0
        ? [
            `${count(copied, "Its volume is", "of its volumes are")} copied into ${count(copied, "a new volume", "new volumes")} the copy mounts instead.`,
          ]
        : []),
      ...(shared.length > 0
        ? [
            warns(
              `${shared.map((volume) => volume.name).join(", ")} ${shared.length === 1 ? "is" : "are"} shared with other Apps. The copy gets its own copy of ${shared.length === 1 ? "it" : "each"}, and stops seeing what the others write.`
            ),
          ]
        : []),
      ...(carried.unnamed.length > 0
        ? [
            warns(
              `${carried.unnamed.map((volume) => volume.name).join(", ")} ${carried.unnamed.length === 1 ? "is" : "are"} mounted by its containers but named by neither its settings nor its Compose file, so ${carried.unnamed.length === 1 ? "it isn't" : "they aren't"} copied.`
            ),
          ]
        : []),
      ...(databases > 0
        ? [
            warns(
              `It's connected to ${count(databases, "a database", "databases")}. The copy isn't: its environment still names ${databases === 1 ? "it" : "them"}, and connecting is yours to do.`
            ),
          ]
        : []),
      ...(logins.length > 0
        ? [
            `It pulls images with ${count(logins.length, "a saved registry login", "saved registry logins")}. The copy uses ${logins.length === 1 ? "it" : "each"} where its Relay's Apps may.`,
          ]
        : []),
    ]
    const elsewhere =
      hostPaths > 0
        ? [
            warns(
              `It mounts ${count(hostPaths, "a path", "paths")} on ${source.name}'s node. Nothing there is copied, and the copy mounts the same ${hostPaths === 1 ? "path" : "paths"} on its own node.`
            ),
          ]
        : []
    return {
      duplicate: [
        ...(record.storageGateway
          ? [
              warns(
                record.storageReadOnly
                  ? "The copy gets a new local key with read-only access to the same object storage."
                  : "The copy gets empty object storage and a new local key. Local volumes are still copied. Check their contents before deploying."
              ),
            ]
          : []),
        "The copy isn't deployed: deploy it once you've checked its settings.",
        ...both,
        ...(config.ports.length > 0 || hostPaths > 0
          ? [
              warns(
                `On ${source.name} the copy would publish the same ports${hostPaths > 0 ? " and mount the same paths on the node" : ""} as this one. Change them before deploying it there.`
              ),
            ]
          : []),
        ...(github
          ? [
              `The copy builds ${github.repository} too, and deploys only when asked.`,
            ]
          : []),
      ],
      migrate: [
        ...(record.storageGateway
          ? [
              warns(
                "The storage owner needs one matching destination on the new Relay. The old Relay must confirm removal of write access before the new App can write."
              ),
            ]
          : []),
        ...both,
        ...elsewhere,
        "The old one is stopped and stays on its Relay with its volumes, until you delete them.",
        ...(github?.autoDeploy
          ? [`Deploying on a push to ${github.repository} becomes the copy's.`]
          : []),
      ],
    }
  },
}

// Imported as it's used: deployments reach most of what Apps do.
const deployments = Effect.promise(() => import("@/lib/app-deployments.server"))

const Runs = Schema.Struct({
  commit: Schema.optionalKey(
    Schema.Struct({ sha: Schema.String, source: Schema.String })
  ),
  image: Schema.optionalKey(
    Schema.Struct({ digest: Schema.String, source: Schema.String })
  ),
})

class VersionUnread extends Schema.TaggedError<VersionUnread>()(
  "VersionUnread",
  { message: Schema.String }
) {}

// What an App runs, for another to run just the same: nothing for one whose
// source changed since, or that has no version of its own, which deploys as
// any deploy of it would.
const runningVersion = Effect.fnUntraced(function* (
  { id, relayId }: Pick<MigrationSide, "id" | "relayId">,
  forId: string
) {
  const record = yield* loadAppConfigEffect(relayId, id)
  if (record?.config.sourceType === "github") {
    const [{ succeeded }, source] = yield* Effect.all([
      latestAppDeploymentsEffect(id),
      loadAppGitHubSourceEffect(forId),
    ])
    return succeeded?.commitSha && succeeded.repository === source?.repository
      ? { commit: { sha: succeeded.commitSha, source: succeeded.repository } }
      : {}
  }
  if (record?.config.sourceType !== "image") return {}
  const image = record.config.image
  const from = yield* relay(relayId)
  const app = yield* promiseEffect(() => relayApp(from, id, undefined))
  const digest = app?.containers
    .filter(({ labels }) => labels["kiln.app.image"] === image)
    .map(({ labels }) =>
      imageDigestSchema.safeParse(labels["kiln.app.image.digest"])
    )
    .find((parsed) => parsed.success)?.data
  return digest ? { image: { digest, source: image } } : {}
})

// An external Traefik reads an App's routes from its containers' labels,
// which are set as it deploys: a copy that runs already is deployed again to
// carry what it was just handed. Queued, it waits for the move, which holds
// the copy, to end. Bundled Traefik serves them as they're saved.
const applyRoutes = Effect.fnUntraced(function* (
  migration: Migration,
  actor: AuthenticatedUser
) {
  const { id, relayId } = migration.destination
  const destination = yield* relay(relayId)
  const [state, app] = yield* Effect.all(
    [
      relayRequest(destination, "instance.network.routes.read", actor.id, {
        id,
        kind: "app",
      }).pipe(
        Effect.map((value) => relayInstanceWebRouteStateSchema.parse(value))
      ),
      promiseEffect(() => relayApp(destination, id, actor.id)),
    ],
    { concurrency: 2 }
  )
  if (state.status !== "pending_restart" || !app || stopped(app)) return
  const { askAppDeploymentEffect } = yield* deployments
  const runs = yield* runningVersion(migration.destination, id)
  yield* askAppDeploymentEffect({
    appId: id,
    relayId,
    trigger: runs.commit || runs.image ? "redeploy" : "manual",
    userId: actor.id,
    ...runs,
  })
})

/** Whether nothing of it runs: no container, and no deployment under way. */
function stopped(app: RelayApp): boolean {
  return (
    app.observedState !== "starting" &&
    !app.containers.some((container) => container.running)
  )
}

/**
 * The ID of the volume a copy mounts in place of one of the old one's: the
 * same however often its copy is made.
 */
function copiedVolumeId(appId: string, volumeId: string): string {
  return createHash("sha1")
    .update(`kiln.app.copy.volume\n${appId}\n${volumeId}`)
    .digest("hex")
}

// Told apart from the old one where both are on one Relay.
function copiedVolumeName(name: string, sameRelay: boolean): string {
  return sameRelay
    ? `${name.slice(0, RELAY_VOLUME_NAME_MAX_LENGTH - 5)} copy`
    : name.slice(0, RELAY_VOLUME_NAME_MAX_LENGTH)
}

function mountedVolumeIds(config: AppConfig): Array<string> {
  return [
    ...new Set(
      config.mounts.flatMap((mount) =>
        mount.source.type === "volume" ? [mount.source.volumeId] : []
      )
    ),
  ]
}

/**
 * The volumes an App keeps data on, as its Relay lists them now: those its
 * configuration mounts, those kept for its Compose file's keys, and those
 * only its containers mount, which nothing names and so no copy takes.
 */
async function carriedVolumes(
  source: PersistedRelay,
  appId: string,
  config: AppConfig,
  subject: string | undefined
) {
  const { volumes } = await readRelayVolumes(source, subject)
  const configured = new Set(mountedVolumeIds(config))
  const used = volumes.flatMap((volume) => {
    const use = volume.users.find((user) => user.appId === appId)
    return volume.kind === "kiln" && volume.id !== null && use
      ? [{ key: use.composeKey, volume: { ...volume, id: volume.id } }]
      : []
  })
  return {
    declared: used.flatMap(({ key, volume }) =>
      key === null ? [] : [{ key, volume }]
    ),
    mounted: volumes.flatMap((volume) =>
      volume.kind === "kiln" && volume.id !== null && configured.has(volume.id)
        ? [{ ...volume, id: volume.id }]
        : []
    ),
    unnamed: used.flatMap(({ key, volume }) =>
      key === null && !configured.has(volume.id) ? [volume] : []
    ),
  }
}

// The same, of a migration's old App as Hearth has its configuration now.
const sourceVolumes = Effect.fnUntraced(function* (
  source: PersistedRelay,
  migration: Migration,
  subject: string | undefined
) {
  const record = yield* loadAppConfigEffect(
    migration.source.relayId,
    migration.source.id
  )
  if (!record) {
    return yield* fail(`${migration.source.name} is no longer on its Relay`)
  }
  return yield* promiseEffect(() =>
    carriedVolumes(source, migration.source.id, record.config, subject)
  )
})

const storageMoved =
  "This App’s storage has moved. Use the App that now holds it."
const separateStorage =
  "This App has dedicated storage. Install a new App with a separate destination."

async function appForCopy(relayId: string, id: string) {
  const { databasePool } = await import("@/lib/database")
  const [rows] = await databasePool.query<
    Array<
      RowDataPacket & {
        name: string
        holds_destination: number
        gateway_active: number
        storage_owner: string | null
      }
    >
  >(
    `SELECT a.name, a.destination_resource IS NOT NULL AS holds_destination,a.gateway_active,s.owner_id AS storage_owner
      FROM ${databaseTable("app")} a LEFT JOIN ${databaseTable("app_storage")} s ON s.id=a.gateway_allocation_id
      WHERE a.relay_id = ? AND a.app_id = ? LIMIT 1`,
    [relayId, id]
  )
  return rows[0] ?? null
}

// One App as its Relay has it, by its ID alone.
async function relayApp(
  source: PersistedRelay,
  id: string,
  subject: string | undefined
): Promise<RelayApp | null> {
  const { relayRpc } = await import("@/lib/relay-connection")
  const [item] = z
    .array(z.object({ app: relayAppSchema.optional() }).loose())
    .parse(
      await relayRpc(
        source,
        "app.list",
        { requests: [{ id, view: "detail" }] },
        30_000,
        subject
      )
    )
  return item?.app ?? null
}
