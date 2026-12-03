import * as MysqlClient from "@effect/sql-mysql2/MysqlClient"
import { describe } from "@effect/vitest"
import { Effect, Layer } from "effect"
import { Reactivity } from "effect/reactivity"
import { SqlClient } from "effect/sql"

import { Database, databaseClientConfig, makeDatabase } from "@/effect/database"
import { InstanceDirectory } from "@/effect/instance-ids"
import { applyMigrations } from "@/effect/migrations"
import { databaseTableName } from "@/lib/database-config"
import { operationsTablePrefix } from "@/operations/engine"
import { migrations } from "@/migrations"

// Runs against real MySQL when KILN_TEST_MYSQL=1 and DB_* point at a server
// that can create `<DB_NAME>_<worker>` databases (CI does this). Otherwise
// these suites are skipped.
const mysqlEnabled = process.env.KILN_TEST_MYSQL === "1"

export const describeMysql = mysqlEnabled ? describe : describe.skip

// An Effect SQL client for a database on the test server, created if missing.
export function testDatabaseClient(database: string) {
  const config = { ...databaseClientConfig(4), database }
  const create = Effect.gen(function* () {
    const sql = yield* MysqlClient.make({ ...config, database: undefined })
    yield* sql`CREATE DATABASE IF NOT EXISTS ${sql(database)}`
  }).pipe(Effect.scoped, Effect.provide(Reactivity.layer))
  return Layer.unwrap(Effect.as(create, MysqlClient.layer(config)))
}

// Building every table takes seconds alone, and minutes beside other schema
// builds on the box's MySQL.
export const schemaBuildTimeout = 300_000

// Drops every table of the current database, for a suite that builds its own
// schema in a database of its own.
export const dropAllTables = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  yield* sql.withTransaction(
    Effect.gen(function* () {
      const tables = yield* sql<{ name: string }>`
        SELECT table_name AS name FROM information_schema.tables
        WHERE table_schema = DATABASE()
      `
      if (tables.length === 0) return
      yield* sql`SET FOREIGN_KEY_CHECKS = 0`
      // One statement for them all: a fraction of the time of one each.
      yield* sql.unsafe(
        `DROP TABLE ${tables.map(({ name }) => `\`${name}\``).join(", ")}`
      )
      yield* sql`SET FOREIGN_KEY_CHECKS = 1`
    })
  )
})

const migratedClient = Layer.effectDiscard(applyMigrations(migrations)).pipe(
  Layer.provideMerge(testDatabaseClient(process.env.DB_NAME ?? ""))
)

// A migrated database for the current worker, exposed as Effect SQL, as
// Kiln's `Database` service, and as the instance directory kept in it.
// Shared by every test in a `layer(...)` block; call `resetDatabase` at the
// start of each test.
export const TestDatabase = InstanceDirectory.layer.pipe(
  Layer.provideMerge(
    Layer.effect(
      Database,
      Effect.map(SqlClient.SqlClient, (sql) =>
        makeDatabase(Effect.succeed(sql))
      )
    )
  ),
  Layer.provideMerge(migratedClient)
)

// Empties every table except the migration ledgers (Kiln's and the operations
// engine's two) and the engine's shard locks and runners, which a running
// engine holds: emptied under it, it would stop until it took its shards back.
export const resetDatabase = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  const ledger = databaseTableName("schema_migration")
  const engineState = new Set(
    ["locks", "runners", "migrations", "runner_migrations"].map(
      (name) => `${operationsTablePrefix()}_${name}`
    )
  )
  const tables = (yield* sql<{ name: string }>`
    SELECT table_name AS name FROM information_schema.tables
    WHERE table_schema = DATABASE() AND table_name <> ${ledger}
  `).filter((table) => !engineState.has(table.name))
  if (tables.length === 0) return
  // A test fills a few tables of a hundred. Asking which costs one statement,
  // where emptying every table costs one each. Asked before the transaction:
  // MariaDB refuses to delete rows that changed since the transaction read
  // them, as the last test's stragglers can change them.
  const filled = yield* sql.unsafe<{ name: string }>(
    tables
      .map(
        ({ name }) =>
          `SELECT ? AS name FROM DUAL WHERE EXISTS (SELECT 1 FROM \`${name}\`)`
      )
      .join(" UNION ALL "),
    tables.map(({ name }) => name)
  )
  if (filled.length === 0) return
  // One connection throughout, so foreign key checks stay off for it.
  yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`SET FOREIGN_KEY_CHECKS = 0`
      for (const table of filled) {
        yield* sql`DELETE FROM ${sql(table.name)}`
      }
      yield* sql`SET FOREIGN_KEY_CHECKS = 1`
    })
  )
})
