import type { CliInstanceStatus } from "@workspace/contracts"
import { Clock, Duration, Effect, Option, Schema, Stream } from "effect"
import { Command, Flag } from "effect/cli"

import { asking, askingStream, Hearth } from "../api.js"
import { durationFlag } from "../durations.js"
import {
  CliCommandError,
  commandError,
  exitCodes,
  toCommandError,
} from "../errors.js"
import { aNoun, type InstanceKind } from "../kinds.js"
import { answer, line, withSteps } from "../output.js"
import { instanceId } from "../params.js"
import { expectKind } from "./instances.js"

// `kiln wait <id>` and `kiln watch <id>`, and the kind nouns' own, which
// are the same with the kind checked: what an instance is doing, as Hearth
// pushes it. Hearth sends a game server's changes as its Relay reports
// them, and reads an App, a database or a gateway again every few seconds.

// Hearth sends a status at least every 20 seconds; one silent much longer
// than that has stalled, and is opened again, as is one that ends or
// breaks off once it has sent something.
const STALLED_AFTER = Duration.seconds(60)
const REOPEN_AFTER = Duration.seconds(2)

class WatchEnded extends Schema.TaggedError<WatchEnded>()("WatchEnded", {}) {}

/**
 * What an instance is doing: now, then each change once, until whoever
 * reads it stops. A watch Hearth refuses, as one of an instance that's
 * gone, ends with its refusal; one it can't answer for now, such as while
 * Hearth restarts, is asked for again.
 */
export const instanceStatuses = (
  id: string
): Stream.Stream<CliInstanceStatus, unknown, Hearth> => {
  const open = (): Stream.Stream<CliInstanceStatus, unknown, Hearth> => {
    let sent = false
    return Stream.unwrap(
      Effect.gen(function* () {
        const { api } = yield* Hearth
        return yield* api.instances.watch({ params: { id } })
      })
    ).pipe(
      Stream.tap(() =>
        Effect.sync(() => {
          sent = true
        })
      ),
      Stream.timeoutOrElse({
        duration: STALLED_AFTER,
        orElse: () => Stream.fail(new WatchEnded()),
      }),
      Stream.concat(Stream.fail(new WatchEnded())),
      Stream.catchIf(
        (error) =>
          error instanceof WatchEnded ||
          sent ||
          toCommandError(error).retryable,
        () =>
          Stream.fromEffectDrain(Effect.sleep(REOPEN_AFTER)).pipe(
            Stream.concat(Stream.suspend(open))
          )
      )
    )
  }
  return open().pipe(
    Stream.changesWith(
      (previous, next) => JSON.stringify(previous) === JSON.stringify(next)
    )
  )
}

// A reason the Relay wrote often ends a sentence of its own.
const sentence = (text: string) => (text.endsWith(".") ? text : `${text}.`)

/** "starting (desired running): Waiting for readiness". */
export function describeStatus(status: CliInstanceStatus): string {
  const state = status.state ?? "unknown"
  const desired =
    status.desiredState && status.desiredState !== status.state
      ? ` (desired ${status.desiredState})`
      : ""
  const details = [
    ...(status.reason && status.reason.toLowerCase() !== state
      ? [status.reason]
      : []),
    ...(status.deployment ? [`deployment ${status.deployment.state}`] : []),
    ...(status.containers
      ? [
          `${status.containers.running} of ${status.containers.total} containers running`,
        ]
      : []),
  ]
  return `${state}${desired}${details.length > 0 ? `: ${details.join("; ")}` : ""}`
}

export type AwaitedState = "running" | "stopped"

// A failure that ends the wait. A game server that failed while nobody had
// asked it to run, as one that crashed before, fails a wait for it to run
// only once it is started and fails again.
const failedFor = (target: AwaitedState, status: CliInstanceStatus) =>
  status.state === "failed" &&
  (target === "stopped" ||
    status.desiredState === null ||
    status.desiredState === "running")

// How a wait that didn't reach its state ended, carried out of its steps
// as the failure they show.
class WaitEnded extends Schema.TaggedError<WaitEnded>()("WaitEnded", {
  status: Schema.NullOr(Schema.Any),
  error: Schema.instanceOf(CliCommandError),
}) {}

/** The status a wait ended on, and how it failed, if it did. */
export interface Waited {
  readonly status: CliInstanceStatus | null
  readonly failure: CliCommandError | undefined
}

/**
 * Waits until an instance is `target`, within `timeout`, counting only a
 * status `counts` accepts. One that failed instead ends with its reason
 * (exit 1), and one that didn't arrive in time with the last status seen
 * (exit 6). A terminal shows each state as it passes.
 */
export const awaitState = (
  id: string,
  target: AwaitedState,
  timeout: Duration.Duration,
  counts: (status: CliInstanceStatus) => boolean = () => true
) =>
  withSteps((show) =>
    Effect.gen(function* () {
      let last: CliInstanceStatus | null = null
      const reached = yield* instanceStatuses(id).pipe(
        Stream.tap((status) =>
          Effect.sync(() => {
            last = status
            show({
              key: "wait",
              text: `Waiting for ${status.name} to be ${target}: ${describeStatus(status)}`,
              done: `Waited for ${status.name} to be ${target}`,
            })
          })
        ),
        Stream.filter(
          (status) =>
            counts(status) &&
            (status.state === target || failedFor(target, status))
        ),
        Stream.runHead,
        Effect.timeoutOption(timeout)
      )
      const status = Option.getOrNull(Option.flatten(reached))
      if (status === null) {
        const seen = last as CliInstanceStatus | null
        return yield* new WaitEnded({
          status: seen,
          error: commandError({
            code: "timeout",
            exitCode: exitCodes.timeout,
            message: `${seen?.name ?? id} wasn't ${target} within ${Duration.format(timeout)}.`,
            detail: seen
              ? sentence(`It is ${describeStatus(seen)}`)
              : "Hearth said nothing of it.",
          }),
        })
      }
      if (status.state !== target) {
        return yield* new WaitEnded({
          status,
          error: commandError({
            code: "instance_failed",
            message: `${status.name} failed${status.reason ? `: ${status.reason}` : "."}`,
          }),
        })
      }
      return { status, failure: undefined } satisfies Waited
    })
  ).pipe(
    Effect.catchIf(
      (error): error is WaitEnded => error instanceof WaitEnded,
      (ended): Effect.Effect<Waited> =>
        Effect.succeed({
          status: ended.status as CliInstanceStatus | null,
          failure: ended.error,
        })
    )
  )

/**
 * What a person reads of a wait's end: what it reached. A failure says
 * nothing here, since its error already says what it is.
 */
export const waitedLines = (target: AwaitedState, waited: Waited): string =>
  waited.status === null || waited.failure
    ? ""
    : line(`${waited.status.name} is ${target}${partly(target, waited.status)}.`)

// An App runs once any of its containers does, so one that isn't whole says
// how many are; one that ran once and exited cleanly counts as not running.
const partly = (target: AwaitedState, status: CliInstanceStatus) =>
  target === "running" &&
  status.containers &&
  status.containers.running < status.containers.total
    ? `, with ${status.containers.running} of ${status.containers.total} containers running`
    : ""

/**
 * A deadline from now: how long of `limit` is left, and `effect` run within
 * what's left, failing as `late` says when it isn't done in time. Once no
 * time is left it isn't started, failing as `unstarted` says, `late`
 * unless given: a request that must not be sent after its time.
 */
export const deadline = (limit: Duration.Duration) =>
  Effect.map(Clock.currentTimeMillis, (startedAt) => {
    const remaining = Effect.map(Clock.currentTimeMillis, (now) =>
      Duration.millis(
        Math.max(Duration.toMillis(limit) - (now - startedAt), 0)
      )
    )
    const within = <A, E, R>(
      effect: Effect.Effect<A, E, R>,
      late: () => CliCommandError,
      unstarted: () => CliCommandError = late
    ) =>
      Effect.flatMap(remaining, (left) =>
        Duration.isZero(left)
          ? Effect.fail(unstarted())
          : Effect.flatMap(
              Effect.timeoutOption(effect, left),
              Option.match({
                onSome: (value) => Effect.succeed(value),
                onNone: () => Effect.fail(late()),
              })
            )
      )
    return { remaining, within }
  })

/** How long a wait lasts unless `--timeout` says. */
export const DEFAULT_WAIT = Duration.minutes(10)

export const waitTimeoutFlag = durationFlag(
  "timeout",
  "How long to wait before giving up, such as 90s or 5m (default 10m)"
)

const described = (
  kind: InstanceKind | undefined,
  description: (instance: string) => string
) => Command.withDescription(description(kind ? aNoun(kind) : "an instance"))

/** `kiln wait <id> [--state running|stopped] [--timeout]`, and the nouns'. */
export const wait = (kind?: InstanceKind) =>
  Command.make(
    "wait",
    {
      id: instanceId,
      state: Flag.Literals("state", ["running", "stopped"] as const).pipe(
        Flag.withDescription(
          "The state to wait for; a game server is running once its Brick says it's ready"
        ),
        Flag.withDefault("running" as const)
      ),
      timeout: waitTimeoutFlag,
    },
    asking(({ id, state, timeout }) =>
      Effect.gen(function* () {
        const limit = Option.getOrElse(timeout, () => DEFAULT_WAIT)
        const { remaining, within } = yield* deadline(limit)
        yield* within(expectKind(id, kind, "wait"), () =>
          commandError({
            code: "timeout",
            exitCode: exitCodes.timeout,
            message: `Hearth said nothing of ${id} within ${Duration.format(limit)}.`,
            retryable: true,
          })
        )
        const waited = yield* awaitState(id, state, yield* remaining)
        return answer(
          waited.status,
          () => waitedLines(state, waited),
          waited.failure
        )
      })
    )
  ).pipe(
    described(
      kind,
      (instance) =>
        `Wait until ${instance} is running (ready) or stopped; exits 1 if it fails, 6 on timeout`
    )
  )

// When a status came, as a person reads it beside it.
const clock = (millis: number) => new Date(millis).toTimeString().slice(0, 8)

/** `kiln watch <id>`, and the nouns'. */
export const watch = (kind?: InstanceKind) =>
  Command.make(
    "watch",
    { id: instanceId },
    askingStream(({ id }) =>
      Stream.unwrap(
        Effect.gen(function* () {
          yield* expectKind(id, kind, "watch")
          return instanceStatuses(id).pipe(
            Stream.mapEffect((status) =>
              Effect.map(Clock.currentTimeMillis, (now) =>
                answer(status, (seen: CliInstanceStatus) =>
                  line(`${clock(now)}  ${describeStatus(seen)}`)
                )
              )
            )
          )
        })
      )
    )
  ).pipe(
    described(
      kind,
      (instance) => `Print each change of ${instance}'s state until interrupted`
    )
  )
