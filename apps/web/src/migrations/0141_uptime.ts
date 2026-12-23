import { Effect } from "effect"
import { SqlClient } from "effect/sql"
import type { Migration } from "@/effect/migrations"
import { databaseTable, databaseTableName } from "@/lib/database-config"

// Whether each App answers at its public address, and whether Hearth reaches
// each Relay. `uptime_monitor` holds only the Apps whose checks someone
// changed, `uptime_state` how each instance stands, and `uptime_bucket` its
// checks counted by the hour and by the day. A Relay's `uptime_checks` is
// whether it checks its owner's Apps on other Relays, and its `uptime_pool`
// whether it also fills in for people who have too few Relays.
export const uptime: Migration = {
  id: 141,
  name: "uptime",
  run: Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql.unsafe(`CREATE TABLE IF NOT EXISTS ${databaseTable("uptime_monitor")} (
      instance_id char(12) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      enabled tinyint(1) NOT NULL,
      path varchar(1024) NULL,
      expected_status smallint unsigned NULL,
      interval_seconds smallint unsigned NULL,
      failures tinyint unsigned NULL,
      revision int unsigned NOT NULL,
      updated_at bigint unsigned NOT NULL,
      PRIMARY KEY (instance_id)
    )`)
    yield* sql.unsafe(`CREATE TABLE IF NOT EXISTS ${databaseTable("uptime_state")} (
      instance_id char(12) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      relay_id char(12) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      routed tinyint(1) NOT NULL,
      url varchar(2048) NOT NULL,
      state enum('up','down','paused','uncovered','unknown') NOT NULL,
      detail varchar(200) NULL,
      since bigint unsigned NOT NULL,
      failures int unsigned NOT NULL,
      failing_since bigint unsigned NULL,
      up_at bigint unsigned NULL,
      latency_ms int unsigned NULL,
      vantages json NOT NULL,
      checked_at bigint unsigned NOT NULL,
      PRIMARY KEY (instance_id),
      KEY kiln_uptime_state_relay_idx (relay_id)
    )`)
    yield* sql.unsafe(`CREATE TABLE IF NOT EXISTS ${databaseTable("uptime_bucket")} (
      instance_id char(12) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      span enum('hour','day') NOT NULL,
      starts_at bigint unsigned NOT NULL,
      up_checks int unsigned NOT NULL,
      down_checks int unsigned NOT NULL,
      latency_ms_sum bigint unsigned NOT NULL,
      latency_checks int unsigned NOT NULL,
      PRIMARY KEY (instance_id, span, starts_at),
      KEY kiln_uptime_bucket_age_idx (span, starts_at)
    )`)
    const relay = databaseTableName("relay")
    const found = yield* sql.unsafe<{ name: string }>(
      `SELECT column_name AS name FROM information_schema.columns
        WHERE table_schema = DATABASE() AND table_name = ?`,
      [relay]
    )
    const columns = new Set(found.map(({ name }) => name))
    if (!columns.has("uptime_checks"))
      yield* sql.unsafe(`ALTER TABLE \`${relay}\`
        ADD COLUMN uptime_checks tinyint(1) NOT NULL DEFAULT 1`)
    if (!columns.has("uptime_pool"))
      yield* sql.unsafe(`ALTER TABLE \`${relay}\`
        ADD COLUMN uptime_pool tinyint(1) NOT NULL DEFAULT 0`)
  }),
}
