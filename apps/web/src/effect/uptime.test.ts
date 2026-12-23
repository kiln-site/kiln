import { assert, layer } from "@effect/vitest"
import { Effect } from "effect"
import { TestClock } from "effect/testing"

import { ResourceNotFoundError } from "@/effect/errors"
import {
  copyUptimeSettingsEffect,
  moveUptimeEffect,
  pruneUptimeEffect,
  recordUptimeEffect,
  saveUptimeSettingsEffect,
  uptimeHistoryEffect,
  uptimeRecordsEffect,
  uptimeMonitorsEffect,
  type UptimeCounts,
  type UptimeRecord,
} from "@/effect/uptime"
import { dayMs, uptimeDefaults } from "@/lib/uptime"
import { TestDatabase, describeMysql, resetDatabase } from "@/test/database"
import { insertRelay, insertRows, insertUser } from "@/test/seed"

const start = Date.parse("2026-12-01T12:10:00.000Z")
const app = "app000000001"
const copy = "app000000002"
const relayId = "relay0000001"
const on = (appId: string) => ({ appId, relayId })

const apps = insertRows(
  "app",
  [app, copy].map((appId) => ({
    app_id: appId,
    config_ciphertext: "ciphertext",
    created_at: start,
    created_by: "owner",
    name: appId,
    relay_id: relayId,
    updated_at: start,
  }))
)
const reset = Effect.andThen(
  resetDatabase,
  Effect.all([insertUser("owner"), insertRelay(relayId)])
).pipe(Effect.andThen(apps))

const checked = (
  at: number,
  counts: UptimeCounts
): UptimeRecord & { counts: UptimeCounts } => ({
  checkedAt: at,
  counts,
  detail: null,
  failingSince: null,
  failures: 0,
  instanceId: app,
  latencyMs: counts.latencyMs,
  relayId: "relay0000001",
  routed: true,
  since: start,
  state: "up",
  upAt: at,
  url: "https://shop.example.com",
  vantages: [
    {
      detail: null,
      latencyMs: counts.latencyMs,
      relayId: "relay0000002",
      self: false,
      state: "up",
    },
  ],
})

const up = (latencyMs: number) => ({ down: 0, latencyMs, up: 1 })

describeMysql("uptime", () => {
  layer(TestDatabase, { timeout: "300 seconds" })((it) => {
    it.effect("keeps a round of more Apps than one statement takes", () =>
      Effect.gen(function* () {
        yield* reset
        yield* recordUptimeEffect(
          Array.from({ length: 6_000 }, (_, index) => ({
            ...checked(start, up(40)),
            instanceId: `app${String(index).padStart(9, "0")}`,
          }))
        )
        assert.strictEqual((yield* uptimeRecordsEffect("apps")).size, 6_000)
      })
    )

    it.effect("counts checks by the hour and the day", () =>
      Effect.gen(function* () {
        yield* reset
        yield* TestClock.setTime(start)
        const record = checked(start, up(40))
        yield* recordUptimeEffect([record])
        yield* recordUptimeEffect([checked(start + 60_000, up(60))])
        yield* recordUptimeEffect([
          checked(start + 3_600_000, { down: 2, latencyMs: null, up: 0 }),
        ])
        yield* TestClock.adjust("1 hour")
        const { counts: _counts, ...kept } = checked(start + 3_600_000, {
          down: 2,
          latencyMs: null,
          up: 0,
        })
        assert.deepStrictEqual(
          (yield* uptimeRecordsEffect("apps")).get(app),
          kept
        )
        const history = (yield* uptimeHistoryEffect([app])).get(app)
        const hour = Date.parse("2026-12-01T12:00:00.000Z")
        assert.deepStrictEqual(history?.hours, [
          { down: 0, latencyMs: 50, startsAt: hour, up: 2 },
          { down: 2, latencyMs: null, startsAt: hour + 3_600_000, up: 0 },
        ])
        assert.deepStrictEqual(history?.days, [
          {
            down: 2,
            latencyMs: 50,
            startsAt: Date.parse("2026-12-01T00:00:00.000Z"),
            up: 2,
          },
        ])
        // Hours go long before days do.
        yield* TestClock.adjust("10 days")
        yield* pruneUptimeEffect()
        yield* TestClock.setTime(start + dayMs / 2)
        const later = (yield* uptimeHistoryEffect([app])).get(app)
        assert.lengthOf(later?.hours ?? [], 0)
        assert.lengthOf(later?.days ?? [], 1)
      })
    )

    it.effect("counts failures when they happened, not when it's down", () =>
      Effect.gen(function* () {
        yield* reset
        const midnight = Date.parse("2026-12-02T00:00:00.000Z")
        const quarter = 15 * 60_000
        yield* TestClock.setTime(midnight + quarter)
        yield* recordUptimeEffect([
          {
            ...checked(midnight + quarter, { down: 3, latencyMs: null, up: 0 }),
            failingSince: midnight - quarter,
          },
        ])
        const history = (yield* uptimeHistoryEffect([app])).get(app)
        for (const buckets of [history?.hours, history?.days])
          assert.deepStrictEqual(
            buckets?.map(({ down }) => down),
            [1, 2]
          )
      })
    )

    it.effect("changes only an App of the Relay it was asked on", () =>
      Effect.gen(function* () {
        yield* reset
        const error = yield* Effect.flip(
          saveUptimeSettingsEffect(
            { appId: app, relayId: "relay0000002" },
            { ...uptimeDefaults, enabled: false }
          )
        )
        assert.instanceOf(error, ResourceNotFoundError)
        assert.strictEqual((yield* uptimeMonitorsEffect()).size, 0)
      })
    )

    it.effect("starts over when an App is asked for something else", () =>
      Effect.gen(function* () {
        yield* reset
        yield* TestClock.setTime(start)
        const before = { ...checked(start, up(40)), revision: 0 }
        yield* recordUptimeEffect([before])
        const settings = { ...uptimeDefaults, path: "/health" }
        yield* saveUptimeSettingsEffect(on(app), settings)
        // One that was under way as the settings changed, and changed back.
        yield* recordUptimeEffect([before])
        yield* saveUptimeSettingsEffect(on(app), uptimeDefaults)
        yield* recordUptimeEffect([before])
        const standing = Effect.map(uptimeRecordsEffect("apps"), (records) => {
          const { state, upAt, url } = records.get(app)!
          return { state, upAt, url }
        })
        assert.deepStrictEqual(yield* standing, {
          state: "unknown",
          upAt: null,
          url: "https://shop.example.com",
        })
        yield* recordUptimeEffect([{ ...before, revision: 2 }])
        yield* saveUptimeSettingsEffect(on(app), {
          ...uptimeDefaults,
          intervalSeconds: 300,
        })
        assert.strictEqual((yield* standing).state, "up")
      })
    )

    it.effect("keeps an App opted out as someone else changes the rest", () =>
      Effect.gen(function* () {
        yield* reset
        yield* saveUptimeSettingsEffect(on(app), { enabled: false })
        yield* saveUptimeSettingsEffect(on(app), { failures: 5 })
        assert.deepStrictEqual(
          (yield* uptimeMonitorsEffect()).get(app)?.settings,
          { ...uptimeDefaults, enabled: false, failures: 5 }
        )
        assert.strictEqual((yield* uptimeRecordsEffect("apps")).size, 0)
      })
    )

    it.effect("forgets a check kept after its App was deleted", () =>
      Effect.gen(function* () {
        yield* reset
        yield* TestClock.setTime(start)
        const deleted = "app000000009"
        yield* recordUptimeEffect([
          checked(start, up(40)),
          { ...checked(start, up(40)), instanceId: deleted },
        ])
        yield* pruneUptimeEffect()
        const history = yield* uptimeHistoryEffect([app, deleted])
        assert.deepStrictEqual([...history.keys()], [app])
        const records = yield* uptimeRecordsEffect("apps")
        assert.deepStrictEqual([...records.keys()], [app])
      })
    )

    it.effect(
      "goes with an App that moves, and stops for one that opts out",
      () =>
        Effect.gen(function* () {
          yield* reset
          yield* TestClock.setTime(start)
          yield* recordUptimeEffect([checked(start, up(40))])
          yield* saveUptimeSettingsEffect(on(app), uptimeDefaults)
          yield* copyUptimeSettingsEffect(app, copy)
          // Changed as the move went on, before it was run again.
          yield* TestClock.adjust("1 minute")
          const settings = { ...uptimeDefaults, path: "/health" }
          yield* saveUptimeSettingsEffect(on(app), settings)
          yield* copyUptimeSettingsEffect(app, copy)
          yield* recordUptimeEffect([
            { ...checked(start, up(40)), revision: 2 },
          ])
          yield* moveUptimeEffect(
            app,
            { id: copy, relayId: "relay0000003" },
            true
          )
          // It answered before, so failing from now on is being down.
          const moved = yield* uptimeRecordsEffect("apps")
          assert.deepStrictEqual([...moved.keys()], [copy])
          assert.strictEqual(moved.get(copy)?.upAt, start)
          assert.strictEqual(moved.get(copy)?.relayId, "relay0000003")
          assert.deepStrictEqual(
            (yield* uptimeMonitorsEffect()).get(copy)?.settings,
            settings
          )
          assert.lengthOf(
            (yield* uptimeHistoryEffect([copy])).get(copy)?.days ?? [],
            1
          )
          // Until the old one is deleted, checking it takes what it took.
          assert.deepStrictEqual(
            (yield* uptimeMonitorsEffect()).get(app)?.settings,
            settings
          )
          yield* recordUptimeEffect([
            { ...checked(start, up(40)), instanceId: copy },
          ])
          yield* saveUptimeSettingsEffect(on(copy), {
            ...settings,
            enabled: false,
          })
          assert.strictEqual((yield* uptimeRecordsEffect("apps")).size, 0)
          // Opted back in, it's there while it waits for a check.
          yield* saveUptimeSettingsEffect(on(copy), settings)
          const waiting = (yield* uptimeRecordsEffect("apps")).get(copy)
          assert.strictEqual(waiting?.state, "unknown")
          assert.strictEqual(waiting?.checkedAt, 0)
        })
    )
  })
})
