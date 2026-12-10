import { assert, layer } from "@effect/vitest"
import {
  relayInstanceSchema,
  relaySnapshotSchema,
  type RelaySnapshot,
} from "@workspace/contracts"
import { Effect } from "effect"
import { afterAll, vi } from "vite-plus/test"

import { InstanceDirectory } from "@/effect/instance-ids"
import { disposeAppRuntime } from "@/effect/runtime"
import {
  publishRealtimeChange,
  realtimeSubscriptions,
} from "@/lib/realtime-source.server"
import { handleCliApiRequest } from "@/server/cli-api/serve.server"
import { askCliApi, insertCliCredential } from "@/test/cli-api"
import { TestDatabase, describeMysql, resetDatabase } from "@/test/database"
import { insertInstance, insertRelay, insertUser } from "@/test/seed"

// Before the imports above load Better Auth, which reads it.
vi.hoisted(() => vi.stubEnv("BETTER_AUTH_SECRETS", `1:${"x".repeat(32)}`))
afterAll(() => disposeAppRuntime())

const relayId = "1".repeat(12)
const serverId = "a".repeat(12)

const server = relayInstanceSchema.parse({
  connectAddress: "play.example.test:25565",
  containerId: "container-7f3a",
  desiredState: "running",
  directory: "/data/survival",
  game: "Minecraft",
  id: serverId,
  implementation: "paper",
  javaVersion: "21",
  lifecycle: [{ state: "started", time: "2026-12-09T10:00:00.000Z" }],
  name: "Survival",
  observedState: "starting",
  service: "survival",
  status: "Starting",
  version: "1.21",
})

const node = {
  arch: "arm64",
  connectedAt: "2026-01-01T00:00:00.000Z",
  cpu: { cores: 4, loadPercent: 0 },
  docker: { available: true, version: "test" },
  id: relayId,
  memory: { totalBytes: 1, usedBytes: 0 },
  name: "Relay",
  platform: "linux",
  storage: { totalBytes: 1, usedBytes: 0 },
  version: "test",
}

// The Relay is the only external boundary: one that is connected and has
// pushed what `pushed` holds, which a test changes as its Relay would.
const pushed = vi.hoisted(() => ({
  snapshot: null as RelaySnapshot | null,
}))
vi.mock("@/lib/relay-connection", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/relay-connection")>()),
  isRelayUpdating: () => false,
  relayConfirmsPause: () => false,
  relayConnected: () => true,
  relayConnectionFailing: () => false,
  relayConnectionInstances: (id: string) =>
    id === relayId ? (pushed.snapshot?.instances ?? null) : null,
  relayConnectionNode: (id: string) =>
    id === relayId ? (pushed.snapshot?.node ?? null) : null,
  relayConnectionSnapshot: (id: string) =>
    id === relayId ? pushed.snapshot : null,
  relayConnectionState: () => ({ status: "authenticated" }),
  relayReportsPaused: () => false,
  relayRpc: () => Promise.reject(new Error("Unexpected Relay request")),
}))

const seed = Effect.gen(function* () {
  yield* resetDatabase
  pushed.snapshot = relaySnapshotSchema.parse({ instances: [server], node })
  yield* insertRelay(relayId, { enabled: 1, name: "Relay" })
  const directory = yield* InstanceDirectory
  yield* directory.claim("relay", relayId, relayId)
  yield* directory.claim("server", serverId, relayId)
  yield* insertInstance(relayId, serverId, { display_name: "Survival" })
  const verified = { emailVerifiedAt: new Date(Date.UTC(2026, 0, 1)) }
  yield* insertUser("admin", { ...verified, role: "admin" })
  yield* insertUser("outsider", verified)
  return {
    admin: (yield* insertCliCredential("admin", { mode: "read_only" })).token,
    outsider: (yield* insertCliCredential("outsider", { mode: "read_only" }))
      .token,
  }
})

// What the Relay pushes next, told to Hearth as its connection tells it.
const relayPushes = (instances: RelaySnapshot["instances"]) => {
  pushed.snapshot = { ...pushed.snapshot!, instances }
  publishRealtimeChange({
    delta: { deletedInstanceIds: [], instances },
    directoryChanged: false,
    relayId,
    type: "relay.snapshot.delta",
  })
}

describeMysql("watching an instance through the CLI API", () => {
  layer(TestDatabase)((it) => {
    it.effect(
      "pushes a game server's changes as its Relay reports them, until it goes or the CLI hangs up",
      () =>
        Effect.gen(function* () {
          const tokens = yield* seed
          const subscribed = realtimeSubscriptions()
          const watch = (signal?: AbortSignal) =>
            Effect.promise(() =>
              handleCliApiRequest(
                new Request(
                  `https://hearth.test/api/cli/v2/instances/${serverId}/watch`,
                  {
                    headers: { authorization: `Bearer ${tokens.admin}` },
                    ...(signal ? { signal } : {}),
                  }
                )
              )
            )
          const statuses = (response: Response) => {
            const reader = response.body!.getReader()
            const decoder = new TextDecoder()
            let buffered = ""
            return Effect.promise(async () => {
              for (;;) {
                const newline = buffered.indexOf("\n")
                if (newline >= 0) {
                  const text = buffered.slice(0, newline)
                  buffered = buffered.slice(newline + 1)
                  return JSON.parse(text) as Record<string, unknown>
                }
                const { done, value } = await reader.read()
                if (done) return null
                buffered += decoder.decode(value, { stream: true })
              }
            })
          }

          // One they may not read is not found, and isn't watched.
          const hidden = yield* askCliApi(`/instances/${serverId}/watch`, {
            token: tokens.outsider,
          })
          assert.strictEqual(hidden.status, 404)

          const hangingUp = new AbortController()
          const response = yield* watch(hangingUp.signal)
          assert.strictEqual(response.status, 200)
          const next = statuses(response)
          const first = yield* next
          assert.strictEqual(first?.state, "starting")
          assert.strictEqual(first?.startedAt, "2026-12-09T10:00:00.000Z")

          // Ready: sent as soon as the Relay says, long before any poll.
          relayPushes([
            {
              ...server,
              observedState: "running",
              lifecycle: [
                ...server.lifecycle,
                { state: "ready", time: "2026-12-09T10:00:30.000Z" },
              ],
            },
          ])
          const ready = yield* next
          assert.strictEqual(ready?.state, "running")
          assert.strictEqual(ready?.readyAt, "2026-12-09T10:00:30.000Z")

          // One its Relay failed to create has failed, though it was left
          // stopped, and says why.
          relayPushes([
            {
              ...server,
              desiredState: "stopped",
              observedState: "stopped",
              provisioning: {
                attempt: 1,
                error: "Port 25565 is already allocated",
                failedPhase: "creating_container",
                phase: "failed",
              },
            },
          ])
          const failed = yield* next
          assert.strictEqual(failed?.state, "failed")
          assert.isNull(failed?.desiredState)
          assert.include(failed?.reason, "Port 25565 is already allocated")
          relayPushes([{ ...server, observedState: "running" }])
          yield* next

          // Hanging up lets go of what the watch listened to.
          hangingUp.abort()
          yield* Effect.promise(() =>
            vi.waitFor(() => {
              assert.strictEqual(realtimeSubscriptions(), subscribed)
            })
          )

          // A watch of one that goes ends.
          const ending = yield* watch()
          const watched = statuses(ending)
          assert.strictEqual((yield* watched)?.state, "running")
          pushed.snapshot = { ...pushed.snapshot!, instances: [] }
          publishRealtimeChange({
            instanceId: serverId,
            relayId,
            type: "instance.delete",
          })
          assert.isNull(yield* watched)
        })
    )
  })
})
