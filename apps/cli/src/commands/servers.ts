import { randomUUID } from "node:crypto"

import {
  CliBrick,
  MAXIMUM_INSTANCE_NAME_LENGTH,
  type CliInstanceChange,
} from "@workspace/contracts"
import { Effect, Option, Predicate, Schema } from "effect"
import { Argument, Command, Flag } from "effect/cli"

import { asking, Hearth, longRequest, RequestTimeout } from "../api.js"
import { commandError, toCommandError, usageError } from "../errors.js"
import {
  limitFlags,
  limitsPatch,
  readStdin,
  variableFlags,
  variablesOf,
} from "../inputs.js"
import { answer, line, lines } from "../output.js"
import { instanceId, relayId } from "../params.js"
import { expectKind } from "./instances.js"
import { stateLine } from "./verbs.js"

// What only a game server has: creating one, its Brick and startup, and its
// console.

const isBrick = Schema.is(CliBrick)

const brickExpectation =
  "a Brick's ID in your catalogs, such as paper, or an HTTPS address without credentials"

const brickArgument = Argument.String("brick").pipe(
  Argument.withDescription(
    "A Brick's ID in your catalogs, or its HTTPS address"
  ),
  Argument.filter(isBrick, () => brickExpectation)
)

const brickFlag = Flag.String("brick").pipe(
  Flag.withDescription("A Brick's ID in your catalogs, or its HTTPS address"),
  Flag.filter(isBrick, () => brickExpectation),
  Flag.optional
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
    brick: Argument.optional(brickArgument),
    brickFlag,
    name: Flag.String("name").pipe(
      Flag.withDescription("Its name"),
      Flag.map((name) => name.trim()),
      Flag.filter(
        (name) =>
          name.length >= 1 && name.length <= MAXIMUM_INSTANCE_NAME_LENGTH,
        () => `a name of 1 to ${MAXIMUM_INSTANCE_NAME_LENGTH} characters`
      )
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
      const variables = variablesOf(input)
      const { api } = yield* Hearth
      const created = yield* api.servers
        .create({
          payload: {
            relayId: input.relayId,
            brick,
            name: input.name,
            ...(Object.keys(variables).length > 0 ? { variables } : {}),
            ...(Object.keys(limits).length > 0 ? { limits } : {}),
            start: input.start,
            // Made once for this command, so a request sent again creates
            // the same game server rather than a second one.
            idempotencyKey: randomUUID(),
          },
        })
        .pipe(Effect.provideService(RequestTimeout, longRequest))
      return answer(created, (server) =>
        line(`Created ${server.name} (${server.id}).`)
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

// Refusals Hearth answers before changing anything.
const refusedUnchanged = new Set<string>([
  "CliUnauthenticated",
  "CliForbidden",
  "CliNotFound",
  "CliConflict",
  "CliInvalid",
  "CliRateLimited",
])

// The second request failed after the first changed something: say so, so
// nobody retries the whole command believing nothing changed. A refusal
// changed nothing; a request that got no answer, or one Hearth failed,
// may have changed the startup settings anyway.
const limitsOnly = (id: string, cause: unknown) => {
  const error = toCommandError(cause)
  const refused =
    Predicate.hasProperty(cause, "_tag") &&
    Predicate.isString(cause._tag) &&
    refusedUnchanged.has(cause._tag)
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

const startupOf = (input: StartupFlags, brick: string | undefined) => ({
  brick,
  variables: variablesOf(input),
  limits: limitsPatch(input),
  start: input.start,
})

/** `kiln server brick <id> <brick> [...]`. */
export const brick = Command.make(
  "brick",
  { id: instanceId, brick: brickArgument, ...startupFlags },
  asking((input) =>
    changeStartup(input.id, "brick", startupOf(input, input.brick))
  )
).pipe(
  Command.withDescription(
    "Change a game server's Brick, starting from its defaults"
  )
)

/** `kiln server startup <id> [...]`. */
export const startup = Command.make(
  "startup",
  { id: instanceId, brick: brickFlag, ...startupFlags },
  asking((input) =>
    changeStartup(
      input.id,
      "startup",
      startupOf(input, Option.getOrUndefined(input.brick))
    )
  )
).pipe(
  Command.withDescription(
    "Change a game server's variables or limits, keeping the rest"
  )
)

// More than one console line could ever be.
const CONSOLE_INPUT_BYTES = 64 * 1024

/** `kiln console <id> [command]`, and `kiln server console`. */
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
    },
    asking((input) =>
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
        yield* expectKind(input.id, kind, "console")
        const { api } = yield* Hearth
        const sent = yield* api.servers.console({
          params: { id: input.id },
          payload: { command },
        })
        return answer(sent, () => line("Command sent."))
      })
    )
  ).pipe(Command.withDescription("Send a command to a game server's console"))
