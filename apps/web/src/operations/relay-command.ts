import { randomUUID } from "node:crypto"

import type { RelayControlOperation } from "@workspace/contracts"
import { RelayOperationLookupSchema } from "@workspace/contracts"
import {
  Cause,
  Clock,
  Duration,
  Effect,
  Result,
  Schedule,
  Schema,
} from "effect"
import { Activity } from "effect/workflow"

import { RelayUnavailableError } from "@/effect/errors"
import { promiseEffect } from "@/effect/promise"
import { runAppEffect } from "@/effect/runtime"
import {
  relayChangeFailure,
  settleRelayChange,
} from "@/lib/hearth-audit.server"
import { relayJournal, relayRpc } from "@/lib/relay-connection"

import { CurrentOperation } from "./current"
import { activeRelay } from "@/lib/relay-registry"

/**
 * A Relay change a durable step sent and couldn't settle: refused, partly
 * applied, or with an outcome nobody can know any more. The operation stops
 * here for someone to look.
 */
export class RelayCommandError extends Schema.TaggedError<RelayCommandError>()(
  "RelayCommandError",
  {
    code: Schema.String,
    message: Schema.String,
    retryable: Schema.Boolean,
  }
) {}

// The Relay keeps a change's outcome a week from when it started, so a
// change first sent within this long can be asked about, and sent again
// under its ID if the Relay never saw it.
const RESEND_WITHIN = Duration.days(6)

// How long a step waits to write how its change went in Hearth's own
// record, which it does its best at and never fails for.
const AUDIT_SETTLE_WAIT = Duration.seconds(5)

// A change the Relay withdrew before it ran, and how many times one is sent
// again under a new ID before its step gives up.
const WITHDRAWN = "operation_withdrawn"
const MAX_WITHDRAWN = 5

/**
 * Whether a Relay error means trying again later: the connection failed,
 * the Relay is paused, or it said to. Its refusals, which arrive as the same
 * error with a code, are final.
 */
export function relayIsAway(error: unknown): boolean {
  return (
    error instanceof RelayUnavailableError &&
    (error.code === undefined ||
      error.code === "relay_paused" ||
      error.retryable === true)
  )
}

/**
 * One change sent to a Relay as a step of a durable operation, at most once.
 * Its command ID, when it was first sent, and the Relay journal it's meant
 * for are stored before it's sent, so a step cut off and run again, as after
 * a restart, asks the Relay how the first send went (`operation.get`)
 * instead of sending it twice:
 *
 * - never seen: sent, under the same ID;
 * - still running: waited on;
 * - done: its reply, while the Relay still has it, else `recover`, which
 *   reads back what the reply would have said;
 * - withdrawn before it ran: sent again, under a new ID, since the Relay
 *   keeps the withdrawn one's outcome under its own;
 * - failed or interrupted: the step fails with why;
 * - the journal is another, because the Relay was paired again or its state
 *   rebuilt: nobody can say whether it ran, so the step fails.
 *
 * Its trace context goes with it, so the Relay's spans join the operation's.
 *
 * A durable operation runs as Hearth's own, whoever started it, so a change
 * a person asked for names them with `subject`: read from what the
 * operation keeps of who asked, each time it's sent, since nothing of the
 * request that started it is left by then.
 */
export const relayCommand = <A = unknown, R = never>(options: {
  /** Unique within the operation: names its stored steps. */
  readonly name: string
  readonly relayId: string
  readonly operation: RelayControlOperation
  readonly payload: unknown
  /**
   * The payload as it's sent, for one carrying something short-lived, such
   * as a token, that's made each time it's sent and never stored. It's sent
   * again only to a Relay that never saw it.
   */
  readonly sendPayload?: Effect.Effect<unknown, RelayCommandError, R>
  /**
   * How the Relay is told who asked (`relaySubject`), for a change a
   * person's request led to; none, or left out, for Hearth's own.
   */
  readonly subject?: Effect.Effect<string | undefined, unknown, R>
  readonly timeoutMs?: number
  readonly success?: Schema.Codec<A, unknown>
  /** What the reply said, when the Relay no longer has it. */
  readonly recover?: Effect.Effect<A, RelayCommandError, R>
}) =>
  Effect.gen(function* () {
    // Each attempt under a command ID of its own: one the Relay withdrew
    // before it ran is sent again under a new one, since the Relay keeps
    // the withdrawn one's outcome under its ID.
    for (let attempt = 0; ; attempt++) {
      const step = attempt === 0 ? options.name : `${options.name}/${attempt}`
      const command = yield* Activity.make({
        name: `${step}/command`,
        success: CommandSchema,
        error: RelayCommandError,
        execute: Effect.gen(function* () {
          const relay = yield* promiseEffect(() => activeRelay(options.relayId))
          const journal = yield* promiseEffect(() => relayJournal(relay))
          // Without one, a lost reply couldn't be told from a forgotten change.
          if (!journal) {
            return yield* new RelayCommandError({
              code: "journal_unnamed",
              message: "The Relay didn't name its journal of changes",
              retryable: false,
            })
          }
          return {
            id: randomUUID(),
            journal,
            sentAt: yield* Clock.currentTimeMillis,
          }
        }).pipe(retryWhileAway, asCommandError),
      })
      const outcome = yield* Activity.make({
        name: step,
        success:
          options.success ?? (Schema.Unknown as Schema.Codec<A, unknown>),
        error: RelayCommandError,
        execute: settle(options, command),
      }).pipe(Effect.result)
      if (Result.isSuccess(outcome)) return outcome.success
      if (outcome.failure.code !== WITHDRAWN || attempt >= MAX_WITHDRAWN) {
        return yield* outcome.failure
      }
    }
  }).pipe(
    Effect.withSpan("Operations.relayCommand", {
      attributes: {
        "operation.step": options.name,
        "relay.id": options.relayId,
        "relay.operation": options.operation,
      },
    })
  )

const CommandSchema = Schema.Struct({
  id: Schema.String,
  journal: Schema.Struct({ clientId: Schema.String, journalId: Schema.String }),
  sentAt: Schema.Number,
})

// A connection that dropped, or a Relay that isn't connected or is paused,
// is asked again; an answer is final.
const retryWhileAway = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.retry({
      schedule: Schedule.min([
        Schedule.exponential("1 second"),
        Schedule.spaced("30 seconds"),
      ]),
      while: relayIsAway,
    })
  )

const asCommandError = <A, E, R>(
  effect: Effect.Effect<A, E, R>
): Effect.Effect<A, RelayCommandError, R> =>
  Effect.catch(effect, (error) =>
    error instanceof RelayCommandError
      ? Effect.fail(error)
      : error instanceof RelayUnavailableError &&
          error.code === "journal_changed"
        ? Effect.fail(
            new RelayCommandError({
              code: "outcome_unknown",
              message:
                "The Relay was paired again or its state rebuilt since this change was sent, so nobody can say whether it ran. Check the result before trying again.",
              retryable: false,
            })
          )
        : Effect.fail(
            new RelayCommandError({
              code: "unexpected",
              message: error instanceof Error ? error.message : String(error),
              retryable: false,
            })
          )
  )

const settle = <A, R>(
  options: {
    readonly name: string
    readonly relayId: string
    readonly operation: RelayControlOperation
    readonly payload: unknown
    readonly sendPayload?: Effect.Effect<unknown, RelayCommandError, R>
    readonly subject?: Effect.Effect<string | undefined, unknown, R>
    readonly timeoutMs?: number
    readonly success?: Schema.Codec<A, unknown>
    readonly recover?: Effect.Effect<A, RelayCommandError, R>
  },
  command: typeof CommandSchema.Type
): Effect.Effect<A, RelayCommandError, R> =>
  Effect.gen(function* () {
    const relay = yield* promiseEffect(() => activeRelay(options.relayId))
    const operation = yield* CurrentOperation
    const parent = operation
      ? { name: operation.name, operationId: operation.id, step: options.name }
      : undefined
    const send = Effect.all([
      options.sendPayload ?? Effect.succeed(options.payload),
      options.subject ?? Effect.succeed(undefined),
    ]).pipe(
      Effect.flatMap(([payload, subject]) =>
        promiseEffect(() =>
          relayRpc(
            relay,
            options.operation,
            payload,
            options.timeoutMs,
            subject,
            undefined,
            { journal: command.journal, operationId: command.id, parent }
          )
        )
      )
    )
    const lookup = promiseEffect(() =>
      relayRpc(
        relay,
        "operation.get",
        { operationId: command.id },
        undefined,
        undefined,
        undefined,
        { journal: command.journal }
      )
    ).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(RelayOperationLookupSchema))
    )
    const decode = (reply: unknown) =>
      options.success
        ? Schema.decodeUnknownEffect(options.success)(reply)
        : Effect.succeed(reply as A)

    // Hearth's record of the change, settled as this step settles it. Each
    // send writes how it went too, as any request does, but a step sends
    // one change more than once and learns of an earlier send from the
    // Relay's journal, so those writes can say less than is known, or land
    // out of turn. This one is the step's own, made before it ends, and
    // again if it's cut off first; it stands over the rest. Only a change
    // that named who asked has a record.
    const settled = (
      outcome: "failed" | "not_run" | "succeeded" | "unknown",
      errorCode?: string
    ) =>
      options.subject === undefined
        ? Effect.void
        : promiseEffect(() =>
            runAppEffect(
              "relay.audit.settle",
              settleRelayChange({ errorCode, operationId: command.id, outcome })
            )
          ).pipe(
            // Waited for this long; the write itself goes on.
            Effect.timeout(AUDIT_SETTLE_WAIT),
            Effect.catchCause((cause) =>
              Effect.logWarning(
                "Couldn't record how a Relay change went",
                Cause.squash(cause)
              )
            )
          )

    while (true) {
      const outcome = yield* lookup
      yield* Effect.annotateCurrentSpan("relay.command.lookup", outcome.status)
      switch (outcome.status) {
        case "unknown": {
          const age = (yield* Clock.currentTimeMillis) - command.sentAt
          if (age > Duration.toMillis(RESEND_WITHIN)) {
            yield* settled("unknown")
            return yield* new RelayCommandError({
              code: "outcome_unknown",
              message:
                "The Relay no longer knows how this change went, so it isn't sent again. Check the result before trying again.",
              retryable: false,
            })
          }
          // A send its Relay turned away for good ends the step, with how
          // that send went as what became of the change. One that only
          // found the Relay away is tried again, and settled then.
          const reply = yield* send.pipe(
            Effect.tapError((error) => {
              if (relayIsAway(error)) return Effect.void
              const { errorCode, outcome } = relayChangeFailure(error)
              return settled(outcome, errorCode)
            })
          )
          yield* settled("succeeded")
          return yield* decode(reply)
        }
        case "running":
          yield* Effect.sleep("1 second")
          continue
        case "succeeded":
          yield* settled("succeeded")
          if ("result" in outcome) return yield* decode(outcome.result)
          if (options.recover) return yield* options.recover
          return yield* new RelayCommandError({
            code: "result_unavailable",
            message:
              "The change went through, but the Relay no longer has its result",
            retryable: false,
          })
        case "failed":
          // Withdrawn before it ran: sent again under a new ID.
          if (outcome.code === "operation_withdrawn") {
            yield* settled("not_run", outcome.code)
            return yield* new RelayCommandError({
              code: WITHDRAWN,
              message: outcome.message,
              retryable: true,
            })
          }
          yield* settled("failed", outcome.code)
          return yield* new RelayCommandError({
            code: outcome.code,
            message: outcome.message,
            retryable: outcome.retryable,
          })
        case "interrupted":
          yield* settled("unknown", "interrupted")
          return yield* new RelayCommandError({
            code: "interrupted",
            message:
              "The Relay stopped while it ran this change; check the result before trying again",
            retryable: false,
          })
      }
    }
  }).pipe(retryWhileAway, asCommandError)
