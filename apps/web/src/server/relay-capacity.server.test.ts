import { randomUUID } from "node:crypto"

import { assert, layer } from "@effect/vitest"
import { NO_RESOURCE_LIMITS, type RelayCapacity } from "@workspace/contracts"
import { Effect } from "effect"
import { afterAll, vi } from "vite-plus/test"

import { disposeAppRuntime } from "@/effect/runtime"
import type { AuthenticatedUser } from "@/lib/auth-session"
import type { AccessPermission } from "@/lib/permissions"
import { relayCapacityFor } from "@/server/relay-capacity.server"
import { TestDatabase, describeMysql, resetDatabase } from "@/test/database"
import {
  insertGrant,
  insertInstance,
  insertRelay,
  insertRows,
} from "@/test/seed"

const at = Date.UTC(2026, 0, 1)
const relayId = "1".repeat(12)
const otherRelayId = "2".repeat(12)
const survivalId = "a".repeat(12)
const creativeId = "b".repeat(12)
const GIBIBYTE = 1024 ** 3

const pool = {
  allocatedBytes: 0,
  allocatedRunningBytes: 0,
  allocatedStoppedBytes: 0,
  assignableBytes: 0,
  poolBytes: 0,
  reservedBytes: 0,
  totalBytes: 0,
}

// The Relay is the only network boundary: it counts its node.
const relay = vi.hoisted(() => ({ asked: [] as Array<string> }))
vi.mock("@/lib/relay-connection", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/relay-connection")>()),
  relayRpc: async (_relay: unknown, operation: string) => {
    relay.asked.push(operation)
    if (operation !== "relay.capacity.read") {
      throw new Error(`Unexpected Relay operation ${operation}`)
    }
    return {
      cpu: { allocatedMillis: 0, cores: 4, limitMillis: 4_000 },
      disk: pool,
      instances: [survivalId, creativeId].map((id) => ({
        id,
        kind: "instance",
        limits: { ...NO_RESOURCE_LIMITS, memoryBytes: GIBIBYTE },
        pendingLimits: null,
        running: false,
      })),
      memory: pool,
    } satisfies RelayCapacity
  },
}))

afterAll(() => disposeAppRuntime())

const member: AuthenticatedUser = {
  email: "member@example.test",
  emailVerified: true,
  emailVerifiedAt: new Date(at).toISOString(),
  id: "member",
  isDevelopmentBypass: false,
  name: "Member",
  role: "user",
  status: "enabled",
  twoFactorEnabled: false,
}

const grant = (
  target: { relayId: string; resourceType: "relay" | "instance"; id: string },
  permissions: ReadonlyArray<AccessPermission>
) =>
  Effect.gen(function* () {
    const id = randomUUID()
    yield* insertGrant({
      id,
      userId: member.id,
      relayId: target.relayId,
      resourceType: target.resourceType,
      resourceId: target.id,
    })
    yield* insertRows(
      "access_selection",
      permissions.map((permission) => ({
        access_id: id,
        selection_kind: "permission",
        selection_key: permission,
      }))
    )
  })

const seed = Effect.gen(function* () {
  relay.asked = []
  yield* resetDatabase
  yield* insertRelay(relayId)
  yield* insertRelay(otherRelayId)
  for (const [id, name] of [
    [survivalId, "Survival"],
    [creativeId, "Creative"],
  ]) {
    yield* insertInstance(relayId, id, {
      display_name: name,
      directory_metadata: JSON.stringify({
        brickId: null,
        connectAddress: "play.example.test:25565",
        game: "Minecraft",
        implementation: "paper",
        version: "1.21",
      }),
    })
  }
})

const capacity = () => Effect.promise(() => relayCapacityFor(member, relayId))

describeMysql("a Relay's capacity", () => {
  layer(TestDatabase)((it) => {
    it.effect(
      "counts every instance, naming only those the person may read",
      () =>
        Effect.gen(function* () {
          yield* seed
          yield* grant({ relayId, resourceType: "relay", id: relayId }, [
            "relay.read",
          ])
          yield* grant({ relayId, resourceType: "instance", id: survivalId }, [
            "instance.read",
          ])

          const counted = yield* capacity()
          assert.deepStrictEqual(
            counted?.instances.map(({ id, kind, name }) => ({
              id,
              kind,
              name,
            })),
            [
              { id: survivalId, kind: "server", name: "Survival" },
              { id: null, kind: "server", name: null },
            ]
          )
        })
    )

    it.effect("is no one's who may not read the Relay itself", () =>
      Effect.gen(function* () {
        yield* seed
        yield* grant({ relayId, resourceType: "instance", id: survivalId }, [
          "instance.read",
        ])
        yield* grant(
          { relayId: otherRelayId, resourceType: "relay", id: otherRelayId },
          ["relay.read"]
        )

        assert.isNull(yield* capacity())
        assert.deepStrictEqual(relay.asked, [])
      })
    )
  })
})
