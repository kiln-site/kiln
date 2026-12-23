import { randomUUID } from "node:crypto"

import { assert, layer } from "@effect/vitest"
import { Effect } from "effect"
import { TestClock } from "effect/testing"
import { vi } from "vite-plus/test"

import type { UptimeCheck } from "@workspace/contracts"
import { Database } from "@/effect/database"
import {
  copyUptimeSettingsEffect,
  deleteUptimeEffect,
  moveUptimeEffect,
  saveUptimePreferencesEffect,
  saveUptimeSettingsEffect,
  uptimeHistoryEffect,
  uptimeRecordsEffect,
} from "@/effect/uptime"
import { databaseTable } from "@/lib/database-config"
import { uptimeDefaults } from "@/lib/uptime"
import { TestDatabase, describeMysql, resetDatabase } from "@/test/database"
import { insertRelay, insertRows, insertUser } from "@/test/seed"
import { appChecksEffect } from "@/uptime/app-checks.server"

const app = "app000000001"
const copy = "app000000002"
const oldRelay = "relay0000001"
const newRelay = "relay0000002"
const others = ["relay0000003", "relay0000004"]

// The Relays are the only fake: which are connected, the domains each serves,
// which Apps someone stopped, which Relays another Hearth paused, and whether
// what they're asked about answers.
const fake = vi.hoisted(() => ({
  answers: true,
  asked: new Set<string>(),
  askedOf: new Set<string>(),
  away: new Set<string>(),
  domains: new Map<string, { appId: string; hostname: string }>(),
  paused: new Set<string>(),
  stopped: new Set<string>(),
}))
vi.mock("@/lib/relay-connection", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/relay-connection")>()),
  relayConnected: (id: string) => !fake.away.has(id),
  relayInstanceHealth: (id: string) =>
    fake.away.has(id)
      ? null
      : [...fake.stopped].map((appId) => ({
          id: appId,
          state: "stopped",
          type: "app",
        })),
  relayReportsPaused: (id: string) => fake.paused.has(id),
  relayRpc: async (
    { id }: { id: string },
    operation: string,
    { checks = [] }: { checks?: ReadonlyArray<UptimeCheck> }
  ) => {
    if (operation === "relay.uptime.check") {
      fake.askedOf.add(id)
      for (const check of checks) fake.asked.add(check.id)
      return {
        results: checks.map((check) => ({
          detail: fake.answers ? null : "HTTP 502",
          id: check.id,
          latencyMs: fake.answers ? 20 : null,
          state: fake.answers ? "up" : "down",
          status: fake.answers ? 200 : 502,
        })),
      }
    }
    const domain = fake.domains.get(id)
    return {
      dynamicConfiguration: null,
      routes: domain
        ? [
            {
              hostname: domain.hostname,
              id: "aaaaaaaa",
              name: "",
              owner: { id: domain.appId, kind: "app", service: null },
              path: null,
              redirect: null,
              stripPrefix: false,
              targetPort: 80,
              upstream: "http://app:80",
            },
          ]
        : [],
      staticConfiguration: null,
    }
  },
}))

const shop = (appId: string) => ({ appId, hostname: "shop.example.com" })
const createApp = (appId: string, relayId: string) =>
  insertRows("app", [
    {
      app_id: appId,
      config_ciphertext: "ciphertext",
      created_at: 0,
      created_by: "owner",
      name: appId,
      relay_id: relayId,
      updated_at: 0,
    },
  ])
const execute = (sql: string, values: ReadonlyArray<string | number>) =>
  Effect.flatMap(Database, (database) =>
    database.execute("test", sql, [...values])
  )

/** An App that answers at its domain, and what a while of checking does. */
const watched = Effect.gen(function* () {
  yield* resetDatabase
  yield* TestClock.setTime(Date.parse("2026-12-01T12:10:00.000Z"))
  fake.answers = true
  fake.away.clear()
  fake.domains.clear()
  fake.paused.clear()
  fake.stopped.clear()
  yield* insertUser("owner")
  for (const id of [oldRelay, newRelay, ...others]) yield* insertRelay(id)
  yield* createApp(app, oldRelay)
  fake.domains.set(oldRelay, shop(app))
  const check = yield* appChecksEffect()
  const aWhile = Effect.gen(function* () {
    fake.asked.clear()
    fake.askedOf.clear()
    for (let minute = 0; minute < 4; minute++) {
      yield* TestClock.adjust("1 minute")
      yield* check
    }
  })
  yield* aWhile
  assert.strictEqual(yield* stateOf(app), "up")
  // One more check, before anyone looks again at which Apps there are.
  const oneMore = Effect.gen(function* () {
    fake.asked.clear()
    fake.askedOf.clear()
    yield* TestClock.adjust("30 seconds")
    yield* check
  })
  return { aWhile, oneMore }
})

const stateOf = (appId: string) =>
  Effect.map(
    uptimeRecordsEffect("apps"),
    (records) => records.get(appId)?.state
  )

const startMove = Effect.gen(function* () {
  const now = Date.now()
  yield* insertRows("resource_migration", [
    {
      actor: JSON.stringify({ userId: "owner" }),
      create_key: randomUUID(),
      created_at: now,
      destination_id: copy,
      destination_name: "Shop",
      destination_relay_id: newRelay,
      id: randomUUID(),
      kind: "app",
      mode: "migrate",
      options: "{}",
      requested_by: "owner",
      source_id: app,
      source_name: "Shop",
      source_relay_id: oldRelay,
      state: "running",
      updated_at: now,
    },
  ])
  yield* createApp(copy, newRelay)
  yield* copyUptimeSettingsEffect(app, copy)
  fake.domains.set(newRelay, shop(copy))
})
const finishMove = execute(
  `UPDATE ${databaseTable("resource_migration")} SET state = 'completed'`,
  []
)

describeMysql("checking Apps", () => {
  layer(TestDatabase, { timeout: "300 seconds" })((it) => {
    // An address that never answered isn't down, so what it did before has to
    // outlast everything that keeps its App from being checked for a while.
    for (const interrupted of [false, true])
      it.effect(
        `sees a moved App go down${interrupted ? ", its move interrupted" : ""}`,
        () =>
          Effect.gen(function* () {
            const { aWhile } = yield* watched
            yield* startMove
            yield* aWhile
            // The old one has the visitors until its domain goes.
            assert.deepStrictEqual([...fake.asked], [app])
            fake.domains.delete(oldRelay)
            if (interrupted) yield* aWhile
            yield* moveUptimeEffect(app, { id: copy, relayId: newRelay }, true)
            if (interrupted) yield* aWhile
            yield* finishMove
            fake.answers = false
            yield* aWhile
            assert.strictEqual(yield* stateOf(copy), "down")
            assert.deepStrictEqual([...fake.asked], [copy])
            const history = yield* uptimeHistoryEffect([app, copy])
            assert.deepStrictEqual([...history.keys()], [copy])
          })
      )

    it.effect("asks nobody about an App that opted out, moved or not", () =>
      Effect.gen(function* () {
        const { aWhile } = yield* watched
        yield* saveUptimeSettingsEffect(
          { appId: app, relayId: oldRelay },
          { ...uptimeDefaults, enabled: false }
        )
        yield* startMove
        yield* aWhile
        fake.domains.delete(oldRelay)
        yield* moveUptimeEffect(app, { id: copy, relayId: newRelay }, true)
        yield* finishMove
        yield* aWhile
        assert.strictEqual(fake.asked.size, 0)
        assert.strictEqual((yield* uptimeRecordsEffect("apps")).size, 0)
      })
    )

    it.effect("asks only its owner's Relays, and Kiln's while they may", () =>
      Effect.gen(function* () {
        const { aWhile, oneMore } = yield* watched
        yield* insertUser("admin", { role: "admin", status: "enabled" })
        yield* insertUser("stranger")
        const relays = databaseTable("relay")
        const own = (owner: string, relayId: string, pool = 0) =>
          execute(
            `UPDATE ${relays} SET created_by = ?, uptime_pool = ? WHERE id = ?`,
            [owner, pool, relayId]
          )
        const [mine = "", kilns = ""] = others
        // The App is its Relay's owner's, having no other.
        yield* own("owner", oldRelay)
        yield* own("owner", mine)
        yield* own("admin", kilns, 1)
        yield* own("stranger", newRelay, 1)
        yield* aWhile
        assert.deepStrictEqual([...fake.askedOf].sort(), [mine, kilns].sort())

        // Each counts at once, not when Apps are next looked for.
        yield* saveUptimePreferencesEffect("owner", {
          intervalSeconds: 30,
          kilnRelays: false,
        })
        yield* oneMore
        assert.deepStrictEqual([...fake.askedOf], [mine])

        yield* saveUptimePreferencesEffect("owner", { kilnRelays: true })
        yield* aWhile
        assert.strictEqual(fake.askedOf.size, 2)
        // It isn't Kiln's once its owner is no administrator.
        yield* execute(
          `UPDATE ${databaseTable("user")} SET role = 'user' WHERE id = ?`,
          ["admin"]
        )
        yield* oneMore
        assert.deepStrictEqual([...fake.askedOf], [mine])

        yield* saveUptimePreferencesEffect("stranger", { intervalSeconds: 30 })
        yield* aWhile
        yield* execute(
          `UPDATE ${databaseTable("app")} SET owner_id = 'stranger'`,
          []
        )
        yield* oneMore
        assert.deepStrictEqual([...fake.askedOf], [newRelay])
      })
    )

    it.effect("asks nobody about an App that was deleted since", () =>
      Effect.gen(function* () {
        const { oneMore } = yield* watched
        yield* saveUptimeSettingsEffect(
          { appId: app, relayId: oldRelay },
          { ...uptimeDefaults, enabled: false }
        )
        yield* execute(`DELETE FROM ${databaseTable("app")}`, [])
        yield* deleteUptimeEffect(app)
        yield* oneMore
        assert.strictEqual(fake.asked.size, 0)
      })
    )

    it.effect("keeps checking a moved App whose new Relay goes away", () =>
      Effect.gen(function* () {
        const { aWhile } = yield* watched
        yield* startMove
        fake.domains.delete(oldRelay)
        yield* moveUptimeEffect(app, { id: copy, relayId: newRelay }, true)
        yield* aWhile
        fake.away.add(newRelay)
        yield* finishMove
        fake.answers = false
        yield* aWhile
        assert.strictEqual(yield* stateOf(copy), "down")
      })
    )

    it.effect("checks a stopped App's copy whose Relay goes at once", () =>
      Effect.gen(function* () {
        const { aWhile } = yield* watched
        yield* startMove
        fake.stopped.add(app)
        yield* aWhile
        assert.strictEqual(yield* stateOf(app), "paused")
        fake.domains.delete(oldRelay)
        yield* aWhile
        yield* moveUptimeEffect(app, { id: copy, relayId: newRelay }, true)
        yield* finishMove
        fake.away.add(newRelay)
        fake.answers = false
        yield* aWhile
        assert.strictEqual(yield* stateOf(copy), "down")
      })
    )

    it.effect("checks a stopped App's copy at once, however seldom it is", () =>
      Effect.gen(function* () {
        const { aWhile } = yield* watched
        yield* saveUptimeSettingsEffect(
          { appId: app, relayId: oldRelay },
          { intervalSeconds: 3_600 }
        )
        yield* startMove
        fake.stopped.add(app)
        yield* TestClock.adjust("1 hour")
        yield* aWhile
        assert.strictEqual(yield* stateOf(app), "paused")
        fake.domains.delete(oldRelay)
        yield* moveUptimeEffect(app, { id: copy, relayId: newRelay }, true)
        yield* finishMove
        yield* aWhile
        assert.strictEqual(yield* stateOf(copy), "up")
      })
    )

    it.effect(
      "rests a moved App that left its domains, until it has them",
      () =>
        Effect.gen(function* () {
          const { aWhile } = yield* watched
          yield* startMove
          fake.domains.clear()
          yield* moveUptimeEffect(app, { id: copy, relayId: newRelay }, false)
          yield* finishMove
          fake.away.add(newRelay)
          fake.answers = false
          yield* aWhile
          assert.strictEqual(yield* stateOf(copy), "paused")
          assert.strictEqual(fake.asked.size, 0)
          fake.away.clear()
          fake.domains.set(newRelay, shop(copy))
          yield* aWhile
          assert.strictEqual(yield* stateOf(copy), "down")
        })
    )

    it.effect("neither checks nor asks a Relay another Hearth paused", () =>
      Effect.gen(function* () {
        const { aWhile } = yield* watched
        const [other = ""] = others
        fake.paused.add(other)
        yield* aWhile
        assert.isAbove(fake.askedOf.size, 0)
        assert.isFalse(fake.askedOf.has(other))
        fake.paused.add(oldRelay)
        yield* aWhile
        assert.strictEqual(yield* stateOf(app), "paused")
        assert.strictEqual(fake.asked.size, 0)
      })
    )

    it.effect("is down after as many failures as its owner prefers", () =>
      Effect.gen(function* () {
        const { aWhile } = yield* watched
        yield* execute(
          `UPDATE ${databaseTable("relay")} SET created_by = 'owner'`,
          []
        )
        yield* saveUptimePreferencesEffect("owner", { failures: 6 })
        fake.answers = false
        yield* aWhile
        assert.strictEqual(yield* stateOf(app), "up")
        yield* aWhile
        assert.strictEqual(yield* stateOf(app), "down")
      })
    )

    it.effect("rests while its Relay is paused, and goes on after", () =>
      Effect.gen(function* () {
        const { aWhile } = yield* watched
        const enable = (enabled: number) =>
          execute(
            `UPDATE ${databaseTable("relay")} SET enabled = ? WHERE id = ?`,
            [enabled, oldRelay]
          )
        yield* enable(0)
        yield* aWhile
        assert.strictEqual(yield* stateOf(app), "paused")
        assert.strictEqual(fake.asked.size, 0)
        yield* enable(1)
        fake.answers = false
        yield* aWhile
        assert.strictEqual(yield* stateOf(app), "down")
      })
    )

    it.effect("keeps checking while its Relay is away", () =>
      Effect.gen(function* () {
        const { aWhile } = yield* watched
        fake.away.add(oldRelay)
        yield* aWhile
        assert.strictEqual(yield* stateOf(app), "up")
        fake.answers = false
        yield* aWhile
        assert.strictEqual(yield* stateOf(app), "down")
      })
    )

    // Whatever paused it: the pause isn't a check that the next can wait for.
    it.effect("checks at once an App that's back, however seldom it is", () =>
      Effect.gen(function* () {
        const { aWhile } = yield* watched
        yield* saveUptimeSettingsEffect(
          { appId: app, relayId: oldRelay },
          { intervalSeconds: 3_600 }
        )
        fake.domains.clear()
        yield* aWhile
        assert.strictEqual(yield* stateOf(app), "paused")
        fake.domains.set(oldRelay, shop(app))
        yield* aWhile
        assert.strictEqual(yield* stateOf(app), "up")
        yield* TestClock.adjust("1 hour")
        fake.stopped.add(app)
        yield* aWhile
        assert.strictEqual(yield* stateOf(app), "paused")
        fake.stopped.clear()
        yield* aWhile
        assert.strictEqual(yield* stateOf(app), "up")
      })
    )

    it.effect("isn't covered without another Relay, and knows it again", () =>
      Effect.gen(function* () {
        const { aWhile } = yield* watched
        yield* saveUptimeSettingsEffect(
          { appId: app, relayId: oldRelay },
          { intervalSeconds: 3_600 }
        )
        const check = (checks: number) =>
          execute(
            `UPDATE ${databaseTable("relay")} SET uptime_checks = ?
              WHERE id <> ?`,
            [checks, oldRelay]
          )
        yield* check(0)
        yield* TestClock.adjust("1 hour")
        yield* aWhile
        assert.strictEqual(yield* stateOf(app), "uncovered")
        // Not even by its own Relay, which still checks.
        assert.strictEqual(fake.asked.size, 0)
        yield* check(1)
        yield* aWhile
        assert.strictEqual(yield* stateOf(app), "up")
        // Ones that are only away may be back in a minute.
        for (const id of [newRelay, ...others]) fake.away.add(id)
        yield* TestClock.adjust("1 hour")
        yield* aWhile
        assert.strictEqual(yield* stateOf(app), "unknown")
      })
    )

    it.effect("rests without a domain, and knows it when it's back", () =>
      Effect.gen(function* () {
        const { aWhile } = yield* watched
        fake.domains.clear()
        yield* aWhile
        assert.strictEqual(yield* stateOf(app), "paused")
        assert.strictEqual(fake.asked.size, 0)
        fake.answers = false
        fake.domains.set(oldRelay, shop(app))
        yield* aWhile
        assert.strictEqual(yield* stateOf(app), "down")
        // Another one has yet to answer for the first time.
        fake.domains.set(oldRelay, { appId: app, hostname: "new.example.com" })
        yield* aWhile
        assert.strictEqual(yield* stateOf(app), "unknown")
      })
    )
  })
})
