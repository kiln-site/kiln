import { applyInstallTags } from "@/server/tags.server"
import { appVariableReference } from "@workspace/contracts"
import {
  requestedFields,
  type InstalledLink,
  type SourceSelections,
} from "@/lib/shared-values"
import {
  grantReferences,
  requireSource,
  valueCatalog,
} from "@/server/value-catalog.server"
import { initializeAlias } from "@/effect/instance-aliases"
import type { GatewayGrant } from "@/effect/storage-paths"
import { randomUUID } from "node:crypto"

import {
  instanceCreatePermissions,
  appConfigSchema,
  appEnvironmentWith,
  relayAppSchema,
  relaySubject,
  type AppBrickDeploy,
  type AppBrickWeb,
  type BrickVariableValue,
} from "@workspace/contracts"
import { Effect } from "effect"
import { z } from "zod"

import {
  appNameExistsEffect,
  createAppRecordEffect,
  deleteAppRecordEffect,
  sendSavedAppVolumeReferencesEffect,
  type AppBrickRecord,
  type AppKilnFile,
} from "@/effect/managed-apps"
import { InvalidRequestError, StateConflictError } from "@/effect/errors"
import { getGitHubBranchHeadEffect } from "@/effect/github-api"
import { reserveInstanceIdEffect } from "@/effect/instance-ids"
import { promiseEffect, recoverPromise } from "@/effect/promise"
import { appDestinationConnection } from "@/effect/app-destinations"
import { requireUsableLoginsEffect } from "@/effect/registry-logins"
import { runAppEffect } from "@/effect/runtime"
import { requireRelayPermission } from "@/lib/access-control"
import type { AuthenticatedUser } from "@/lib/auth-session"
import type { PersistedRelay } from "@/lib/relay-registry"
import type { AccessPermission } from "@/lib/permissions"
import {
  abandonPreparedProvisioning,
  claimPreparedProvisioning,
} from "@/lib/provisioning.server"
import {
  exclusive,
  partKey,
  relayKey,
  resourceKey,
  shared,
} from "@/operations/lanes"
import {
  asking,
  operation,
  runOperationPromise,
  type PersonCaller,
} from "@/operations/operation"
import { changeAppConfig, publishAppChange } from "@/server/app-access"
import {
  brickVolumeLocks,
  brickVolumeMounts,
  brickVolumes,
  makeKilnVolumes,
  type BrickVolume,
} from "@/server/app-brick-volumes.server"
import { appBrickFolders, installedAppBrick } from "@/server/app-bricks.server"
import { askAppDeploy } from "@/server/app-deploy-ask.server"
import { appDatabaseEnvironment } from "@/server/app-database-environment.server"
import {
  createDatabase,
  type CreateDatabaseInput,
} from "@/server/database-create.server"
import {
  databaseRpc,
  requiredCredential,
  requiredRelay,
} from "@/server/managed-database-access"

export interface CreateAppInput {
  tagIds?: string[] | undefined
  references?: SourceSelections | undefined
  sharedVariables?: Array<{ name: string; sourceId: string }> | undefined
  alias?: string | undefined
  /** The App Brick it is installed from, by its source or its ID. */
  brick: string
  /** Ask for the first deployment unless false. Pushes are set separately. */
  deploy?: boolean
  // A database to connect it to from the start, a new one, named after the
  // App unless named, or one on its Relay, whose credentials go in its
  // environment.
  database?:
    | (Pick<
        CreateDatabaseInput,
        "brick" | "alias" | "databaseName" | "username" | "variables"
      > & { kind: "new"; name?: string | undefined })
    | { id: string; kind: "existing" }
  // The same for every try of one create, so a retry gets the same IDs.
  idempotencyKey: string
  name: string
  /** The saved registry logins it pulls its images with, by ID. */
  registryLogins?: ReadonlyArray<string> | undefined
  relayId: string
  /**
   * Where the file a Brick builds is (`deploy.path`, no `content`): a
   * repository it deploys from, or the file itself. Left out, it is
   * written on the App's page.
   */
  source?: CreateAppSource
  /** Its Brick's answers. */
  variables?: Record<string, BrickVariableValue>
}

export type CreateAppSource =
  | {
      kind: "repository"
      repository: string
      /** The person's one usable GitHub connection when left out. */
      connectionId?: string
      /** The repository's default branch when left out. */
      branch?: string
      /** Where its Brick says the file is when left out. */
      path?: string
      /** Deploys every push to its branch unless false. */
      autoDeploy?: boolean
    }
  | { kind: "file"; content: string }

// A source once the connection a repository is read through is settled.
type SettledSource =
  | Exclude<CreateAppSource, { kind: "repository" }>
  | (Extract<CreateAppSource, { kind: "repository" }> & {
      baselineCommit?: string
      connectionId: string
      deploy: boolean
    })

interface CreateAppIds {
  /** The App's and a new database's, settled as it's asked for. */
  databaseId: string | null
  id: string
  /** A volume for each folder its Brick keeps, settled with them. */
  volumes: ReadonlyArray<BrickVolume>
}

// Settled once, not in `authorize`, which runs again after a wait: new IDs
// would be new lanes, and it would keep taking its turn again. Reserved for
// the person's request, so retrying the same create reserves nothing new.
// The volumes its Brick's folders are kept on are settled with them: they
// are lanes it holds too.
export const withNewAppIdsEffect = Effect.fn("apps.create.reserveIds")(
  function* (
    input: CreateAppInput,
    user: AuthenticatedUser,
    credentialId?: string | null
  ) {
    const folders = yield* promiseEffect(() =>
      appBrickFolders(input.brick, user)
    )
    const requestKey = `app.create:${user.id}:${input.idempotencyKey}`
    const id = yield* reserveInstanceIdEffect(
      "app",
      requestKey,
      null,
      credentialId
    )
    const databaseId =
      input.database?.kind === "existing"
        ? input.database.id
        : input.database
          ? yield* reserveInstanceIdEffect(
              "database",
              `${requestKey}:database`,
              null,
              credentialId
            )
          : null
    return {
      ...input,
      databaseId,
      id,
      volumes: brickVolumes({ id, name: input.name }, folders),
    } satisfies CreateAppInput & CreateAppIds
  }
)

function withNewAppIds(input: CreateAppInput, caller: PersonCaller) {
  return runAppEffect(
    "apps.create.reserveIds",
    withNewAppIdsEffect(input, caller.user, caller.credentialId)
  )
}

const cancelledSchema = z.object({ cancelled: z.boolean() })

// What connecting an App to an existing database at its creation takes:
// joining it, and reading the credentials its environment gets a copy of.
const existingDatabasePermissions = [
  "database.network.write",
  "database.credentials.read",
] as const

// Holds the App it creates, by the ID it was given, and its Relay
// shared, so the Relay isn't removed meanwhile. The Relay is read once
// admitted, so one removed since can't gain the App. A database created
// with it is held whole. An existing one holds its connections,
// and its credentials shared, so a rotation waits for the copy going into
// the App's environment; copying them takes reading them, so joining alone
// isn't enough.
export const createAppOperation = operation<CreateAppInput & CreateAppIds>()({
  name: "app.create",
  doing: "Creating this App",
  authorize: (args) =>
    asking(args).pipe(
      Effect.tap(({ person }) =>
        promiseEffect(async () => {
          const { database, relayId } = args.input
          const permissions: Array<{
            databaseId?: string
            permission: AccessPermission
          }> = instanceCreatePermissions.app.map((permission) => ({
            permission,
          }))
          if (database?.kind === "new") {
            permissions.push({ permission: "database.create" })
          } else if (database) {
            for (const permission of existingDatabasePermissions) {
              permissions.push({ databaseId: database.id, permission })
            }
          }
          for (const need of permissions) {
            await requireRelayPermission({ ...need, relayId, user: person })
          }
        })
      )
    ),
  locks: ({ input }) => {
    const { databaseId, id } = input
    const database =
      databaseId === null
        ? null
        : resourceKey("database", input.relayId, databaseId)
    return [
      exclusive(resourceKey("app", input.relayId, id)),
      shared(relayKey(input.relayId)),
      ...brickVolumeLocks(input.relayId, input.volumes),
      ...(database === null
        ? []
        : input.database?.kind === "new"
          ? [exclusive(database)]
          : [
              exclusive(partKey(database, "connections")),
              shared(partKey(database, "credentials")),
            ]),
    ]
  },
  run: ({ actor, context: { person }, input }) =>
    promiseEffect(() =>
      createAppHandler(
        { credentialId: actor.credentialId, user: person },
        input
      )
    ),
  audit: ({ input }) => ({
    id: input.id,
    kind: "app",
    relayId: input.relayId,
  }),
})

/**
 * Creates an App for whoever asked, from a page or the CLI, gives it the
 * source asked for, and, unless opted out, asks for its first
 * deployment once its Relay has made it. Its source and its deployment are
 * changes of their own, which whoever created it may not be allowed: the
 * App exists either way, and says why it has neither (`sourceFailure`,
 * `deployFailure`).
 */
export async function createAppFor(caller: PersonCaller, data: CreateAppInput) {
  // Settled before anything is made: one that can't be leaves no App.
  const source = await settledSource(caller.user, data)
  const { builds, deployable, web, tagged, ...created } =
    await runOperationPromise(
      createAppOperation,
      await withNewAppIds({ ...data, source }, caller),
      caller
    )
  const notice = await applyInstallTags(caller, tagged)
  await addressNewApp(caller, { ...created, web })
  const sourceFailure =
    source && builds
      ? await failureOf(() => giveSource(caller, created, builds, source))
      : null
  // A repository's first deployment is asked for as its source is saved.
  const deploys =
    data.deploy !== false &&
    (deployable || (source?.kind === "file" && sourceFailure === null))
  const deployFailure = deploys
    ? await failureOf(() =>
        runOperationPromise(
          askAppDeploy,
          {
            appId: created.id,
            awaitProvisioning: true,
            relayId: created.relayId,
            trigger: "manual",
          },
          caller
        )
      )
    : null
  return { ...created, ...notice, deployFailure, sourceFailure }
}

// The connection a repository is read through, and that it can deploy the
// repository: one it can't is refused here, as saving the source would
// refuse it once the App was made.
async function settledSource(
  user: AuthenticatedUser,
  { source, deploy = true }: CreateAppInput
): Promise<SettledSource | undefined> {
  if (source?.kind !== "repository") return source
  const { connectionRepository, onlyUsableConnection } =
    await import("@/server/github-sync.server")
  const connectionId = source.connectionId ?? (await onlyUsableConnection(user))
  const { repository, token } = await connectionRepository(
    user,
    connectionId,
    source.repository
  )
  if (deploy) return { ...source, connectionId, deploy }
  // Remember the head before provisioning so even a push during setup
  // can be distinguished from the commit we were asked to leave alone.
  const branch = source.branch ?? repository.default_branch
  const head = await runAppEffect(
    "apps.github.source.baseline",
    getGitHubBranchHeadEffect(token, repository.full_name, branch)
  )
  return { ...source, branch, connectionId, deploy, baselineCommit: head.sha }
}

/** What a page shows of a failure: its message. */
export const failureMessage = (failure: unknown): string | null =>
  failure === null
    ? null
    : failure instanceof Error
      ? failure.message
      : String(failure)

const failureOf = (run: () => Promise<unknown>) =>
  recoverPromise(
    () => run().then(() => null),
    (cause) => cause
  )

// The file a new App builds, saved as choosing it on the App's page saves
// it: a repository, optionally asking for its first deployment, or the file
// itself, as its editor writes one.
async function giveSource(
  caller: PersonCaller,
  app: { id: string; relayId: string },
  builds: { path: string; type: "compose" | "dockerfile" },
  source: SettledSource
) {
  if (source.kind === "file") {
    return runOperationPromise(
      changeAppConfig,
      {
        appId: app.id,
        config: { [builds.type]: source.content },
        relayId: app.relayId,
      },
      caller
    )
  }
  const { saveGitHubSource } = await import("@/server/app-deployments.server")
  return runOperationPromise(
    saveGitHubSource,
    {
      appId: app.id,
      autoDeploy: source.autoDeploy ?? true,
      baselineCommit: source.baselineCommit,
      branch: source.branch,
      build: builds.type,
      connectionId: source.connectionId,
      deploy: source.deploy,
      path: source.path ?? builds.path,
      relayId: app.relayId,
      repository: source.repository,
    },
    caller
  )
}

async function createAppHandler(
  caller: PersonCaller,
  data: CreateAppInput & CreateAppIds
) {
  const { user } = caller
  const { databaseId, id } = data
  const relay = await requiredRelay(data.relayId)
  // Before anything is made: a Brick or an answer Kiln can't install from
  // leaves nothing behind.
  const { alias, deploys, follows, tags } = await installedAppBrick(
    data.brick,
    data.variables ?? {},
    user
  )
  const requests = requestedFields(Object.entries(deploys.environment))
  const variables = new Set(
    Object.values(deploys.environment)
      .map(appVariableReference)
      .filter((name) => name !== undefined)
  )
  const grants: InstalledLink[] = []
  if (requests.length || variables.size) {
    await runAppEffect(
      "app.variables",
      Effect.gen(function* () {
        const catalog = yield* valueCatalog(user)
        const selections = []
        for (const request of requests) {
          const match = data.references?.find(
            (r) =>
              r.name === request.name &&
              r.alias === request.alias &&
              r.field === request.field
          )
          if (!match)
            return yield* new InvalidRequestError({
              message:
                "Choose a source for " +
                request.alias +
                "." +
                request.field +
                " before installing.",
            })
          selections.push(match)
        }
        grants.push(...(yield* grantReferences(catalog, relay.id, selections)))
        for (const name of variables) {
          const sourceId = data.sharedVariables?.find(
            (v) => v.name === name
          )?.sourceId
          if (
            !sourceId ||
            (Object.hasOwn(deploys.environment, name) &&
              appVariableReference(deploys.environment[name]) !== name)
          )
            return yield* new InvalidRequestError({
              message: "Choose an available variable for " + name + ".",
            })
          yield* requireSource(
            catalog,
            { id: sourceId, field: "value" },
            relay.id
          )
          grants.push({ sourceId, name, field: "value" })
        }
      })
    )
  }
  // A Brick that builds a file from a source, which an image's doesn't, nor
  // one that carries its own.
  const builds =
    deploys.type === "image" || deploys.content !== undefined
      ? null
      : { path: deploys.path, type: deploys.type }
  if (data.source && !builds) {
    throw new InvalidRequestError({
      message: "This Brick builds no file, so it takes no source",
    })
  }
  if (
    data.source?.kind === "file" &&
    builds &&
    !appConfigSchema.shape[builds.type].safeParse(data.source.content).success
  ) {
    throw new InvalidRequestError({
      message: `This ${builds.type === "compose" ? "Compose file" : "Dockerfile"} is longer than an App's can be`,
    })
  }
  // What it holds was settled from the folders the Brick kept then.
  if (
    JSON.stringify(deploys.volumes) !==
    JSON.stringify(data.volumes.map(({ folder }) => folder))
  ) {
    throw new StateConflictError({
      message: "This Brick changed while it was installed. Try again.",
    })
  }
  const nameExists = await runAppEffect(
    "apps.name.preflight",
    appNameExistsEffect(relay.id, data.name)
  )
  if (nameExists) {
    throw new StateConflictError({
      message: `An app named "${data.name}" already exists on ${relay.name}`,
    })
  }
  await runAppEffect(
    "registryLogins.usable",
    requireUsableLoginsEffect(relay.id, data.registryLogins)
  )
  const destination = deploys.destination
    ? await runAppEffect(
        "apps.destination",
        appDestinationConnection(
          user.id,
          deploys.destination.id,
          deploys.destination.kind,
          relay.id,
          id,
          deploys.destination
        )
      )
    : undefined
  // The database comes first: one that can't be made leaves no App, and
  // the App's first deployment already has the variables it's connected by.
  const tagged = [{ id, tags, tagIds: data.tagIds }]
  if (data.database?.kind === "new" && databaseId !== null) {
    const database = await runOperationPromise(
      createDatabase,
      {
        alias: data.database.alias,
        brick: data.database.brick,
        databaseName: data.database.databaseName,
        id: databaseId,
        name: data.database.name ?? data.name,
        relayId: relay.id,
        username: data.database.username,
        variables: data.database.variables,
      },
      caller
    )
    tagged.push({ id: databaseId, tags: database.tags, tagIds: undefined })
  }
  const connected =
    databaseId === null
      ? { environment: "", links: [] }
      : appDatabaseEnvironment(await requiredCredential(relay.id, databaseId))
  // What its Brick sets goes in beside what reaches its database.
  const environment = appEnvironmentWith(connected.environment, [], {
    ...deploys.environment,
    ...destination?.environment,
  })
  const made = await provisionApp(caller, relay, {
    alias: data.alias ?? alias,
    brick: follows,
    installedLinks: [
      ...grants,
      ...connected.links.filter(
        ({ name }) =>
          !Object.hasOwn(deploys.environment, name) &&
          !Object.hasOwn(destination?.environment ?? {}, name)
      ),
    ],
    gatewayGrant: destination?.grant,
    databaseIds: databaseId === null ? [] : [databaseId],
    deploys,
    environment,
    id,
    name: data.name,
    registryLogins: data.registryLogins,
    volumes: data.volumes,
  })
  return {
    builds,
    tagged,
    databaseId,
    // An image, or a file its Brick carries, is all it needs to deploy; a
    // file's source is still to come.
    deployable: builds === null,
    id: made.id,
    observedState: made.observedState,
    relayId: relay.id,
    /** The volumes made for the folders its Brick keeps. */
    volumes: data.volumes.map(({ id, name }) => ({ id, name })),
    /** Where its Brick says its website answers. */
    web: deploys.web,
  }
}

/**
 * Records an App installed from a Brick and has its Relay make it,
 * connected to the databases named. Whoever calls it holds the App and has
 * checked the person may create it.
 */
export async function provisionApp(
  caller: PersonCaller,
  relay: PersistedRelay,
  app: {
    /** The Brick it follows, when it follows one. */
    alias?: string | undefined
    brick?: AppBrickRecord | undefined
    gatewayGrant?: GatewayGrant | undefined
    peers?: string[] | undefined
    /** Databases on its Relay it starts connected to. */
    databaseIds: ReadonlyArray<string>
    deploys: AppBrickDeploy
    installedLinks?: AppRecordInput["installedLinks"]
    environment: string | undefined
    id: string
    name: string
    registryLogins?: AppRecordInput["registryLogins"]
    /**
     * A volume for each folder its Brick keeps, which whoever calls holds
     * too. Made first, so the App is never kept without them.
     */
    volumes?: ReadonlyArray<BrickVolume>
  }
) {
  const volumes = app.volumes ?? []
  return provisionConfiguredApp(caller, relay, {
    alias: app.alias,
    brick: app.brick,
    gatewayGrant: app.gatewayGrant,
    peers: app.peers,
    databaseIds: app.databaseIds,
    deploys: {
      ...(app.deploys.type === "image"
        ? { image: app.deploys.image, sourceType: "image" as const }
        : {
            sourceType: app.deploys.type,
            // The file its Brick carries is the App's own from the start.
            ...(app.deploys.content === undefined
              ? {}
              : { [app.deploys.type]: app.deploys.content }),
          }),
      // Its Brick's `ready` command is its container's health check.
      ...(app.deploys.ready === undefined
        ? {}
        : { healthcheck: { command: app.deploys.ready } }),
      // What its Brick starts it with, and publishes on its Relay.
      ...(app.deploys.command === undefined
        ? {}
        : { command: app.deploys.command }),
      ...(app.deploys.ports === undefined
        ? {}
        : { ports: [...app.deploys.ports] }),
    },
    installedLinks: app.installedLinks,
    environment: app.environment,
    id: app.id,
    mounts: brickVolumeMounts(volumes),
    name: app.name,
    registryLogins: app.registryLogins,
    volumes,
  })
}

type AppRecordInput = Parameters<typeof createAppRecordEffect>[0]

/**
 * Records an App with the configuration given and has its Relay make it,
 * whatever it was made from: a Brick, or another App it is a copy of. The
 * volumes named are made first, so the App is never kept without what its
 * configuration mounts.
 */
export async function provisionConfiguredApp(
  caller: PersonCaller,
  relay: PersistedRelay,
  app: {
    alias?: string | undefined
    brick?: AppBrickRecord | undefined
    gatewayGrant?: GatewayGrant | undefined
    peers?: string[] | undefined
    databaseIds: ReadonlyArray<string>
    deploys: NonNullable<AppRecordInput["deploys"]>
    installedLinks?: AppRecordInput["installedLinks"]
    environment: string | undefined
    /** The Kiln file it follows, when it follows one. */
    kilnFile?: AppKilnFile | undefined
    id: string
    mounts: NonNullable<AppRecordInput["mounts"]>
    name: string
    registryLogins?: AppRecordInput["registryLogins"]
    volumes: ReadonlyArray<Pick<BrickVolume, "id" | "name">>
  }
) {
  const { id, volumes } = app
  const subject = relaySubject(caller)
  await makeKilnVolumes(subject, relay, volumes)
  const cancel = () =>
    databaseRpc(
      relay,
      "app.provision.cancel",
      { appId: id },
      30_000,
      subject
    ).then((result) => cancelledSchema.parse(result).cancelled)
  // Its Relay is told too that it names no volume any more: one made for
  // it stays, empty, and nothing should keep it from being deleted.
  const unregister = () =>
    runAppEffect(
      "apps.record.delete",
      deleteAppRecordEffect(relay.id, id).pipe(
        Effect.andThen(
          volumes.length > 0
            ? sendSavedAppVolumeReferencesEffect(relay.id, id, subject)
            : Effect.void
        )
      )
    )
  await runAppEffect("app.alias", initializeAlias(id, app.name, app.alias))
  // Recorded first, so a job the Relay holds always has an app in Hearth to
  // show it and delete it from.
  await runAppEffect(
    "apps.record.create",
    createAppRecordEffect({
      appId: id,
      gatewayGrant: app.gatewayGrant,
      peers: app.peers,
      ...(app.brick ? { brick: app.brick } : {}),
      ...(app.kilnFile ? { kilnFile: app.kilnFile } : {}),
      createdBy: caller.user.id,
      deploys: app.deploys,
      installedLinks: app.installedLinks,
      environment: app.environment,
      mounts: app.mounts,
      name: app.name,
      registryLogins: app.registryLogins,
      relayId: relay.id,
      subject,
    })
  )
  // The Relay creates it in the background, and connects its databases
  // then, whether or not they're still provisioning; it opens on its
  // provisioning page at once.
  const placeholder = await Effect.runPromise(
    promiseEffect(() =>
      databaseRpc(
        relay,
        "app.provision.prepare",
        {
          databaseIds: [...app.databaseIds],
          id,
          idempotencyKey: randomUUID(),
          name: app.name,
        },
        30_000,
        subject
      )
    ).pipe(
      Effect.map((value) => relayAppSchema.parse(value)),
      Effect.tapError(() => abandonPreparedProvisioning(cancel, unregister))
    )
  )
  await claimPreparedProvisioning({
    cancel,
    claim: () =>
      databaseRpc(relay, "app.provision.claim", { appId: id }, 30_000, subject),
    unconfirmed: "If it stays waiting, delete it and create it again.",
    unregister,
  })
  publishAppChange(relay.id, true)
  return { id: placeholder.id, observedState: placeholder.observedState }
}

// As long as creating an App waits for its address to be routed, so its
// first deployment carries the route. Cloudflare is asked along the way;
// when it is slow, the route follows the App instead.
const ADDRESS_WAIT_MS = 8_000

/**
 * Gives a new App its address under a vanity domain, as game servers get
 * one, once it is made. One whose Brick says where its website answers is
 * routed there too, and that is waited for a little, since a Relay behind
 * someone else's proxy only takes a route with a deployment. Creating the
 * App never fails for its address: without one it opens all the same.
 */
export async function addressNewApp(
  caller: PersonCaller,
  app: { id: string; relayId: string; web?: AppBrickWeb | undefined }
) {
  const { web } = app
  // An address alone changes nothing a deployment carries, so it follows
  // the App, in the background.
  if (web === undefined) {
    void import("@/server/web-hostname-access.server").then(
      ({ generateAppHostnameBestEffort }) =>
        generateAppHostnameBestEffort({
          relayId: app.relayId,
          resourceId: app.id,
          resourceType: "app",
        })
    )
    return
  }
  const addressed = import("@/server/web-routes.server").then(
    ({ serveNewAppBestEffort }) =>
      serveNewAppBestEffort(caller, {
        appId: app.id,
        relayId: app.relayId,
        web,
      })
  )
  await Promise.race([
    addressed,
    new Promise((resolve) => setTimeout(resolve, ADDRESS_WAIT_MS)),
  ])
}
