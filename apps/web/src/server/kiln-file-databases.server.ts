import {
  groupConnectionEnvironment,
  type DatabaseEngine,
  type GroupConnection,
  type KilnFile,
} from "@workspace/contracts"

import { KilnFileError } from "@/effect/errors"
import { managedDatabaseNameExistsEffect } from "@/effect/managed-databases"
import { recoverPromise } from "@/effect/promise"
import { runAppEffect } from "@/effect/runtime"
import { requiredDatabaseBrick } from "@/server/database-bricks.server"
import { groupDatabaseConnection } from "@/server/group-bricks.server"

// The databases a Kiln file makes, or connects its App to: which of Kiln's
// database Bricks each is, what a new one is called, and the variables its
// App gets for reaching each, filled from the database as it is now.

/** A database the file names, resolved to Kiln's own Brick for it. */
export interface KilnDatabaseBrick {
  engine: DatabaseEngine
  /** Its source, as a database made from it keeps it. */
  source: string
}

/**
 * Each database the file names, as one of Kiln's database Bricks. One
 * that isn't is the file's problem, said by its key.
 */
export async function kilnDatabaseBricks(
  file: Pick<KilnFile, "databases">,
  path: string
): Promise<Record<string, KilnDatabaseBrick>> {
  const bricks: Record<string, KilnDatabaseBrick> = {}
  for (const [key, database] of Object.entries(file.databases)) {
    const found = await recoverPromise(
      () => requiredDatabaseBrick(database.brick),
      () => null
    )
    if (!found) {
      throw new KilnFileError({
        message: `${path}: databases.${key}: ${database.brick} isn't one of Kiln's database Bricks`,
      })
    }
    bricks[key] = { engine: found.engine, source: found.source }
  }
  return bricks
}

/**
 * What a database the file makes is called on its Relay: its App's name
 * when it is the only one made then, and its App's name and its key
 * otherwise. A name another database there has takes the first number
 * after it that is free. It is the owner's to rename from then on.
 */
export async function kilnDatabaseName(
  relayId: string,
  app: string,
  key: string,
  alone: boolean
): Promise<string> {
  const wanted = (alone ? app : `${app} ${key}`).slice(0, 112).trim()
  for (let number = 1; number < 100; number++) {
    const name = number === 1 ? wanted : `${wanted} ${number}`
    const taken = await runAppEffect(
      "managedDatabases.name.preflight",
      managedDatabaseNameExistsEffect(relayId, name)
    )
    if (!taken) return name
  }
  throw new KilnFileError({
    message: `Every name for the database ${key} is taken on its Relay. Rename one, and deploy again.`,
  })
}

/**
 * The variables an App gets for the databases its file connects it to, by
 * the database each key is bound to, filled from what reaching each gives
 * now: its address on its Relay and the login Hearth keeps for it.
 */
export async function kilnConnectedEnvironment(
  relayId: string,
  file: Pick<KilnFile, "connect">,
  bound: Readonly<Record<string, string>>,
  path: string
): Promise<Record<string, string>> {
  const connections: Record<string, GroupConnection> = {}
  for (const key of Object.keys(file.connect)) {
    const databaseId = bound[key]
    if (databaseId === undefined) {
      throw new KilnFileError({
        message: `${path}: connect.${key}: The database ${key} isn't there yet`,
      })
    }
    connections[key] = await groupDatabaseConnection(relayId, databaseId)
  }
  const filled = groupConnectionEnvironment(
    { connect: file.connect },
    connections,
    {}
  )
  if ("problem" in filled) {
    throw new KilnFileError({ message: `${path}: connect: ${filled.problem}` })
  }
  return filled.environment
}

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
