import {
  CliMigrationId,
  CliMigration,
  type CliMoveStarted,
} from "@workspace/contracts"
import { Duration, Effect, Option, Schema } from "effect"
import { Argument, Command, Flag } from "effect/cli"

import { asking, Hearth, longRequest, RequestTimeout } from "../api.js"
import { durationFlag } from "../durations.js"
import {
  type CliCommandError,
  commandError,
  exitCodes,
  toCommandError,
  usageError,
} from "../errors.js"
import { Json } from "../globals.js"
import { aNoun, noun, type InstanceKind } from "../kinds.js"
import { answer, formatBytes, lines, withSteps, type Step } from "../output.js"
import { instanceId, instanceName, relayId } from "../params.js"
import { expectKind } from "./instances.js"

// `kiln move <id> <relay-id>`: the move Hearth's Move dialog starts, with
// what the dialog chooses when nothing in it is changed, followed until it
// ends.

// A move that failed or was cancelled, once it was followed to its end.
class MoveStopped extends Schema.TaggedError<MoveStopped>()("MoveStopped", {
  move: CliMigration,
}) {}

// As often as the move itself looks again.
const POLL = Duration.seconds(2)

const ended = (move: CliMigration) =>
  move.state === "completed" ||
  move.state === "failed" ||
  move.state === "cancelled"

// What the move is doing now, as a step: what Hearth's progress toast says.
function stepOf(move: CliMigration): Step {
  const there = move.destination.relay.name
  if (move.state === "cancelling") {
    return {
      key: "undo",
      text: "Undoing the move",
      done: "Undid the move",
    }
  }
  switch (move.step) {
    case "create":
    case "provision":
      return {
        key: "create",
        text: `Creating the copy on ${there}`,
        done: `Created the copy on ${there}`,
      }
    case "backup":
      return { key: "backup", text: "Backing up first", done: "Backed up" }
    case "stop":
      return {
        key: "stop",
        text: `Stopping ${move.source.name}`,
        done: `Stopped ${move.source.name}`,
      }
    case "copy": {
      const part = move.parts > 1 ? ` (part ${move.part} of ${move.parts})` : ""
      const progress = move.totalBytes
        ? `: ${Math.min(99, Math.floor((move.receivedBytes / move.totalBytes) * 100))}% of ${formatBytes(move.totalBytes)}`
        : ""
      return {
        key: "copy",
        text: `${move.totalBytes ? "Copying" : "Packing"} its data${part}${progress}`,
        done: "Copied its data",
      }
    }
    case "deploy":
      return {
        key: "deploy",
        text: `Starting it on ${there}`,
        done: `Started it on ${there}`,
      }
    case "finish":
      return {
        key: "finish",
        text: "Handing over its domains, access and settings",
        done: "Handed over its domains, access and settings",
      }
  }
}

const sentence = (text: string) => text.replace(/[.\s]+$/u, "")

function failureOf(move: CliMigration): CliCommandError {
  const { destination, source } = move
  const cancelled = move.state === "cancelled"
  return commandError({
    code: cancelled ? "move_cancelled" : "move_failed",
    message: `Moving ${source.name} to ${destination.relay.name} ${cancelled ? "was cancelled" : "failed"}${move.error ? ": " + sentence(move.error) : ""}.`,
    hint: `Check ${source.id} on ${source.relay.name} and ${destination.id} on ${destination.relay.name} before restarting or deleting either.${move.kind === "app" ? " The destination may already own the App's storage." : ""}`,
  })
}

/**
 * What a finished move left where, and what to do next. A copy that
 * started empty leaves the data on the old one alone, which is never to be
 * deleted for it. Its notes were said as it started.
 */
function movedLines(move: CliMoveStarted) {
  const { destination, source } = move
  const old = `old ${noun(move.kind)} (${source.id})`
  return lines(
    move.emptyCopy
      ? [
          `Moved ${source.name} to ${destination.relay.name}, but its copy started empty: Kiln can't carry its data. Its new ID is ${destination.id}.`,
          `Its data is still only on the ${old} on ${source.relay.name}, stopped. Keep it; start it again with \`kiln power ${source.id} start\` to use it.`,
        ]
      : [
          `Moved ${source.name} to ${destination.relay.name}. Its new ID is ${destination.id}.`,
          // A database is copied while it runs.
          ...(move.kind === "database"
            ? [
                `It holds what was in the old one when the copy started; anything written to the old one after that isn't in it.`,
              ]
            : []),
          `The ${old} stays on ${source.relay.name}, stopped. Delete it with \`kiln delete ${source.id}\` once the new one works${move.kind === "database" ? " and has everything" : ""}.`,
        ]
  )
}

function startedLines(move: CliMoveStarted) {
  const { destination, source } = move
  return lines([
    `Moving ${source.name} to ${destination.relay.name} in the background. Its new ID will be ${destination.id}.`,
    "Follow it with kiln moves info " + move.id + ".",
    ...move.notes.map((note) => `Note: ${note}`),
  ])
}

// Follows the move until it ends, drawing each step; a status Hearth can't
// give just now is asked for again.
const followed = (started: CliMoveStarted) =>
  withSteps((show) =>
    Effect.gen(function* () {
      const { api } = yield* Hearth
      let move: CliMigration = started
      while (!ended(move)) {
        show(stepOf(move))
        yield* Effect.sleep(POLL)
        move = yield* api.migrations
          .status({ params: { migrationId: started.id } })
          .pipe(
            Effect.catchIf(
              (error) => toCommandError(error).retryable,
              () => Effect.succeed(move)
            )
          )
      }
      // Failing crosses out the step it stopped at.
      if (move.state !== "completed") return yield* new MoveStopped({ move })
      return move
    })
  ).pipe(Effect.catchTag("MoveStopped", ({ move }) => Effect.succeed(move)))

/** `kiln move <id> <relay-id> [--name] [--no-wait] [--timeout]`, and `kiln <kind> move`. */
export const move = (kind?: InstanceKind) =>
  Command.make(
    "move",
    {
      id: instanceId,
      relayId,
      name: instanceName.pipe(
        Flag.withDescription("The copy's name there (default: its own)"),
        Flag.optional
      ),
      writersStopped: Flag.Boolean("writers-stopped").pipe(
        Flag.withDescription(
          "Confirm all database writers are stopped through cutover"
        ),
        Flag.withoutNegation,
        Flag.withDefault(false)
      ),
      allowEmpty: Flag.Boolean("allow-empty").pipe(
        Flag.withDescription(
          "Accept an empty destination for an engine Kiln cannot dump"
        ),
        Flag.withoutNegation,
        Flag.withDefault(false)
      ),
      noWait: Flag.Boolean("no-wait").pipe(
        Flag.withDescription(
          "Start the move and return; Hearth notifies you how it ends"
        ),
        Flag.withoutNegation,
        Flag.withDefault(false)
      ),
      timeout: durationFlag(
        "timeout",
        "How long to wait before giving up, such as 30m or 2h (default: until it ends); the move goes on"
      ),
    },
    asking(
      ({ id, name, noWait, relayId, timeout, writersStopped, allowEmpty }) =>
        Effect.gen(function* () {
          if (noWait && Option.isSome(timeout)) {
            return yield* usageError("--timeout doesn't go with --no-wait.")
          }
          yield* expectKind(id, kind, "move")
          const { api } = yield* Hearth
          // Hearth asks both Relays whether it fits before it starts.
          const started = yield* api.migrations
            .move({
              params: { id },
              payload: Option.match(name, {
                onNone: () => ({ relayId, writersStopped, allowEmpty }),
                onSome: (chosen) => ({
                  relayId,
                  name: chosen,
                  writersStopped,
                  allowEmpty,
                }),
              }),
            })
            .pipe(Effect.provideService(RequestTimeout, longRequest))
          if (noWait) return answer(started, startedLines)
          // Leave both IDs behind if the caller interrupts the wait.
          if (!(yield* Json)) {
            yield* Effect.sync(() =>
              process.stderr.write(
                lines([
                  "Move " +
                    started.id +
                    " (destination " +
                    started.destination.id +
                    ")",
                  ...started.notes.map((note) => `Note: ${note}`),
                ])
              )
            )
          }
          const waited = yield* Option.match(timeout, {
            onNone: () => followed(started).pipe(Effect.map(Option.some)),
            onSome: (limit) =>
              followed(started).pipe(Effect.timeoutOption(limit)),
          })
          if (Option.isNone(waited)) {
            return yield* commandError({
              code: "timeout",
              exitCode: exitCodes.timeout,
              message: `Moving ${started.source.name} wasn't done within ${Duration.format(Option.getOrThrow(timeout))}.`,
              hint: `Check it with kiln moves info ${started.id}. Its new ID will be ${started.destination.id}.`,
            })
          }
          const move = {
            ...waited.value,
            emptyCopy: started.emptyCopy,
            notes: started.notes,
          }
          return move.state === "completed"
            ? answer(move, movedLines)
            : answer(move, () => "", failureOf(move))
        })
    )
  ).pipe(
    Command.withDescription(
      [
        `Move ${kind ? aNoun(kind) : "a game server, App or database"} to another Relay, as a copy with a new ID; waits until it ends.`,
        ...(kind === undefined || kind === "database"
          ? [
              "Stop database writers through cutover and confirm with --writers-stopped. Engines Kiln cannot dump also require --allow-empty.",
            ]
          : []),
      ].join(" ")
    )
  )

const migrationId = Argument.String("migration-id").pipe(
  Argument.filter(Schema.is(CliMigrationId), () => "the move ID")
)
const inspectMove = (command: "info" | "cancel") =>
  Command.make(
    command,
    { migrationId },
    asking(({ migrationId }) =>
      Effect.gen(function* () {
        const { api } = yield* Hearth
        const value = yield* api.migrations[
          command === "info" ? "status" : "cancel"
        ]({ params: { migrationId } })
        return answer(value, (migration) =>
          lines([
            "Move " +
              migration.id +
              " is " +
              migration.state +
              " (" +
              migration.step +
              ").",
            "Source: " +
              migration.source.id +
              " on " +
              migration.source.relay.name,
            "Destination: " +
              migration.destination.id +
              " on " +
              migration.destination.relay.name,
            ...(migration.state === "failed" || migration.state === "cancelled"
              ? [failureOf(migration).message, failureOf(migration).hint ?? ""]
              : []),
          ])
        )
      })
    )
  ).pipe(
    Command.withDescription(
      command === "info"
        ? "Inspect a move you started"
        : "Ask Hearth to cancel your move. Check both instances before recovery."
    )
  )
export const moves = Command.make("moves").pipe(
  Command.withDescription("Inspect or cancel your moves"),
  Command.withSubcommands([inspectMove("info"), inspectMove("cancel")])
)
