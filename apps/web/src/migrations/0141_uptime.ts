import { Effect } from "effect"
import { SqlClient } from "effect/sql"
import type { Migration } from "@/effect/migrations"
import { databaseTable } from "@/lib/database-config"

// Whether each App answers at its public address. `uptime_monitor` holds only
// the Apps whose checks someone changed, `uptime_state` how each stands, and
// `uptime_bucket` its checks counted by the hour and by the day.
export const uptime: Migration = {
  id: 141,
  name: "uptime",
  run: Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql.unsafe(`CREATE TABLE IF NOT EXISTS ${databaseTable("uptime_monitor")} (
      app_id char(12) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      enabled tinyint(1) NOT NULL,
      path varchar(1024) NULL,
      expected_status smallint unsigned NULL,
      interval_seconds smallint unsigned NOT NULL,
      failures tinyint unsigned NOT NULL,
      updated_at bigint unsigned NOT NULL,
      PRIMARY KEY (app_id)
    )`)
    yield* sql.unsafe(`CREATE TABLE IF NOT EXISTS ${databaseTable("uptime_state")} (
      app_id char(12) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      relay_id char(12) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      url varchar(2048) NOT NULL,
      state enum('up','down','paused','unknown') NOT NULL,
      detail varchar(200) NULL,
      since bigint unsigned NOT NULL,
      failures int unsigned NOT NULL,
      failing_since bigint unsigned NULL,
      up_at bigint unsigned NULL,
      latency_ms int unsigned NULL,
      vantages json NOT NULL,
      checked_at bigint unsigned NOT NULL,
      PRIMARY KEY (app_id),
      KEY kiln_uptime_state_relay_idx (relay_id)
    )`)
    yield* sql.unsafe(`CREATE TABLE IF NOT EXISTS ${databaseTable("uptime_bucket")} (
      app_id char(12) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      span enum('hour','day') NOT NULL,
      starts_at bigint unsigned NOT NULL,
      up_checks int unsigned NOT NULL,
      down_checks int unsigned NOT NULL,
      latency_ms_sum bigint unsigned NOT NULL,
      latency_checks int unsigned NOT NULL,
      PRIMARY KEY (app_id, span, starts_at),
      KEY kiln_uptime_bucket_age_idx (span, starts_at)
    )`)
  }),
}
