import { suggestedAlias } from "@workspace/contracts"
import { Array, Effect } from "effect"
import { SqlClient } from "effect/sql"
import type { Migration } from "@/effect/migrations"
import { databaseTableName } from "@/lib/database-config"

export const instanceAliases: Migration = {
  id: 121,
  name: "instance_aliases",
  run: Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const aliases = sql(databaseTableName("instance_alias"))
    yield* sql`CREATE TABLE IF NOT EXISTS ${aliases} (
    instance_id CHAR(12) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
    alias VARCHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL
  )`
    const links = databaseTableName("value_link")
    const [exists] =
      yield* sql`SELECT 1 FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name=${links} AND column_name='reference_alias'`
    if (!exists)
      yield* sql`ALTER TABLE ${sql(links)} ADD COLUMN reference_alias VARCHAR(32) CHARACTER SET ascii COLLATE ascii_bin DEFAULT NULL`
    const existing = yield* sql<{
      id: string
      name: string
    }>`SELECT app_id id,name FROM ${sql(databaseTableName("app"))}
  UNION ALL SELECT database_id id,engine AS name FROM ${sql(databaseTableName("database"))}
  UNION ALL SELECT instance_id id,COALESCE(display_name,source_name,instance_id) AS name FROM ${sql(databaseTableName("instance"))}`
    for (let i = 0; i < existing.length; i += 500) {
      const batch = existing
        .slice(i, i + 500)
        .map((row) => ({
          instance_id: row.id,
          alias: suggestedAlias(row.name),
        }))
      if (Array.isArrayNonEmpty(batch))
        yield* sql`INSERT IGNORE INTO ${aliases} ${sql.insert(batch)}`
    }
    yield* sql`UPDATE ${sql(links)} l JOIN ${aliases} a ON l.source_id=a.instance_id SET l.reference_alias=a.alias WHERE l.reference_alias IS NULL AND l.field <> 'value'`
  }),
}
