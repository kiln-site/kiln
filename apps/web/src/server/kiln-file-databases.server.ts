import {
  brickTemplateReferences,
  groupConnectionEnvironment,
  memberInstanceName,
  type DatabaseEngine,
  type GroupConnection,
  type KilnDatabase,
  type KilnFile,
} from "@workspace/contracts"
import { Effect } from "effect"

import { InvalidRequestError, KilnFileError } from "@/effect/errors"
import {
  loadManagedDatabaseRecordEffect,
  managedDatabaseNameExistsEffect,
} from "@/effect/managed-databases"
import { promiseEffect } from "@/effect/promise"
import { requireRelayPermission } from "@/lib/access-control"
import type { AuthenticatedUser } from "@/lib/auth-session"
import type { AccessPermission } from "@/lib/permissions"
import { requiredDatabaseBrick } from "@/server/database-bricks.server"
import type { CreateDatabaseInput } from "@/server/database-create.server"
import { groupDatabaseConnection } from "@/server/group-bricks.server"

// The databases a Kiln file makes, or connects its App to: which of Kiln's
// database Bricks each is, what a new one is called and made with, what
// each change to them takes of whoever makes it, and the variables its App
// gets for reaching each, filled from the database as it is now.

export function databaseFields(
  connect: KilnFile["connect"],
  bound: Record<string, string>
) {
  const fields = new Map<string, Set<string>>()
  for (const [key, entries] of Object.entries(connect)) {
    const id = bound[key]
    if (!id) continue
    const names = fields.get(id) ?? new Set<string>()
    for (const template of Object.values(entries))
      for (const name of brickTemplateReferences(template)) names.add(name)
    fields.set(id, names)
  }
  return Object.fromEntries([...fields].map(([id, keys]) => [id, [...keys]]))
}

/** A database the file names, resolved to Kiln's own Brick for it. */
export interface KilnDatabaseBrick {
  tags: string[]
  engine: DatabaseEngine
  /** Its source, as a database made from it keeps it. */
  source: string
}

/**
 * Each database the file names, as one of Kiln's database Bricks. One
 * that isn't is the file's problem, said by its key.
 */
export const kilnDatabaseBricksEffect = Effect.fn("KilnFile.databases.bricks")(
  function* (file: Pick<KilnFile, "databases">, path: string) {
    const bricks: Record<string, KilnDatabaseBrick> = {}
    for (const [key, database] of Object.entries(file.databases)) {
      const { engine, source, definition } = yield* promiseEffect(() =>
        requiredDatabaseBrick(database.brick)
      ).pipe(
        // A catalog that couldn't be read is said as it is.
        Effect.catchIf(
          (cause) => cause instanceof InvalidRequestError,
          () =>
            Effect.fail(
              new KilnFileError({
                message: `${path}: databases.${key}: ${database.brick} isn't one of Kiln's database Bricks`,
              })
            )
        )
      )
      bricks[key] = { engine, source, tags: definition.tags ?? [] }
    }
    return bricks
  }
)

/**
 * A database bound to one the file names, as Hearth keeps it: null once it
 * is deleted. One of another engine than the file says is refused, since
 * its data can't become that engine's.
 */
export const kilnBoundDatabaseEffect = Effect.fn("KilnFile.databases.bound")(
  function* (
    relayId: string,
    databaseId: string,
    expected: { engine: DatabaseEngine; key: string; path: string }
  ) {
    const record = yield* loadManagedDatabaseRecordEffect(relayId, databaseId)
    if (record === null) return null
    if (record.engine !== expected.engine) {
      return yield* new KilnFileError({
        message: `${expected.path}: ${expected.key} is a ${record.engine} database, so it can't become ${expected.engine}. Give the ${expected.engine} one another key.`,
      })
    }
    return record
  }
)

/**
 * What a database the file makes is called on its Relay, as a group names
 * its members (`memberInstanceName`). A name another database there has
 * takes the first number after it that is free. It is the owner's to
 * rename from then on.
 */
export const kilnDatabaseNameEffect = Effect.fn("KilnFile.databases.name")(
  function* (relayId: string, app: string, key: string, alone: boolean) {
    const wanted = memberInstanceName(app, key, alone)
    for (let number = 1; number < 100; number++) {
      const suffix = number === 1 ? "" : ` ${number}`
      const name = `${wanted.slice(0, 120 - suffix.length).trim()}${suffix}`
      if (!(yield* managedDatabaseNameExistsEffect(relayId, name))) return name
    }
    return yield* new KilnFileError({
      message: `Every name for the database ${key} is taken on its Relay. Rename one, and deploy again.`,
    })
  }
)

/** What making a database the file names asks of `createDatabase`. */
export const kilnDatabaseCreateInput = (
  database: KilnDatabase,
  made: {
    alias: string
    brick: string
    id: string
    name: string
    relayId: string
  }
): CreateDatabaseInput => ({
  ...made,
  ...(database.databaseName === undefined
    ? {}
    : { databaseName: database.databaseName }),
  ...(database.username === undefined ? {} : { username: database.username }),
  variables: database.inputs,
})

/**
 * What the databases a Kiln file names take of whoever has them made,
 * connected, disconnected or deployed again, as doing each by hand does:
 * making one takes `database.create`; connecting an App to one already
 * there, and copying its login into the App, takes its
 * `database.network.write` and `database.credentials.read`; disconnecting
 * one, its `database.network.write`; deploying one again on a newer
 * version, its `instance.deploy`.
 */
export async function requireKilnDatabaseAccess(
  user: AuthenticatedUser,
  relayId: string,
  changes: {
    /** Those it deploys again. */
    deploy?: ReadonlyArray<string>
    /** Those it disconnects. */
    disconnect?: ReadonlyArray<string>
    /** Whether any is made. */
    make: boolean
    /** Those whose login is copied into an App again. */
    read?: ReadonlyArray<string>
    /** Those already there that an App is connected to. */
    use?: ReadonlyArray<string>
  }
) {
  const required: Array<{ databaseId?: string; permission: AccessPermission }> =
    [
      ...(changes.make ? [{ permission: "database.create" as const }] : []),
      ...(changes.use ?? []).flatMap((databaseId) => [
        { databaseId, permission: "database.network.write" as const },
        { databaseId, permission: "database.credentials.read" as const },
      ]),
      ...(changes.read ?? []).map((databaseId) => ({
        databaseId,
        permission: "database.credentials.read" as const,
      })),
      ...(changes.disconnect ?? []).map((databaseId) => ({
        databaseId,
        permission: "database.network.write" as const,
      })),
      ...(changes.deploy ?? []).map((databaseId) => ({
        databaseId,
        permission: "instance.deploy" as const,
      })),
    ]
  for (const need of required) {
    await requireRelayPermission({ ...need, relayId, user })
  }
}

/**
 * The variables an App gets for the databases its file connects it to, by
 * the database each key is bound to, filled from what reaching each gives
 * now: its address on its Relay and the login Hearth keeps for it.
 */
export const kilnConnectedEnvironmentEffect = Effect.fn(
  "KilnFile.databases.connected"
)(function* (
  relayId: string,
  file: Pick<KilnFile, "connect">,
  bound: Readonly<Record<string, string>>,
  path: string
) {
  const connections: Record<string, GroupConnection> = {}
  for (const key of Object.keys(file.connect)) {
    const databaseId = bound[key]
    if (databaseId === undefined) {
      return yield* new KilnFileError({
        message: `${path}: connect.${key}: The database ${key} isn't there yet`,
      })
    }
    connections[key] = yield* promiseEffect(() =>
      groupDatabaseConnection(relayId, databaseId)
    )
  }
  const filled = groupConnectionEnvironment(
    { connect: file.connect },
    connections,
    {}
  )
  if ("problem" in filled) {
    return yield* new KilnFileError({
      message: `${path}: connect: ${filled.problem}`,
    })
  }
  return filled.environment
})

/**
 * The variables the file's `connect` sets, each with no value yet: what
 * its App's configuration would be is checked before any database is made.
 */
export const kilnConnectedNames = (file: Pick<KilnFile, "connect">) =>
  Object.fromEntries(
    Object.values(file.connect).flatMap((variables) =>
      Object.keys(variables).map((name) => [name, ""] as const)
    )
  )
