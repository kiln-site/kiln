import { randomUUID } from "node:crypto"

import { assert, layer } from "@effect/vitest"
import { Effect, Ref } from "effect"
import { TestClock } from "effect/testing"
import { vi } from "vite-plus/test"

import {
  scheduleFailure,
  type ScheduleRun,
} from "@workspace/contracts/schedules"
import type { AlertsPending } from "@/alerts/decisions"
import { failedSchedulesSource } from "@/alerts/schedule-sources.server"
import { watchSourceEffect } from "@/alerts/worker.server"
import { listAlertsEffect, openAlertEffect } from "@/effect/alerts"
import { Database } from "@/effect/database"
import { listNotificationsEffect } from "@/effect/notifications"
import type { AuthenticatedUser } from "@/lib/auth-session"
import { databaseTable } from "@/lib/database-config"
import { systemOwner, systemSchedules } from "@/lib/system-schedules"
import { TestDatabase, describeMysql, resetDatabase } from "@/test/database"
import {
  insertGrant,
  insertInstance,
  insertRelay,
  insertRows,
  insertUser,
} from "@/test/seed"

// The Relays are the boundary: the runs each has written down, and whether it
// can be reached.
const ranOn = vi.hoisted(() => new Map<string, Array<ScheduleRun>>())
const away = vi.hoisted(() => new Set<string>())
vi.mock("@/lib/relay-connection", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/relay-connection")>()),
  relayConnected: (relayId: string) => !away.has(relayId),
  relayRpc: async (relay: { id: string }, operation: string) => {
    if (operation !== "schedule.outcomes") throw new Error("Not expected")
    const runs = (ranOn.get(relay.id) ?? []).filter(
      ({ status }) => status !== "missed" && status !== "noop"
    )
    const newest = runs.at(-1)
    if (!newest) return { outcomes: [] }
    const worked = runs.map(({ status }) => status).lastIndexOf("succeeded")
    const first = runs
      .slice(worked + 1)
      .find(({ revision }) => revision === newest.revision)
    return {
      outcomes: [
        {
          failure: first ? scheduleFailure(newest, first.finishedAt) : null,
          scheduleId: newest.scheduleId,
        },
      ],
    }
  },
}))
// Which Apps use the one volume there is.
const volumeApps = vi.hoisted((): Array<string> => [])
const volumesUnread = vi.hoisted(() => new Set<string>())
vi.mock("@/lib/volume-reads.server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/volume-reads.server")>()),
  readRelayVolumes: async ({ id }: { id: string }) => {
    if (volumesUnread.has(id)) throw new Error("Timed out")
    return {
      protection: { ready: true, reason: null },
      volumes: [
        { id: "volume", users: volumeApps.map((appId) => ({ appId })) },
      ],
    }
  },
}))

const start = Date.parse("2026-12-01T12:00:00.000Z")
const minute = 60_000
const relayId = "relay0000001"
const lobby = "server000001"
const survival = "server000002"
const scheduleId = "14bb1e12-fab9-45f3-8f85-ae22d2f074e5"

const person = (id: string, role: "admin" | "user" = "user") =>
  ({ id, role }) as AuthenticatedUser
const admin = person("admin", "admin")

const target = (id: string, name: string) => ({
  id,
  kind: "instance" as const,
  name,
  relayId,
})

const kiln = Effect.gen(function* () {
  yield* resetDatabase
  ranOn.clear()
  away.clear()
  volumeApps.length = 0
  volumesUnread.clear()
  yield* TestClock.setTime(start)
  yield* insertUser("admin", { role: "admin" })
  yield* insertRelay(relayId)
  yield* insertInstance(relayId, lobby, { display_name: "Lobby" })
  yield* insertInstance(relayId, survival, { display_name: "Survival" })
})

// Someone who may see the schedules of these game servers.
const reader = Effect.fnUntraced(function* (
  id: string,
  servers: ReadonlyArray<string>
) {
  yield* insertUser(id)
  for (const resourceId of servers) {
    const grant = randomUUID()
    yield* insertGrant({
      id: grant,
      relayId,
      resourceId,
      resourceType: "instance",
      userId: id,
    })
    yield* insertRows(
      "access_selection",
      ["instance.read", "schedule.read"].map((permission) => ({
        access_id: grant,
        selection_key: permission,
        selection_kind: "permission",
      }))
    )
  }
})

const nightly = Effect.fnUntraced(function* (row: object = {}) {
  yield* insertRows("schedule", {
    created_at: 0,
    created_by: "admin",
    cron_expression: "0 0 * * *",
    enabled: true,
    id: scheduleId,
    name: "Nightly",
    revision: 1,
    updated_at: 0,
    ...row,
  })
  yield* insertRows(
    "schedule_target",
    [target(lobby, "Lobby"), target(survival, "Survival")].map((each) => ({
      created_at: 0,
      relay_id: relayId,
      schedule_id: scheduleId,
      target_id: each.id,
      target_kind: each.kind,
      target_name: each.name,
    }))
  )
})

const runAt = (
  at: number,
  status: ScheduleRun["status"],
  actionType: "backup" | "power" = "power"
): ScheduleRun => {
  const times = { finishedAt: at, startedAt: at }
  const failed = status !== "succeeded" && status !== "missed"
  return {
    ...times,
    id: `run-${at}`,
    revision: 1,
    scheduleId,
    scheduledAt: at,
    sequenceAttempts: [],
    status,
    targetRuns: failed
      ? [
          {
            ...times,
            attempts: [
              {
                ...times,
                actionId: "a4c1e6b9-2f7d-4c0a-8e35-7b9d2c6f1e44",
                actionType,
                error: "The container didn't stop",
                id: "attempt",
                status: "failed",
              },
            ],
            error: "The container didn't stop",
            id: "target",
            status: "failed",
            target: target(lobby, "Lobby"),
          },
        ]
      : [],
  }
}

const look = Effect.gen(function* () {
  const pending = yield* Ref.make<AlertsPending>(new Map())
  yield* watchSourceEffect(failedSchedulesSource, pending)
})

const open = (user: AuthenticatedUser) =>
  Effect.map(listAlertsEffect(user, { state: "open" }), (alerts) =>
    alerts.map(({ detail }) => detail)
  )
const heard = (user: AuthenticatedUser) =>
  Effect.map(listNotificationsEffect(user), (all) =>
    all.map(({ content }) => String(content.kind))
  )

describeMysql("schedule alerts", () => {
  layer(TestDatabase, { timeout: "300 seconds" })((it) => {
    it.effect("tells whoever can see the schedule, until it works again", () =>
      Effect.gen(function* () {
        yield* kiln
        yield* nightly()
        yield* reader("both", [lobby, survival])
        yield* reader("one", [lobby])
        ranOn.set(relayId, [runAt(start, "partial")])
        yield* look
        const failed = ["Lobby: The container didn't stop"]
        for (const user of [admin, person("both")]) {
          assert.deepStrictEqual(yield* open(user), failed)
          assert.deepStrictEqual(yield* heard(user), ["schedule.failed"])
        }
        assert.deepStrictEqual(yield* open(person("one")), [])
        assert.deepStrictEqual(yield* heard(person("one")), [])

        // One missed while its Relay was down doesn't say it works.
        ranOn.get(relayId)?.push(runAt(start + minute, "missed"))
        yield* TestClock.adjust("1 minute")
        yield* look
        assert.deepStrictEqual(yield* open(admin), failed)

        ranOn.get(relayId)?.push(runAt(start + 2 * minute, "succeeded"))
        yield* TestClock.adjust("1 minute")
        yield* look
        assert.deepStrictEqual(yield* open(admin), [])
        assert.deepStrictEqual(yield* heard(person("both")), [])
      })
    )

    it.effect("tells whoever made one that's of no instance", () =>
      Effect.gen(function* () {
        yield* kiln
        yield* insertUser("keeper")
        const grant = randomUUID()
        yield* insertGrant({
          id: grant,
          relayId,
          resourceId: relayId,
          resourceType: "relay",
          userId: "keeper",
        })
        yield* insertRows("access_selection", {
          access_id: grant,
          selection_key: "schedule.read",
          selection_kind: "permission",
        })
        yield* nightly({ created_by: "keeper" })
        const database = yield* Database
        yield* database.execute(
          "test.volume",
          `UPDATE ${databaseTable("schedule_target")}
              SET target_kind = 'volume'`
        )
        ranOn.set(relayId, [runAt(start, "failed")])
        yield* look
        assert.deepStrictEqual(yield* heard(person("keeper")), [
          "schedule.failed",
        ])
      })
    )

    it.effect("is over once it's turned off, and not news when it's back", () =>
      Effect.gen(function* () {
        yield* kiln
        yield* nightly()
        ranOn.set(relayId, [runAt(start, "failed")])
        yield* look
        const database = yield* Database
        const save = (enabled: boolean, revision: number) =>
          database.execute(
            "test.save",
            `UPDATE ${databaseTable("schedule")} SET enabled = ?, revision = ?`,
            [enabled, revision]
          )
        yield* save(false, 2)
        yield* look
        assert.deepStrictEqual(yield* open(admin), [])
        yield* save(true, 3)
        yield* look
        assert.deepStrictEqual(yield* open(admin), [])
      })
    )

    it.effect("doesn't tell twice of a backup that failed", () =>
      Effect.gen(function* () {
        yield* kiln
        yield* nightly()
        ranOn.set(relayId, [runAt(start, "failed", "backup")])
        // The backup's own alert has a moment to come first.
        yield* look
        assert.deepStrictEqual(yield* open(admin), [])
        yield* openAlertEffect({
          key: `instance.backup-failed:${relayId}:${lobby}`,
          news: true,
          subject: {
            detail: null,
            kind: "instance.backup-failed",
            resource: { id: lobby, name: "Lobby", relayId, type: "instance" },
          },
        })
        yield* TestClock.adjust("3 minutes")
        yield* look
        assert.lengthOf(yield* open(admin), 2)
        assert.deepStrictEqual(yield* heard(admin), ["instance.backup-failed"])
      })
    )

    it.effect("doesn't tell twice of a volume's backup, whoever it's of", () =>
      Effect.gen(function* () {
        const shop = "app000000001"
        const inApp = `instance.backup-failed:${relayId}:${shop}`
        const shared = `kiln.backup-failed:${relayId}:volume:volume`
        // What the schedule backs up, which Apps use the volume, and which
        // alert tells of it.
        for (const [kind, apps, key] of [
          ["volume", [shop], inApp],
          ["volume", [shop, "app000000002"], shared],
          ["app", [shop, "app000000002"], shared],
        ] as const) {
          yield* kiln
          yield* nightly()
          volumeApps.push(...apps)
          const failed = runAt(start, "failed", "backup")
          ranOn.set(relayId, [
            {
              ...failed,
              targetRuns: failed.targetRuns.map((each) => ({
                ...each,
                target: {
                  id: kind === "app" ? shop : "volume",
                  kind,
                  name: "Shop",
                  relayId,
                },
              })),
            },
          ])
          yield* openAlertEffect({
            key,
            news: true,
            subject: {
              detail: null,
              kind: "instance.backup-failed",
              resource: { id: shop, name: "Shop", relayId, type: "app" },
            },
          })
          // Its Relay can't say whose it is at first.
          volumesUnread.add(relayId)
          yield* TestClock.adjust("3 minutes")
          yield* look
          assert.lengthOf(yield* open(admin), 1)
          volumesUnread.clear()
          yield* look
          assert.lengthOf(yield* open(admin), 2)
          assert.deepStrictEqual(yield* heard(admin), [
            "instance.backup-failed",
          ])
        }
      })
    )

    it.effect("doesn't tell twice of a backup of very many", () =>
      Effect.gen(function* () {
        yield* kiln
        yield* nightly()
        const failed = runAt(start, "failed", "backup")
        const [each] = failed.targetRuns
        ranOn.set(relayId, [
          {
            ...failed,
            targetRuns: Array.from({ length: 2_000 }, () => each!),
          },
        ])
        yield* look
        assert.deepStrictEqual(yield* open(admin), [])
      })
    )

    it.effect("stays while a Relay can't say how it does", () =>
      Effect.gen(function* () {
        yield* kiln
        yield* nightly()
        ranOn.set(relayId, [runAt(start, "failed")])
        yield* look
        away.add(relayId)
        yield* look
        assert.lengthOf(yield* open(admin), 1)
        // It's back, and has forgotten the runs it had.
        away.clear()
        ranOn.clear()
        yield* look
        assert.lengthOf(yield* open(admin), 1)
        ranOn.set(relayId, [runAt(start + minute, "succeeded")])
        yield* look
        assert.deepStrictEqual(yield* open(admin), [])
      })
    )

    it.effect("goes by the runs since it was last saved", () =>
      Effect.gen(function* () {
        yield* kiln
        yield* nightly({ revision: 2 })
        ranOn.set(relayId, [
          runAt(start - 60 * minute, "failed", "backup"),
          { ...runAt(start, "failed", "backup"), revision: 2 },
        ])
        // The backup's own alert still has its moment to come first.
        yield* look
        assert.deepStrictEqual(yield* open(admin), [])
        yield* TestClock.adjust("3 minutes")
        yield* look
        assert.lengthOf(yield* open(admin), 1)
      })
    )

    it.effect("tells of a backup that keeps failing before it's told of", () =>
      Effect.gen(function* () {
        yield* kiln
        yield* nightly()
        ranOn.set(relayId, [])
        for (const at of [0, 1, 2, 3].map((each) => start + each * minute)) {
          assert.deepStrictEqual(yield* open(admin), [])
          yield* TestClock.setTime(at)
          ranOn.get(relayId)?.push(runAt(at, "failed", "backup"))
          yield* look
        }
        assert.lengthOf(yield* open(admin), 1)
      })
    )

    it.effect("gives Kiln's own automations another try", () =>
      Effect.gen(function* () {
        yield* kiln
        yield* reader("both", [lobby, survival])
        const [job] = systemSchedules
        yield* insertRows("schedule", {
          created_at: 0,
          created_by: systemOwner,
          cron_expression: job!.cron,
          enabled: true,
          hearth_next_run_at: start,
          id: job!.id,
          name: job!.name,
          revision: 1,
          updated_at: 0,
        })
        yield* insertRelay("relay0000002")
        yield* insertRows(
          "schedule_target",
          [relayId, "relay0000002"].map((id) => ({
            created_at: 0,
            relay_id: id,
            schedule_id: job!.id,
            target_id: id,
            target_kind: "relay",
            target_name: "Kiln",
          }))
        )
        const fails = (at: number) => {
          const run = { ...runAt(at, "failed"), scheduleId: job!.id }
          return insertRows("schedule_run", {
            created_at: at,
            id: run.id,
            relay_id: null,
            run_json: JSON.stringify(run),
            schedule_id: job!.id,
            scheduled_at: at,
            status: run.status,
            updated_at: at,
          })
        }
        yield* fails(start - 15 * minute)
        yield* look
        assert.deepStrictEqual(yield* open(admin), [])
        yield* fails(start)
        yield* look
        assert.lengthOf(
          yield* listAlertsEffect(admin, { scope: "kiln", state: "open" }),
          1
        )
        assert.deepStrictEqual(yield* open(person("both")), [])
      })
    )
  })
})
