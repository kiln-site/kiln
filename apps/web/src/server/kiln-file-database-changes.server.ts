import type { KilnDatabase } from "@workspace/contracts"
import { Effect, Option, Schedule } from "effect"

import { KilnFileError } from "@/effect/errors"
import { loadManagedDatabaseRecordEffect } from "@/effect/managed-databases"
import { promiseEffect } from "@/effect/promise"
import type { AuthenticatedUser } from "@/lib/auth-session"
import { changeAppEffect } from "@/effect/managed-apps"
import {
  databasesProvisioningEffect,
  listRelayDatabasesEffect,
} from "@/lib/provisioning.server"
import { outsideOperation } from "@/operations/current"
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
  runOperation,
  runOperationPromise,
} from "@/operations/operation"
import { connectDatabase } from "@/server/database-connections.server"
import { requiredDatabaseBrick } from "@/server/database-bricks.server"
import { createDatabase } from "@/server/database-create.server"
import { redeployDatabase } from "@/server/instance-deploy.server"
import {
  kilnDatabaseCreateInput,
  kilnDatabaseNameEffect,
  requireKilnDatabaseAccess,
} from "@/server/kiln-file-databases.server"
import { requiredRelay } from "@/server/managed-database-access"

// The databases a commit of a followed Kiln file adds to its App, made,
// and once running connected, those it no longer names, disconnected and
// kept, and those it moves to a newer version, deployed again on it, while
// the App's deployment waits.

/** A database a commit adds, by the ID reserved for it at that commit. */
export interface KilnDatabaseToMake {
  /** Its Brick's source, of Kiln's own catalog. */
  brick: string
  database: KilnDatabase
  id: string
  key: string
}

/**
 * A bound database a commit deploys again: on a newer version of its
 * engine, with other flags, or both.
 */
export interface KilnDatabaseToMove {
  /** Its own Brick, by its ID in Kiln's catalog. */
  brick: string
  /** The flags its server starts with from now on. */
  flags?: ReadonlyArray<string>
  id: string
  key: string
  /** The version it moves to. */
  version?: string
}

interface KilnDatabaseChanges {
  appId: string
  appName: string
  /** Bound databases the App isn't connected to yet, each running. */
  connect: ReadonlyArray<string>
  /** Bound databases the file no longer names, each still there. */
  disconnect: ReadonlyArray<string>
  make: ReadonlyArray<KilnDatabaseToMake>
  move: ReadonlyArray<KilnDatabaseToMove>
  path: string
  relayId: string
  /** Whether those the App deployed without are settled. */
  settle: boolean
}

const databaseKey = (relayId: string, id: string) =>
  resourceKey("database", relayId, id)

// Its own work, apart from the deployment that waits on it, which holds
// the App's `#deploy`, `#config` and `#dns`: it takes none of those, and
// waits only for what holds its own locks. Each database it makes or
// deploys again is held whole, each it connects or disconnects by its
// connections; the App shared, and its Relay's handover of Apps'
// connections, as connecting any App takes.
const changeKilnDatabases = operation<KilnDatabaseChanges>()({
  name: "app.kilnFile.databases",
  doing: "Changing the databases its Kiln file names",
  continuation: true,
  authorize: (args) =>
    asking(args).pipe(
      Effect.tap(({ person }) =>
        promiseEffect(() =>
          requireKilnDatabaseAccess(person, args.input.relayId, {
            deploy: args.input.move.map(({ id }) => id),
            disconnect: args.input.disconnect,
            make: args.input.make.length > 0,
            use: args.input.connect,
          })
        )
      ),
      Effect.mapError(
        () =>
          new KilnFileError({
            message: `${args.input.path} changes this App's databases, which its owner may not do. Give them that, or take the change out of the file.`,
          })
      )
    ),
  locks: ({ input }) => [
    shared(relayKey(input.relayId)),
    shared(resourceKey("app", input.relayId, input.appId)),
    exclusive(partKey(relayKey(input.relayId), "database-connections")),
    ...[...input.make, ...input.move].map(({ id }) =>
      exclusive(databaseKey(input.relayId, id))
    ),
    ...[...input.connect, ...input.disconnect].map((id) =>
      exclusive(partKey(databaseKey(input.relayId, id), "connections"))
    ),
  ],
  run: ({ actor, context: { person, subject }, input }) =>
    Effect.gen(function* () {
      // Its versions first: the commit about to deploy may need them.
      if (input.move.length > 0) {
        const relay = yield* promiseEffect(() => requiredRelay(input.relayId))
        // Another instance's database too isn't one App's file's to move:
        // its owner moves it, from its own page. Read under its lane, so
        // none joins it meanwhile.
        const listed = yield* listRelayDatabasesEffect(relay)
        for (const { id, key } of input.move) {
          const shared = listed
            .find((database) => database.id === id)
            ?.members.some(
              (member) => member.kind !== "app" || member.id !== input.appId
            )
          if (shared) {
            return yield* new KilnFileError({
              message: `${input.path}: databases.${key} is connected to other instances too, so the file can't change its version or flags. Change them from the database's page, or put them back.`,
            })
          }
        }
        for (const { brick, flags, id, version } of input.move) {
          yield* promiseEffect(async () => {
            if (version === undefined) {
              await redeployDatabase(
                relay,
                id,
                { subject, trigger: "redeploy", userId: person.id },
                undefined,
                flags
              )
              return
            }
            const { definition, source } = await requiredDatabaseBrick(brick)
            await redeployDatabase(
              relay,
              id,
              { subject, trigger: "update", userId: person.id },
              {
                recipe: source,
                recipeDefinition: definition,
                variables: { version },
              },
              flags
            )
          })
        }
      }
      const caller = {
        credentialId: actor.credentialId,
        initiator: "system" as const,
        user: person,
      }
      for (const { brick, database, id, key } of input.make) {
        // Made already, by this commit's deployment before it stopped.
        const made = yield* loadManagedDatabaseRecordEffect(input.relayId, id)
        if (made !== null) continue
        // Beside an App made before, it is one of its own.
        const name = yield* kilnDatabaseNameEffect(
          input.relayId,
          input.appName,
          key,
          false
        )
        yield* runOperation(
          createDatabase,
          kilnDatabaseCreateInput(database, {
            brick,
            id,
            name,
            relayId: input.relayId,
          }),
          caller
        )
      }
      const member = { id: input.appId, kind: "app" as const }
      for (const databaseId of input.connect) {
        yield* runOperation(
          connectDatabase,
          { connected: true, databaseId, member, relayId: input.relayId },
          caller
        )
      }
      if (!input.settle) return
      for (const databaseId of input.disconnect) {
        // One deleted since has nothing left to disconnect.
        const there = yield* loadManagedDatabaseRecordEffect(
          input.relayId,
          databaseId
        )
        if (there === null) continue
        yield* runOperation(
          connectDatabase,
          { connected: false, databaseId, member, relayId: input.relayId },
          caller
        )
      }
      // Settled, with those another key still names: no deployment
      // disconnects them again.
      const done = new Set(input.disconnect)
      yield* changeAppEffect(input.relayId, input.appId, (app) =>
        Effect.succeed({
          brick: app.brick,
          config: app.config,
          kilnFile: app.kilnFile && {
            ...app.kilnFile,
            disconnect: Object.fromEntries(
              Object.entries(app.kilnFile.disconnect).filter(
                ([, id]) =>
                  !done.has(id) &&
                  !Object.values(app.kilnFile?.databases ?? {}).includes(id)
              )
            ),
          },
        })
      )
    }),
  audit: ({ input }) => ({
    id: input.appId,
    kind: "app",
    relayId: input.relayId,
  }),
})

const noChanges = {
  connect: [],
  disconnect: [],
  make: [],
  move: [],
  settle: false,
} satisfies Partial<KilnDatabaseChanges>

type KilnDatabasesAt = Omit<KilnDatabaseChanges, keyof typeof noChanges>

// How long a deployment waits for the databases its commit adds, each made
// in the background by its Relay, before it joins their network.
const PROVISION_WAIT = "10 minutes"
const PROVISION_POLL = Schedule.spaced("2 seconds")

// Until each database made is running, or failed to be made.
const provisionedEffect = Effect.fn("KilnFile.databases.provisioned")(
  function* (at: KilnDatabasesAt, made: ReadonlyArray<KilnDatabaseToMake>) {
    const relay = yield* promiseEffect(() => requiredRelay(at.relayId))
    const found = yield* databasesProvisioningEffect(
      relay,
      made.map(({ id }) => id)
    ).pipe(
      Effect.repeat({
        schedule: PROVISION_POLL,
        until: ({ failed, waiting }) =>
          failed.length > 0 || waiting.length === 0,
      }),
      Effect.timeoutOption(PROVISION_WAIT)
    )
    if (Option.isNone(found)) {
      return yield* new KilnFileError({
        message: `${at.path}: its new databases are still being made. Deploy again once they are.`,
      })
    }
    const [failed] = found.value.failed
    if (failed !== undefined) {
      return yield* new KilnFileError({
        message: `${at.path}: the database ${failed} couldn't be made. Delete it, and deploy again.`,
      })
    }
  }
)

// Its own lanes, apart from the deployment's: promise code started outside
// it, as other work an operation waits on but doesn't hold.
const changeOutsideEffect = (
  user: AuthenticatedUser,
  changes: KilnDatabaseChanges
) =>
  changes.make.length === 0 &&
  changes.move.length === 0 &&
  changes.connect.length === 0 &&
  changes.disconnect.length === 0 &&
  !changes.settle
    ? Effect.void
    : promiseEffect(() =>
        outsideOperation(() =>
          runOperationPromise(changeKilnDatabases, changes, {
            initiator: "system",
            user,
          })
        )
      )

/**
 * Makes the databases a followed App's commit adds, and moves those it
 * gives a newer version to it, as its owner. Once those made are running,
 * connects the App to them, and to any bound one it isn't connected to:
 * all of it before its configuration names them, so one that can't be
 * leaves the App as it was.
 */
export const prepareKilnFileDatabasesEffect = Effect.fn(
  "KilnFile.databases.prepare"
)(function* (
  user: AuthenticatedUser,
  at: KilnDatabasesAt,
  changes: Pick<KilnDatabaseChanges, "connect" | "make" | "move">
) {
  yield* changeOutsideEffect(user, {
    ...at,
    ...noChanges,
    make: changes.make,
    move: changes.move,
  })
  if (changes.make.length > 0) {
    yield* provisionedEffect(at, changes.make)
  }
  yield* changeOutsideEffect(user, {
    ...at,
    ...noChanges,
    connect: changes.connect,
  })
})

/**
 * Disconnects a followed App from the databases its file dropped, keeping
 * each, once a deployment without them has succeeded, and settles them.
 */
export const disconnectKilnFileDatabasesEffect = Effect.fn(
  "KilnFile.databases.disconnect"
)(function* (
  user: AuthenticatedUser,
  at: KilnDatabasesAt,
  disconnect: ReadonlyArray<string>
) {
  yield* changeOutsideEffect(user, {
    ...at,
    ...noChanges,
    disconnect,
    settle: true,
  })
})
