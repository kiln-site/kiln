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

// `kiln wait <id>` and `kiln watch <id>`, and the kind nouns' own.

// Hearth sends a heartbeat every ~10s; a watch silent this long has stalled.
const STALLED_AFTER = Duration.seconds(60)
const REOPEN_AFTER = Duration.seconds(2)

class WatchEnded extends Schema.TaggedError<WatchEnded>()("WatchEnded", {}) {}

/** An instance's status now, then each change; reopens a watch that ends or stalls. */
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
      // A status the CLI can't read ends the watch, however many came
      // before it: reopening only meets it again, as when Hearth runs
      // another Kiln version.
      Stream.catchIf(
        (error) =>
          error instanceof WatchEnded ||
          (sent && toCommandError(error).code !== "invalid_response") ||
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

// A game server that failed before anyone asked it to run doesn't end a wait.
const failedFor = (target: AwaitedState, status: CliInstanceStatus) =>
  status.state === "failed" &&
  (target === "stopped" ||
    status.desiredState === null ||
    status.desiredState === "running")

class WaitEnded extends Schema.TaggedError<WaitEnded>()("WaitEnded", {
  status: Schema.NullOr(Schema.Any),
  error: Schema.instanceOf(CliCommandError),
}) {}

/** The status a wait ended on, and how it failed, if it did. */
export interface Waited {
  readonly status: CliInstanceStatus | null
  readonly failure: CliCommandError | undefined
}

/** Waits for `target`; exit 1 on failure, 6 on timeout. */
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
              ? `Last seen: ${describeStatus(seen)}`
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

/** What a wait reached; a failure's error says the rest. */
export const waitedLines = (target: AwaitedState, waited: Waited): string =>
  waited.status === null || waited.failure
    ? ""
    : line(`${waited.status.name} is ${target}.`)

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
        Flag.withDescription("running or stopped (default running)"),
        Flag.withDefault("running" as const)
      ),
      timeout: waitTimeoutFlag,
    },
    asking(({ id, state, timeout }) =>
      Effect.gen(function* () {
        const limit = Option.getOrElse(timeout, () => DEFAULT_WAIT)
        yield* expectKind(id, kind, "wait")
        const waited = yield* awaitState(id, state, limit)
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
