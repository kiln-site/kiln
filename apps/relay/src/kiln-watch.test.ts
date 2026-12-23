import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import type { KilnWatch as Watch } from "@workspace/contracts"
import { Effect } from "effect"
import { TestClock } from "effect/testing"
import { it } from "@effect/vitest"
import { expect, onTestFinished } from "vite-plus/test"

import type { KilnLook } from "./kiln-watch-decisions.js"
import type { KilnPushResult } from "./kiln-watch-looks.js"
import { KilnWatch } from "./kiln-watch.js"

const works: KilnLook = { answered: true, detail: null, state: "working" }
const fails: KilnLook = { answered: true, detail: "HTTP 502", state: "failing" }

const phone = "https://push.example.com/phone"
const laptop = "https://push.example.com/laptop"

const watch: Watch = {
  besideHearth: false,
  devices: [phone, laptop].map((endpoint) => ({
    endpoint,
    stopped: { body: "c3RvcHBlZA==", headers: {} },
    unreachable: { body: "dW5yZWFjaGFibGU=", headers: {} },
  })),
  expiresAt: 12 * 60 * 60_000,
  url: "https://kiln.example.com",
}
const installationId = "installation"

const fixture = Effect.gen(function* () {
  const dataDirectory = yield* Effect.promise(() =>
    mkdtemp(join(tmpdir(), "kiln-watch-"))
  )
  onTestFinished(() => rm(dataDirectory, { force: true, recursive: true }))
  const world = {
    address: works,
    sent: [] as Array<string>,
    services: new Map<string, KilnPushResult>(),
  }
  const start = (config = { dataDirectory, installationId }) =>
    new KilnWatch(config, {
      lookAtAddress: () => Effect.sync(() => world.address),
      lookAtHearth: () => Effect.succeed(works),
      paused: () => false,
      send: ({ endpoint }) =>
        Effect.sync(() => {
          const result = world.services.get(endpoint) ?? "delivered"
          if (result === "delivered") world.sent.push(endpoint)
          return result
        }),
    })
  const pass = Effect.fnUntraced(function* (relay: KilnWatch, minutes: number) {
    for (let look = 0; look < minutes * 2; look++) {
      yield* TestClock.adjust("30 seconds")
      yield* relay.look()
    }
  })
  return { pass, start, world }
})

it.effect("tells each device once of an outage that lasts", () =>
  Effect.gen(function* () {
    const { pass, start, world } = yield* fixture
    let relay = start()
    yield* relay.write({ installationId, watch })
    // It never answered this Relay, so it may not be meant to.
    world.address = fails
    yield* pass(relay, 10)
    expect(world.sent).toEqual([])

    world.address = works
    yield* pass(relay, 1)
    world.address = fails
    yield* pass(relay, 2)
    world.address = works
    yield* pass(relay, 1)
    expect(world.sent).toEqual([])

    world.address = fails
    world.services.set(laptop, "failed")
    yield* pass(relay, 5)
    expect(world.sent).toEqual([phone])
    // It knows whom it told, whichever way it stops.
    relay = start()
    world.services.delete(laptop)
    yield* pass(relay, 6)
    expect(world.sent).toEqual([phone, laptop])
    expect(yield* relay.status({ installationId })).toMatchObject({
      outage: { kind: "unreachable", until: null },
      state: "down",
    })

    world.address = works
    yield* pass(relay, 2)
    const { outage } = yield* relay.status({ installationId })
    expect(outage?.until).toEqual(expect.any(Number))
    expect(world.sent).toHaveLength(2)
  })
)

it.effect("holds back while Hearth restarts, but not for good", () =>
  Effect.gen(function* () {
    const { pass, start, world } = yield* fixture
    const relay = start()
    yield* relay.write({ installationId, watch })
    yield* pass(relay, 6)
    yield* relay.hold({ installationId })
    world.address = fails
    yield* pass(relay, 9)
    expect(world.sent).toEqual([])
    yield* pass(relay, 2)
    expect(world.sent).toEqual([phone, laptop])
  })
)

it.effect("leaves an address to Hearth only while Hearth asks", () =>
  Effect.gen(function* () {
    const { pass, start, world } = yield* fixture
    const relay = start()
    yield* relay.write({ installationId, watch })
    yield* pass(relay, 6)
    world.address = fails
    for (let minute = 0; minute < 10; minute++) {
      yield* relay.status({ installationId })
      yield* pass(relay, 1)
    }
    expect(yield* relay.status({ installationId })).toMatchObject({
      state: "down",
    })
    expect(world.sent).toEqual([])
    yield* pass(relay, 2)
    expect(world.sent).toEqual([phone, laptop])
  })
)

it.effect("holds back what Hearth knew of while either restarts", () =>
  Effect.gen(function* () {
    const { pass, start, world } = yield* fixture
    let relay = start()
    yield* relay.write({ installationId, watch })
    yield* pass(relay, 6)
    world.address = fails
    const asked = Effect.fnUntraced(function* (minutes: number) {
      for (let minute = 0; minute < minutes; minute++) {
        yield* relay.status({ installationId })
        yield* pass(relay, 1)
      }
    })
    yield* asked(5)
    relay = start()
    yield* pass(relay, 4)
    yield* asked(5)
    yield* relay.hold({ installationId })
    yield* pass(relay, 9)
    yield* relay.write({ installationId, watch })
    yield* asked(5)
    expect(world.sent).toEqual([])
  })
)

it.effect("sends nothing for another installation's Hearth", () =>
  Effect.gen(function* () {
    const { start, world } = yield* fixture
    const relay = start()
    const theirs = { installationId: "another-installation" }
    yield* Effect.flip(relay.write({ ...theirs, watch }))
    yield* Effect.flip(
      relay.test({
        ...theirs,
        pushes: [{ body: "dGVzdA==", endpoint: phone, headers: {} }],
      })
    )
    yield* Effect.flip(relay.status(theirs))
    expect(world.sent).toEqual([])
    expect(yield* relay.status({ installationId })).toMatchObject({
      state: "off",
    })
  })
)
