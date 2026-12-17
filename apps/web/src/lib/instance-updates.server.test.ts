import { layer } from "@effect/vitest"
import { relaySnapshotSchema } from "@workspace/contracts"
import { Effect } from "effect"
import { afterAll, expect, vi } from "vite-plus/test"

import { loadInstanceUpdatesEffect } from "@/effect/instance-updates"
import { disposeAppRuntime } from "@/effect/runtime"
import { runOperation } from "@/operations/operation"
import { TestDatabase, describeMysql, resetDatabase } from "@/test/database"
import { insertRelay, insertRows, insertUser } from "@/test/seed"
import { checkAllInstanceUpdates } from "./instance-updates.server"

const relayId = "r".repeat(12)
const databaseId = "d".repeat(12)
const running = `sha256:${"1".repeat(64)}`
const latest = `sha256:${"2".repeat(64)}`

// The Relay, which Hearth hasn't connected to yet, as when it has just
// started: it runs no game servers, and its database's tag names a newer
// image.
vi.mock("@/lib/relay-connection", async (original) => ({
  ...(await original<typeof import("@/lib/relay-connection")>()),
  relayRpc: async (
    _relay: unknown,
    operation: string,
    payload: { instances: Array<{ id: string }> }
  ) => {
    if (operation !== "instance.image.check")
      throw new Error("Unexpected request")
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
  })
})
