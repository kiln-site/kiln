import type { KilnDatabase } from "@workspace/contracts"
import { Effect, Option, Schedule } from "effect"

import { KilnFileError } from "@/effect/errors"
import { loadManagedDatabaseRecordEffect } from "@/effect/managed-databases"
import { promiseEffect } from "@/effect/promise"
import type { AuthenticatedUser } from "@/lib/auth-session"
import { databasesProvisioningEffect } from "@/lib/provisioning.server"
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
import { createDatabase } from "@/server/database-create.server"
import {
  kilnDatabaseCreateInput,
  kilnDatabaseNameEffect,
  requireKilnDatabaseAccess,
} from "@/server/kiln-file-databases.server"
import { requiredRelay } from "@/server/managed-database-access"

// The databases a commit of a followed Kiln file adds to its App, made and
// connected, and those it no longer names, disconnected and kept, while
// the App's deployment waits.

/** A database a commit adds, by the ID reserved for it at that commit. */
export interface KilnDatabaseToMake {
  /** Its Brick's source, of Kiln's own catalog. */
  brick: string
  database: KilnDatabase
  id: string
  key: string
}

interface KilnDatabaseChanges {
  appId: string
  appName: string
  /** Bound databases the file no longer names, each still there. */
  disconnect: ReadonlyArray<string>
  make: ReadonlyArray<KilnDatabaseToMake>
  path: string
  relayId: string
}

const databaseKey = (relayId: string, id: string) =>
  resourceKey("database", relayId, id)

// Its own work, apart from the deployment that waits on it, which holds
// the App's `#deploy`, `#config` and `#dns`: it takes none of those, and
// waits only for what holds its own locks. Each database it makes is held
// whole, each it disconnects by its connections; the App shared, and its
// Relay's handover of Apps' connections, as connecting any App takes.
const changeKilnDatabases = operation<KilnDatabaseChanges>()({
  name: "app.kilnFile.databases",
  doing: "Changing the databases its Kiln file names",
  continuation: true,
  authorize: (args) =>
    asking(args).pipe(
      Effect.tap(({ person }) =>
        promiseEffect(() =>
          requireKilnDatabaseAccess(person, args.input.relayId, {
            disconnect: args.input.disconnect,
            make: args.input.make.length > 0,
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
    ...input.make.map(({ id }) => exclusive(databaseKey(input.relayId, id))),
    ...input.disconnect.map((id) =>
      exclusive(partKey(databaseKey(input.relayId, id), "connections"))
    ),
  ],
  run: ({ actor, context: { person }, input }) =>
    Effect.gen(function* () {
      const caller = {
        credentialId: actor.credentialId,
        initiator: "system" as const,
        user: person,
      }
      const member = { id: input.appId, kind: "app" as const }
      for (const { brick, database, id, key } of input.make) {
        // Made already, by this commit's deployment before it stopped.
        const made = yield* loadManagedDatabaseRecordEffect(input.relayId, id)
        if (made === null) {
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
        yield* runOperation(
          connectDatabase,
          { connected: true, databaseId: id, member, relayId: input.relayId },
          caller
        )
      }
      for (const id of input.disconnect) {
        yield* runOperation(
          connectDatabase,
          { connected: false, databaseId: id, member, relayId: input.relayId },
          caller
        )
      }
    }),
  audit: ({ input }) => ({
    id: input.appId,
    kind: "app",
    relayId: input.relayId,
  }),
})

// How long a deployment waits for the databases its commit adds, each made
// in the background by its Relay, before it joins their network.
const PROVISION_WAIT = "10 minutes"
const PROVISION_POLL = Schedule.spaced("2 seconds")

// Until each database made is running, or failed to be made.
const provisionedEffect = Effect.fn("KilnFile.databases.provisioned")(
  function* (changes: KilnDatabaseChanges) {
    const relay = yield* promiseEffect(() => requiredRelay(changes.relayId))
    const found = yield* databasesProvisioningEffect(
      relay,
      changes.make.map(({ id }) => id)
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
        message: `${changes.path}: its new databases are still being made. Deploy again once they are.`,
      })
    }
    const [failed] = found.value.failed
    if (failed !== undefined) {
      return yield* new KilnFileError({
        message: `${changes.path}: the database ${failed} couldn't be made. Delete it, and deploy again.`,
      })
    }
  }
)

/**
 * Makes and connects the databases a followed App's commit adds, and
 * disconnects those it no longer names, as its owner, then waits until
 * those made are running, for the deployment that waits on it to join
 * their network.
 */
export const changeKilnFileDatabasesEffect = Effect.fn(
  "KilnFile.databases.change"
)(function* (user: AuthenticatedUser, changes: KilnDatabaseChanges) {
  if (changes.make.length === 0 && changes.disconnect.length === 0) return
  // Its own lanes, apart from the deployment's: promise code started
  // outside it, as other work an operation waits on but doesn't hold.
  yield* promiseEffect(() =>
    outsideOperation(() =>
      runOperationPromise(changeKilnDatabases, changes, {
        initiator: "system",
        user,
      })
    )
  )
  if (changes.make.length > 0) yield* provisionedEffect(changes)
})
