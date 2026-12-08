import { Cause, Effect, Schema, Stdio, Stream } from "effect"

import {
  CliCommandError,
  exitCodes,
  systemCode,
  toCommandError,
} from "./errors.js"
import { Json } from "./globals.js"

// Every command answers through here: it returns what Hearth answered and
// how to show it to a person, and this prints one or the other. With
// `--json`, stdout carries exactly one JSON document (or NDJSON for a
// stream) and errors go to stderr as one JSON object.

/**
 * What a command answers, and how a person reads it; with `failure`, an
 * answer that is shown and still ends the command as that error, as a
 * change that failed in part. `warning` is what a person reads on stderr
 * about an answer that succeeded; with `--json` the answer says it.
 */
export interface Answer<A = unknown> {
  readonly data: A
  readonly human: (data: A) => string
  readonly failure?: CliCommandError | undefined
  readonly warning?: ((data: A) => string) | undefined
}

export const answer = <A>(
  data: A,
  human: (data: A) => string,
  failure?: CliCommandError,
  warning?: (data: A) => string
): Answer => ({ data, human, failure, warning }) as Answer

/**
 * A failure already shown to the person, ending the command with its exit
 * code.
 */
export class Reported extends Schema.TaggedError<Reported>()("Reported", {
  exitCode: Schema.Number,
}) {}

const write = (text: string, to: "stdout" | "stderr") =>
  text === ""
    ? Effect.void
    : Stdio.Stdio.use((stdio) =>
        Stream.run(Stream.make(text), stdio[to]())
      ).pipe(
        // A closed pipe, as when the output goes to `head`, ends the command
        // as an interruption rather than an error about writing.
        Effect.catch(() => Effect.interrupt)
      )

export const writeOut = (text: string) => write(text, "stdout")
export const writeErr = (text: string) => write(text, "stderr")

const show = (json: boolean, { data, failure, human, warning }: Answer) =>
  writeOut(json ? `${JSON.stringify(data)}\n` : human(data)).pipe(
    Effect.andThen(json || !warning ? Effect.void : writeErr(warning(data))),
    Effect.andThen(failure ? Effect.fail(failure) : Effect.void)
  )

/** A command's handler, printing what `run` answers. */
export const answering =
  <Input, E, R>(run: (input: Input) => Effect.Effect<Answer, E, R>) =>
  (input: Input) =>
    Effect.gen(function* () {
      const json = yield* Json
      yield* run(input).pipe(
        Effect.flatMap((answered) => show(json, answered)),
        Effect.catchCause((cause) => report(cause, json))
      )
    })

/** A command's handler, printing each answer of a stream as it comes. */
export const streaming =
  <Input, E, R>(run: (input: Input) => Stream.Stream<Answer, E, R>) =>
  (input: Input) =>
    Effect.gen(function* () {
      const json = yield* Json
      yield* run(input).pipe(
        Stream.runForEach((answered) => show(json, answered)),
        Effect.catchCause((cause) => report(cause, json))
      )
    })

const report = (cause: Cause.Cause<unknown>, json: boolean) =>
  Cause.hasInterruptsOnly(cause)
    ? Effect.failCause(cause as Cause.Cause<never>)
    : Effect.flatMap(
        reportError(toCommandError(Cause.squash(cause)), json),
        (exitCode) => Effect.fail(new Reported({ exitCode }))
      )

/** Shows an error on stderr and says how the CLI exits on it. */
export const reportError = (error: CliCommandError, json: boolean) =>
  writeErr(json ? renderJson(error) : renderHuman(error)).pipe(
    Effect.as(error.exitCode)
  )

// Only words the CLI wrote for people, and the code of the system error
// beneath them (ENOENT): a cause's own text can quote an address, a path,
// a signed link or what a file holds.
function details(error: CliCommandError): Array<string> {
  const code = systemCode(error.cause)
  return [
    ...(error.detail ? [error.detail] : []),
    ...(code ? [code] : []),
  ].filter((detail) => detail !== error.message)
}

function renderJson(error: CliCommandError): string {
  const detail = details(error).join("; ")
  return `${JSON.stringify({
    error: {
      code: error.code,
      message: error.message,
      retryable: error.retryable,
      ...(error.requestId ? { requestId: error.requestId } : {}),
      ...(detail ? { detail } : {}),
      ...(error.hint ? { hint: error.hint } : {}),
    },
  })}\n`
}

function renderHuman(error: CliCommandError): string {
  const lines = [`Error: ${error.message}`, `Code: ${error.code}`]
  if (error.requestId) lines.push(`Request: ${error.requestId}`)
  details(error).forEach((detail, index) => {
    lines.push(`${index === 0 ? "Cause" : "Caused by"}: ${detail}`)
  })
  if (error.hint) {
    lines.push(`Hint: ${error.hint}`)
  } else if (error.retryable) {
    lines.push("Hint: This operation may succeed if retried.")
  }
  if (
    error.exitCode === exitCodes.usage &&
    error.code === "invalid_arguments"
  ) {
    lines.push("Hint: Run `kiln help` or add --help to a command for usage.")
  }
  return `${lines.join("\n")}\n`
}

const spinner = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"]

/**
 * Runs a long command with one line on the terminal's stderr saying what it
 * is doing, redrawn in place and erased before its answer prints. `show`
 * changes the line; with `--json` or no terminal nothing is drawn.
 */
export const withStatus = <A, E, R>(
  run: (show: (text: string) => void) => Effect.Effect<A, E, R>
) =>
  Effect.gen(function* () {
    const stream = process.stderr
    if ((yield* Json) || !stream.isTTY) return yield* run(() => undefined)
    return yield* Effect.acquireUseRelease(
      Effect.sync(() => {
        let text = ""
        let frame = 0
        const draw = () => {
          if (text === "") return
          // A line wider than the terminal wraps, and `\r` then redraws only
          // its last row.
          const width = Math.max((stream.columns || 80) - 3, 1)
          const shown =
            text.length > width ? `${text.slice(0, width - 1)}…` : text
          stream.write(`\r\x1b[2K${spinner[frame]} ${shown}`)
          frame = (frame + 1) % spinner.length
        }
        // Redrawn on a timer, so a download's progress costs one write a tick.
        const timer = setInterval(draw, 80)
        timer.unref()
        return {
          show: (next: string) => {
            const first = text === ""
            text = next
            if (first) draw()
          },
          clear: () => {
            clearInterval(timer)
            if (text !== "") stream.write("\r\x1b[2K")
          },
        }
      }),
      (status) => run(status.show),
      (status) => Effect.sync(status.clear)
    )
  })

// Human output.

export function line(value = ""): string {
  return `${value}\n`
}

export function lines(values: ReadonlyArray<string>): string {
  return values.map(line).join("")
}

export function table(
  headings: ReadonlyArray<string>,
  rows: ReadonlyArray<ReadonlyArray<string>>
): string {
  const cells = [headings, ...rows].map((row) => row.map(normalizeCell))
  const widths = headings.map((_, column) =>
    Math.max(...cells.map((row) => row[column]?.length ?? 0))
  )
  return lines(
    cells.map((row) =>
      row
        .map((cell, column) =>
          column === row.length - 1 ? cell : cell.padEnd(widths[column] ?? 0)
        )
        .join("  ")
        .trimEnd()
    )
  )
}

/** A table, or what to say when there is nothing in it. */
export function tableOr(
  empty: string,
  headings: ReadonlyArray<string>,
  rows: ReadonlyArray<ReadonlyArray<string>>
): string {
  return rows.length === 0 ? line(empty) : table(headings, rows)
}

export function formatBytes(bytes: number): string {
  if (bytes < 1_024) return `${bytes} B`
  const units = ["KiB", "MiB", "GiB", "TiB"]
  let value = bytes / 1_024
  let unit = 0
  while (value >= 1_024 && unit < units.length - 1) {
    value /= 1_024
    unit += 1
  }
  const precision = value >= 10 ? 0 : 1
  return `${value.toFixed(precision)} ${units[unit]}`
}

function normalizeCell(value: string): string {
  return value.replace(/[\r\n\t]+/gu, " ")
}
