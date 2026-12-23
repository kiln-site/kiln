import { Effect } from "effect"
import { SqlClient } from "effect/sql"
import type { Migration } from "@/effect/migrations"
import { databaseTable, databaseTableName } from "@/lib/database-config"

// Where alerts are sent for everyone who's there, each address encrypted, and
// what each channel was sent, or still has to be, of the alerts that are open.
// A mention is a role or person in Discord, saved once for every channel.
// `address_hash` keeps one address from being added twice, and `quiet_until` is
// how long its service asked to be left alone. A delivery holds
// what to say itself, so an alert deleted meanwhile can still be closed there,
// and what was last said there (`told`), null until something was.
export const alertChannels: Migration = {
  id: 144,
  name: "alert_channels",
  run: Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql.unsafe(`CREATE TABLE IF NOT EXISTS ${databaseTable("alert_channel")} (
      id char(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      type varchar(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      name varchar(100) NOT NULL,
      scope enum('instance','kiln') NULL,
      address_ciphertext mediumtext NOT NULL,
      address_hash char(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      quiet_until bigint unsigned NULL,
      last_sent_at bigint unsigned NULL,
      problem varchar(32) CHARACTER SET ascii COLLATE ascii_bin NULL,
      failure varchar(500) NULL,
      failed_at bigint unsigned NULL,
      created_by varchar(64) COLLATE utf8mb4_bin NOT NULL,
      created_at bigint unsigned NOT NULL,
      PRIMARY KEY (id),
      UNIQUE KEY kiln_alert_channel_address_unique (address_hash)
    )`)
    yield* sql.unsafe(`CREATE TABLE IF NOT EXISTS ${databaseTable("alert_delivery")} (
      channel_id char(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      alert_id char(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      kind varchar(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      content json NOT NULL,
      outcome enum('recovered','ended') NULL,
      told json NULL,
      message_id varchar(64) CHARACTER SET ascii COLLATE ascii_bin NULL,
      revision int unsigned NOT NULL DEFAULT 0,
      attempts int unsigned NOT NULL DEFAULT 0,
      due_at bigint unsigned NULL,
      PRIMARY KEY (channel_id, alert_id),
      KEY kiln_alert_delivery_alert_idx (alert_id),
      CONSTRAINT ${databaseTableName("alert_delivery")}_channel_fk FOREIGN KEY (channel_id)
        REFERENCES ${databaseTable("alert_channel")} (id) ON DELETE CASCADE
    )`)
    yield* sql.unsafe(`CREATE TABLE IF NOT EXISTS ${databaseTable("alert_mention")} (
      id varchar(20) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      kind enum('role','user') NOT NULL,
      name varchar(50) NOT NULL,
      created_at bigint unsigned NOT NULL,
      PRIMARY KEY (id)
    )`)
    yield* sql.unsafe(`CREATE TABLE IF NOT EXISTS ${databaseTable("alert_channel_mention")} (
      channel_id char(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      severity enum('critical','warning') NOT NULL,
      mention_id varchar(20) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      PRIMARY KEY (channel_id, severity, mention_id),
      KEY kiln_alert_channel_mention_idx (mention_id),
      CONSTRAINT ${databaseTableName("alert_channel_mention")}_channel_fk FOREIGN KEY (channel_id)
        REFERENCES ${databaseTable("alert_channel")} (id) ON DELETE CASCADE,
      CONSTRAINT ${databaseTableName("alert_channel_mention")}_mention_fk FOREIGN KEY (mention_id)
        REFERENCES ${databaseTable("alert_mention")} (id) ON DELETE CASCADE
    )`)
  }),
}
