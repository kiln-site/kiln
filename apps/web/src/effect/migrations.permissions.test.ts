import { expect, layer } from "@effect/vitest"
import { Effect } from "effect"
import { SqlClient } from "effect/sql"

import { databaseTableName } from "@/lib/database-config"
import { migrations } from "@/migrations"
import { expandStoredSelections } from "@/lib/resource-permissions"
import {
  describeMysql,
  dropAllTables,
  schemaBuildTimeout,
  testDatabaseClient,
} from "@/test/database"
import { insertGrant, insertRelay, insertRows, insertUser } from "@/test/seed"

import { applyMigrations } from "./migrations"

describeMysql("permission migrations", () => {
  // Drops and rebuilds tables, so it gets a database of its own.
  layer(testDatabaseClient(`${process.env.DB_NAME}_migrations_permissions`))(
    (it) => {
      it.effect(
        "keeps what people could do to an App's files, as the file permissions every instance takes",
        () =>
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient
            yield* dropAllTables
            // As a Hearth left it while an App's files had permissions of
            // their own.
            yield* applyMigrations(
              migrations.filter((migration) => migration.id <= 60)
            )
            const relayId = "1".repeat(12)
            yield* insertRelay(relayId, {
              client_actions: JSON.stringify([
                "app.read",
                "app.files.read",
                "app.files.upload",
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
            const grants = {
              reader: ["app.files.read"],
              writer: ["app.files.write", "instance.files.write"],
              files: ["app.files.all"],
              apps: ["app.all"],
            }
            // Each a different person's grant on the Relay.
            for (const [id, keys] of Object.entries(grants)) {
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
            }
            // On one game server an App permission never did anything.
            yield* insertUser("server")
            yield* insertGrant({
              id: "server",
              relayId,
              resourceId: "5".repeat(12),
              resourceType: "instance",
              userId: "server",
            })
            yield* insertRows(
              "access_selection",
              selections({ access_id: "server" }, [
                "app.files.write",
                "instance.console.read",
              ])
            )
            yield* insertRows("permission_preset", {
              created_at: 1,
              id: "preset",
              name: "App files",
              relay_id: relayId,
              resource_id: relayId,
              resource_type: "relay",
              updated_at: 1,
            })
            yield* insertRows(
              "preset_selection",
              selections({ preset_id: "preset" }, ["app.files.read"])
            )

            yield* applyMigrations(migrations)

            const selected = (table: string, owner: string, id: string) =>
              sql<{ key: string }>`
              SELECT selection_key AS \`key\` FROM ${sql(databaseTableName(table))}
               WHERE ${sql(owner)} = ${id} ORDER BY selection_key
            `.pipe(Effect.map((rows) => rows.map((row) => row.key)))
            const granted = (id: string) =>
              selected("access_selection", "access_id", id)
            expect(yield* granted("reader")).toEqual(["instance.files.read"])
            expect(yield* granted("writer")).toEqual([
              "instance.files.delete",
              "instance.files.write",
            ])
            expect(yield* granted("files")).toEqual([
              "instance.files.delete",
              "instance.files.write",
            ])
            // Selecting every App permission also covered an App's power,
            // deploying it, and its shell.
            expect(yield* granted("apps")).toEqual([
              "app.all",
              "instance.deploy",
              "instance.files.delete",
              "instance.files.write",
              "instance.limits.write",
              "instance.network.write",
              "instance.power.kill",
              "instance.terminal",
            ])
            expect(yield* granted("server")).toEqual(["instance.console.read"])
            expect(
              yield* selected("preset_selection", "preset_id", "preset")
            ).toEqual(["instance.files.read"])

            // What was stored now loads, and reaches an App's files and the
            // App itself.
            const apps = expandStoredSelections(
              (yield* granted("apps")).map((key) => ({
                key,
                kind: key.endsWith(".all") ? "collection" : "permission",
              })),
              "relay"
            )
            expect(apps).toEqual(
              expect.arrayContaining([
                "app.manage",
                "app.read",
                "instance.files.read",
                "instance.files.write",
                "instance.files.delete",
              ])
            )

            const [relay] = yield* sql<{ actions: unknown }>`
            SELECT client_actions AS actions
              FROM ${sql(databaseTableName("relay"))} WHERE id = ${relayId}
          `
            expect(
              typeof relay?.actions === "string"
                ? JSON.parse(relay.actions)
                : relay?.actions
            ).toEqual([
              "app.read",
              "instance.files.list",
              "instance.files.read",
              "instance.files.upload",
            ])
          }),
        schemaBuildTimeout
      )

      it.effect(
        "keeps who could power a database or an App, as the power permissions every instance takes",
        () =>
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient
            yield* dropAllTables
            // As a Hearth left it while a database's power had a permission
            // of its own and an App's went with configuring it.
            yield* applyMigrations(
              migrations.filter((migration) => migration.id <= 61)
            )
            const relayId = "1".repeat(12)
            const databaseId = "2".repeat(12)
            yield* insertRelay(relayId, {
              client_actions: JSON.stringify([
                "database.read",
                "database.power",
                "app.manage",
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
              resourceType: "database" | "instance" | "relay",
              resourceId: string,
              keys: ReadonlyArray<string>
            ) {
              yield* insertUser(id)
              yield* insertGrant({
                id,
                relayId,
                resourceId,
                resourceType,
                userId: id,
              })
              yield* insertRows(
                "access_selection",
                selections({ access_id: id }, keys)
              )
            })
            yield* grant("databases", "relay", relayId, [
              "database.power",
              "database.logs.read",
            ])
            yield* grant("block", "relay", relayId, ["database.power.all"])
            yield* grant("apps", "relay", relayId, ["app.manage"])
            yield* grant("observer", "relay", relayId, ["app.logs.read"])
            yield* grant("database", "database", databaseId, ["database.power"])
            // On one game server a database permission never did anything.
            yield* grant("server", "instance", "5".repeat(12), [
              "database.power",
              "database.power.all",
              "instance.console.read",
            ])
            yield* insertRows("permission_preset", {
              created_at: 1,
              id: "preset",
              name: "Database power",
              relay_id: relayId,
              resource_id: databaseId,
              resource_type: "database",
              updated_at: 1,
            })
            yield* insertRows(
              "preset_selection",
              selections({ preset_id: "preset" }, ["database.power"])
            )

            yield* applyMigrations(migrations)

            const selected = (table: string, owner: string, id: string) =>
              sql<{ key: string }>`
              SELECT selection_key AS \`key\` FROM ${sql(databaseTableName(table))}
               WHERE ${sql(owner)} = ${id} ORDER BY selection_key
            `.pipe(Effect.map((rows) => rows.map((row) => row.key)))
            const granted = (id: string) =>
              selected("access_selection", "access_id", id)
            expect(yield* granted("databases")).toEqual([
              "instance.logs.read",
              "instance.power.kill",
            ])
            expect(yield* granted("block")).toEqual(["instance.power.kill"])
            expect(yield* granted("apps")).toEqual([
              "app.manage",
              "instance.deploy",
              "instance.limits.write",
              "instance.network.write",
              "instance.power.kill",
            ])
            expect(yield* granted("observer")).toEqual(["instance.logs.read"])
            expect(yield* granted("database")).toEqual(["instance.power.kill"])
            expect(yield* granted("server")).toEqual(["instance.console.read"])
            expect(
              yield* selected("preset_selection", "preset_id", "preset")
            ).toEqual(["instance.power.kill"])

            // What was stored now loads, and still starts and stops.
            const loaded = (
              keys: ReadonlyArray<string>,
              scope: "database" | "relay"
            ) =>
              expandStoredSelections(
                keys.map((key) => ({
                  key,
                  kind: key.endsWith(".all") ? "collection" : "permission",
                })),
                scope
              )
            expect(loaded(yield* granted("database"), "database")).toEqual(
              expect.arrayContaining([
                "database.read",
                "instance.power.start",
                "instance.power.stop",
                "instance.power.restart",
                "instance.power.kill",
              ])
            )
            expect(loaded(yield* granted("apps"), "relay")).toEqual(
              expect.arrayContaining([
                "app.manage",
                "app.read",
                "instance.power.start",
                "instance.power.kill",
              ])
            )

            const [relay] = yield* sql<{ actions: unknown }>`
            SELECT client_actions AS actions
              FROM ${sql(databaseTableName("relay"))} WHERE id = ${relayId}
          `
            expect(
              typeof relay?.actions === "string"
                ? JSON.parse(relay.actions)
                : relay?.actions
            ).toEqual([
              "database.read",
              "instance.power.start",
              "instance.power.stop",
              "instance.power.restart",
              "instance.power.kill",
              "app.manage",
              "instance.network.write",
              "instance.limits.write",
              "instance.deploy",
            ])
          }),
        schemaBuildTimeout
      )

      it.effect(
        "keeps who could deploy an App, reinstall a game server or replace a database's container, as the deploy permission every instance takes",
        () =>
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient
            yield* dropAllTables
            // As a Hearth left it while deploying an App went with
            // configuring it, and reinstalling a game server with changing
            // its configuration.
            yield* applyMigrations(
              migrations.filter((migration) => migration.id <= 62)
            )
            const relayId = "1".repeat(12)
            const databaseId = "2".repeat(12)
            const serverId = "5".repeat(12)
            yield* insertRelay(relayId, {
              client_actions: JSON.stringify([
                "database.read",
                "instance.create",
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
              resourceType: "database" | "instance" | "relay",
              resourceId: string,
              keys: ReadonlyArray<string>
            ) {
              yield* insertUser(id)
              yield* insertGrant({
                id,
                relayId,
                resourceId,
                resourceType,
                userId: id,
              })
              yield* insertRows(
                "access_selection",
                selections({ access_id: id }, keys)
              )
            })
            yield* grant("apps", "relay", relayId, ["app.manage"])
            yield* grant("everyApp", "relay", relayId, ["app.all"])
            yield* grant("server", "instance", serverId, [
              "instance.configuration.write",
            ])
            yield* grant("limits", "database", databaseId, [
              "database.limits.write",
            ])
            yield* grant("observer", "relay", relayId, [
              "app.logs.read",
              "instance.configuration.read",
            ])
            // On one database a game server's configuration never did
            // anything.
            yield* grant("stray", "database", databaseId, [
              "instance.configuration.write",
              "database.logs.read",
            ])
            yield* insertRows("permission_preset", {
              created_at: 1,
              id: "preset",
              name: "Server configuration",
              relay_id: relayId,
              resource_id: serverId,
              resource_type: "instance",
              updated_at: 1,
            })
            yield* insertRows(
              "preset_selection",
              selections({ preset_id: "preset" }, [
                "instance.configuration.all",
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
            expect(yield* granted("apps")).toEqual([
              "app.manage",
              "instance.deploy",
              "instance.limits.write",
              "instance.network.write",
            ])
            expect(yield* granted("everyApp")).toEqual([
              "app.all",
              "instance.deploy",
              "instance.limits.write",
              "instance.network.write",
              "instance.terminal",
            ])
            expect(yield* granted("server")).toEqual([
              "instance.configuration.write",
              "instance.deploy",
            ])
            // Its limits permission has since become every instance's.
            expect(yield* granted("limits")).toEqual([
              "instance.deploy",
              "instance.limits.write",
            ])
            expect(yield* granted("observer")).toEqual([
              "instance.configuration.read",
              "instance.logs.read",
            ])
            expect(yield* granted("stray")).toEqual([
              "instance.configuration.write",
              "instance.logs.read",
            ])
            expect(
              yield* selected("preset_selection", "preset_id", "preset")
            ).toEqual([
              "instance.configuration.all",
              "instance.deploy",
              "instance.limits.write",
            ])

            // What was stored now loads, and deploys what it could before.
            const loaded = (
              keys: ReadonlyArray<string>,
              scope: "database" | "instance" | "relay"
            ) =>
              expandStoredSelections(
                keys.map((key) => ({
                  key,
                  kind: key.endsWith(".all") ? "collection" : "permission",
                })),
                scope
              )
            expect(loaded(yield* granted("limits"), "database")).toEqual(
              expect.arrayContaining(["database.read", "instance.deploy"])
            )
            expect(loaded(yield* granted("server"), "instance")).toEqual(
              expect.arrayContaining(["instance.read", "instance.deploy"])
            )
            expect(loaded(yield* granted("apps"), "relay")).toEqual(
              expect.arrayContaining([
                "app.manage",
                "app.read",
                "instance.deploy",
              ])
            )

            const [relay] = yield* sql<{ actions: unknown }>`
            SELECT client_actions AS actions
              FROM ${sql(databaseTableName("relay"))} WHERE id = ${relayId}
          `
            expect(
              typeof relay?.actions === "string"
                ? JSON.parse(relay.actions)
                : relay?.actions
            ).toEqual([
              "database.read",
              "instance.create",
              "instance.limits.write",
              "instance.deploy",
            ])
          }),
        schemaBuildTimeout
      )

      it.effect(
        "keeps who could change a database's or an App's limits, as the limits permission every instance takes",
        () =>
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient
            yield* dropAllTables
            // As a Hearth left it while a database's limits had a permission
            // of their own and an App's went with configuring it.
            yield* applyMigrations(
              migrations.filter((migration) => migration.id <= 64)
            )
            const relayId = "1".repeat(12)
            const databaseId = "2".repeat(12)
            const serverId = "5".repeat(12)
            yield* insertRelay(relayId, {
              client_actions: JSON.stringify([
                "database.read",
                "database.create",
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
              resourceType: "database" | "instance" | "relay",
              resourceId: string,
              keys: ReadonlyArray<string>
            ) {
              yield* insertUser(id)
              yield* insertGrant({
                id,
                relayId,
                resourceId,
                resourceType,
                userId: id,
              })
              yield* insertRows(
                "access_selection",
                selections({ access_id: id }, keys)
              )
            })
            yield* grant("database", "database", databaseId, [
              "database.limits.write",
            ])
            yield* grant("block", "relay", relayId, ["database.limits.all"])
            yield* grant("apps", "relay", relayId, ["app.manage"])
            // A game server's limits came with reading its configuration,
            // and with selecting all of it.
            yield* grant("server", "instance", serverId, [
              "instance.limits.write",
            ])
            yield* grant("configuration", "instance", serverId, [
              "instance.configuration.all",
            ])
            yield* grant("observer", "relay", relayId, ["database.logs.read"])

            yield* applyMigrations(migrations)

            const granted = (id: string) =>
              sql<{ key: string }>`
              SELECT selection_key AS \`key\`
                FROM ${sql(databaseTableName("access_selection"))}
               WHERE access_id = ${id} ORDER BY selection_key
            `.pipe(Effect.map((rows) => rows.map((row) => row.key)))
            expect(yield* granted("database")).toEqual([
              "instance.limits.write",
            ])
            expect(yield* granted("block")).toEqual(["instance.limits.write"])
            expect(yield* granted("apps")).toEqual([
              "app.manage",
              "instance.limits.write",
              "instance.network.write",
            ])
            expect(yield* granted("server")).toEqual([
              "instance.configuration.read",
              "instance.limits.write",
            ])
            expect(yield* granted("configuration")).toEqual([
              "instance.configuration.all",
              "instance.limits.write",
            ])
            expect(yield* granted("observer")).toEqual(["instance.logs.read"])

            // What was stored now loads, and changes the limits it could.
            const loaded = (
              keys: ReadonlyArray<string>,
              scope: "database" | "instance" | "relay"
            ) =>
              expandStoredSelections(
                keys.map((key) => ({
                  key,
                  kind: key.endsWith(".all") ? "collection" : "permission",
                })),
                scope
              )
            expect(loaded(yield* granted("database"), "database")).toEqual(
              expect.arrayContaining(["database.read", "instance.limits.write"])
            )
            expect(loaded(yield* granted("server"), "instance")).toEqual(
              expect.arrayContaining([
                "instance.configuration.read",
                "instance.limits.write",
              ])
            )

            const [relay] = yield* sql<{ actions: unknown }>`
            SELECT client_actions AS actions
              FROM ${sql(databaseTableName("relay"))} WHERE id = ${relayId}
          `
            expect(
              typeof relay?.actions === "string"
                ? JSON.parse(relay.actions)
                : relay?.actions
            ).toEqual([
              "database.read",
              "database.create",
              "instance.limits.write",
            ])
          }),
        schemaBuildTimeout
      )

      it.effect(
        "keeps who could save an App's web routes, as the network permission every instance takes",
        () =>
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient
            yield* dropAllTables
            // As a Hearth left it while saving an App's web routes went with
            // configuring it.
            yield* applyMigrations(
              migrations.filter((migration) => migration.id <= 72)
            )
            const relayId = "1".repeat(12)
            const serverId = "5".repeat(12)
            yield* insertRelay(relayId, {
              client_actions: JSON.stringify(["app.read", "app.manage"]),
              client_role: "custom",
            })
            const grant = Effect.fnUntraced(function* (
              id: string,
              resourceType: "instance" | "relay",
              resourceId: string,
              keys: ReadonlyArray<string>
            ) {
              yield* insertUser(id)
              yield* insertGrant({
                id,
                relayId,
                resourceId,
                resourceType,
                userId: id,
              })
              yield* insertRows(
                "access_selection",
                keys.map((key) => ({
                  access_id: id,
                  selection_kind: key.endsWith(".all")
                    ? "collection"
                    : "permission",
                  selection_key: key,
                }))
              )
            })
            yield* grant("configures", "relay", relayId, ["app.manage"])
            yield* grant("everything", "relay", relayId, ["app.all"])
            // Seeing Apps never saved their routes, and a game server's
            // network already took this.
            yield* grant("viewer", "relay", relayId, ["app.read"])
            yield* grant("server", "instance", serverId, [
              "instance.network.read",
            ])

            yield* applyMigrations(migrations)

            const granted = (id: string) =>
              sql<{ key: string }>`
              SELECT selection_key AS \`key\`
                FROM ${sql(databaseTableName("access_selection"))}
               WHERE access_id = ${id} ORDER BY selection_key
            `.pipe(Effect.map((rows) => rows.map((row) => row.key)))
            expect(yield* granted("configures")).toEqual([
              "app.manage",
              "instance.network.write",
            ])
            expect(yield* granted("everything")).toEqual([
              "app.all",
              "instance.network.write",
              "instance.terminal",
            ])
            expect(yield* granted("viewer")).toEqual(["app.read"])
            expect(yield* granted("server")).toEqual(["instance.network.read"])

            // What was stored now loads, and saves the routes it could.
            expect(
              expandStoredSelections(
                (yield* granted("configures")).map((key) => ({
                  key,
                  kind: "permission" as const,
                })),
                "relay"
              )
            ).toEqual(
              expect.arrayContaining(["app.manage", "instance.network.write"])
            )

            const [relay] = yield* sql<{ actions: unknown }>`
            SELECT client_actions AS actions
              FROM ${sql(databaseTableName("relay"))} WHERE id = ${relayId}
          `
            expect(
              typeof relay?.actions === "string"
                ? JSON.parse(relay.actions)
                : relay?.actions
            ).toEqual(["app.read", "app.manage", "instance.network.write"])
          }),
        schemaBuildTimeout
      )

      it.effect(
        "keeps who could open an App's or a database's shell, as the terminal permission every instance takes",
        () =>
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient
            yield* dropAllTables
            // As a Hearth left it while each kind's shell had a permission of
            // its own.
            yield* applyMigrations(
              migrations.filter((migration) => migration.id <= 75)
            )
            const relayId = "1".repeat(12)
            const databaseId = "6".repeat(12)
            yield* insertRelay(relayId, {
              client_actions: JSON.stringify([
                "app.read",
                "app.terminal",
                "database.dump.import",
              ]),
              client_role: "custom",
            })
            const grant = Effect.fnUntraced(function* (
              id: string,
              resourceType: "database" | "relay",
              resourceId: string,
              keys: ReadonlyArray<string>
            ) {
              yield* insertUser(id)
              yield* insertGrant({
                id,
                relayId,
                resourceId,
                resourceType,
                userId: id,
              })
              yield* insertRows(
                "access_selection",
                keys.map((key) => ({
                  access_id: id,
                  selection_kind: key.endsWith(".all")
                    ? "collection"
                    : "permission",
                  selection_key: key,
                }))
              )
            })
            yield* grant("app-shell", "relay", relayId, ["app.terminal"])
            yield* grant("every-app", "relay", relayId, ["app.all"])
            yield* grant("database-shell", "database", databaseId, [
              "database.read",
              "database.terminal",
            ])
            yield* grant("database-shells", "relay", relayId, [
              "database.terminal.all",
            ])
            yield* grant("viewer", "relay", relayId, ["app.read"])

            yield* applyMigrations(migrations)

            const granted = (id: string) =>
              sql<{ key: string }>`
              SELECT selection_key AS \`key\`
                FROM ${sql(databaseTableName("access_selection"))}
               WHERE access_id = ${id} ORDER BY selection_key
            `.pipe(Effect.map((rows) => rows.map((row) => row.key)))
            expect(yield* granted("app-shell")).toEqual(["instance.terminal"])
            expect(yield* granted("every-app")).toEqual([
              "app.all",
              "instance.terminal",
            ])
            expect(yield* granted("database-shell")).toEqual([
              "database.read",
              "instance.terminal",
            ])
            expect(yield* granted("database-shells")).toEqual([
              "instance.terminal",
            ])
            expect(yield* granted("viewer")).toEqual(["app.read"])

            // What was stored now loads, and opens the shell it could.
            expect(
              expandStoredSelections(
                [{ key: "app.all", kind: "collection" }],
                "relay"
              )
            ).not.toContain("instance.terminal")
            expect(
              expandStoredSelections(
                (yield* granted("database-shell")).map((key) => ({
                  key,
                  kind: "permission" as const,
                })),
                "database"
              )
            ).toContain("instance.terminal")

            // A database's shell took importing a dump on the Relay, which
            // stays for that and isn't widened to every shell there.
            const [relay] = yield* sql<{ actions: unknown }>`
            SELECT client_actions AS actions
              FROM ${sql(databaseTableName("relay"))} WHERE id = ${relayId}
          `
            expect(
              typeof relay?.actions === "string"
                ? JSON.parse(relay.actions)
                : relay?.actions
            ).toEqual(["app.read", "instance.terminal", "database.dump.import"])
          }),
        schemaBuildTimeout
      )

      it.effect(
        "keeps who could read an App's or a database's logs, as the logs permission every instance takes",
        () =>
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient
            yield* dropAllTables
            // As a Hearth left it while each kind's logs had a permission of
            // its own.
            yield* applyMigrations(
              migrations.filter((migration) => migration.id <= 76)
            )
            const relayId = "1".repeat(12)
            const databaseId = "6".repeat(12)
            yield* insertRelay(relayId, {
              client_actions: JSON.stringify([
                "app.read",
                "app.logs.read",
                "database.logs.read",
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
              resourceType: "database" | "relay",
              resourceId: string,
              keys: ReadonlyArray<string>
            ) {
              yield* insertUser(id)
              yield* insertGrant({
                id,
                relayId,
                resourceId,
                resourceType,
                userId: id,
              })
              yield* insertRows(
                "access_selection",
                selections({ access_id: id }, keys)
              )
            })
            yield* grant("app-logs", "relay", relayId, ["app.logs.read"])
            yield* grant("app-log-blocks", "relay", relayId, ["app.logs.all"])
            yield* grant("database-logs", "database", databaseId, [
              "database.read",
              "database.logs.read",
            ])
            yield* grant("database-log-blocks", "relay", relayId, [
              "database.logs.all",
            ])
            yield* grant("every-database", "database", databaseId, [
              "database.all",
            ])
            yield* insertRows("permission_preset", {
              created_at: 1,
              id: "preset",
              name: "Log readers",
              relay_id: relayId,
              resource_id: relayId,
              resource_type: "relay",
              updated_at: 1,
            })
            yield* insertRows(
              "preset_selection",
              selections({ preset_id: "preset" }, [
                "app.logs.read",
                "database.logs.read",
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
            expect(yield* granted("app-logs")).toEqual(["instance.logs.read"])
            expect(yield* granted("app-log-blocks")).toEqual([
              "instance.logs.read",
            ])
            expect(yield* granted("database-logs")).toEqual([
              "database.read",
              "instance.logs.read",
            ])
            expect(yield* granted("database-log-blocks")).toEqual([
              "instance.logs.read",
            ])
            expect(yield* granted("every-database")).toEqual(["database.all"])
            expect(
              yield* selected("preset_selection", "preset_id", "preset")
            ).toEqual(["instance.logs.read"])

            // What was stored now loads, and reads the logs it could.
            expect(
              expandStoredSelections(
                (yield* granted("database-logs")).map((key) => ({
                  key,
                  kind: "permission" as const,
                })),
                "database"
              )
            ).toContain("instance.logs.read")
            expect(
              expandStoredSelections(
                [{ key: "database.all", kind: "collection" }],
                "database"
              )
            ).toContain("instance.logs.read")
            expect(
              expandStoredSelections(
                [{ key: "app.all", kind: "collection" }],
                "relay"
              )
            ).toContain("instance.logs.read")

            const [relay] = yield* sql<{ actions: unknown }>`
            SELECT client_actions AS actions
              FROM ${sql(databaseTableName("relay"))} WHERE id = ${relayId}
          `
            expect(
              typeof relay?.actions === "string"
                ? JSON.parse(relay.actions)
                : relay?.actions
            ).toEqual(["app.read", "instance.logs.read"])
          }),
        schemaBuildTimeout
      )
    }
  )
})
