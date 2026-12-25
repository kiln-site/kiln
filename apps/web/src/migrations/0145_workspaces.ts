import { randomUUID } from "node:crypto"

import { newInstanceId } from "@workspace/contracts"
import { Clock, Effect } from "effect"
import { SqlClient } from "effect/sql"

import type { Migration } from "@/effect/migrations"
import { databaseTable, databaseTableName } from "@/lib/database-config"

// Everyone gets a workspace of their own, which owns the Relays they added and
// what runs on them. Nobody's access changes: owning a workspace gives what
// owning those Relays did. The Relays of nobody, such as the one Kiln was
// installed with, go to the first administrator's. One without an owner keeps
// them until there is an administrator, who then takes it over. Administrators
// and Relay Creators have no limits. There were none for anyone, but whoever
// may not add Relays has room only for those they have.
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

    // It can have an icon of its own too.
    const [icons] = yield* sql<{ columnType: string }>`
      SELECT column_type AS columnType FROM information_schema.columns
      WHERE table_schema = DATABASE()
        AND table_name = ${databaseTableName("icon")}
        AND column_name = 'subject_kind'
    `
    if (!icons?.columnType.includes("'workspace'"))
      yield* sql.unsafe(`ALTER TABLE ${databaseTable("icon")}
        MODIFY subject_kind enum('server','app','database','user','group','workspace') NOT NULL`)

    // `home_of` is whose own it is. Without a name, it's called after its
    // owner.
    yield* sql.unsafe(`CREATE TABLE IF NOT EXISTS ${workspace} (
      id ${instanceId} NOT NULL,
      name varchar(80) NULL,
      home_of varchar(36) NULL,
      status enum('active','read_only','locked') NOT NULL DEFAULT 'active',
      status_changed_at bigint unsigned NOT NULL,
      external_ref varchar(128) CHARACTER SET ascii COLLATE ascii_bin NULL,
      created_at bigint unsigned NOT NULL,
      PRIMARY KEY (id),
      UNIQUE KEY kiln_workspace_home_unique (home_of),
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
    // automatic one is Hearth's own doing, not anyone's: with a plan, it's the
    // one the workspace's person started on.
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

    // Kept on the person, as it outlives the workspace they started it with.
    const [started] = yield* sql`
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = DATABASE()
        AND table_name = ${databaseTableName("user")}
        AND column_name = 'startedOnPlan'
    `
    if (!started)
      yield* sql.unsafe(`ALTER TABLE ${databaseTable("user")}
        ADD COLUMN startedOnPlan tinyint(1) NOT NULL DEFAULT 0`)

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
    // Together, so that one a cut-off run left behind is never found half
    // made. An ID that's taken stops it here, and the next start picks another.
    const create = (
      made: ReadonlyArray<{
        readonly homeOf: string | null
        /** Null is no limit, and undefined is no allowance. */
        readonly relays: number | null | undefined
      }>
    ) => {
      const rows = made.map((one) => ({ ...one, id: newInstanceId() }))
      const insert = (
        into: string,
        values: ReadonlyArray<ReadonlyArray<number | string | null>>
      ) =>
        values.length
          ? sql.unsafe(
              `INSERT INTO ${into} VALUES ${values.map((row) => `(${row.map(() => "?").join(", ")})`).join(", ")}`,
              values.flat()
            )
          : Effect.void
      return sql.withTransaction(
        Effect.all(
          [
            insert(
              `${directory} (id, kind, created_at)`,
              rows.map(({ id }) => [id, "workspace", now])
            ),
            insert(
              `${workspace} (id, home_of, status_changed_at, created_at)`,
              rows.map(({ homeOf, id }) => [id, homeOf, now, now])
            ),
            insert(
              `${allowance} (id, workspace_id, relays, automatic, created_at)`,
              rows.flatMap(({ id, relays }) =>
                relays === undefined ? [] : [[randomUUID(), id, relays, 1, now]]
              )
            ),
            insert(
              `${member} (workspace_id, user_id, role, state, created_at)`,
              rows.flatMap(({ homeOf, id }) =>
                homeOf ? [[id, homeOf, "owner", "active", now]] : []
              )
            ),
          ],
          { discard: true }
        )
      )
    }

    const people = yield* sql.unsafe<{
      id: string
      relays: number | string
      role: string | null
    }>(
      `SELECT person.id, person.role,
              (SELECT COUNT(*) FROM ${relay} relay
                WHERE relay.created_by = person.id) AS relays
         FROM ${databaseTable("user")} person
         LEFT JOIN ${workspace} home ON home.home_of = person.id
        WHERE home.id IS NULL ORDER BY person.createdAt, person.id`
    )
    const homes = people.map((person) => ({
      homeOf: person.id,
      relays:
        person.role === "admin" || person.role === "relay_creator"
          ? null
          : Number(person.relays) || undefined,
    }))
    for (let from = 0; from < homes.length; from += 500)
      yield* create(homes.slice(from, from + 500))
    yield* sql.unsafe(
      `UPDATE ${relay} relay
         JOIN ${workspace} home ON home.home_of = relay.created_by
          SET relay.workspace_id = home.id
        WHERE relay.workspace_id IS NULL`
    )
    const [left] = yield* sql.unsafe(
      `SELECT 1 FROM ${relay} WHERE workspace_id IS NULL LIMIT 1`
    )
    if (left) {
      const first = sql.unsafe<{ id: string }>(
        `SELECT home.id FROM ${workspace} home
           LEFT JOIN ${databaseTable("user")} person ON person.id = home.home_of
          WHERE home.home_of IS NULL OR person.role = 'admin'
          ORDER BY home.home_of IS NULL, person.status = 'disabled',
                   person.createdAt, person.id
          LIMIT 1`
      )
      if (!(yield* first).length)
        yield* create([{ homeOf: null, relays: null }])
      const [taker] = yield* first
      yield* sql.unsafe(
        `UPDATE ${relay} SET workspace_id = ? WHERE workspace_id IS NULL`,
        [taker!.id]
      )
    }
    yield* sql.unsafe(`ALTER TABLE ${relay}
      MODIFY workspace_id ${instanceId} NOT NULL,
      ADD CONSTRAINT ${databaseTableName("relay")}_workspace_fk
        FOREIGN KEY (workspace_id) REFERENCES ${workspace} (id)
        ON DELETE RESTRICT`)
  }),
}
