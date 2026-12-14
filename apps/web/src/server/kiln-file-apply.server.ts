import { appValueLinks, recipeReleases } from "@/effect/value-links"
import {
  appEnvironmentVariables,
  appVariableReference,
  referenceField,
} from "@workspace/contracts"
import { requestedFields, connectionLinks } from "@/lib/shared-values"
import {
  databaseVersionChangeProblem,
  type KilnFile,
} from "@workspace/contracts"
import { Effect } from "effect"
import {
  loadAppGitHubSourceEffect,
  saveAppGitHubSourceEffect,
} from "@/effect/app-deployments"
import {
  changeAppEffect,
  loadAppConfigEffect,
  loadAppOwnerIdEffect,
  type AppKilnFile,
} from "@/effect/managed-apps"
import { KilnFileError } from "@/effect/errors"
import { reserveInstanceIdEffect } from "@/effect/instance-ids"
import { loadManagedDatabaseRecordEffect } from "@/effect/managed-databases"
import { promiseEffect } from "@/effect/promise"
import { runAppEffect, traceAppPromise } from "@/effect/runtime"
import { requireRelayPermission } from "@/lib/access-control"
import type { AuthenticatedUser } from "@/lib/auth-session"
import { developmentBypassUserId } from "@/lib/development-bypass"
import { dnsKey } from "@/lib/dns-operations"
import { listRelayDatabasesEffect } from "@/lib/provisioning.server"
import {
  kilnConfiguration,
  kilnConfigurationProblem,
  kilnFileFailure,
  readKilnFileAtEffect,
  readKilnMountedFilesEffect,
} from "@/lib/kiln-file.server"
import { currentActingUser } from "@/operations/acting-user"
import { exclusive } from "@/operations/lanes"
import { runOperationPromise } from "@/operations/operation"
import { authorizedAppFor, publishAppChange } from "@/server/app-access"
import { makeKilnVolumes } from "@/server/app-brick-volumes.server"
import {
  requireKilnSettings,
  requiredVariables,
} from "@/server/kiln-file-install.server"
import {
  disconnectKilnFileDatabasesEffect,
  prepareKilnFileDatabasesEffect,
  type KilnDatabaseToMake,
  type KilnDatabaseToMove,
} from "@/server/kiln-file-database-changes.server"
import { requiredRelay } from "@/server/managed-database-access"
import {
  kilnBoundDatabaseEffect,
  kilnConnectedEnvironmentEffect,
  kilnConnectedNames,
  databaseFields,
  kilnDatabaseBricksEffect,
  requireKilnDatabaseAccess,
} from "@/server/kiln-file-databases.server"
import { saveKilnRoutesEffect } from "@/server/kiln-file-routes.server"
import { usable } from "@/server/kiln-file.server"
import { resourceOperation } from "@/server/resource-operation.server"

// A followed Kiln file, applied: an App's settings made again from the file
// at the commit it is about to deploy. Whatever the file changes, it
// changes as the App's owner, who is held to what changing each by hand
// takes.

interface ApplyKilnFileInput {
  appId: string
  commit: string
  file: KilnFile
  /** What each file it mounts from its repository holds, by its path. */
  files: Record<string, string>
  relayId: string
}

// Holds the App's configuration, as any change to it does, and its DNS, for
// the routes it saves; and takes what changing them takes of whoever it
// acts as: the App's owner.
const applyKilnFile = resourceOperation({
  kind: "app",
  id: (input: ApplyKilnFileInput) => input.appId,
  name: "app.kilnFile.apply",
  lock: { part: "config" },
  alsoLocks: (input) => [
    exclusive(
      dnsKey({
        relayId: input.relayId,
        resourceId: input.appId,
        resourceType: "app",
      })
    ),
  ],
  doing: "Applying its Kiln file",
  permission: () => "app.manage",
  run: async (user, input, subject) => {
    const { app, relay } = await authorizedAppFor(user, input, "app.manage")
    const follows = app.kilnFile
    if (!follows)
      throw new KilnFileError({ message: "This App follows no Kiln file" })
    const source = await runAppEffect(
      "apps.github.source",
      loadAppGitHubSourceEffect(input.appId)
    )
    if (!source)
      throw new KilnFileError({
        message: "This App deploys from no repository",
      })
    const { path } = follows
    // The databases it names: each bound to the one made or chosen for it,
    // and those a commit adds or drops, made or disconnected once
    // everything else it says is checked.
    const databases = await runAppEffect(
      "kilnFile.databases.followed",
      followedDatabasesEffect(follows, input)
    )
    const grants = await runAppEffect(
      "kilnFile.grants",
      appValueLinks(app.appId)
    )
    // Check the grants that will still exist after replacing the recipe.
    // Direct database connections are checked separately below.
    const previous = appEnvironmentVariables(app.config.environment)
    let connected: Record<string, string> = kilnConnectedNames(input.file)
    const next = new Map(
      Object.entries({ ...input.file.environment, ...connected })
    )
    for (const link of grants) {
      if (
        link.app_variable &&
        next.has(link.name) &&
        appVariableReference(next.get(link.name)) !== link.name
      )
        throw new KilnFileError({
          message:
            path +
            ": " +
            link.name +
            " is an App variable. Use {{ var." +
            link.name +
            " }} or remove it in Variables first.",
        })
    }
    const retained = grants.filter(
      (link) =>
        !(
          follows.environment.includes(link.name) &&
          (link.installed ||
            recipeReleases(link, follows.environment, previous, next))
        )
    )
    for (const name of requiredVariables(input.file)) {
      if (!retained.some((link) => link.name === name))
        throw new KilnFileError({
          message:
            path +
            ": Choose a source for " +
            name +
            " in Environment before deploying.",
        })
    }
    for (const request of requestedFields(
      Object.entries(input.file.environment)
    )) {
      if (
        !retained.some(
          (link) =>
            link.reference_alias === request.alias &&
            referenceField(link.field) === request.field
        )
      )
        throw new KilnFileError({
          message:
            path +
            ": Choose a source for " +
            request.alias +
            "." +
            request.field +
            " in Environment before deploying.",
        })
    }
    const fields = databaseFields(input.file.connect, databases.bound)
    const existing = new Set([
      ...Object.values(follows.databases),
      ...Object.values(follows.disconnect),
    ])
    for (const [id, names] of Object.entries(fields)) {
      if (!existing.has(id)) continue
      for (const field of names) {
        if (
          follows.databaseFields?.[id]?.includes(field) ||
          grants.some((link) => link.source_id === id && link.field === field)
        )
          continue
        throw new KilnFileError({
          message:
            path +
            ": Grant " +
            referenceField(field) +
            " from database " +
            id +
            " in Environment before deploying.",
        })
      }
    }
    const configured = (held: AppKilnFile, config: typeof app.config) =>
      kilnConfiguration({
        app: { id: app.appId, name: app.name },
        config,
        connected,
        file: input.file,
        files: input.files,
        held,
      })
    let planned = configured(follows, app.config)
    // Before anything is made or saved: a configuration that couldn't be
    // read back is never saved, and the App stays as it was.
    const unsavable = kilnConfigurationProblem(planned)
    if (unsavable !== null)
      throw new KilnFileError({ message: `${path}: ${unsavable}` })
    // Its limits, and a path on the node, take what setting each by hand
    // does, which configuring an App doesn't give.
    const hostPaths = (config: typeof app.config) =>
      JSON.stringify(
        config.mounts.filter((mount) => mount.source.type === "host")
      )
    await runAppEffect(
      "kilnFile.owner.maySet",
      promiseEffect(() =>
        requireKilnSettings(
          user,
          { appId: app.appId, relayId: relay.id },
          {
            hostPath:
              hostPaths(planned.config) !== hostPaths(app.config) &&
              planned.config.mounts.some(
                (mount) => mount.source.type === "host"
              ),
            limits:
              JSON.stringify(planned.config.serviceLimits) !==
              JSON.stringify(app.config.serviceLimits),
            routes: input.file.routes.length > 0,
          }
        )
      ).pipe(
        Effect.mapError(
          () =>
            new KilnFileError({
              message: `${path} sets limits, routes or mounts a path on the node, which this App's owner may not do. Give them that, or take it out of the file.`,
            })
        )
      )
    )
    const at = {
      appId: app.appId,
      appName: app.name,
      path,
      relayId: relay.id,
    }
    // Before its configuration names them, and before anything else is
    // saved: one that can't be made or connected leaves the App as it was.
    // The login of each is copied into it again, which takes what reading
    // it does.
    const made = new Set(databases.make.map(({ id }) => id))
    connected = await runAppEffect(
      "kilnFile.databases.change",
      promiseEffect(() =>
        requireKilnDatabaseAccess(user, relay.id, {
          make: false,
          disconnect: Object.values(databases.disconnect).filter(
            (id) => !Object.values(databases.bound).includes(id)
          ),
          read: Object.values(databases.bound).filter((id) => !made.has(id)),
        })
      ).pipe(
        Effect.mapError(
          () =>
            new KilnFileError({
              message: `${path} connects this App to databases whose logins its owner may not read, or disconnects one they may not. Give them that, or change the file.`,
            })
        ),
        Effect.andThen(
          prepareKilnFileDatabasesEffect(user, at, {
            connect: databases.connect,
            make: databases.make,
            move: databases.move,
          })
        ),
        Effect.andThen(
          kilnConnectedEnvironmentEffect(
            relay.id,
            input.file,
            databases.bound,
            path
          )
        )
      )
    )
    // What it changes, now with what reaching each database gives.
    planned = configured(follows, app.config)
    planned.changes.push(
      ...databases.make.map(({ key }) => `Makes and connects database ${key}`),
      ...databases.dropped.map(
        (key) => `Disconnects database ${key} once this deploys`
      ),
      ...databases.move.map(
        ({ key, version }) => `Moves database ${key} to version ${version}`
      )
    )
    // Before its configuration says it mounts them. A volume its Relay
    // won't make, as one being deleted just then, is said by the file.
    await runAppEffect(
      "kilnFile.volumes.make",
      promiseEffect(() =>
        makeKilnVolumes(subject, relay, planned.volumes)
      ).pipe(
        Effect.mapError((cause) =>
          kilnFileFailure(
            `${path}: its volumes couldn't be made on ${relay.name}`,
            cause,
            ". Deploy again, or take them out of the file."
          )
        )
      )
    )
    // Its routes come before its settings: they are what another App, or
    // someone's DNS, can refuse, and a refusal leaves the App as it was.
    // Each says itself that it is the file's, so a deployment that fails
    // after this leaves nothing to settle: the next saves them again.
    const routed = await runAppEffect(
      "kilnFile.routes.save",
      saveKilnRoutesEffect(
        { user },
        { id: app.appId, relayId: relay.id },
        { follows: true, routes: input.file.routes }
      )
    )
    // Decided again against the configuration saved by then.
    await runAppEffect(
      "apps.kilnFile.apply",
      changeAppEffect(
        relay.id,
        app.appId,
        ({ brick, config, kilnFile }) => {
          if (!kilnFile) {
            return Effect.fail(
              new KilnFileError({ message: "This App follows no Kiln file" })
            )
          }
          const next = configured(kilnFile, config)
          const problem = kilnConfigurationProblem(next)
          return problem === null
            ? Effect.succeed({
                brick,
                config: next.config,
                installedLinks: connectionLinks(
                  input.file.connect,
                  databases.bound
                ),
                kilnFile: {
                  ...next.held,
                  databaseFields: {
                    ...Object.fromEntries(
                      Object.values(databases.disconnect).map((id) => [
                        id,
                        follows.databaseFields?.[id] ?? [],
                      ])
                    ),
                    ...fields,
                  },
                  commit: input.commit,
                  databases: databases.bound,
                  disconnect: databases.disconnect,
                  path,
                  primary: input.file.routes.some((route) => route.primary),
                },
              })
            : Effect.fail(new KilnFileError({ message: `${path}: ${problem}` }))
        },
        subject
      )
    )
    // What it builds, and from where in its repository.
    if (
      source.build !== input.file.build.type ||
      source.path !== input.file.build.path
    ) {
      await runAppEffect(
        "apps.github.source.save",
        saveAppGitHubSourceEffect({
          ...source,
          build: input.file.build.type,
          path: input.file.build.path,
        })
      )
      planned.changes.push(`Builds ${input.file.build.path} now`)
    }
    publishAppChange(relay.id, false)
    return { changes: [...planned.changes, ...routed] }
  },
})

// The database each key of a followed file is bound to: the same as when
// it was made or chosen, or one this commit makes, by an ID reserved for
// the App, the key and the commit last applied, so a deployment run again
// finds the one it made. One bound but deleted since is made again. One
// the file no longer names, and no other key does, is disconnected and
// kept. One it says is of
// another engine is refused, and the App stays as it was. One it gives a
// newer version moves to it, as its own Brick's revision does; any other
// change to its inputs, which it was made with, is refused.
const followedDatabasesEffect = Effect.fn("KilnFile.databases.followed")(
  function* (follows: AppKilnFile, input: ApplyKilnFileInput) {
    const { path } = follows
    const { file, relayId } = input
    const bricks = yield* kilnDatabaseBricksEffect(file, path)
    const bound: Record<string, string> = {}
    const connect: Array<string> = []
    const make: Array<KilnDatabaseToMake> = []
    const versions = new Map<string, unknown>()
    const move: Array<KilnDatabaseToMove> = []
    // Each database there as its Relay has it now: its answers, such as
    // its version, and what else is connected to it.
    const relay = yield* promiseEffect(() => requiredRelay(relayId))
    const listed = new Map(
      Object.keys(follows.databases).length === 0 &&
        Object.keys(follows.disconnect).length === 0
        ? []
        : (yield* listRelayDatabasesEffect(relay)).map(
            (database) => [database.id, database] as const
          )
    )
    for (const [key, { engine, source }] of Object.entries(bricks)) {
      const database = file.databases[key]!
      // One dropped by a commit that never deployed is bound again.
      const databaseId = follows.databases[key] ?? follows.disconnect[key]
      const kept =
        databaseId === undefined
          ? null
          : yield* kilnBoundDatabaseEffect(relayId, databaseId, {
              engine,
              key,
              path,
            })
      if (databaseId !== undefined && kept !== null) {
        bound[key] = databaseId
        const there = listed.get(databaseId)
        // Connected again, as a deployment that stopped before it was
        // left it.
        if (
          there !== undefined &&
          !connect.includes(databaseId) &&
          !there.members.some(
            (member) =>
              member.kind === "app" && member.id === input.appId && member.saved
          )
        ) {
          connect.push(databaseId)
        }
        // Two keys naming one database name one version of it.
        const version = database.inputs.version
        const other =
          version === undefined ? undefined : versions.get(databaseId)
        if (other !== undefined && String(other) !== String(version)) {
          return yield* new KilnFileError({
            message: `${path}: databases.${key} is the database another key names, at another version. Give them the same one.`,
          })
        }
        if (version !== undefined) versions.set(databaseId, version)
        const now = there?.variables ?? {}
        for (const [name, value] of Object.entries(database.inputs)) {
          const was = now[name]
          if (was === undefined || String(was) === String(value)) continue
          if (name !== "version") {
            return yield* new KilnFileError({
              message: `${path}: databases.${key}.inputs.${name} is what the database was made with, and can't change. Put it back, or give a new one another key.`,
            })
          }
          const problem = databaseVersionChangeProblem(
            engine,
            String(was),
            String(value)
          )
          if (problem !== null) {
            return yield* new KilnFileError({
              message: `${path}: databases.${key}: ${problem}`,
            })
          }
          // Its own Brick's revision now, which offers that version, once
          // for a database two keys name.
          if (move.some((other) => other.id === databaseId)) continue
          move.push({
            brick: kept.brickId,
            id: databaseId,
            key,
            version: String(value),
          })
        }
        continue
      }
      // The same one for every commit until one is applied, so a
      // deployment that stopped after making it is followed by one that
      // uses it; one deleted since is made anew.
      const id = yield* reserveInstanceIdEffect(
        "database",
        `app.kilnFile.database:${input.appId}:${follows.commit}:${key}:${databaseId ?? ""}`
      )
      // One made so, by a deployment that stopped, is what the file says.
      yield* kilnBoundDatabaseEffect(relayId, id, { engine, key, path })
      make.push({ brick: source, database, id, key })
      connect.push(id)
      bound[key] = id
    }
    // Those it no longer names, and those dropped before still connected,
    // are disconnected once a deployment without them has succeeded, each
    // kept by its key until then; one another key still names stays
    // connected. One deleted since is let go.
    const still = new Set(Object.values(bound))
    const disconnect: Record<string, string> = {}
    const dropped: Array<string> = []
    for (const [key, id] of Object.entries({
      ...follows.disconnect,
      ...follows.databases,
    })) {
      if (Object.hasOwn(file.databases, key)) continue
      if ((yield* loadManagedDatabaseRecordEffect(relayId, id)) === null) {
        continue
      }
      disconnect[key] = id
      if (Object.hasOwn(follows.databases, key) && !still.has(id)) {
        dropped.push(key)
      }
    }
    return {
      bound,
      connect,
      disconnect,
      dropped,
      make,
      move,
    }
  }
)

/**
 * Disconnects a followed App from the databases its file dropped, as its
 * owner, once a deployment without them has succeeded: until then, what it
 * still runs may use them. One that can't be is tried again after the next.
 */
export function disconnectDroppedKilnDatabases(
  relayId: string,
  appId: string,
  /** The commit the deployment that succeeded deployed. */
  commit: string
) {
  return traceAppPromise(
    "kilnFile.databases.dropped",
    async () => {
      const app = await runAppEffect(
        "apps.load",
        loadAppConfigEffect(relayId, appId)
      )
      const follows = app?.kilnFile
      // Those its file dropped by the commit that deployed: a newer one's
      // are its own deployment's to disconnect.
      if (!app || !follows || follows.commit !== commit) return
      const bound = new Set(Object.values(follows.databases))
      const dropped: Array<string> = []
      for (const id of new Set(Object.values(follows.disconnect))) {
        // Another key still names it: it stays connected.
        if (bound.has(id)) continue
        // One deleted since is let go by the next commit applied.
        const there = await runAppEffect(
          "managedDatabases.load",
          loadManagedDatabaseRecordEffect(relayId, id)
        )
        if (there !== null) dropped.push(id)
      }
      // Settled even with nothing to disconnect, as a key dropped beside
      // another naming its database.
      if (Object.keys(follows.disconnect).length === 0) return
      const user = await owner(relayId, appId, follows.path)
      await runAppEffect(
        "kilnFile.databases.disconnect",
        disconnectKilnFileDatabasesEffect(
          user,
          { appId, appName: app.name, path: follows.path, relayId },
          dropped
        )
      )
    },
    { "kiln.relay.id": relayId, "kiln.resource.id": appId }
  )
}

// The person a followed Kiln file acts as: the App's owner, as their account
// stands now.
export async function owner(relayId: string, appId: string, path: string) {
  const ownerId = await runAppEffect(
    "apps.owner",
    loadAppOwnerIdEffect(relayId, appId)
  )
  if (ownerId === null) {
    throw new KilnFileError({
      message: `This App has no owner for ${path} to act as. Give it one, or stop following the file.`,
    })
  }
  const base = {
    email: "",
    emailVerified: false,
    id: ownerId,
    name: "",
    twoFactorEnabled: false,
  }
  if (ownerId === developmentBypassUserId) {
    return {
      ...base,
      emailVerifiedAt: new Date(0).toISOString(),
      isDevelopmentBypass: true,
      legacyVerificationRecordedAt: null,
      manuallyVerifiedAt: null,
      role: "admin",
      status: "enabled",
    } satisfies AuthenticatedUser
  }
  return runAppEffect(
    "operations.actingUser",
    currentActingUser(ownerId, {
      ...base,
      isDevelopmentBypass: false,
      role: "user",
    }).pipe(
      Effect.mapError(
        () =>
          new KilnFileError({
            message: `This App's owner can no longer act, so ${path} wasn't applied. Give it another owner, or stop following the file.`,
          })
      )
    )
  )
}

/**
 * Makes a followed App's settings again from the Kiln file at the commit it
 * is about to deploy, as its owner, and answers with what the file
 * changed. A file that is gone, or can't be read or applied, fails, and the
 * App stays as it was.
 */
export function applyFollowedKilnFile(input: FollowedKilnFile) {
  return traceAppPromise("kilnFile.applyFollowed", () => applyFollowed(input), {
    "kiln.commit": input.commit,
    "kiln.relay.id": input.relayId,
    "kiln.resource.id": input.appId,
  })
}

interface FollowedKilnFile {
  appId: string
  commit: string
  relayId: string
  repository: string
  token: string
}

async function applyFollowed(
  input: FollowedKilnFile
): Promise<{ changes: Array<string> }> {
  const app = await runAppEffect(
    "apps.config.internal",
    loadAppConfigEffect(input.relayId, input.appId)
  )
  const follows = app?.kilnFile
  if (!app || !follows) return { changes: [] }
  const { path } = follows
  const user = await owner(input.relayId, input.appId, path)
  // Owning an App isn't configuring it: its configuration can reach its
  // Relay's node, so that takes a grant there, of the file as of a person.
  await runAppEffect(
    "kilnFile.owner.mayConfigure",
    promiseEffect(() =>
      requireRelayPermission({
        appId: input.appId,
        permission: "app.manage",
        relayId: input.relayId,
        user,
      })
    ).pipe(
      Effect.mapError(
        () =>
          new KilnFileError({
            message: `${path} acts as this App's owner, who may not configure Apps on its Relay. Give them that, or stop following the file.`,
          })
      )
    )
  )
  const { file, files } = await runAppEffect(
    "kilnFile.read",
    Effect.gen(function* () {
      const read = yield* readKilnFileAtEffect(
        input.token,
        input.repository,
        path,
        input.commit
      ).pipe(
        // With why: one that is gone, too large or out of reach each
        // says so.
        Effect.mapError((cause) =>
          kilnFileFailure(
            `${path} couldn't be read at this commit`,
            cause,
            ". Fix it there, or stop following the file."
          )
        )
      )
      const usableFile = yield* usable(read, input.repository)
      return {
        file: usableFile,
        files: yield* readKilnMountedFilesEffect(
          input.token,
          input.repository,
          input.commit,
          usableFile
        ),
      }
    })
  )
  // Under the `#config` and `#dns` the deployment holds for it: Kiln's own
  // work, for its owner.
  return runOperationPromise(
    applyKilnFile,
    {
      appId: input.appId,
      commit: input.commit,
      file,
      files,
      relayId: input.relayId,
    },
    { initiator: "system", user }
  )
}
