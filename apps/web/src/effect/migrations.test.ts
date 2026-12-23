import { assert, layer } from "@effect/vitest"
import { Effect, Layer } from "effect"
import { SqlClient } from "effect/sql"

import { migrations } from "@/migrations"
import {
  copyTemplate,
  describeMysql,
  dropAllTables,
  testDatabaseClient,
} from "@/test/database"

import { applyMigrations } from "./migrations"

const migrationIds = migrations.map((migration) => migration.id)

const notification = (id: string, kind: string) => ({
  created_at: 1,
  data: "{}",
  id,
  kind,
  read_at: null,
  source_key: `${kind}:${id}`,
  user_id: "user-a",
})

// Changes the schema, so it gets a database of its own, set up once for every
// test here: each one checks the database ends as it was.
const Migrated = Layer.effectDiscard(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* dropAllTables
    yield* copyTemplate
    yield* sql`INSERT INTO kiln_notification ${sql.insert([
      notification("a", "app.deployed"),
      notification("b", "kiln.updated"),
    ])}`
    // An expression default, as MySQL marks DEFAULT_GENERATED, keeps the
    // value it was given.
    yield* sql`CREATE TABLE kiln_dated (
      id int PRIMARY KEY,
      at timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
    )`
    yield* sql`INSERT INTO kiln_dated VALUES (1, '2020-01-02 03:04:05.000')`
  })
).pipe(
  Layer.provideMerge(testDatabaseClient(`${process.env.DB_NAME}_migrations`))
)

// Every table's definition and rows, as Hearth's release finds them.
const database = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  const tables = yield* sql<{ name: string }>`
    SELECT table_name AS name FROM information_schema.tables
    WHERE table_schema = DATABASE() ORDER BY table_name
  `
  const state: Record<string, { definition: string; rows: unknown }> = {}
  for (const { name } of tables) {
    const [created] = yield* sql.unsafe<Record<string, string>>(
      `SHOW CREATE TABLE \`${name}\``
    )
    state[name] = {
      definition: created?.["Create Table"] ?? "",
      rows: yield* sql.unsafe(`SELECT * FROM \`${name}\` ORDER BY 1`),
    }
  }
  return state
})

// Changes the schema and rows the way a migration can before it stops: a
// new column, a new table, rows changed and deleted.
const halfDone = (stop: Effect.Effect<never, unknown>) => ({
  id: migrationIds.at(-1)! + 1,
  name: "half_done",
  run: Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`ALTER TABLE kiln_notification ADD COLUMN extra int NULL`
    yield* sql`CREATE TABLE kiln_half_done (id int PRIMARY KEY)`
    yield* sql`UPDATE kiln_notification SET kind = 'changed'`
    yield* sql`DELETE FROM kiln_notification WHERE id = 'b'`
    return yield* stop
  }),
})

describeMysql("database migrations", () => {
  layer(Migrated)((it) => {
    it.effect("are each applied once", () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        const before = yield* database
        const applied = yield* sql<{ id: number }>`
            SELECT id FROM kiln_schema_migration ORDER BY id
          `
        assert.deepStrictEqual(
          applied.map(({ id }) => id),
          migrationIds
        )

        // Every start applies migrations; a built schema stays as it is.
        yield* applyMigrations(migrations)

        assert.deepStrictEqual(yield* database, before)
      })
    )

    it.effect("put the database back when one fails", () =>
      Effect.gen(function* () {
        const before = yield* database

        const exit = yield* Effect.exit(
          applyMigrations([
            ...migrations,
            halfDone(Effect.fail(new Error("broken migration"))),
          ])
        )

        assert.strictEqual(exit._tag, "Failure")
        assert.deepStrictEqual(yield* database, before)
      })
    )

    it.effect(
      "put it back on the next start when the process stopped in one",
      () =>
        Effect.gen(function* () {
          const before = yield* database
          yield* Effect.exit(
            applyMigrations([...migrations, halfDone(Effect.interrupt)])
          )

          // The release it rolled back to starts.
          yield* applyMigrations(migrations)

          assert.deepStrictEqual(yield* database, before)
        })
    )
  })
})
