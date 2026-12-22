import { assert, layer } from "@effect/vitest"
import { Effect } from "effect"
import { TestClock } from "effect/testing"

import {
  moveUptimeEffect,
  pruneUptimeEffect,
  recordUptimeEffect,
  saveUptimeSettingsEffect,
  uptimeHistoryEffect,
  uptimeRecordsEffect,
  uptimeSettingsEffect,
  type UptimeCounts,
  type UptimeRecord,
} from "@/effect/uptime"
import { dayMs, uptimeDefaults } from "@/lib/uptime"
import { TestDatabase, describeMysql, resetDatabase } from "@/test/database"

const start = Date.parse("2026-12-01T12:10:00.000Z")
const app = "app000000001"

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
        yield* resetDatabase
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
        yield* resetDatabase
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

    it.effect(
      "goes with an App that moves, and stops for one that opts out",
      () =>
        Effect.gen(function* () {
          yield* resetDatabase
          yield* TestClock.setTime(start)
          yield* recordUptimeEffect([checked(start, up(40))])
          const settings = { ...uptimeDefaults, path: "/health" }
          yield* saveUptimeSettingsEffect(app, settings)
          const copy = "app000000002"
          yield* moveUptimeEffect(app, copy)
          assert.deepStrictEqual(
            (yield* uptimeSettingsEffect()).get(copy),
            settings
          )
          assert.lengthOf(
            (yield* uptimeHistoryEffect([copy])).get(copy)?.days ?? [],
            1
          )
          yield* recordUptimeEffect([
            { ...checked(start, up(40)), instanceId: copy },
          ])
          yield* saveUptimeSettingsEffect(copy, { ...settings, enabled: false })
          assert.strictEqual((yield* uptimeRecordsEffect("apps")).size, 0)
          // Opted back in, it's there while it waits for a check.
          yield* saveUptimeSettingsEffect(copy, settings)
          const waiting = (yield* uptimeRecordsEffect("apps")).get(copy)
          assert.strictEqual(waiting?.state, "unknown")
          assert.strictEqual(waiting?.checkedAt, 0)
        })
    )
  })
})
