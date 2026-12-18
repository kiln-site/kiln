import { describe, expect, layer } from "@effect/vitest"
import { migratedBackupDestinationId } from "@workspace/contracts"
import { Effect } from "effect"
import { SqlClient } from "effect/sql"
import { vi } from "vite-plus/test"

import {
  decryptWithKeyring,
  encryptWithKeyring,
  parseSecretKeyring,
} from "../../keyring.mjs"

import { databaseTableName } from "@/lib/database-config"
import { migrations } from "@/migrations"
import { explicitBackupDestinations } from "@/migrations/0054_explicit_backup_destinations"
import { backupDestinationIds } from "@/migrations/0092_backup_destination_ids"
import { expandStoredSelections } from "@/lib/resource-permissions"
import {
  describeMysql,
  dropAllTables,
  schemaBuildTimeout,
  testDatabaseClient,
} from "@/test/database"
import {
  insertBackup,
  insertBackupStorage,
  insertGrant,
  insertInstance,
  insertRelay,
  insertRows,
  insertUser,
} from "@/test/seed"

import { applyMigrations } from "./migrations"

const migrationIds = migrations.map((migration) => migration.id)

describeMysql("database migrations", () => {
  // Drops and rebuilds tables, so it gets a database of its own.
  layer(testDatabaseClient(`${process.env.DB_NAME}_migrations`))((it) => {
    const ledger = Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const rows = yield* sql<{ id: number }>`
        SELECT id FROM kiln_schema_migration ORDER BY id
      `
      return rows.map((row) => row.id)
    })

    it.effect(
      "builds the schema on an empty database, and once only",
      () =>
        Effect.gen(function* () {
          yield* dropAllTables
          yield* applyMigrations(migrations)
          expect(yield* ledger).toEqual(migrationIds)

          // Every start applies migrations; a built schema stays as it is.
          yield* applyMigrations(migrations)
          expect(yield* ledger).toEqual(migrationIds)
        }),
      // Building every table takes a while.
      schemaBuildTimeout
    )

    it.effect(
      "preserves existing CLI expirations, protection for existing tags and subsequent policy removals",
      () =>
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient
          yield* dropAllTables
          yield* applyMigrations(
            migrations.filter((migration) => migration.id < 134)
          )
          yield* sql`INSERT INTO kiln_tag (id,name) VALUES ('original','temp:instance')`
          const issued = Date.UTC(2026, 0, 1)
          const expires = Date.UTC(2026, 3, 1)
          yield* sql`INSERT INTO kiln_cli_credential
              (id, user_id, name, token_hash, access_mode, created_at, expires_at)
              VALUES ('old', 'admin', 'Agent', 'a', 'full_access', ${issued}, ${expires}),
                     ('read', 'admin', 'Viewer', 'b', 'read_only', ${issued}, NULL)`
          yield* applyMigrations(migrations)
          const links = yield* sql<{ expires_at: number | null }>`
            SELECT expires_at FROM kiln_cli_credential ORDER BY id`
          expect(Number(links[0]!.expires_at)).toBe(expires)
          expect(links[1]!.expires_at).toBeNull()
          const rows = yield* sql<{ id: string }>`
            SELECT t.id FROM kiln_tag t JOIN kiln_security_policy_exclusion e
              ON e.target='tag' AND e.subject=t.id
              JOIN kiln_security_policy p ON p.id=e.policy_id
            WHERE p.target='all'
          `
          expect(rows).toHaveLength(1)
          expect(rows[0]!.id).not.toBe("original")
          yield* sql`DELETE FROM kiln_security_policy`
          yield* applyMigrations(migrations)
          expect(yield* sql`SELECT id FROM kiln_security_policy`).toHaveLength(
            0
          )
        }),
      schemaBuildTimeout
    )

    it.effect(
      "settles what leaned on a preferred destination before dropping it",
      () =>
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient
          yield* dropAllTables
          yield* applyMigrations(
            migrations.filter((migration) => migration.id <= 53)
          )
          const relay = "r".repeat(43)
          // In the format destinations take now, which a later migration
          // moves an older ID to: this one is about who chose it.
          const storage = "d".repeat(12)
          const preferred = "a".repeat(40)
          const unset = "b".repeat(40)
          const chosen = "c".repeat(40)
          const options = (deleteSource: unknown, backup: unknown = null) =>
            JSON.stringify({ backup, deleteSource })
          const operationInput = (instanceId: string, moved: string) =>
            JSON.stringify({
              options: JSON.parse(moved),
              source: { instanceId, name: "Survival", relayId: relay },
            })

          yield* sql`SET FOREIGN_KEY_CHECKS = 0`
          yield* sql`INSERT INTO kiln_backup_storage
              (id, name, endpoint, region, bucket, access_key_id_ciphertext,
               secret_access_key_ciphertext, created_at, updated_at)
            VALUES (${storage}, 'Bucket', 'https://s3.example.test',
                    'us-east-1', 'backups', 'x', 'x', 0, 0)`
          yield* sql`INSERT INTO kiln_backup_policy
              (relay_id, target_kind, target_id, storage_id, exclude_patterns,
               created_at, updated_at)
            VALUES (${relay}, 'instance', ${preferred}, ${storage}, '[]', 0, 0)`
          const moves = [
            ["preferred", preferred, options({}, {})],
            ["unset", unset, options({})],
            ["chosen", chosen, options({ storageId: storage })],
            ["kept", preferred, options(null)],
          ] as const
          for (const [id, instanceId, moved] of moves) {
            yield* sql`INSERT INTO kiln_server_migration
                (id, requested_by, actor, mode, source_relay_id,
                 source_instance_id, source_name, destination_relay_id,
                 destination_instance_id, destination_name, create_key,
                 options, state, step, created_at, updated_at)
              VALUES (${id}, 'someone', '{}', 'migrate', ${relay},
                      ${instanceId}, 'Survival', ${relay}, ${"d".repeat(40)},
                      'Copy', ${id}, ${moved}, 'running', 'copy', 0, 0)`
            yield* sql`INSERT INTO kiln_operation
                (id, kind, version, input, state, created_at, updated_at)
              VALUES (${id}, 'server.migration', 1,
                      ${operationInput(instanceId, moved)}, 'running', 0, 0)`
          }
          const step = { destination: { kind: "local" } }
          yield* sql`INSERT INTO kiln_schedule_action
              (id, schedule_id, position, action_type, action_config,
               created_at)
            VALUES ('saved', 's', 0, 'backup', ${JSON.stringify(step)}, 0),
                   ('bare', 's', 1, 'backup', '{"name":"Nightly"}', 0),
                   ('other', 's', 2, 'wait', '{"seconds":5}', 0)`
          yield* sql`SET FOREIGN_KEY_CHECKS = 1`

          // Up to the schema it knew: a later one renames the copies' table.
          yield* applyMigrations(
            migrations.filter((migration) => migration.id < 93)
          )

          // Stopped after settling, with the column still there and saying
          // something else now: what was settled stays. Then run once more
          // with the column gone.
          yield* sql`ALTER TABLE kiln_backup_policy
            ADD COLUMN storage_id char(36) DEFAULT NULL`
          yield* explicitBackupDestinations.run
          yield* explicitBackupDestinations.run

          const json = (saved: unknown) =>
            (typeof saved === "string" ? JSON.parse(saved) : saved) as {
              backup?: { storageId?: string | null } | null
              deleteSource?: { storageId?: string | null } | null
              options?: { deleteSource?: { storageId?: string | null } | null }
            }
          const rows = yield* sql<{ id: string; options: unknown }>`
            SELECT id, options FROM kiln_server_migration ORDER BY id
          `
          expect(
            Object.fromEntries(
              rows.map((row) => [row.id, json(row.options).deleteSource])
            )
          ).toEqual({
            chosen: { storageId: storage },
            kept: null,
            preferred: { storageId: storage },
            unset: { storageId: null },
          })
          expect(
            json(rows.find((row) => row.id === "preferred")?.options).backup
          ).toEqual({ storageId: storage })
          // The running steps read the operation's own copy.
          const operations = yield* sql<{ id: string; input: unknown }>`
            SELECT id, input FROM kiln_operation
             WHERE kind = 'server.migration' ORDER BY id
          `
          expect(
            Object.fromEntries(
              operations.map((row) => [
                row.id,
                json(row.input).options?.deleteSource,
              ])
            )
          ).toEqual({
            chosen: { storageId: storage },
            kept: null,
            preferred: { storageId: storage },
            unset: { storageId: null },
          })

          const actions = yield* sql<{ id: string; action_config: unknown }>`
            SELECT id, action_config FROM kiln_schedule_action ORDER BY id
          `
          expect(
            Object.fromEntries(
              actions.map((row) => [
                row.id,
                typeof row.action_config === "string"
                  ? JSON.parse(row.action_config)
                  : row.action_config,
              ])
            )
          ).toEqual({
            bare: { destination: { kind: "local" }, name: "Nightly" },
            other: { seconds: 5 },
            saved: step,
          })

          const [column] = yield* sql<{ count: number }>`
            SELECT COUNT(*) AS count FROM information_schema.columns
             WHERE table_schema = DATABASE()
               AND table_name = 'kiln_backup_policy'
               AND column_name = 'storage_id'
          `
          expect(Number(column?.count)).toBe(0)
        }),
      schemaBuildTimeout
    )

    describe("an update whose migration doesn't finish", () => {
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
      const notification = (id: string, kind: string) => ({
        created_at: 1,
        data: "{}",
        id,
        kind,
        read_at: null,
        source_key: `${kind}:${id}`,
        user_id: "user-a",
      })
      // Changes the schema and rows the way a migration can before it
      // stops: a new column, a new table, rows changed and deleted.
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
      const migrated = Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        yield* dropAllTables
        yield* applyMigrations(migrations)
        yield* sql`INSERT INTO kiln_notification ${sql.insert([
          notification("a", "app.deployed"),
          notification("b", "kiln.updated"),
        ])}`
        // An expression default, as MySQL marks DEFAULT_GENERATED, keeps
        // the value it was given.
        yield* sql`CREATE TABLE kiln_dated (
          id int PRIMARY KEY,
          at timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
        )`
        yield* sql`INSERT INTO kiln_dated VALUES (1, '2020-01-02 03:04:05.000')`
        return yield* database
      })

      it.effect(
        "puts the database back when a migration fails",
        () =>
          Effect.gen(function* () {
            const before = yield* migrated

            const exit = yield* Effect.exit(
              applyMigrations([
                ...migrations,
                halfDone(Effect.fail(new Error("broken migration"))),
              ])
            )

            expect(exit._tag).toBe("Failure")
            expect(yield* database).toEqual(before)
          }),
        schemaBuildTimeout
      )

      it.effect(
        "puts it back on the next start when the process stopped",
        () =>
          Effect.gen(function* () {
            const before = yield* migrated
            yield* Effect.exit(
              applyMigrations([...migrations, halfDone(Effect.interrupt)])
            )

            // The release it rolled back to starts.
            yield* applyMigrations(migrations)

            expect(yield* database).toEqual(before)
          }),
        schemaBuildTimeout
      )
    })

    it.effect(
      "drops reading the Relay's own state from grants, presets and Relay clients, so they still load",
      () =>
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient
          yield* dropAllTables
          // As a Hearth left it while the Relay's state had a tab, and a
          // permission, of its own.
          yield* applyMigrations(
            migrations.filter((migration) => migration.id <= 89)
          )
          const relayId = "1".repeat(12)
          yield* insertRelay(relayId, {
            client_actions: JSON.stringify([
              "relay.read",
              "relay.database.read",
              "relay.files.read",
            ]),
            client_role: "custom",
          })
          const selections = (
            owner: Record<string, string>,
            keys: ReadonlyArray<string>
          ) =>
            keys.map((key) => ({
              ...owner,
              selection_kind: key.endsWith(".all")
                ? "collection"
                : "permission",
              selection_key: key,
            }))
          const grant = Effect.fnUntraced(function* (
            id: string,
            keys: ReadonlyArray<string>
          ) {
            yield* insertUser(id)
            yield* insertGrant({
              id,
              relayId,
              resourceId: relayId,
              resourceType: "relay",
              userId: id,
            })
            yield* insertRows(
              "access_selection",
              selections({ access_id: id }, keys)
            )
          })
          yield* grant("host", ["relay.database.read", "relay.files.read"])
          yield* grant("block", ["relay.database.all", "relay.logs.all"])
          yield* grant("state", ["relay.database.read"])
          yield* insertRows("permission_preset", {
            created_at: 1,
            id: "preset",
            name: "Relay operator",
            relay_id: relayId,
            resource_id: relayId,
            resource_type: "relay",
            updated_at: 1,
          })
          yield* insertRows(
            "preset_selection",
            selections({ preset_id: "preset" }, [
              "relay.database.read",
              "relay.terminal",
            ])
          )

          yield* applyMigrations(migrations)

          const selected = (table: string, owner: string, id: string) =>
            sql<{ key: string }>`
              SELECT selection_key AS \`key\` FROM ${sql(databaseTableName(table))}
               WHERE ${sql(owner)} = ${id} ORDER BY selection_key
            `.pipe(Effect.map((rows) => rows.map((row) => row.key)))
          const granted = (id: string) =>
            selected("access_selection", "access_id", id)
          expect(yield* granted("host")).toEqual(["relay.files.read"])
          expect(yield* granted("block")).toEqual(["relay.logs.all"])
          expect(yield* granted("state")).toEqual([])
          expect(
            yield* selected("preset_selection", "preset_id", "preset")
          ).toEqual(["relay.terminal"])

          // What was stored now loads, with everything else it allowed.
          const loaded = (keys: ReadonlyArray<string>) =>
            expandStoredSelections(
              keys.map((key) => ({
                key,
                kind: key.endsWith(".all") ? "collection" : "permission",
              })),
              "relay"
            )
          expect(loaded(yield* granted("host"))).toEqual(
            expect.arrayContaining(["relay.read", "relay.files.read"])
          )
          expect(loaded(yield* granted("block"))).toEqual(
            expect.arrayContaining(["relay.read", "relay.logs.read"])
          )

          const [relay] = yield* sql<{ actions: unknown }>`
            SELECT client_actions AS actions
              FROM ${sql(databaseTableName("relay"))} WHERE id = ${relayId}
          `
          expect(
            typeof relay?.actions === "string"
              ? JSON.parse(relay.actions)
              : relay?.actions
          ).toEqual(["relay.read", "relay.files.read"])
        }),
      schemaBuildTimeout
    )

    // An incremental step backed up game servers alone, whatever it named. It
    // would now take the rest, which no one was checked for when it was saved.
    it.effect(
      "keeps an incremental backup step to the game servers it backed up",
      () =>
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient
          yield* dropAllTables
          yield* applyMigrations(
            migrations.filter((migration) => migration.id <= 100)
          )
          const relayId = "1".repeat(12)
          const schedules = { mixed: "5".repeat(36), servers: "6".repeat(36) }
          const steps = {
            mixed: "7".repeat(36),
            named: "8".repeat(36),
            servers: "9".repeat(36),
          }
          const target = (scheduleId: string, kind: string, id: string) =>
            insertRows("schedule_target", {
              created_at: 1,
              relay_id: relayId,
              schedule_id: scheduleId,
              target_id: id,
              target_kind: kind,
              target_name: kind,
            })
          const step = (
            id: string,
            scheduleId: string,
            position: number,
            config: object
          ) =>
            insertRows("schedule_action", {
              action_config: JSON.stringify({
                mode: "incremental",
                type: "backup",
                ...config,
              }),
              action_type: "backup",
              created_at: 1,
              id,
              position,
              schedule_id: scheduleId,
            })
          yield* sql`SET FOREIGN_KEY_CHECKS = 0`
          yield* target(schedules.mixed, "instance", "a".repeat(12))
          yield* target(schedules.mixed, "database", "d".repeat(12))
          yield* target(schedules.servers, "instance", "a".repeat(12))
          yield* step(steps.mixed, schedules.mixed, 0, {})
          yield* step(steps.named, schedules.mixed, 1, {
            targetKeys: [
              `${relayId}:database:${"d".repeat(12)}`,
              `${relayId}:instance:${"a".repeat(12)}`,
            ],
          })
          yield* step(steps.servers, schedules.servers, 0, {})

          yield* applyMigrations(migrations)

          yield* sql`SET FOREIGN_KEY_CHECKS = 1`
          const kept = yield* sql<{ config: unknown; id: string }>`
            SELECT id, action_config AS config
              FROM ${sql(databaseTableName("schedule_action"))} ORDER BY id
          `
          expect(
            kept.map(({ config, id }) => [
              id,
              (
                (typeof config === "string" ? JSON.parse(config) : config) as {
                  targetKeys?: Array<string>
                }
              ).targetKeys,
            ])
          ).toEqual([
            [steps.mixed, [`${relayId}:instance:${"a".repeat(12)}`]],
            [steps.named, [`${relayId}:instance:${"a".repeat(12)}`]],
            [steps.servers, undefined],
          ])
        }),
      schemaBuildTimeout
    )

    // A destination's ID is in its backups, the schedules that back up to
    // it and the keys it is encrypted with. Moving it to a 12-character ID
    // has to carry all of them, or backups stop finding their bucket.
    it.effect(
      "gives a backup destination its 12-character ID everywhere it is named, its keys still readable",
      () =>
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient
          const secrets = `1:${"k".repeat(32)}`
          vi.stubEnv("BETTER_AUTH_SECRETS", secrets)
          const keyring = parseSecretKeyring(secrets)
          const old = "0f1e2d3c-4b5a-4978-8695-a4b3c2d1e0f9"
          const next = yield* Effect.promise(() =>
            migratedBackupDestinationId(old)
          )
          const relayId = "a".repeat(12)
          const backupId = "11111111-1111-4111-8111-111111111111"
          const purpose = (id: string, field: string) =>
            `kiln-backup-storage:${id}:${field}`
          yield* dropAllTables
          yield* applyMigrations(
            migrations.filter((migration) => migration.id <= 91)
          )
          yield* insertUser("owner")
          yield* insertRelay(relayId)
          yield* insertBackupStorage(old, {
            // A folder someone named after the destination.
            object_prefix: `team/${old}`,
            access_key_id_ciphertext: encryptWithKeyring(
              "AKIAEXAMPLE",
              keyring,
              purpose(old, "access-key-id")
            ),
            secret_access_key_ciphertext: encryptWithKeyring(
              "s3-secret",
              keyring,
              purpose(old, "secret-access-key")
            ),
          })
          yield* insertBackup(backupId, {
            object_key: `team/${old}/backup.zip`,
            relay_id: relayId,
            storage_id: old,
          })
          yield* insertRows("backup_artifact", {
            backup_id: backupId,
            created_at: 1,
            destination_key: old,
            id: "22222222-2222-4222-8222-222222222222",
            status: "available",
            storage_id: old,
            updated_at: 1,
          })
          yield* insertRows("backup_repository", {
            created_at: 1,
            id: "33333333-3333-4333-8333-333333333333",
            object_prefix: `team/${old}/restic/one`,
            password_ciphertext: "repository-password",
            relay_id: relayId,
            storage_id: old,
            storage_key: old,
            target_id: "instance-one",
            target_kind: "instance",
          })
          const scheduleId = "44444444-4444-4444-8444-444444444444"
          yield* insertRows("schedule", {
            created_at: 1,
            created_by: "owner",
            cron_expression: "0 3 * * *",
            id: scheduleId,
            name: "Nightly",
            updated_at: 1,
          })
          yield* insertRows("schedule_action", {
            action_config: JSON.stringify({
              destination: { kind: "storage", storageId: old },
              type: "backup",
            }),
            action_type: "backup",
            created_at: 1,
            id: "55555555-5555-4555-8555-555555555555",
            position: 0,
            schedule_id: scheduleId,
          })

          yield* applyMigrations(migrations)
          // Again, as after a crash: there is nothing left to move.
          yield* backupDestinationIds.run

          const one = <T extends object>(name: string) =>
            Effect.map(
              sql<T>`SELECT * FROM ${sql(databaseTableName(name))}`,
              (rows) => rows[0]!
            )
          const destination = yield* one<{
            access_key_id_ciphertext: string
            id: string
            kind: string
            secret_access_key_ciphertext: string
          }>("backup_storage")
          // Where things are in the bucket stays, even a folder that holds
          // the old ID: the objects there don't move.
          expect(destination).toMatchObject({
            id: next,
            kind: "s3",
            object_prefix: `team/${old}`,
          })
          expect(next).toMatch(/^[a-f0-9]{12}$/u)
          expect(
            decryptWithKeyring(
              destination.secret_access_key_ciphertext,
              keyring,
              purpose(next, "secret-access-key")
            ).plaintext
          ).toBe("s3-secret")
          expect(
            decryptWithKeyring(
              destination.access_key_id_ciphertext,
              keyring,
              purpose(next, "access-key-id")
            ).plaintext
          ).toBe("AKIAEXAMPLE")
          expect(yield* one("backup")).toMatchObject({
            object_key: `team/${old}/backup.zip`,
            storage_id: next,
          })
          expect(yield* one("backup_artifact")).toMatchObject({
            destination_key: next,
            storage_id: next,
          })
          expect(yield* one("backup_repository")).toMatchObject({
            object_prefix: `team/${old}/restic/one`,
            storage_id: next,
            storage_key: next,
          })
          const step = yield* one<{ action_config: unknown }>("schedule_action")
          expect(
            typeof step.action_config === "string"
              ? JSON.parse(step.action_config)
              : step.action_config
          ).toMatchObject({ destination: { storageId: next } })
          // Reserved where instances are, so no Relay can come to hold it.
          expect(
            yield* sql<{ kind: string; legacy_id: string }>`
              SELECT kind, legacy_id FROM kiln_instance_id WHERE id = ${next}
            `
          ).toEqual([{ kind: "destination", legacy_id: old }])
          vi.unstubAllEnvs()
        }),
      schemaBuildTimeout
    )

    it.effect(
      "removes a Relay's own ID from the game servers, and no real one",
      () =>
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient
          const relayId = "1".repeat(12)
          const serverId = "a".repeat(12)
          const file = (rootId: string, instanceId: string | null) => ({
            created_at: 1,
            instance_id: instanceId,
            last_viewed_at: 1,
            path: "file",
            path_hash: "f".repeat(64),
            pinned: true,
            relay_id: relayId,
            root_id: rootId,
            updated_at: 1,
          })
          yield* dropAllTables
          yield* applyMigrations(
            migrations.filter((migration) => migration.id <= 96)
          )
          yield* insertRelay(relayId)
          // A server being created has no details yet either.
          yield* insertInstance(relayId, serverId)
          yield* insertInstance(relayId, relayId)
          yield* insertRows("file_activity", [
            file(relayId, relayId),
            file(serverId, serverId),
            file(`relay:${relayId}`, null),
          ])

          yield* applyMigrations(migrations)

          expect(yield* sql`SELECT instance_id FROM kiln_instance`).toEqual([
            { instance_id: serverId },
          ])
          expect(
            yield* sql`SELECT root_id FROM kiln_file_activity ORDER BY root_id`
          ).toEqual([{ root_id: serverId }, { root_id: `relay:${relayId}` }])
        }),
      schemaBuildTimeout
    )
  })
})
