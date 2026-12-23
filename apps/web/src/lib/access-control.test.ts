import { assert, layer } from "@effect/vitest"
import {
  appFileRootId,
  databaseFileRootId,
  relayFileRootId,
} from "@workspace/contracts"
import { Effect } from "effect"

import type { AuthenticatedUser } from "@/lib/auth-session"
import type { AccessPermission } from "@/lib/permissions"
import { TestDatabase, describeMysql, resetDatabase } from "@/test/database"
import { insertGrant, insertRelay, insertRows } from "@/test/seed"
import {
  requireFileRootPermissionEffect,
  requireRelayPermissionsEffect,
} from "@/lib/access-control"

const authenticatedUser = {
  email: "user@example.com",
  emailVerified: true,
  emailVerifiedAt: "2026-01-01T00:00:00.000Z",
  id: "user-one",
  isDevelopmentBypass: false,
  name: "User",
  role: "user",
  twoFactorEnabled: false,
} satisfies AuthenticatedUser

describeMysql("Relay permission requirements", () => {
  layer(TestDatabase)((it) => {
    const denied = (
      input: Parameters<typeof requireRelayPermissionsEffect>[0]
    ) =>
      requireRelayPermissionsEffect(input).pipe(
        Effect.flip,
        Effect.map((error) => error._tag)
      )

    const seedGrant = (
      relayId: string,
      resourceType: "instance" | "relay",
      resourceId: string,
      permission: AccessPermission
    ) =>
      Effect.gen(function* () {
        yield* resetDatabase
        yield* insertRelay(relayId)
        yield* insertGrant({
          id: "grant-one",
          userId: authenticatedUser.id,
          relayId,
          resourceType,
          resourceId,
        })
        yield* insertRows("access_selection", {
          access_id: "grant-one",
          selection_kind: "permission",
          selection_key: permission,
        })
      })

    it.effect(
      "allows implied permissions only on the granted Relay and instance",
      () =>
        Effect.gen(function* () {
          yield* seedGrant(
            "relay-one",
            "instance",
            "instance-one",
            "instance.console.write"
          )
          yield* requireRelayPermissionsEffect({
            instanceId: "instance-one",
            permissions: ["instance.console.read", "instance.console.write"],
            relayId: "relay-one",
            user: authenticatedUser,
          })
          for (const target of [
            { instanceId: "instance-two", relayId: "relay-one" },
            { instanceId: "instance-one", relayId: "relay-two" },
          ]) {
            assert.strictEqual(
              yield* denied({
                ...target,
                permissions: ["instance.console.read"],
                user: authenticatedUser,
              }),
              "PermissionDeniedError"
            )
          }
        })
    )

    it.effect(
      "opens a file root only to who may open the files it belongs to",
      () =>
        Effect.gen(function* () {
          const relayId = "1".repeat(12)
          const serverId = "5".repeat(12)
          const roots = {
            server: serverId,
            otherServer: "6".repeat(12),
            app: appFileRootId("a".repeat(12)),
            dumps: databaseFileRootId("d".repeat(12)),
            host: relayFileRootId(relayId),
            otherHost: relayFileRootId("2".repeat(12)),
          }
          // What a person holding one permission can write under.
          const reach = (
            permission: AccessPermission,
            resourceType: "instance" | "relay" = "relay"
          ) =>
            Effect.gen(function* () {
              yield* seedGrant(
                relayId,
                resourceType,
                resourceType === "relay" ? relayId : serverId,
                permission
              )
              const allowed: Array<string> = []
              for (const [name, rootId] of Object.entries(roots)) {
                const result = yield* Effect.exit(
                  requireFileRootPermissionEffect(
                    authenticatedUser,
                    relayId,
                    rootId,
                    "write"
                  )
                )
                if (result._tag === "Success") allowed.push(name)
              }
              return allowed
            })

          assert.deepStrictEqual(yield* reach("instance.files.write"), [
            "server",
            "otherServer",
            "app",
          ])
          assert.deepStrictEqual(
            yield* reach("instance.files.write", "instance"),
            ["server"]
          )
          assert.deepStrictEqual(yield* reach("instance.files.read"), [])
          assert.deepStrictEqual(yield* reach("database.dump.import"), [
            "dumps",
          ])
          assert.deepStrictEqual(yield* reach("relay.files.write"), ["host"])
        })
    )

    it.effect("denies disabled, unverified, or empty requests", () =>
      Effect.gen(function* () {
        yield* resetDatabase
        yield* insertRelay("relay-one", { created_by: authenticatedUser.id })
        for (const [user, permissions] of [
          [authenticatedUser, []],
          [{ ...authenticatedUser, status: "disabled" }, ["relay.read"]],
          [{ ...authenticatedUser, emailVerifiedAt: null }, ["relay.read"]],
        ] satisfies Array<[AuthenticatedUser, Array<AccessPermission>]>) {
          assert.strictEqual(
            yield* denied({ permissions, relayId: "relay-one", user }),
            "PermissionDeniedError"
          )
        }
      })
    )
  })
})
