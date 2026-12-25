import { randomUUID } from "node:crypto"

import { newInstanceId } from "@workspace/contracts"
import { Clock, Effect } from "effect"
import { SqlClient } from "effect/sql"

import type { Migration } from "@/effect/migrations"
import { databaseTable, databaseTableName } from "@/lib/database-config"

// Every Relay gets a workspace, which owns it and what runs on it. Nobody's
// access changes: the installation's own workspace takes the Relays of
// administrators and of nobody, and starts without members, since
// administrators already reach all of it. Anyone else's Relays go to a
// workspace of theirs, which gives them what owning those Relays did. Both
// start without limits, as there were none, but someone who may not add Relays
// has room only for those they own.
export const workspaces: Migration = {
  id: 145,
  name: "workspaces",
  run: Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const uuid = "char(36) CHARACTER SET ascii COLLATE ascii_bin"
    const instanceId = "char(12) CHARACTER SET ascii COLLATE ascii_bin"
    const directory = databaseTable("instance_id")
    const workspace = databaseTable("workspace")
    const allowance = databaseTable("workspace_allowance")
    const member = databaseTable("workspace_member")
    const plan = databaseTable("workspace_plan")
    const relay = databaseTable("relay")

    // A workspace takes its ID from the directory, as an instance does.
    const [kind] = yield* sql<{ columnType: string }>`
      SELECT column_type AS columnType FROM information_schema.columns
      WHERE table_schema = DATABASE()
        AND table_name = ${databaseTableName("instance_id")}
        AND column_name = 'kind'
    `
    if (!kind?.columnType.includes("'workspace'"))
      yield* sql.unsafe(`ALTER TABLE ${directory}
        MODIFY kind enum('relay','server','app','database','tailscale','group','tunnel','gateway','destination','workspace') NOT NULL`)

    yield* sql.unsafe(`CREATE TABLE IF NOT EXISTS ${workspace} (
      id ${instanceId} NOT NULL,
      name varchar(80) NOT NULL,
      installation tinyint(1) NOT NULL DEFAULT 0,
      status enum('active','read_only','locked') NOT NULL DEFAULT 'active',
      status_changed_at bigint unsigned NOT NULL,
      external_ref varchar(128) CHARACTER SET ascii COLLATE ascii_bin NULL,
      origin enum('provisioned','relay','started') NOT NULL DEFAULT 'provisioned',
      created_by varchar(36) NULL,
      created_at bigint unsigned NOT NULL,
      PRIMARY KEY (id),
      UNIQUE KEY kiln_workspace_external_ref_unique (external_ref)
    )`)
    yield* sql.unsafe(`CREATE TABLE IF NOT EXISTS ${member} (
      workspace_id ${instanceId} NOT NULL,
      user_id varchar(36) NOT NULL,
      role enum('owner','administrator','operator','observer') NOT NULL,
      state enum('invited','active') NOT NULL,
      invited_by varchar(36) NULL,
      created_at bigint unsigned NOT NULL,
      PRIMARY KEY (workspace_id, user_id),
      KEY kiln_workspace_member_user_idx (user_id, state),
      CONSTRAINT ${databaseTableName("workspace_member")}_workspace_fk FOREIGN KEY (workspace_id)
        REFERENCES ${workspace} (id) ON DELETE CASCADE
    )`)
    // Null is no limit, here and on an allowance.
    yield* sql.unsafe(`CREATE TABLE IF NOT EXISTS ${plan} (
      id ${uuid} NOT NULL,
      plan_key varchar(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      name varchar(80) NOT NULL,
      relays int unsigned NULL,
      backup_storage_bytes bigint unsigned NULL,
      self_serve tinyint(1) NOT NULL DEFAULT 0,
      created_at bigint unsigned NOT NULL,
      PRIMARY KEY (id),
      UNIQUE KEY kiln_workspace_plan_key_unique (plan_key)
    )`)
    // One on a plan takes its limits from the plan; its own are ignored. An
    // automatic one is Hearth's to change, as its owner's platform role does.
    yield* sql.unsafe(`CREATE TABLE IF NOT EXISTS ${allowance} (
      id ${uuid} NOT NULL,
      workspace_id ${instanceId} NOT NULL,
      external_ref varchar(128) CHARACTER SET ascii COLLATE ascii_bin NULL,
      plan_id ${uuid} NULL,
      quantity int unsigned NOT NULL DEFAULT 1,
      relays int unsigned NULL,
      backup_storage_bytes bigint unsigned NULL,
      automatic tinyint(1) NOT NULL DEFAULT 0,
      status enum('active','ended') NOT NULL DEFAULT 'active',
      manage_url varchar(2048) NULL,
      created_at bigint unsigned NOT NULL,
      PRIMARY KEY (id),
      UNIQUE KEY kiln_workspace_allowance_external_ref_unique (external_ref),
      KEY kiln_workspace_allowance_workspace_idx (workspace_id, status),
      CONSTRAINT ${databaseTableName("workspace_allowance")}_workspace_fk FOREIGN KEY (workspace_id)
        REFERENCES ${workspace} (id) ON DELETE CASCADE,
      CONSTRAINT ${databaseTableName("workspace_allowance")}_plan_fk FOREIGN KEY (plan_id)
        REFERENCES ${plan} (id) ON DELETE RESTRICT
    )`)
    yield* sql.unsafe(`CREATE TABLE IF NOT EXISTS ${databaseTable("provisioning_token")} (
      id ${uuid} NOT NULL,
      name varchar(80) NOT NULL,
      token_hash char(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      created_by varchar(36) NULL,
      created_at bigint unsigned NOT NULL,
      last_used_at bigint unsigned NULL,
      PRIMARY KEY (id),
      UNIQUE KEY kiln_provisioning_token_hash_unique (token_hash)
    )`)

    // Where a Relay that's gone was, since backups are kept under its ID.
    yield* sql.unsafe(`CREATE TABLE IF NOT EXISTS ${databaseTable("removed_relay")} (
      id ${instanceId} NOT NULL,
      fingerprint char(43) CHARACTER SET ascii COLLATE ascii_bin NULL,
      workspace_id ${instanceId} NOT NULL,
      removed_at bigint unsigned NOT NULL,
      PRIMARY KEY (id)
    )`)

    const [column] = yield* sql<{ nullable: string }>`
      SELECT is_nullable AS nullable FROM information_schema.columns
      WHERE table_schema = DATABASE()
        AND table_name = ${databaseTableName("relay")}
        AND column_name = 'workspace_id'
    `
    // Every Relay has one, which the column asks for last: before that, a run
    // was cut off.
    if (column?.nullable === "NO") return
    if (!column)
      yield* sql.unsafe(`ALTER TABLE ${relay}
        ADD COLUMN workspace_id ${instanceId} NULL AFTER created_by`)

    const now = yield* Clock.currentTimeMillis
    const create = Effect.fnUntraced(function* (
      name: string,
      ownerId: string | null,
      relays: number | null
    ) {
      const id = newInstanceId()
      // Together, so that one a cut-off run left behind is never found half
      // made. An ID that's taken stops it here, and the next start picks
      // another.
      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* sql.unsafe(
            `INSERT INTO ${directory} (id, kind, created_at)
             VALUES (?, 'workspace', ?)`,
            [id, now]
          )
          yield* sql.unsafe(
            `INSERT INTO ${workspace}
               (id, name, installation, status_changed_at, origin, created_by,
                created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
            [
              id,
              name,
              ownerId === null ? 1 : 0,
              now,
              ownerId === null ? "provisioned" : "relay",
              ownerId,
              now,
            ]
          )
          yield* sql.unsafe(
            `INSERT INTO ${allowance}
               (id, workspace_id, relays, automatic, created_at)
             VALUES (?, ?, ?, ?, ?)`,
            [randomUUID(), id, relays, ownerId !== null, now]
          )
          if (ownerId !== null)
            yield* sql.unsafe(
              `INSERT INTO ${member}
                 (workspace_id, user_id, role, state, created_at)
               VALUES (?, ?, 'owner', 'active', ?)`,
              [id, ownerId, now]
            )
        })
      )
      return id
    })

    const [main] = yield* sql.unsafe<{ id: string }>(
      `SELECT id FROM ${workspace} WHERE installation = 1`
    )
    const mainId = main?.id ?? (yield* create("Kiln", null, null))
    const owners = yield* sql.unsafe<{
      id: string
      name: string | null
      relays: number | string
      role: string | null
    }>(
      `SELECT person.id, person.name, person.role, COUNT(*) AS relays
         FROM ${relay} relay
         JOIN ${databaseTable("user")} person ON person.id = relay.created_by
        WHERE relay.workspace_id IS NULL
          AND COALESCE(person.role, 'user') <> 'admin'
        GROUP BY person.id, person.name, person.role`
    )
    for (const owner of owners) {
      const [made] = yield* sql.unsafe<{ id: string }>(
        `SELECT id FROM ${workspace} WHERE created_by = ? AND installation = 0`,
        [owner.id]
      )
      // By character, so an emoji isn't cut in half.
      const name = [...(owner.name?.trim() ?? "")].slice(0, 60).join("")
      const id =
        made?.id ??
        (yield* create(
          name ? `${name}'s workspace` : "My workspace",
          owner.id,
          owner.role === "relay_creator" ? null : Number(owner.relays)
        ))
      yield* sql.unsafe(
        `UPDATE ${relay} SET workspace_id = ?
          WHERE created_by = ? AND workspace_id IS NULL`,
        [id, owner.id]
      )
    }
    yield* sql.unsafe(
      `UPDATE ${relay} SET workspace_id = ? WHERE workspace_id IS NULL`,
      [mainId]
    )
    yield* sql.unsafe(`ALTER TABLE ${relay}
      MODIFY workspace_id ${instanceId} NOT NULL,
      ADD CONSTRAINT ${databaseTableName("relay")}_workspace_fk
        FOREIGN KEY (workspace_id) REFERENCES ${workspace} (id)
        ON DELETE RESTRICT`)
  }),
}
