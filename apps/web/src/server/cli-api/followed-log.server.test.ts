import { assert, describe, it } from "@effect/vitest"
import {
  cliLogEventMaxBytes,
  type CliLogEvent,
  type RelayConsoleLine,
} from "@workspace/contracts"
import { DateTime, Effect, Fiber, Queue, Stream } from "effect"
import { TestClock } from "effect/testing"

import { followedLog, type RelayLogEvent } from "./followed-log.server"
import { logFilter, type LogFilter } from "./log-filter.server"

// A Relay console as Hearth reads it: a log's newest lines in a `reset`,
// its older ones after that as `history`, newest first, and new lines as
// they come, interleaved with the history.

const DEPLOYED = "2026-12-08T10:00:00.000Z"
const REDEPLOYED = "2026-12-08T11:00:00.000Z"

const line = (n: number): RelayConsoleLine => ({
  id: `line-${n}`,
  level: "info",
  text: `step ${n}`,
  timestamp: `2026-12-08T10:00:${String(n).padStart(2, "0")}.000Z`,
})
const range = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, index) => line(from + index))
const lifecycle = (startedAt: string) => [
  { state: "started" as const, time: startedAt },
]
const reset = (
  lines: ReadonlyArray<RelayConsoleLine>,
  truncated: boolean,
  startedAt = DEPLOYED
): RelayLogEvent => ({
  type: "reset",
  instanceId: "a".repeat(12),
  lifecycle: lifecycle(startedAt),
  lines: [...lines],
  truncated,
})
const history = (
  lines: ReadonlyArray<RelayConsoleLine>,
  truncated: boolean
): RelayLogEvent => ({
  type: "history",
  instanceId: "a".repeat(12),
  lifecycle: lifecycle(DEPLOYED),
  lines: [...lines],
  truncated,
})
const newLine = (n: number): RelayLogEvent => ({ type: "line", line: line(n) })

const texts = (event: CliLogEvent) =>
  event.type === "line"
    ? [event.line.text]
    : event.lines.map(({ text }) => text)
const steps = (from: number, to: number) =>
  range(from, to).map(({ text }) => text)

/**
 * Follows a Relay console fed by the test; `next` waits for what the CLI is
 * sent next.
 */
const following = (limit: number, filter: LogFilter = logFilter({})) =>
  Effect.gen(function* () {
    const relay = yield* Queue.unbounded<RelayLogEvent>()
    const sent = yield* Queue.unbounded<CliLogEvent>()
    yield* followedLog(Stream.fromQueue(relay), limit, filter).pipe(
      Stream.runForEach((event) => Queue.offer(sent, event)),
      Effect.forkScoped
    )
    const send = (...events: Array<RelayLogEvent>) =>
      Queue.offerAll(relay, events)
    const next = Queue.take(sent).pipe(
      Effect.map((event) => ({
        event,
        shown: [event.type, ...texts(event)],
        truncated: event.type !== "line" && event.truncated,
      }))
    )
    return { next, send }
  })

describe("followedLog", () => {
  // The regression: a deployment's log, too long for the Relay's first
  // frame, was followed by its older lines, which read as a new log.
  it.effect(
    "sends a log's older lines with its first, never as a new log",
    () =>
      Effect.gen(function* () {
        const { next, send } = yield* following(2_000)
        yield* send(
          reset(range(41, 60), true),
          newLine(61),
          history(range(21, 40), true),
          history(range(1, 20), false)
        )
        const first = yield* next
        assert.deepStrictEqual(first.shown, ["history", ...steps(1, 60)])
        assert.isFalse(first.truncated)
        assert.deepStrictEqual((yield* next).shown, ["line", "step 61"])

        // Older lines that come late, as a backfill's, aren't new.
        yield* send(history(range(1, 5), false), newLine(62))
        assert.deepStrictEqual((yield* next).shown, ["line", "step 62"])
      }).pipe(Effect.scoped)
  )

  it.effect("sends a new deployment's log as a reset", () =>
    Effect.gen(function* () {
      const { next, send } = yield* following(2_000)
      yield* send(
        reset(range(1, 3), false),
        newLine(4),
        reset(range(10, 11), false, REDEPLOYED),
        newLine(12)
      )
      const shown = []
      for (let index = 0; index < 4; index++) shown.push((yield* next).shown)
      assert.deepStrictEqual(shown, [
        ["history", ...steps(1, 3)],
        ["line", "step 4"],
        ["reset", ...steps(10, 11)],
        ["line", "step 12"],
      ])
    }).pipe(Effect.scoped)
  )

  it.effect(
    "resumes from older frames without replaying or merging identical lines",
    () =>
      Effect.gen(function* () {
        const first = yield* following(1)
        yield* first.send(reset(range(1, 2), false), newLine(3))
        yield* first.next
        const after = (yield* first.next).event.cursor
        const repeated = { ...line(3), id: "another-line" }
        const resumed = yield* Stream.runCollect(
          followedLog(
            Stream.make(
              reset([line(5)], true),
              newLine(6),
              history([line(3), repeated, line(4)], true),
              history(range(1, 2), false),
              reset([line(3)], false, REDEPLOYED)
            ),
            1,
            logFilter({}),
            { after }
          )
        )
        assert.deepStrictEqual(
          resumed.map((event) => [event.type, ...texts(event)]),
          [
            ["line", "step 3"],
            ["line", "step 4"],
            ["line", "step 5"],
            ["line", "step 6"],
            ["reset", "step 3"],
          ]
        )
      }).pipe(Effect.scoped)
  )

  it.effect("distinguishes a gap from a new log during a disconnect", () =>
    Effect.gen(function* () {
      const first = yield* following(2)
      yield* first.send(reset(range(1, 2), false))
      const after = (yield* first.next).event.cursor
      const resume = (snapshot: RelayLogEvent) =>
        Stream.runCollect(
          followedLog(Stream.make(snapshot, newLine(6)), 2, logFilter({}), {
            after,
          })
        )

      const gap = yield* resume(reset(range(3, 5), false))
      assert.deepInclude(gap[0]!, { type: "history", truncated: true })
      assert.deepStrictEqual(gap.flatMap(texts), steps(4, 6))

      const changed = yield* resume(reset(range(1, 2), false, REDEPLOYED))
      assert.strictEqual(changed[0]!.type, "reset")
      assert.deepStrictEqual(changed.flatMap(texts), [...steps(1, 2), "step 6"])

      const quiet = yield* resume(reset(range(1, 2), false))
      assert.deepStrictEqual(quiet.flatMap(texts), ["step 6"])
    }).pipe(Effect.scoped)
  )

  it.effect("resumes a filtered log whose first batch was empty", () =>
    Effect.gen(function* () {
      const filter = logFilter({ grep: "step 4" })
      const first = yield* following(1, filter)
      yield* first.send(reset(range(1, 3), false))
      const after = (yield* first.next).event.cursor
      const resumed = yield* Stream.runCollect(
        followedLog(
          Stream.make(reset(range(3, 5), true), newLine(40)),
          1,
          filter,
          { after }
        )
      )
      assert.deepStrictEqual(
        resumed.map((event) => [event.type, ...texts(event)]),
        [
          ["line", "step 4"],
          ["line", "step 40"],
        ]
      )
    }).pipe(Effect.scoped)
  )

  it.effect("sends at most `limit` of a log's latest lines first", () =>
    Effect.gen(function* () {
      const { next, send } = yield* following(25)
      yield* send(
        reset(range(41, 60), true),
        history(range(21, 40), true),
        newLine(61)
      )
      const first = yield* next
      assert.deepStrictEqual(first.shown, ["history", ...steps(36, 60)])
      assert.isTrue(first.truncated)
      assert.deepStrictEqual((yield* next).shown, ["line", "step 61"])
    }).pipe(Effect.scoped)
  )

  // A log whose oldest lines were dropped says it's truncated however
  // much of it is left, so its first lines go once no more older ones come.
  it.effect("doesn't hold a log's lines waiting for older ones", () =>
    Effect.gen(function* () {
      const { next, send } = yield* following(2_000)
      yield* send(reset(range(41, 60), true), history(range(31, 40), true))
      const first = yield* Effect.forkScoped(next)
      // A step at a time, so the wait has begun before the time passes.
      for (let step = 0; step < 10; step++) {
        yield* TestClock.adjust("100 millis")
      }
      const { shown, truncated } = yield* Fiber.join(first)
      assert.deepStrictEqual(shown, ["history", ...steps(31, 60)])
      assert.isTrue(truncated)
    }).pipe(Effect.scoped)
  )

  // A busy log's new lines don't keep its first ones waiting for older.
  it.effect("doesn't hold a busy log's lines waiting for older ones", () =>
    Effect.gen(function* () {
      const { next, send } = yield* following(2_000)
      yield* send(reset(range(41, 60), true), history(range(31, 40), true))
      const first = yield* Effect.forkScoped(next)
      // A line every 400ms, more often than the wait for older lines.
      for (let step = 0; step < 16; step++) {
        if (step % 4 === 0) yield* send(newLine(61 + step / 4))
        yield* TestClock.adjust("100 millis")
      }
      assert.deepStrictEqual((yield* Fiber.join(first)).shown, [
        "history",
        ...steps(31, 60),
      ])
      for (const step of steps(61, 64)) {
        assert.deepStrictEqual((yield* next).shown, ["line", step])
      }
    }).pipe(Effect.scoped)
  )

  // A deployment replaced while its lines were gathered still shows how it
  // ended, such as its error, before the new one's.
  it.effect("keeps the last of a log that a new one replaces", () =>
    Effect.gen(function* () {
      const { next, send } = yield* following(2_000)
      yield* send(
        reset(range(1, 3), true),
        newLine(4),
        reset(range(10, 11), false, REDEPLOYED)
      )
      assert.deepStrictEqual((yield* next).shown, ["history", ...steps(1, 3)])
      assert.deepStrictEqual((yield* next).shown, ["line", "step 4"])
      assert.deepStrictEqual((yield* next).shown, ["reset", ...steps(10, 11)])
    }).pipe(Effect.scoped)
  )

  // However long its lines, a batch fits in the event the CLI reads.
  it.effect("keeps a batch's newest lines that the CLI can read", () =>
    Effect.gen(function* () {
      const { next, send } = yield* following(2_000)
      const long = range(1, 2_000).map((logLine) => ({
        ...logLine,
        text: `${logLine.text} ${"x".repeat(1_000)}`,
      }))
      yield* send(reset(long, false))
      const { event, truncated } = yield* next
      assert.isAtMost(
        Buffer.byteLength(JSON.stringify(event)),
        cliLogEventMaxBytes
      )
      assert.isTrue(truncated)
      const shown = texts(event)
      assert.isAbove(shown.length, 0)
      assert.strictEqual(shown.at(-1), long.at(-1)!.text)
    }).pipe(Effect.scoped)
  )

  // New lines that come while a batch is gathered aren't cut to fit it.
  it.effect("sends each new line that comes while a batch is gathered", () =>
    Effect.gen(function* () {
      const { next, send } = yield* following(2_000)
      const long = (n: number): RelayLogEvent => ({
        type: "line",
        line: { ...line(n), text: `step ${n} ${"x".repeat(220 * 1024)}` },
      })
      yield* send(reset(range(1, 3), true), ...[4, 5, 6, 7, 8].map(long))
      const first = yield* Effect.forkScoped(next)
      for (let step = 0; step < 10; step++) {
        yield* TestClock.adjust("100 millis")
      }
      const sent = [yield* Fiber.join(first)]
      for (let index = 0; index < 5; index++) sent.push(yield* next)
      assert.deepStrictEqual(sent[0]!.shown, ["history", ...steps(1, 3)])
      assert.deepStrictEqual(
        sent
          .slice(1)
          .map(({ event }) =>
            event.type === "line" ? event.line.text.split(" x")[0] : event.type
          ),
        steps(4, 8)
      )
      for (const { event } of sent) {
        assert.isAtMost(
          Buffer.byteLength(JSON.stringify(event)),
          cliLogEventMaxBytes
        )
      }
    }).pipe(Effect.scoped)
  )

  // `--grep`: `limit` counts the lines kept, and new lines that don't match are dropped.
  it.effect("gathers the latest lines a filter keeps, however far back", () =>
    Effect.gen(function* () {
      const { next, send } = yield* following(3, logFilter({ grep: "step 1" }))
      yield* send(
        reset(range(41, 60), true),
        history(range(21, 40), true),
        history(range(1, 20), false),
        newLine(61),
        { type: "line", line: { ...line(62), text: "step 100" } }
      )
      const first = yield* next
      assert.deepStrictEqual(first.shown, ["history", ...steps(17, 19)])
      assert.isTrue(first.truncated)
      assert.deepStrictEqual((yield* next).shown, ["line", "step 100"])
    }).pipe(Effect.scoped)
  )

  // `--since`: once a line from before then has come, no older ones are waited for.
  it.effect("doesn't wait for lines older than `since` keeps", () =>
    Effect.gen(function* () {
      const { next, send } = yield* following(
        2_000,
        logFilter({ since: DateTime.makeUnsafe(line(50).timestamp!) })
      )
      yield* send(reset(range(41, 60), true), newLine(61))
      const first = yield* next
      assert.deepStrictEqual(first.shown, ["history", ...steps(50, 60)])
      assert.isFalse(first.truncated)
      assert.deepStrictEqual((yield* next).shown, ["line", "step 61"])
    }).pipe(Effect.scoped)
  )
})
