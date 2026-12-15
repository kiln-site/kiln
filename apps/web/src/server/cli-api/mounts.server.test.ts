import { randomUUID } from "node:crypto"

import { assert, layer } from "@effect/vitest"
import { defaultAppConfig, type AppMount } from "@workspace/contracts"
import { Effect } from "effect"
import { afterAll, vi } from "vite-plus/test"

import { InstanceDirectory } from "@/effect/instance-ids"
import { disposeAppRuntime } from "@/effect/runtime"
import { betterAuthSecrets } from "@/lib/environment"
import { askCliApi, insertCliCredential } from "@/test/cli-api"
import { TestDatabase, describeMysql, resetDatabase } from "@/test/database"
import {
  insertGrant,
  insertRelay,
  insertRows,
  insertUser,
  selectRows,
} from "@/test/seed"

import { decryptWithKeyring, encryptWithKeyring } from "../../../keyring.mjs"

// Before the imports above load Better Auth, which reads it.
vi.hoisted(() => vi.stubEnv("BETTER_AUTH_SECRETS", `1:${"x".repeat(32)}`))

// The Relay is the boundary: which volumes each App's settings name.
const relay = vi.hoisted(() => ({
  references: new Map<string, Array<string>>(),
}))

vi.mock("@/lib/relay-connection", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/relay-connection")>()),
  relayRpc: async (
    _relay: unknown,
    operation: string,
    payload: { appId?: string; volumeIds?: Array<string> }
  ) => {
    if (operation === "app.volumes.write") {
      relay.references.set(payload.appId!, payload.volumeIds!)
      return payload
    }
    throw new Error(`Unexpected Relay operation ${operation}`)
  },
}))
vi.mock("@/lib/authorization-delivery", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/authorization-delivery")>()),
  wakeAuthorizationDelivery: () => undefined,
}))

afterAll(() => disposeAppRuntime())

const relayId = "1".repeat(12)
const appId = "a".repeat(12)
const ownerId = "owner"

// Saved before one path could be mounted both in every service and in
// one: only their IDs tell the two at /shared apart.
const everywhere: AppMount = {
  id: "everyone1",
  readOnly: false,
  service: null,
  source: { content: "every service", type: "file" },
  target: "/shared",
}
const inWeb: AppMount = {
  id: "webonly1",
  readOnly: false,
  service: "web",
  source: { content: "web only", type: "file" },
  target: "/shared",
}

const configCipher = (mounts: ReadonlyArray<AppMount>) =>
  encryptWithKeyring(
    JSON.stringify({
      ...defaultAppConfig,
      compose: "services:\n  web:\n    image: nginx\n",
      mounts,
      sourceType: "compose",
    }),
    betterAuthSecrets(),
    "kiln-app-config"
  )

// The owner may manage the Relay's Apps.
const seed = (mounts: ReadonlyArray<AppMount>) =>
  Effect.gen(function* () {
    yield* resetDatabase
    relay.references.clear()
    yield* insertRelay(relayId)
    yield* insertUser(ownerId, { emailVerifiedAt: new Date() })
    yield* insertRows("app", {
      app_id: appId,
      config_ciphertext: configCipher(mounts),
      created_at: Date.UTC(2026, 0, 1),
      created_by: ownerId,
      name: "Website",
      relay_id: relayId,
      updated_at: Date.UTC(2026, 0, 1),
    })
    const grant = randomUUID()
    yield* insertGrant({
      id: grant,
      relayId,
      resourceId: relayId,
      resourceType: "relay",
      state: "active",
      userId: ownerId,
    })
    yield* insertRows(
      "access_selection",
      ["app.read", "app.manage"].map((permission) => ({
        access_id: grant,
        selection_kind: "permission",
        selection_key: permission,
      }))
    )
    const directory = yield* InstanceDirectory
    yield* directory.claim("relay", relayId, relayId)
    yield* directory.claim("app", appId, relayId)
    return (yield* insertCliCredential(ownerId)).token
  })

const savedMounts = selectRows<{ config_ciphertext: string }>("app").pipe(
  Effect.map(
    ([row]) =>
      (
        JSON.parse(
          decryptWithKeyring(
            row!.config_ciphertext,
            betterAuthSecrets(),
            "kiln-app-config"
          ).plaintext
        ) as { mounts: Array<AppMount> }
      ).mounts
  )
)

describeMysql("changing an App's mounts from the CLI", () => {
  layer(TestDatabase)((it) => {
    it.effect(
      "removes one of two mounts at one path by its ID",
      () =>
        Effect.gen(function* () {
          const token = yield* seed([everywhere, inWeb])
          // By its path, the one in every service can't be told apart.
          const byPath = yield* askCliApi(
            `/instances/${appId}/mounts?target=/shared`,
            { method: "DELETE", token }
          )
          assert.strictEqual(byPath.status, 400, byPath.text)
          // Nor by its ID and its path at once.
          const both = yield* askCliApi(
            `/instances/${appId}/mounts?id=${everywhere.id}&target=/shared`,
            { method: "DELETE", token }
          )
          assert.strictEqual(both.status, 400, both.text)
          assert.deepStrictEqual(
            (yield* savedMounts).map(({ id }) => id),
            [everywhere.id, inWeb.id]
          )

          const byId = yield* askCliApi(
            `/instances/${appId}/mounts?id=${everywhere.id}`,
            { method: "DELETE", token }
          )
          assert.strictEqual(byId.status, 200, byId.text)
          assert.deepStrictEqual(
            (yield* savedMounts).map(({ id }) => id),
            [inWeb.id]
          )
        }),
      60_000
    )

    it.effect(
      "changes one of two mounts at one path by its ID, and adds no third",
      () =>
        Effect.gen(function* () {
          const token = yield* seed([everywhere, inWeb])
          const changed = yield* askCliApi(
            `/instances/${appId}/mounts?id=${everywhere.id}`,
            { body: { readOnly: true }, method: "PATCH", token }
          )
          assert.strictEqual(changed.status, 200, changed.text)
          assert.deepStrictEqual(yield* savedMounts, [
            { ...everywhere, readOnly: true },
            inWeb,
          ])
          // Another service mounting that path too is refused.
          const third = yield* askCliApi(`/instances/${appId}/mounts`, {
            body: {
              readOnly: false,
              service: "db",
              source: { content: "db only", type: "file" },
              target: "/shared",
            },
            method: "POST",
            token,
          })
          assert.strictEqual(third.status, 400, third.text)
          assert.include(third.text, "mounted more than once")
          assert.strictEqual((yield* savedMounts).length, 2)
        }),
      60_000
    )

    it.effect(
      "adds no third mount at a path two already share",
      () =>
        Effect.gen(function* () {
          // Spelled apart when saved, the same path once compared.
          const token = yield* seed([
            everywhere,
            { ...inWeb, target: "/shared/" },
          ])
          const third = yield* askCliApi(`/instances/${appId}/mounts`, {
            body: {
              readOnly: false,
              service: "web",
              source: { content: "web again", type: "file" },
              target: "/shared",
            },
            method: "POST",
            token,
          })
          assert.strictEqual(third.status, 400, third.text)
          assert.include(third.text, "mounted more than once")
          assert.strictEqual((yield* savedMounts).length, 2)
        }),
      60_000
    )
  })
})
