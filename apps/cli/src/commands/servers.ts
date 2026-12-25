import { randomUUID } from "node:crypto"

import type { CliInstanceChange } from "@workspace/contracts"
import { Duration, Effect, Option, Stream } from "effect"
import { Argument, Command, Flag } from "effect/cli"

import {
  asking,
  askingStream,
  Hearth,
  longRequest,
  RequestTimeout,
} from "../api.js"
import { durationFlag } from "../durations.js"
import {
  commandError,
  refusedBeforeChanging,
  toCommandError,
  usageError,
} from "../errors.js"
import {
  limitFlags,
  limitsPatch,
  readStdin,
  variableFlags,
  variablesOf,
} from "../inputs.js"
import { answer, line, lines } from "../output.js"
import {
  brickArgument,
  brickFlag,
  instanceId,
  instanceName,
  relayId,
} from "../params.js"
import { consoleReply } from "./console-reply.js"
import { expectKind } from "./instances.js"
import { stateLine } from "./verbs.js"

// What only a game server has: creating one, its Brick and startup, and its
// console.

const brickOption = brickFlag(
  "brick",
  "A Brick's ID in your catalogs, or its HTTPS address"
)

// Started once it's ready unless this is given.
const startFlag = Flag.Boolean("no-start").pipe(
  Flag.withDescription("Leave it stopped"),
  Flag.withoutNegation,
  Flag.withDefault(false),
  Flag.map((noStart) => !noStart)
)

/** `kiln servers create <relay-id> <brick> --name <name> [...]`. */
export const create = Command.make(
  "create",
  {
    relayId,
    brick: Argument.optional(brickArgument()),
    brickFlag: brickOption,
    name: instanceName,
    alias: Flag.String("alias").pipe(
      Flag.withDescription("Instance alias used by variable references"),
      Flag.optional
    ),
    ...limitFlags,
    ...variableFlags,
    start: startFlag,
  },
  asking((input) =>
    Effect.gen(function* () {
      if (Option.isSome(input.brick) && Option.isSome(input.brickFlag)) {
        return yield* usageError(
          "Name the Brick once, as an argument or with --brick."
        )
      }
      const brick = Option.getOrUndefined(
        Option.orElse(input.brick, () => input.brickFlag)
      )
      if (brick === undefined) {
        return yield* usageError(
          "Name the Brick: kiln servers create <relay-id> <brick> --name <name>."
        )
      }
      const limits = limitsPatch(input)
      const variables = yield* variablesOf(input)
      const { api } = yield* Hearth
      const created = yield* api.servers
        .create({
          payload: {
            relayId: input.relayId,
            brick,
            name: input.name,
            ...(Option.isSome(input.alias) ? { alias: input.alias.value } : {}),
            ...(Object.keys(variables).length > 0 ? { variables } : {}),
            ...(Object.keys(limits).length > 0 ? { limits } : {}),
            start: input.start,
            // Made once for this command, so a request sent again creates
            // the same game server rather than a second one.
            idempotencyKey: randomUUID(),
          },
        })
        .pipe(Effect.provideService(RequestTimeout, longRequest))
      return answer(
        created,
        (server) => line(`Created ${server.name} (${server.id}).`),
        undefined,
        (server) =>
          lines(
            [server.aliasWarning, server.tagWarning].flatMap((message) =>
              message ? ["Warning: " + message] : []
            )
          )
      )
    })
  )
).pipe(Command.withDescription("Create a game server on a Relay"))

/**
 * A game server's Brick, variables and limits. Limits are their own request,
 * sent first: a startup change starts the server again, so it starts with
 * the new limits, and limits Hearth refuses leave everything as it was.
 */
const changeStartup = (
  id: string,
  verb: "brick" | "startup",
  input: {
    readonly brick: string | undefined
    readonly variables: Record<string, string | number | boolean>
    readonly limits: ReturnType<typeof limitsPatch>
    readonly start: boolean
  }
) =>
  Effect.gen(function* () {
    const changesLimits = Object.keys(input.limits).length > 0
    const changesStartup =
      input.brick !== undefined || Object.keys(input.variables).length > 0
    if (!changesLimits && !changesStartup) {
      return yield* usageError(
        "Pass --brick, --variable, --game-version, --java-version, --memory, --cpu or --disk."
      )
    }
    yield* expectKind(id, "server", verb)
    const { api } = yield* Hearth
    const limits: CliInstanceChange | null = changesLimits
      ? yield* api.instances.limits({ params: { id }, payload: input.limits })
      : null
    const startup: CliInstanceChange | null = changesStartup
      ? yield* api.servers
          .startup({
            params: { id },
            payload: {
              ...(input.brick === undefined ? {} : { brick: input.brick }),
              ...(Object.keys(input.variables).length > 0
                ? { variables: input.variables }
                : {}),
              start: input.start,
            },
          })
          .pipe(
            Effect.mapError((cause) =>
              limits === null ? cause : limitsOnly(id, cause)
            )
          )
      : null
    return answer({ limits, startup }, (changed) =>
      lines([
        ...(changed.limits
          ? [`Updated limits for ${changed.limits.name}.`]
          : []),
        ...(changed.startup
          ? [
              `Updated startup settings for ${changed.startup.name}.${stateLine(changed.startup)}`,
            ]
          : []),
      ])
    )
  }).pipe(Effect.provideService(RequestTimeout, longRequest))

// The second request failed after the first changed something: say so, so
// nobody retries the whole command believing nothing changed. A refusal
// changed nothing; a request that got no answer, or one Hearth failed,
// may have changed the startup settings anyway.
const limitsOnly = (id: string, cause: unknown) => {
  const error = toCommandError(cause)
  const refused = refusedBeforeChanging(cause)
  return commandError({
    code: error.code,
    exitCode: error.exitCode,
    message: refused
      ? `The limits were changed, but the startup settings were not: ${error.message}`
      : `The limits were changed; whether the startup settings were is unknown: ${error.message}`,
    retryable: refused && error.retryable,
    ...(error.requestId === undefined ? {} : { requestId: error.requestId }),
    ...(refused
      ? error.detail === undefined
        ? {}
        : { detail: error.detail }
      : {
          detail: `${error.detail ? `${error.detail} ` : ""}Check them with \`kiln info ${id}\` before trying again.`,
        }),
  })
}

const startupFlags = { ...limitFlags, ...variableFlags, start: startFlag }

type StartupFlags = {
  readonly [
    K in keyof typeof startupFlags
  ]: (typeof startupFlags)[K] extends Flag.Flag<infer A> ? A : never
}

const startupOf = (input: StartupFlags, brick: string | undefined) =>
  Effect.map(variablesOf(input), (variables) => ({
    brick,
    variables,
    limits: limitsPatch(input),
    start: input.start,
  }))

/** `kiln server brick <id> <brick> [...]`. */
export const brick = Command.make(
  "brick",
  { id: instanceId, brick: brickArgument(), ...startupFlags },
  asking((input) =>
    Effect.flatMap(startupOf(input, input.brick), (startup) =>
      changeStartup(input.id, "brick", startup)
    )
  )
).pipe(
  Command.withDescription(
    "Change a game server's Brick, starting from its defaults"
  )
)

/** `kiln server startup <id> [...]`. */
export const startup = Command.make(
  "startup",
  { id: instanceId, brick: brickOption, ...startupFlags },
  asking((input) =>
    Effect.flatMap(
      startupOf(input, Option.getOrUndefined(input.brick)),
      (startup) => changeStartup(input.id, "startup", startup)
    )
  )
).pipe(
  Command.withDescription(
    "Change a game server's variables or limits, keeping the rest"
  )
)

// More than one console line could ever be.
const CONSOLE_INPUT_BYTES = 64 * 1024

// What `--wait` waits for unless its flags say.
const QUIET_FOR = Duration.seconds(2)
const REPLY_TIMEOUT = Duration.seconds(30)

/** `kiln console`, and `kiln server console`. */
export const consoleCommand = (kind?: "server") =>
  Command.make(
    "console",
    {
      id: instanceId,
      command: Argument.String("command").pipe(
        Argument.withDescription(
          "The command; read from standard input when left out"
        ),
        Argument.variadic()
      ),
      wait: Flag.Boolean("wait").pipe(
        Flag.withDescription(
          "Print the console lines that follow the command, then exit"
        ),
        Flag.withoutNegation,
        Flag.withDefault(false)
      ),
      quietFor: durationFlag(
        "quiet-for",
        "With --wait, stop once no line has come for this long (default 2s)"
      ),
      until: Flag.String("until").pipe(
        Flag.withDescription(
          "With --wait, stop at the first line matching this regular expression; exits 6 if none does in time"
        ),
        Flag.optional
      ),
      timeout: durationFlag(
        "timeout",
        "With --wait, stop after this long whatever comes (default 30s)"
      ),
    },
    (input) =>
      askingStream(() =>
        Stream.unwrap(
          Effect.gen(function* () {
            const command = (
              input.command.length > 0
                ? input.command.join(" ")
                : yield* readStdin(
                    CONSOLE_INPUT_BYTES,
                    "A console command is one line."
                  )
            ).trim()
            if (command === "") {
              return yield* usageError("A console command is required.")
            }
            if (/[\r\n]/u.test(command)) {
              return yield* usageError("A console command is one line.")
            }
            if (command.length > 512) {
              return yield* usageError(
                "A console command is at most 512 characters."
              )
            }
            const until = Option.getOrNull(input.until)
            const waits =
              input.wait ||
              until !== null ||
              Option.isSome(input.quietFor) ||
              Option.isSome(input.timeout)
            const pattern = until === null ? null : yield* untilPattern(until)
            if (waits) {
              return consoleReply(
                input.id,
                command,
                {
                  quietFor: Option.getOrElse(input.quietFor, () =>
                    pattern === null ? QUIET_FOR : null
                  ),
                  timeout: Option.getOrElse(input.timeout, () => REPLY_TIMEOUT),
                  until: pattern,
                },
                kind
              )
            }
            yield* expectKind(input.id, kind, "console")
            const { api } = yield* Hearth
            const sent = yield* api.servers.console({
              params: { id: input.id },
              payload: { command },
            })
            return Stream.make(answer(sent, () => line("Command sent.")))
          })
        )
      )(input)
  ).pipe(Command.withDescription("Send a command to a game server's console"))

const untilPattern = (source: string) =>
  Effect.try({
    try: () => new RegExp(source),
    catch: () =>
      usageError("--until takes a regular expression, such as 'Done \\('."),
  })
