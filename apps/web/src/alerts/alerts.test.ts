import { assert, layer } from "@effect/vitest"
import { Effect, Ref } from "effect"
import { TestClock } from "effect/testing"
import { vi } from "vite-plus/test"

import type { InstanceHealth } from "@workspace/contracts"
import type {
  AlertCondition,
  AlertOutcome,
  AlertsPending,
} from "@/alerts/decisions"
import {
  failedBackupsSource,
  failedDeploymentsSource,
  instanceHealthSource,
} from "@/alerts/instance-sources.server"
import { watchSourceEffect, type AlertSource } from "@/alerts/worker.server"
import { deleteAlertsEffect, listAlertsEffect } from "@/effect/alerts"
import { listNotificationsEffect } from "@/effect/notifications"
import type { AuthenticatedUser } from "@/lib/auth-session"
import { TestDatabase, describeMysql, resetDatabase } from "@/test/database"
import {
  insertBackup,
  insertGrant,
  insertInstance,
  insertRelay,
  insertRows,
  insertUser,
} from "@/test/seed"

// The Relays are the boundary: what each says of the instances it runs.
const reported = vi.hoisted(() => new Map<string, Array<InstanceHealth>>())
vi.mock("@/lib/relay-connection", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/relay-connection")>()),
  relayInstanceHealth: (relayId: string) => reported.get(relayId) ?? null,
}))

const start = Date.parse("2026-12-01T12:00:00.000Z")
const relayId = "relay0000001"
const lobby = "server000001"
const survival = "server000002"

const person = (id: string, role: "admin" | "user" = "user") =>
  ({ id, role }) as AuthenticatedUser
const admin = person("admin", "admin")
const owner = person("owner")

const kiln = Effect.gen(function* () {
  yield* resetDatabase
  yield* TestClock.setTime(start)
  yield* insertUser("admin", { role: "admin" })
  yield* insertUser("owner")
  yield* insertRelay(relayId)
  yield* insertInstance(relayId, lobby, { display_name: "Lobby" })
  yield* insertInstance(relayId, survival, { display_name: "Survival" })
  const grant = "00000000-0000-4000-8000-0000000000c1"
  yield* insertGrant({
    id: grant,
    relayId,
    resourceId: lobby,
    resourceType: "instance",
    userId: "owner",
  })
  yield* insertRows("access_selection", {
    access_id: grant,
    selection_key: "instance.read",
    selection_kind: "permission",
  })
})

const down = (id: string, name: string): AlertCondition => ({
  key: `instance.unhealthy:${relayId}:${id}`,
  news: true,
  subject: {
    detail: "It exited with code 1",
    kind: "instance.unhealthy",
    resource: { id, name, relayId, type: "instance" },
    state: "down",
  },
})

// A source that finds whatever the test says it does.
const watched = Effect.gen(function* () {
  const pending = yield* Ref.make<AlertsPending>(new Map())
  return (
    conditions: ReadonlyArray<AlertCondition>,
    outcome: AlertOutcome = "recovered"
  ) => {
    const source: AlertSource = {
      every: "1 minute",
      kinds: ["instance.unhealthy"],
      name: "test",
      patience: { opensAfterMs: 0, recoversAfterMs: 0 },
      read: Effect.succeed({ conditions, outcome: () => outcome }),
    }
    return watchSourceEffect(source, pending)
  }
})

const look = (source: AlertSource) =>
  Effect.gen(function* () {
    const pending = yield* Ref.make<AlertsPending>(new Map())
    yield* watchSourceEffect(source, pending)
  })

const inbox = (user: AuthenticatedUser) =>
  Effect.map(listNotificationsEffect(user), (notifications) =>
    notifications.map(({ content }) => ({
      kind: String(content.kind),
      name: "resource" in content ? content.resource.name : null,
      resolved: "resolvedAt" in content && content.resolvedAt !== null,
    }))
  )

const openNames = (user: AuthenticatedUser) =>
  Effect.map(listAlertsEffect(user, { state: "open" }), (alerts) =>
    alerts.map((alert) => ("resource" in alert ? alert.resource.name : null))
  )

describeMysql("alerts", () => {
  layer(TestDatabase, { timeout: "300 seconds" })((it) => {
    it.effect("tells those who can see it once, and again once it's over", () =>
      Effect.gen(function* () {
        yield* kiln
        const sees = yield* watched
        yield* sees([down(lobby, "Lobby")])
        yield* sees([down(lobby, "Lobby")])
        const wrong = [
          { kind: "instance.unhealthy", name: "Lobby", resolved: false },
        ]
        assert.deepStrictEqual(yield* inbox(admin), wrong)
        assert.deepStrictEqual(yield* inbox(owner), wrong)

        yield* TestClock.adjust("5 minutes")
        yield* sees([], "unknown")
        assert.deepStrictEqual(yield* openNames(owner), ["Lobby"])

        yield* sees([])
        assert.deepStrictEqual(yield* openNames(owner), [])
        assert.deepStrictEqual(yield* inbox(owner), [
          { kind: "instance.unhealthy", name: "Lobby", resolved: true },
        ])
        const [ended] = yield* listAlertsEffect(owner, { state: "resolved" })
        assert.strictEqual(ended?.resolvedAt, start + 300_000)
      })
    )

    it.effect("clears what people were told when someone stops it", () =>
      Effect.gen(function* () {
        yield* kiln
        const sees = yield* watched
        yield* sees([down(lobby, "Lobby")])
        yield* sees([], "ended")
        assert.deepStrictEqual(yield* inbox(owner), [])
        assert.deepStrictEqual(yield* openNames(admin), [])
      })
    )

    it.effect("shows each person only what they can read", () =>
      Effect.gen(function* () {
        yield* kiln
        yield* insertUser("stranger")
        const sees = yield* watched
        yield* sees([down(lobby, "Lobby"), down(survival, "Survival")])
        assert.sameMembers(yield* openNames(admin), ["Lobby", "Survival"])
        assert.deepStrictEqual(yield* openNames(owner), ["Lobby"])
        assert.deepStrictEqual(yield* openNames(person("stranger")), [])
        assert.deepStrictEqual(yield* inbox(person("stranger")), [])
      })
    )

    it.effect("takes a Relay's word only for instances that are its own", () =>
      Effect.gen(function* () {
        yield* kiln
        const other = "relay0000002"
        yield* insertRelay(other)
        const isDown: InstanceHealth = {
          id: lobby,
          reason: null,
          service: null,
          state: "down",
          type: "instance",
        }
        const pending = yield* Ref.make<AlertsPending>(new Map())
        const watch = watchSourceEffect(instanceHealthSource, pending)
        reported.set(relayId, []).set(other, [isDown])
        yield* watch
        yield* TestClock.adjust("2 minutes")
        yield* watch
        assert.deepStrictEqual(yield* openNames(admin), [])

        reported.set(relayId, [isDown])
        yield* watch
        yield* TestClock.adjust("2 minutes")
        yield* watch
        assert.deepStrictEqual(yield* openNames(admin), ["Lobby"])
        reported.clear()
      })
    )

    it.effect("goes with the instance it was about", () =>
      Effect.gen(function* () {
        yield* kiln
        const sees = yield* watched
        yield* sees([down(lobby, "Lobby"), down(survival, "Survival")])
        yield* deleteAlertsEffect({ id: lobby, kind: "instance", relayId })
        assert.deepStrictEqual(yield* openNames(admin), ["Survival"])
        assert.deepStrictEqual(yield* inbox(owner), [])
      })
    )

    it.effect("follows an instance's newest deployment and backup", () =>
      Effect.gen(function* () {
        yield* kiln
        const deployed = (
          id: number,
          status: "failed" | "succeeded",
          row: object = {}
        ) =>
          insertRows("deployment", {
            finished_at: start + id,
            id: `00000000-0000-4000-8000-00000000000${id}`,
            instance_id: lobby,
            instance_kind: "server",
            relay_id: relayId,
            started_at: start + id,
            status,
            trigger: "manual",
            ...row,
          })
        const backedUp = (id: number, status: "available" | "failed") =>
          insertBackup(`00000000-0000-4000-8000-0000000000b${id}`, {
            completed_at: start + id,
            created_at: start + id,
            relay_id: relayId,
            status,
            target_id: lobby,
          })
        // Whoever started it knows.
        yield* deployed(1, "failed", { triggered_by: "owner" })
        yield* backedUp(1, "failed")
        yield* look(failedDeploymentsSource)
        yield* look(failedBackupsSource)
        assert.sameMembers(
          (yield* listAlertsEffect(owner, { state: "open" })).map(({ kind }) =>
            String(kind)
          ),
          ["instance.backup-failed", "instance.deploy-failed"]
        )
        assert.deepStrictEqual(
          (yield* inbox(owner)).map(({ kind }) => kind),
          ["instance.backup-failed"]
        )
        yield* deployed(2, "succeeded")
        yield* backedUp(2, "available")
        yield* look(failedDeploymentsSource)
        yield* look(failedBackupsSource)
        assert.deepStrictEqual(yield* openNames(owner), [])
        assert.deepStrictEqual(yield* inbox(admin), [])
      })
    )
  })
})
