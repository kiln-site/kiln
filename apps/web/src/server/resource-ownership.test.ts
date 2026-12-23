import { assert, layer } from "@effect/vitest"
import { Effect } from "effect"

import { grantsAllowPermission } from "@/lib/access-control"
import { loadResourceGrantsEffect } from "@/lib/resource-permissions"
import { TestDatabase, describeMysql, resetDatabase } from "@/test/database"
import {
  insertInstance,
  insertRelay,
  insertRows,
  insertUser,
} from "@/test/seed"

const now = Date.UTC(2026, 9, 22)
const relayId = "1".repeat(12)

const insertDatabase = (id: string, ownerId: string) =>
  insertRows("database", {
    database_id: id,
    relay_id: relayId,
    name: id,
    engine: "mysql",
    brick_id: "mysql",
    internal_port: 3306,
    database_name: `db_${id.slice(0, 8)}`,
    username: `u_${id.slice(0, 8)}`,
    password_ciphertext: "ciphertext",
    created_at: new Date(now),
    updated_at: new Date(now),
    created_by: "creator",
    owner_id: ownerId,
  })

const insertApp = (id: string, ownerId: string) =>
  insertRows("app", {
    app_id: id,
    relay_id: relayId,
    name: id,
    config_ciphertext: "ciphertext",
    created_at: now,
    updated_at: now,
    created_by: "creator",
    owner_id: ownerId,
  })

describeMysql("resource ownership", () => {
  layer(TestDatabase)((it) => {
    it.effect(
      "gives owners authority over what they own and nothing else",
      () =>
        Effect.gen(function* () {
          yield* resetDatabase
          yield* insertUser("owner", {
            manuallyVerifiedAt: new Date("2026-09-08T00:00:00Z"),
          })
          yield* insertRelay(relayId, { created_by: "someone" })
          const ownDatabase = "a".repeat(12)
          const otherDatabase = "b".repeat(12)
          const ownApp = "c".repeat(12)
          const otherApp = "d".repeat(12)
          const ownServer = "e".repeat(12)
          yield* insertDatabase(ownDatabase, "owner")
          yield* insertDatabase(otherDatabase, "someone")
          yield* insertApp(ownApp, "owner")
          yield* insertApp(otherApp, "someone")
          yield* insertInstance(relayId, ownServer, { owner_id: "owner" })

          const grants = yield* loadResourceGrantsEffect("owner")
          const allows = (
            permission: Parameters<typeof grantsAllowPermission>[1],
            of: { appId?: string; databaseId?: string; instanceId?: string }
          ) => grantsAllowPermission(grants, permission, { relayId, ...of })

          assert.isTrue(allows("database.delete", { databaseId: ownDatabase }))
          assert.isTrue(allows("app.delete", { appId: ownApp }))
          assert.isTrue(
            allows("instance.files.write", { instanceId: ownServer })
          )

          assert.isFalse(allows("database.read", { databaseId: otherDatabase }))
          assert.isFalse(allows("app.read", { appId: otherApp }))
          // Owning an app isn't access to every app on its Relay, nor to
          // the Relay.
          assert.isFalse(allows("app.read", {}))
          assert.isFalse(allows("relay.read", {}))
          // What an app runs can reach the node, so changing it, its shell,
          // and its files still take permissions on the Relay.
          for (const permission of [
            "app.manage",
            "instance.terminal",
            "instance.files.read",
            "instance.files.write",
          ] as const)
            assert.isFalse(allows(permission, { appId: ownApp }), permission)
          // Whoever may create game servers may be someone who shouldn't
          // run commands in them.
          assert.isFalse(allows("instance.terminal", { instanceId: ownServer }))
        })
    )
  })
})
