import { assert, layer } from "@effect/vitest"
import { Effect, Layer } from "effect"

import { refreshRelayAuthorizationUserEffect } from "@/lib/access-control"
import { AppCache } from "@/effect/cache"
import type { DirectoryInstance } from "@/lib/instance-directory"
import { registerPreparedInstanceEffect } from "@/lib/instance-registry"
import type { AuthenticatedUser } from "@/lib/auth-session"
import {
  readInfraServerDirectory,
  readServerNavigation,
} from "@/server/infra-directory.server"
import { TestDatabase, describeMysql, resetDatabase } from "@/test/database"
import { insertGrant, insertRelay, insertRows, insertUser } from "@/test/seed"

const relayId = "1".repeat(12),
  id = "a".repeat(12)
const user: AuthenticatedUser = {
  id: "server-reader",
  name: "Reader",
  email: "reader@example.test",
  emailVerified: true,
  emailVerifiedAt: "2026-01-01T00:00:00.000Z",
  isDevelopmentBypass: false,
  role: "user",
  status: "enabled",
  twoFactorEnabled: false,
}
const server = (id: string): DirectoryInstance => ({
  id,
  name: "Survival",
  brickId: "minecraft-paper",
  game: "Minecraft",
  implementation: "Paper",
  version: "1.21",
  connectAddress: "play.example.test:25565",
})

const disabledCache = Layer.succeed(AppCache)({
  backend: "disabled",
  enabled: false,
  get: () => Effect.succeed(undefined),
  remove: () => Effect.void,
  set: () => Effect.void,
})

describeMysql("Game Server directory", () => {
  layer(TestDatabase)((it) => {
    it.effect(
      "personal view keeps owned and shared game servers after a role refresh",
      () =>
        Effect.gen(function* () {
          yield* resetDatabase
          yield* insertUser(user.id, {
            role: "admin",
            manuallyVerifiedAt: new Date("2026-01-01"),
          })
          yield* insertRelay(relayId, { created_by: "someone" })
          const shared = "b".repeat(12)
          const other = "c".repeat(12)
          yield* registerPreparedInstanceEffect(relayId, server(id), user.id)
          yield* registerPreparedInstanceEffect(
            relayId,
            server(shared),
            "someone"
          )
          yield* registerPreparedInstanceEffect(
            relayId,
            server(other),
            "someone"
          )
          yield* insertGrant({
            id: "shared",
            userId: user.id,
            relayId,
            resourceType: "instance",
            resourceId: shared,
          })
          yield* insertRows("access_selection", {
            access_id: "shared",
            selection_kind: "permission",
            selection_key: "instance.read",
          })
          const visible = (viewer: AuthenticatedUser) =>
            readInfraServerDirectory(viewer).pipe(
              Effect.provide(disabledCache),
              Effect.map((rows) => rows.map((row) => row.id).sort())
            )
          const admin = { ...user, role: "admin" as const }
          const refreshed = yield* refreshRelayAuthorizationUserEffect({
            loginSession: null,
            user: { ...admin, adminView: "personal" },
          })
          assert.deepStrictEqual(yield* visible(refreshed.user), [id, shared])
          assert.deepStrictEqual(yield* visible(admin), [id, shared, other])
        })
    )
    it.effect(
      "returns offline metadata only for the granted instance on its Relay",
      () =>
        Effect.gen(function* () {
          yield* resetDatabase
          yield* insertUser(user.id)
          yield* insertRelay(relayId)
          yield* insertRelay("2".repeat(12))
          yield* registerPreparedInstanceEffect(relayId, server(id), "owner")
          yield* registerPreparedInstanceEffect(
            relayId,
            server("b".repeat(12)),
            "owner"
          )
          yield* registerPreparedInstanceEffect(
            "2".repeat(12),
            server(id),
            "owner"
          )
          yield* insertGrant({
            id: "read-one",
            userId: user.id,
            relayId,
            resourceType: "instance",
            resourceId: id,
          })
          yield* insertRows("access_selection", {
            access_id: "read-one",
            selection_kind: "permission",
            selection_key: "instance.read",
          })
          const rows = yield* readInfraServerDirectory(user).pipe(
            Effect.provide(disabledCache)
          )
          assert.strictEqual(rows.length, 1)
          assert.strictEqual(rows[0]?.id, id)
          assert.strictEqual(rows[0]?.relayId, relayId)
          // A list of recent IDs is supplied by the browser. It may narrow
          // what this user sees, never grant access to another instance.
          const other = "b".repeat(12)
          const hidden = yield* readServerNavigation(user, {
            serverId: other,
          }).pipe(Effect.provide(disabledCache))
          assert.deepStrictEqual(hidden, { instance: null, serverCount: 1 })
          const fallback = yield* readServerNavigation(user, {
            selectedServerId: other,
          }).pipe(Effect.provide(disabledCache))
          assert.strictEqual(fallback.instance?.id, id)
          assert.strictEqual(fallback.instance?.relayId, relayId)
          assert.strictEqual(
            fallback.instance?.connectAddress,
            rows[0]?.connectAddress
          )
          const selected = (ids: string[]) =>
            readInfraServerDirectory(user, ids).pipe(
              Effect.provide(disabledCache)
            )
          assert.deepStrictEqual(yield* selected([id, other]), rows)
          assert.deepStrictEqual(yield* selected([other]), [])
          assert.strictEqual(rows[0]?.game, "Minecraft")
          assert.strictEqual(rows[0]?.connectAddress, "play.example.test:25565")
        })
    )
  })
})
