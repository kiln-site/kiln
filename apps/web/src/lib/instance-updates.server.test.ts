import { layer } from "@effect/vitest"
import { relaySnapshotSchema } from "@workspace/contracts"
import { Effect } from "effect"
import { SqlClient } from "effect/sql"
import { afterAll, expect, vi } from "vite-plus/test"

import { loadInstanceUpdatesEffect } from "@/effect/instance-updates"
import { createAppRecordEffect } from "@/effect/managed-apps"
import { createRegistryLoginEffect } from "@/effect/registry-logins"
import { disposeAppRuntime } from "@/effect/runtime"
import { databaseTableName } from "@/lib/database-config"
import { runOperation } from "@/operations/operation"
import { TestDatabase, describeMysql, resetDatabase } from "@/test/database"
import { insertRelay, insertRows, insertUser } from "@/test/seed"
import { checkAllInstanceUpdates } from "./instance-updates.server"

const relayId = "r".repeat(12)
const databaseId = "d".repeat(12)
const running = `sha256:${"1".repeat(64)}`
const latest = `sha256:${"2".repeat(64)}`

// The registry logins the Relay was sent to check each instance's image.
const sentLogins = vi.hoisted(() => new Map<string, unknown>())

vi.stubEnv("BETTER_AUTH_SECRETS", `1:${"x".repeat(32)}`)

// The Relay, which Hearth hasn't connected to yet, as when it has just
// started: it runs no game servers, and its database's tag names a newer
// image.
vi.mock("@/lib/relay-connection", async (original) => ({
  ...(await original<typeof import("@/lib/relay-connection")>()),
  relayRpc: async (
    _relay: unknown,
    operation: string,
    payload: { instances: Array<{ id: string; registryLogins?: unknown }> }
  ) => {
    if (operation !== "instance.image.check")
      throw new Error("Unexpected request")
    for (const { id, registryLogins } of payload.instances)
      sentLogins.set(id, registryLogins)
    return payload.instances.map(({ id }) => ({
      id,
      image: "postgres:17",
      latestDigest: latest,
      runningDigests: [running],
      status: "checked",
    }))
  },
}))
vi.mock("@/server/bricks.server", async (original) => ({
  ...(await original<typeof import("@/server/bricks.server")>()),
  requestRelay: async () =>
    relaySnapshotSchema.parse({
      instances: [],
      node: {
        id: relayId,
        name: "Relay",
        version: "test",
        platform: "linux",
        arch: "arm64",
        connectedAt: new Date(0).toISOString(),
        cpu: { cores: 4, loadPercent: 0 },
        memory: { totalBytes: 1, usedBytes: 0 },
        storage: { totalBytes: 1, usedBytes: 0 },
        docker: { available: true, version: "test" },
      },
    }),
}))
afterAll(() => disposeAppRuntime())

describeMysql("Kiln's instance update checks", () => {
  layer(TestDatabase)((it) => {
    it.effect("record what each Relay finds, as Kiln, once it connects", () =>
      Effect.gen(function* () {
        yield* resetDatabase
        yield* insertUser("owner")
        yield* insertRelay(relayId, { enabled: true })
        yield* insertRows("database", {
          created_at: 1,
          created_by: "owner",
          database_id: databaseId,
          brick_id: "postgres",
          database_name: "db_shop",
          engine: "postgres",
          internal_port: 5432,
          name: "shop",
          password_ciphertext: "ciphertext",
          relay_id: relayId,
          updated_at: 1,
          username: "user_shop",
        })
        yield* runOperation(checkAllInstanceUpdates, undefined, { user: null })
        const update = (yield* loadInstanceUpdatesEffect([databaseId])).get(
          databaseId
        )
        expect(update).toMatchObject({
          latestDigest: latest,
          runningDigest: running,
          state: "available",
        })
      })
    )

    it.effect("ask about an App's image with the login for its registry", () =>
      Effect.gen(function* () {
        yield* resetDatabase
        yield* insertUser("owner")
        yield* insertRelay(relayId, { enabled: true })
        const logins = {
          "11111111-1111-4111-8111-111111111111": "ghcr.io",
          "22222222-2222-4222-8222-222222222222": "quay.io",
        }
        for (const [id, registry] of Object.entries(logins))
          yield* createRegistryLoginEffect(id, "owner", {
            name: registry,
            password: `${registry}-token`,
            registry,
            relays: [relayId],
            username: "acme",
          })
        const apps = ["a".repeat(12), "b".repeat(12)] as const
        for (const [index, registry] of ["ghcr.io", "quay.io"].entries())
          yield* createAppRecordEffect({
            appId: apps[index]!,
            createdBy: "owner",
            deploys: {
              image: `${registry}/acme/site:latest`,
              sourceType: "image",
            },
            name: registry,
            registryLogins: Object.keys(logins),
            relayId,
          })
        // One whose password can't be read is checked without it, and keeps
        // no other App from being checked.
        const sql = yield* SqlClient.SqlClient
        yield* sql`UPDATE ${sql(databaseTableName("registry_login"))}
                      SET password_ciphertext = 'unreadable'
                    WHERE registry = 'quay.io'`
        yield* runOperation(checkAllInstanceUpdates, undefined, { user: null })
        expect(sentLogins.get(apps[0])).toEqual([
          {
            password: "ghcr.io-token",
            registry: "ghcr.io",
            username: "acme",
          },
        ])
        expect(sentLogins.has(apps[1])).toBe(true)
        expect(sentLogins.get(apps[1])).toBeUndefined()
      })
    )
  })
})
