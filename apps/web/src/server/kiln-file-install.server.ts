import { applyInstallTags, installTags } from "@/server/tags.server"
import {
  grantReferences,
  requireSource,
  valueCatalog,
} from "@/server/value-catalog.server"
import {
  connectionField,
  connectionLinks,
  requestedFields,
  type RequestedField,
  type InstalledLink,
} from "@/lib/shared-values"
import {
  instanceCreatePermissions,
  appEnvironmentWith,
  appEnvironmentVariables,
  appVariableReference,
  defaultAppConfig,
  type AppGitHubBuild,
  type DatabaseEngine,
  type KilnDatabase,
  type KilnFile,
} from "@workspace/contracts"
import { Effect, Schedule } from "effect"
import { getGitHubBranchHeadEffect } from "@/effect/github-api"
import { reserveInstanceIdEffect } from "@/effect/instance-ids"
import { appNameExistsEffect } from "@/effect/managed-apps"
import { loadManagedDatabaseRecordEffect } from "@/effect/managed-databases"
import {
  InvalidRequestError,
  KilnFileError,
  StateConflictError,
} from "@/effect/errors"
import { promiseEffect, recoverPromise } from "@/effect/promise"
import { requireUsableLoginsEffect } from "@/effect/registry-logins"
import { runAppEffect, traceAppPromise } from "@/effect/runtime"
import { requireRelayPermission } from "@/lib/access-control"
import type { AuthenticatedUser } from "@/lib/auth-session"
import {
  kilnConfiguration,
  kilnConfigurationProblem,
  kilnFileProblemShown,
  readKilnMountedFilesEffect,
  readRepositoryKilnFileEffect,
  type KilnConfiguration,
  type RepositoryKilnFile,
} from "@/lib/kiln-file.server"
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
import {
  addressNewApp,
  provisionConfiguredApp,
} from "@/server/app-create.server"
import { createDatabase } from "@/server/database-create.server"
import {
  connectionRepository,
  connectionToken,
  onlyUsableConnection,
} from "@/server/github-sync.server"
import { createManualInstanceGroup } from "@/server/instance-group-change.server"
import {
  kilnConnectedEnvironmentEffect,
  kilnConnectedNames,
  databaseFields,
  kilnDatabaseBricksEffect,
  kilnDatabaseCreateInput,
  kilnDatabaseNameEffect,
  requireKilnDatabaseAccess,
  type KilnDatabaseBrick,
} from "@/server/kiln-file-databases.server"
import { saveKilnRoutesEffect } from "@/server/kiln-file-routes.server"
import { errorText, usable } from "@/server/kiln-file.server"
import { requiredRelay } from "@/server/managed-database-access"
import { listRelayDatabasesEffect } from "@/lib/provisioning.server"

// An App made from the Kiln file in a repository: what the file would set,
// shown to whoever is adding the App, and the App itself, initialized with
// those settings or following the file.

/** How an App takes the Kiln file in its repository. */
export type KilnFileMode = "follow" | "init"

/** A repository's Kiln file, as whoever is adding an App from it sees it. */
export interface KilnFilePreview {
  /** The commit it was read at: its branch's newest. */
  commit: { message: string; sha: string }
  path: string
  /** What is wrong with it, when it can't be used. */
  problem: string | null
  /** What it sets, when it can. */
  reads: {
    alias?: string
    tags: string[]
    build: AppGitHubBuild
    buildPath: string
    command: boolean
    /** The databases it makes or connects, each by its key. */
    databases: Array<{
      /** The variables its App gets for reaching it. */
      connect: Array<string>
      engine: DatabaseEngine
      brickTags: string[]
      tags: string[]
      key: string
    }>
    environment: Array<string>
    requiredVariables: string[]
    references: RequestedField[]
    healthcheck: boolean
    limits: boolean
    mounts: Array<{ path: string; what: string }>
    ports: Array<string>
    routes: Array<string>
  } | null
}

export function requiredVariables(file: KilnFile) {
  const supplied = new Set<string>()
  for (const fields of Object.values(file.connect))
    for (const [name, template] of Object.entries(fields))
      if (connectionField(name, template)) supplied.add(name)
  const requested = new Set<string>()
  for (const text of Object.values(file.environment)) {
    const name = appVariableReference(text)
    if (name && !supplied.has(name)) requested.add(name)
  }
  return [...requested]
}

function previewOf(
  file: KilnFile,
  bricks: Readonly<Record<string, KilnDatabaseBrick>>
): NonNullable<KilnFilePreview["reads"]> {
  return {
    ...(file.alias && { alias: file.alias }),
    tags: file.tags ?? [],
    build: file.build.type,
    buildPath: file.build.path,
    command: file.command !== undefined,
    databases: Object.keys(file.databases).map((key) => ({
      connect: Object.keys(file.connect[key] ?? {}),
      engine: bricks[key]!.engine,
      brickTags: bricks[key]!.tags,
      tags: file.databases[key]!.tags ?? [],
      key,
    })),
    environment: Object.keys(file.environment),
    references: requestedFields(Object.entries(file.environment)),
    requiredVariables: requiredVariables(file),
    healthcheck: file.healthcheck !== undefined,
    limits: Object.keys(file.limits).length > 0,
    mounts: file.mounts.map((mount) => ({
      path: mount.path,
      what:
        "volume" in mount
          ? mount.volume
          : "host" in mount
            ? mount.host
            : "file" in mount
              ? mount.file
              : "a file written in it",
    })),
    ports: file.ports.map((port) => `${port.hostPort}/${port.protocol}`),
    routes: file.routes.map((route) => {
      const beside = [
        ...(route.primary ? ["primary"] : []),
        ...(route.proxied ? ["through Cloudflare"] : []),
      ]
      return `${route.hostname}${route.path ?? ""}${
        beside.length > 0 ? ` (${beside.join(", ")})` : ""
      }`
    }),
  }
}

async function previewed(
  read: RepositoryKilnFile,
  commit: KilnFilePreview["commit"]
): Promise<KilnFilePreview> {
  const unusable = (problem: string) => ({
    commit,
    path: read.path,
    problem,
    reads: null,
  })
  if ("problem" in read) return unusable(kilnFileProblemShown(read))
  // A database it names that isn't one of Kiln's is its problem too.
  const bricks = await recoverPromise(
    () =>
      runAppEffect(
        "kilnFile.databases.bricks",
        kilnDatabaseBricksEffect(read.file, read.path)
      ),
    (cause) => (cause instanceof KilnFileError ? cause : null)
  )
  if (bricks === null || bricks instanceof KilnFileError) {
    return unusable(
      bricks?.message ?? `${read.path}: Its databases couldn't be read`
    )
  }
  return {
    commit,
    path: read.path,
    problem: null,
    reads: previewOf(read.file, bricks),
  }
}

/**
 * The Kiln file at the top of a repository's branch, for whoever may use
 * the source it is read through: null when the repository has none.
 */
export async function previewKilnFile(
  user: AuthenticatedUser,
  data: { branch: string; connectionId: string; repository: string }
): Promise<KilnFilePreview | null> {
  const token = await connectionToken(user, data.connectionId)
  return runAppEffect(
    "kilnFile.preview",
    Effect.gen(function* () {
      const head = yield* getGitHubBranchHeadEffect(
        token,
        data.repository,
        data.branch
      )
      const read = yield* readRepositoryKilnFileEffect(
        token,
        data.repository,
        head.sha
      )
      return read === null
        ? null
        : yield* promiseEffect(() =>
            previewed(read, { message: head.message, sha: head.sha })
          )
    })
  )
}

export interface CreateKilnAppInput {
  tagIds?: string[] | undefined
  references?: ReadonlyArray<RequestedField & { sourceId: string }> | undefined
  alias?: string | undefined
  /** Deploys every push to its branch unless false. */
  autoDeploy?: boolean
  /** The repository's default branch when left out. */
  branch?: string
  /** The person's one usable GitHub connection when left out. */
  connectionId?: string
  /**
   * The databases the file names that it connects to one already on its
   * Relay, each by its key; it makes the rest.
   */
  variables?: ReadonlyArray<{ name: string; sourceId: string }>
  databases?: Readonly<Record<string, string>>
  /** Ask for the first deployment unless false. Pushes are set separately. */
  deploy?: boolean
  /**
   * Whether the App and the databases made for it are put in a group,
   * named as it is. They are unless false.
   */
  group?: boolean
  // The same for every try of one create, so a retry gets the same ID.
  idempotencyKey: string
  mode: KilnFileMode
  name: string
  /** The saved registry logins it pulls its images with, by ID. */
  registryLogins?: ReadonlyArray<string> | undefined
  relayId: string
  repository: string
}

/** A database a Kiln file names, as making its App makes or connects it. */
interface PreparedKilnDatabase {
  brick: KilnDatabaseBrick
  database: KilnDatabase
  /** Whether it is one already on the Relay, rather than one to make. */
  existing: boolean
  id: string
  key: string
}

interface PreparedKilnApp {
  references: NonNullable<CreateKilnAppInput["references"]>
  alias?: string | undefined
  variables: NonNullable<CreateKilnAppInput["variables"]>
  /** What its App gets for reaching each database, by its key. */
  connect: KilnFile["connect"]
  databases: ReadonlyArray<PreparedKilnDatabase>
  /** Where its file is, and the commit read, when it follows the file. */
  follows: { commit: string; path: string } | null
  id: string
  made: KilnConfiguration
  name: string
  /** Where its file is in its repository. */
  path: string
  registryLogins: ReadonlyArray<string>
  relayId: string
  /** The routes its file says, saved as it is made. */
  routes: KilnFile["routes"]
}

/**
 * What an App's settings take of whoever sets them, beyond configuring it,
 * as setting each by hand does: its limits, its routes, and a path on the
 * node.
 */
export async function requireKilnSettings(
  user: AuthenticatedUser,
  at: { appId?: string; relayId: string },
  set: { hostPath: boolean; limits: boolean; routes: boolean }
) {
  if (set.routes) {
    await requireRelayPermission({
      ...at,
      permission: "instance.network.write",
      user,
    })
  }
  if (set.limits) {
    await requireRelayPermission({
      ...at,
      permission: "instance.limits.write",
      user,
    })
  }
  if (set.hostPath) {
    await requireRelayPermission({
      ...at,
      permission: "relay.files.write",
      user,
    })
  }
}

// Holds the App it creates and the volumes it names, by the IDs they were
// given, and its Relay shared, so the Relay isn't removed meanwhile. The
// file was read before, as the person adding the App, so what it holds is
// settled when its turn comes.
const createKilnApp = operation<PreparedKilnApp>()({
  name: "app.kilnFile.create",
  doing: "Creating this App",
  authorize: (args) =>
    asking(args).pipe(
      Effect.tap(({ person }) =>
        promiseEffect(async () => {
          const { input } = args
          for (const permission of instanceCreatePermissions.app) {
            await requireRelayPermission({
              permission,
              relayId: input.relayId,
              user: person,
            })
          }
          await requireKilnSettings(
            person,
            { relayId: input.relayId },
            {
              hostPath: input.made.config.mounts.some(
                (mount) => mount.source.type === "host"
              ),
              limits: Object.keys(input.made.config.serviceLimits).length > 0,
              routes: input.routes.length > 0,
            }
          )
          await requireKilnDatabaseAccess(person, input.relayId, {
            make: input.databases.some(({ existing }) => !existing),
            use: input.databases.flatMap(({ existing, id }) =>
              existing ? [id] : []
            ),
          })
        })
      )
    ),
  locks: ({ input }) => [
    exclusive(resourceKey("app", input.relayId, input.id)),
    ...input.variables.map(({ sourceId }) => shared("variable:" + sourceId)),
    shared(relayKey(input.relayId)),
    ...input.made.volumes.map(({ id }) =>
      exclusive(resourceKey("volume", input.relayId, id))
    ),
    // A database it makes is held whole. One already there holds its
    // connections, and its login shared, so a rotation waits for the copy
    // going into the App's environment.
    ...input.databases.flatMap(({ existing, id }) => {
      const database = resourceKey("database", input.relayId, id)
      return existing
        ? [
            exclusive(partKey(database, "connections")),
            shared(partKey(database, "credentials")),
          ]
        : [exclusive(database)]
    }),
  ],
  run: ({ actor, context: { person }, input }) =>
    promiseEffect(async () => {
      const caller = { credentialId: actor.credentialId, user: person }
      const relay = await requiredRelay(input.relayId)
      if (
        await runAppEffect(
          "apps.name.preflight",
          appNameExistsEffect(relay.id, input.name)
        )
      ) {
        throw new StateConflictError({
          message: `An app named "${input.name}" already exists on ${relay.name}`,
        })
      }
      await runAppEffect(
        "registryLogins.usable",
        requireUsableLoginsEffect(relay.id, input.registryLogins)
      )
      const grants: InstalledLink[] = []
      if (input.variables.length || input.references.length) {
        await runAppEffect(
          "kilnFile.install.variables",
          Effect.gen(function* () {
            const catalog = yield* valueCatalog(person)
            const environment = appEnvironmentVariables(
              input.made.config.environment
            )
            grants.push(
              ...(yield* grantReferences(
                catalog,
                input.relayId,
                input.references
              ))
            )
            const taken = new Set(
              input.made.held.environment.filter(
                (name) => appVariableReference(environment.get(name)) !== name
              )
            )
            for (const { name, sourceId } of input.variables) {
              if (taken.has(name))
                return yield* new StateConflictError({
                  message:
                    name +
                    " is already set by the Kiln file or another variable.",
                })
              taken.add(name)
              yield* requireSource(
                catalog,
                { id: sourceId, field: "value" },
                input.relayId
              )
            }
          })
        )
      }
      // Its databases come first: one that can't be made or connected
      // leaves no App, and its first deployment already has the variables
      // it reaches them by.
      const bound = await kilnDatabasesFor(caller, relay.id, input)
      const connected = await runAppEffect(
        "kilnFile.databases.connected",
        kilnConnectedEnvironmentEffect(
          relay.id,
          { connect: input.connect },
          bound,
          input.path
        )
      )
      const { mounts, ...deploys } = input.made.config
      const environment = appEnvironmentWith(
        input.made.config.environment,
        Object.keys(connected),
        connected
      )
      const made = await provisionConfiguredApp(caller, relay, {
        alias: input.alias,
        installedLinks: [
          ...connectionLinks(input.connect, bound),
          ...grants,
          ...input.variables.map((v) => ({ ...v, field: "value" as const })),
        ],
        databaseIds: Object.values(bound),
        deploys,
        environment,
        id: input.id,
        // Initialized, it follows nothing: every setting is its owner's
        // from the start.
        ...(input.follows && {
          kilnFile: {
            ...input.made.held,
            ...input.follows,
            databaseFields: databaseFields(input.connect, bound),
            databases: bound,
            disconnect: {},
            // Until a deployment has set one: a route that couldn't be
            // saved now would leave it held with nothing chosen.
            primary: false,
          },
        }),
        mounts,
        name: input.name,
        registryLogins: input.registryLogins,
        volumes: input.made.volumes,
      })
      // Its routes, while the App is held whole and before it has a
      // source, so its first deployment finds them there. An App is made
      // either way, and says what it couldn't be given.
      const routeFailure: unknown =
        input.routes.length > 0
          ? await recoverPromise(
              () =>
                runAppEffect(
                  "kilnFile.install.routes",
                  saveKilnRoutesEffect(
                    caller,
                    { id: made.id, relayId: relay.id },
                    { follows: input.follows !== null, routes: input.routes }
                  ).pipe(
                    // Its Relay makes it in the background, and takes no
                    // route for an App it hasn't made yet: asked again
                    // until it has, for as long as making one may take.
                    Effect.retry({
                      schedule: Schedule.spaced("2 seconds"),
                      times: 45,
                      while: (cause) =>
                        /app not found/iu.test(errorText(cause)),
                    }),
                    Effect.as(null)
                  )
                ),
              (cause) => cause
            )
          : null
      return {
        id: made.id,
        observedState: made.observedState,
        relayId: relay.id,
        routeFailure,
      }
    }),
  audit: ({ input }) => ({
    id: input.id,
    kind: "app",
    relayId: input.relayId,
  }),
})

// Makes the databases a new App's file names that aren't there yet, and
// checks each one already there is what the file says, all before the App
// is made. Answers with the database each key is bound to.
async function kilnDatabasesFor(
  caller: PersonCaller,
  relayId: string,
  input: PreparedKilnApp
): Promise<Record<string, string>> {
  const chosen = input.databases.filter(({ existing }) => existing)
  // A followed file's inputs are what its databases are kept to, so one
  // chosen for it must have been made with them.
  const listed =
    input.follows === null || chosen.length === 0
      ? new Map<string, Readonly<Record<string, unknown>>>()
      : new Map(
          (
            await runAppEffect(
              "kilnFile.databases.list",
              promiseEffect(() => requiredRelay(relayId)).pipe(
                Effect.flatMap(listRelayDatabasesEffect)
              )
            )
          ).map(({ id, variables }) => [id, variables ?? {}] as const)
        )
  for (const { brick, database, id, key } of chosen) {
    const record = await runAppEffect(
      "managedDatabases.load",
      loadManagedDatabaseRecordEffect(relayId, id)
    )
    if (record?.engine !== brick.engine) {
      throw new InvalidRequestError({
        message: `${input.path} makes ${key} a ${brick.engine} database, and the one chosen for it isn't one`,
      })
    }
    const now = listed.get(id)
    const differs =
      now &&
      Object.entries(database.inputs).find(
        ([name, value]) =>
          now[name] !== undefined && String(now[name]) !== String(value)
      )
    if (differs) {
      throw new InvalidRequestError({
        message: `${input.path} makes ${key} with ${differs[0]} ${String(differs[1])}, and the one chosen has ${String(now[differs[0]])}. Choose another, or make a new one.`,
      })
    }
  }
  const made = input.databases.filter(({ existing }) => !existing)
  for (const { brick, database, id, key } of made) {
    // Made already, by this request before it stopped.
    const there = await runAppEffect(
      "managedDatabases.load",
      loadManagedDatabaseRecordEffect(relayId, id)
    )
    if (there !== null) {
      if (there.engine !== brick.engine) {
        throw new InvalidRequestError({
          message: `${input.path} makes ${key} a ${brick.engine} database, and the one made for it before isn't one. Add the App again.`,
        })
      }
      continue
    }
    const name = await runAppEffect(
      "kilnFile.databases.name",
      kilnDatabaseNameEffect(relayId, input.name, key, made.length === 1)
    )
    await runOperationPromise(
      createDatabase,
      kilnDatabaseCreateInput(database, {
        alias: database.alias ?? key,
        brick: brick.source,
        id,
        name,
        relayId,
      }),
      caller
    )
  }
  return Object.fromEntries(input.databases.map(({ id, key }) => [key, id]))
}

/**
 * Creates an App from the Kiln file in a repository, as whoever adds it,
 * with the settings the file says, then gives it its source and can ask for
 * its first deployment as choosing a repository for any App does
 * (`saveGitHubSource`). Initialized, the file is read now and never again:
 * every setting is its owner's to change in Hearth. Followed, every commit
 * the App deploys is read, and what the file sets is the file's.
 *
 * The App is made whether or not its routes or its source could be saved,
 * or it could be put in a group: each says why it wasn't (`routeFailure`,
 * `sourceFailure`, `groupFailure`). What was made or connected with it is
 * answered by ID: its databases, volumes, group and routes.
 */
export function createAppFromKilnFile(
  caller: PersonCaller,
  data: CreateKilnAppInput
) {
  return traceAppPromise("kilnFile.create", () => createApp(caller, data), {
    "kiln.relay.id": data.relayId,
  })
}

async function createApp(caller: PersonCaller, data: CreateKilnAppInput) {
  const { user } = caller
  // Settled before anything is read or made, as any App's source is.
  const connectionId = data.connectionId ?? (await onlyUsableConnection(user))
  // One the source can't deploy is refused here, before anything is made.
  const { repository: found, token } = await connectionRepository(
    user,
    connectionId,
    data.repository
  )
  const { branch, commit, file, files, path, repository } = await runAppEffect(
    "kilnFile.install.read",
    Effect.gen(function* () {
      const named = data.branch ?? found.default_branch
      const head = yield* getGitHubBranchHeadEffect(
        token,
        found.full_name,
        named
      )
      const read = yield* readRepositoryKilnFileEffect(
        token,
        found.full_name,
        head.sha
      )
      const usableFile = yield* usable(read, found.full_name)
      return {
        branch: named,
        commit: head.sha,
        file: usableFile,
        files: yield* readKilnMountedFilesEffect(
          token,
          found.full_name,
          head.sha,
          usableFile
        ),
        path: read?.path ?? "",
        repository: found,
      }
    })
  )
  const requestKey = `app.kilnFile.create:${user.id}:${data.idempotencyKey}`
  const id = await runAppEffect(
    "apps.create.reserveId",
    reserveInstanceIdEffect("app", requestKey, null, caller.credentialId)
  )
  // Its databases, each one already on its Relay or one reserved for it,
  // so a retry makes the same.
  const bricks = await runAppEffect(
    "kilnFile.databases.bricks",
    kilnDatabaseBricksEffect(file, path)
  )
  const chosen = data.databases ?? {}
  const unknown = Object.keys(chosen).find(
    (key) => !Object.hasOwn(file.databases, key)
  )
  if (unknown !== undefined) {
    throw new InvalidRequestError({
      message: `${path} names no database ${unknown}`,
    })
  }
  const databases: Array<PreparedKilnDatabase> = []
  for (const [key, database] of Object.entries(file.databases)) {
    const existing = chosen[key]
    databases.push({
      brick: bricks[key]!,
      database,
      existing: existing !== undefined,
      id:
        existing ??
        (await runAppEffect(
          "apps.create.reserveId",
          reserveInstanceIdEffect(
            "database",
            `${requestKey}:database:${key}`,
            null,
            caller.credentialId
          )
        )),
      key,
    })
  }
  const references = requestedFields(Object.entries(file.environment)).map(
    (request) => {
      const match = data.references?.find(
        (r) =>
          r.name === request.name &&
          r.alias === request.alias &&
          r.field === request.field
      )
      if (!match)
        throw new KilnFileError({
          message:
            path +
            ": Choose a source for " +
            request.alias +
            "." +
            request.field +
            " before installing.",
        })
      return match
    }
  )
  const selected = new Set(data.variables?.map((v) => v.name))
  for (const name of requiredVariables(file))
    if (!selected.has(name))
      throw new KilnFileError({
        message:
          path + ": Choose a source for " + name + " in Environment variables.",
      })
  const made = kilnConfiguration({
    app: { id, name: data.name },
    config: { ...defaultAppConfig, sourceType: "github" },
    // Filled as its databases are, once they're made.
    connected: kilnConnectedNames(file),
    file,
    files,
    held: null,
  })
  const unsavable = kilnConfigurationProblem(made)
  if (unsavable !== null) {
    throw new KilnFileError({ message: `${path}: ${unsavable}` })
  }
  const newDatabases = databases.filter(({ existing }) => !existing)
  const tagged = [
    { id, tags: installTags(user, file.tags), tagIds: data.tagIds },
    ...newDatabases.map(({ id, database, brick }) => ({
      id,
      tags: installTags(user, database.tags, brick.tags),
    })),
  ]
  const created = await runOperationPromise(
    createKilnApp,
    {
      references,
      alias: data.alias ?? file.alias,
      variables: data.variables ?? [],
      connect: file.connect,
      databases,
      follows: data.mode === "follow" ? { commit, path } : null,
      id,
      made,
      name: data.name,
      path,
      registryLogins: data.registryLogins ?? [],
      relayId: data.relayId,
      routes: file.routes,
    },
    caller
  )
  const notice = await applyInstallTags(caller, tagged)
  // It and the databases made for it, kept together. A group that couldn't
  // be made is said; everything in it is made either way.
  const group: { failure: unknown; id: string | null } =
    data.group !== false && newDatabases.length > 0
      ? await recoverPromise(
          () =>
            runOperationPromise(
              createManualInstanceGroup,
              {
                idempotencyKey: data.idempotencyKey,
                members: [created.id, ...newDatabases.map(({ id }) => id)],
                name: data.name,
              },
              caller
            ).then(({ id }) => ({ failure: null, id })),
          (cause) => ({ failure: cause, id: null })
        )
      : { failure: null, id: null }
  // An address of Kiln's when the file says no route of its own.
  if (file.routes.length === 0) await addressNewApp(caller, created)
  // Its repository, and optionally its first deployment. The
  // App is made either way: a source that couldn't be saved is said, and
  // is set on the App's page.
  const { saveGitHubSource } = await import("@/server/app-deployments.server")
  const sourceFailure: unknown = await recoverPromise(
    () =>
      runOperationPromise(
        saveGitHubSource,
        {
          appId: created.id,
          autoDeploy: data.autoDeploy ?? true,
          baselineCommit: data.deploy === false ? commit : undefined,
          branch,
          build: file.build.type,
          connectionId,
          deploy: data.deploy ?? true,
          path: file.build.path,
          relayId: created.relayId,
          repository: repository.full_name,
        },
        caller
      ).then(() => null),
    (cause) => cause
  )
  return {
    ...created,
    // What was made or connected with it, each by the ID that finds it
    // again: every database its file names, in the file's order, the
    // volumes it mounts, its group, and the routes saved for it.
    databases: databases.map(({ existing, id, key }) => ({
      id,
      key,
      made: !existing,
    })),
    ...notice,
    groupFailure: group.failure,
    groupId: group.id,
    routes:
      created.routeFailure === null
        ? file.routes.map((route) => ({
            hostname: route.hostname,
            path: route.path ?? null,
          }))
        : [],
    sourceFailure,
    volumes: made.volumes.map(({ id, name }) => ({ id, name })),
  }
}
