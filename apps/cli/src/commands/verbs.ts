import {
  CliPowerAction,
  type CliInstanceChange,
  type CliInstanceStatus,
} from "@workspace/contracts"
import { Clock, Duration, Effect, Option, Stdio, Stream } from "effect"
import { Argument, Command, Flag } from "effect/cli"

import { asking, Hearth, longRequest, RequestTimeout } from "../api.js"
import { commandError, exitCodes, usageError } from "../errors.js"
import { Json } from "../globals.js"
import { limitFlags, limitsPatch, readStdin, storageFlag } from "../inputs.js"
import { aNoun, type InstanceKind } from "../kinds.js"
import { answer, formatBytes, line, lines } from "../output.js"
import { instanceId } from "../params.js"
import { promptPasswordEffect } from "../password.js"
import { expectKind } from "./instances.js"
import {
  awaitState,
  DEFAULT_WAIT,
  instanceStatuses,
  waitedLines,
  waitTimeoutFlag,
} from "./watch.js"

// The changes every kind of instance takes by its ID alone: power, deploy,
// rename, limits and delete. Each is written once; a kind noun's is the same
// with the kind checked first. A kind without the verb is refused by Hearth,
// which names what it lacks.

// "an instance" for a generic verb, "a game server" for a kind noun's.
const described = (
  kind: InstanceKind | undefined,
  description: (instance: string) => string
) => Command.withDescription(description(kind ? aNoun(kind) : "an instance"))

const powerLabels: Record<typeof CliPowerAction.Type, string> = {
  kill: "Kill",
  restart: "Restart",
  start: "Start",
  stop: "Stop",
}

/**
 * What an instance is now, beside what it was asked to be where its kind
 * keeps that: " State: failed (desired stopped)."; nothing where the change
 * doesn't say.
 */
export function stateLine(change: CliInstanceChange): string {
  if (change.state === null) return ""
  return ` State: ${
    change.desiredState === null || change.state === change.desiredState
      ? change.state
      : `${change.state} (desired ${change.desiredState})`
  }.`
}

/**
 * A tunnel's change that failed on some of its gateways: the answer lists
 * each, and the command ends with this error, exit 1.
 */
function gatewayFailure(change: CliInstanceChange) {
  const gateways = change.gateways ?? []
  const failed = gateways.filter((gateway) => gateway.failure).length
  return failed === 0
    ? undefined
    : commandError({
        code: "gateway_failed",
        message: `The change failed on ${failed} of ${gateways.length} gateways of ${change.name}.`,
      })
}

// A tunnel's change acts on each of its gateways, and says how each went.
function gatewayLines(change: CliInstanceChange): Array<string> {
  return (change.gateways ?? []).map(({ failure, id, relayId }) => {
    const outcome = failure
      ? `${failure.message}${failure.requestId ? ` (Relay request ${failure.requestId})` : ""}`
      : "done"
    return `Gateway ${id} on Relay ${relayId}: ${outcome}`
  })
}

// The limits a change saved, as `kiln info` shows them.
function limitLines(change: CliInstanceChange): Array<string> {
  const shown = (limits: {
    readonly memoryBytes: number | null
    readonly cpuMillis: number | null
    readonly diskBytes?: number | null
  }) =>
    [
      `memory ${limits.memoryBytes === null ? "no limit" : formatBytes(limits.memoryBytes)}`,
      `CPU ${limits.cpuMillis === null ? "no limit" : `${limits.cpuMillis / 1000} cores`}`,
      ...(limits.diskBytes === undefined
        ? []
        : [
            `disk ${limits.diskBytes === null ? "no limit" : formatBytes(limits.diskBytes)}`,
          ]),
    ].join(", ")
  return [
    ...(change.limits ? [`Limits: ${shown(change.limits)}.`] : []),
    ...Object.entries(change.serviceLimits ?? {}).map(
      ([service, limits]) => `${service}: ${shown(limits)}.`
    ),
    ...(change.kind === "server"
      ? ["A game server takes new limits when it next restarts."]
      : []),
  ]
}

/** `kiln power <id> <action> [--wait]`, and `kiln <kind> power`. */
export const power = (kind?: InstanceKind) =>
  Command.make(
    "power",
    {
      id: instanceId,
      action: Argument.Literals("action", CliPowerAction.literals).pipe(
        Argument.withDescription("start, stop, restart or kill")
      ),
      wait: Flag.Boolean("wait").pipe(
        Flag.withDescription(
          "Wait until it is running (a game server: ready) or stopped; exits 1 if it fails, 6 on timeout"
        ),
        Flag.withoutNegation,
        Flag.withDefault(false)
      ),
      timeout: waitTimeoutFlag,
    },
    asking(({ action, id, timeout, wait }) =>
      Effect.gen(function* () {
        if (Option.isSome(timeout) && !wait) {
          return yield* usageError("--timeout goes with --wait.")
        }
        // The wait's time starts now, and covers asking for the change.
        const limit = Option.getOrElse(timeout, () => DEFAULT_WAIT)
        const startedAt = yield* Clock.currentTimeMillis
        const remaining = Effect.map(Clock.currentTimeMillis, (now) =>
          Duration.millis(Math.max(Duration.toMillis(limit) - (now - startedAt), 0))
        )
        yield* expectKind(id, kind, "power")
        // What it was doing before, so that what it does after can be
        // told from what Hearth last heard before the change. One Hearth
        // doesn't say in time isn't changed at all.
        const before = wait
          ? Option.getOrNull(
              Option.flatten(
                yield* Stream.runHead(instanceStatuses(id)).pipe(
                  Effect.timeoutOption(yield* remaining)
                )
              )
            )
          : null
        if (wait && before === null) {
          return yield* commandError({
            code: "timeout",
            exitCode: exitCodes.timeout,
            message: `Hearth said nothing of ${id} within ${Duration.format(limit)}, so it wasn't asked to ${action}.`,
            retryable: true,
          })
        }
        const { api } = yield* Hearth
        const asked = api.instances
          .power({ params: { id }, payload: { action } })
          .pipe(Effect.provideService(RequestTimeout, longRequest))
        const change = wait
          ? yield* Effect.flatMap(
              Effect.flatMap(remaining, (left) =>
                Effect.timeoutOption(asked, left)
              ),
              Option.match({
                onSome: Effect.succeed,
                onNone: () =>
                  Effect.fail(
                    commandError({
                      code: "timeout",
                      exitCode: exitCodes.timeout,
                      message: `Hearth didn't answer the ${action} of ${id} within ${Duration.format(limit)}.`,
                      detail: `It may still ${action} it; see \`kiln info ${id}\`.`,
                      retryable: true,
                    })
                  ),
              })
            )
          : yield* asked
        const requested = (changed: CliInstanceChange) =>
          lines([
            `${powerLabels[action]} requested for ${changed.name}.${stateLine(changed)}`,
            ...gatewayLines(changed),
          ])
        if (!wait) {
          return answer(change, requested, gatewayFailure(change))
        }
        const target =
          action === "start" || action === "restart" ? "running" : "stopped"
        const waited = yield* awaitState(
          id,
          target,
          yield* remaining,
          afterPower(action, before)
        )
        return answer(
          { ...change, status: waited.status },
          () => `${requested(change)}${waitedLines(target, waited)}`,
          waited.failure
        )
      })
    )
  ).pipe(
    described(kind, (instance) => `Start, stop, restart or kill ${instance}`)
  )

/**
 * Whether a status is one a power change led to. Hearth holds a game
 * server's state as its Relay last pushed it, which can still be the run
 * before a start or a restart: only a run that started since counts, unless
 * a start found it running already. Every other kind is read from its Relay
 * as it is when asked.
 */
const afterPower =
  (action: typeof CliPowerAction.Type, before: CliInstanceStatus | null) =>
  (status: CliInstanceStatus) =>
    before === null ||
    before.startedAt === null ||
    action === "stop" ||
    action === "kill" ||
    (action === "start" && before.state === "running") ||
    status.startedAt !== before.startedAt

/** `kiln deploy <id>`, and `kiln <kind> deploy`. */
export const deploy = (kind?: InstanceKind) =>
  Command.make(
    "deploy",
    {
      id: instanceId,
      noCache: Flag.Boolean("no-cache").pipe(
        Flag.withDescription("Build every layer afresh"),
        Flag.withoutNegation,
        Flag.withDefault(false)
      ),
    },
    asking(({ id, noCache }) =>
      Effect.gen(function* () {
        yield* expectKind(id, kind, "deploy")
        const { api } = yield* Hearth
        const change = yield* api.instances
          .deploy({
            params: { id },
            payload: noCache ? { noCache: true } : {},
          })
          .pipe(Effect.provideService(RequestTimeout, longRequest))
        // An App's deployment is queued and follows on its own; any other
        // kind is deployed again by the time Hearth answers, left running
        // or stopped as it was asked to be.
        return answer(
          change,
          (changed) =>
            lines([
              changed.kind === "app"
                ? `Deploy queued for ${changed.name}; its page in Hearth follows it.`
                : `Deployed ${changed.name} again.${stateLine(changed)}`,
              ...gatewayLines(changed),
            ]),
          gatewayFailure(change)
        )
      })
    )
  ).pipe(described(kind, (instance) => `Deploy ${instance} again`))

/** `kiln rename <id> <name>`, and `kiln <kind> rename`. */
export const rename = (kind?: InstanceKind) =>
  Command.make(
    "rename",
    {
      id: instanceId,
      name: Argument.String("name").pipe(
        Argument.withDescription("Its new name"),
        Argument.map((name) => name.trim()),
        Argument.filter(
          (name) => name.length >= 1 && name.length <= 256,
          () => "a name of 1 to 256 characters"
        )
      ),
    },
    asking(({ id, name }) =>
      Effect.gen(function* () {
        yield* expectKind(id, kind, "rename")
        const { api } = yield* Hearth
        const renamed = yield* api.instances.rename({
          params: { id },
          payload: { name },
        })
        return answer(renamed, (done) =>
          line(`Renamed ${done.id} to ${done.name}.`)
        )
      })
    )
  ).pipe(described(kind, (instance) => `Rename ${instance}`))

// An App's limits are each service's.
const serviceFlag = Flag.String("service").pipe(
  Flag.withDescription(
    "For an App with several services, the service whose limits change"
  ),
  Flag.optional
)

/**
 * `kiln limits <id> [--memory] [--cpu] [--disk] [--service]`, and
 * `kiln <kind> limits`.
 */
export const limits = (kind?: InstanceKind) =>
  Command.make(
    "limits",
    { id: instanceId, ...limitFlags, service: serviceFlag },
    asking((input) =>
      Effect.gen(function* () {
        const patch = limitsPatch(input)
        if (Object.keys(patch).length === 0) {
          return yield* usageError(
            "Pass --memory, --cpu or --disk with the limit to change."
          )
        }
        yield* expectKind(input.id, kind, "limits")
        const { api } = yield* Hearth
        const change = yield* api.instances
          .limits({
            params: { id: input.id },
            payload: Option.match(input.service, {
              onNone: () => patch,
              onSome: (service) => ({ ...patch, service }),
            }),
          })
          .pipe(Effect.provideService(RequestTimeout, longRequest))
        return answer(change, (changed) =>
          lines([`Updated limits for ${changed.name}.`, ...limitLines(changed)])
        )
      })
    )
  ).pipe(
    described(
      kind,
      (instance) => `Change ${instance}'s memory, CPU or disk limit`
    )
  )

// Longer than any password Hearth accepts, so a longer one is refused
// without reading the rest.
const PASSWORD_INPUT_BYTES = 4_096
const MAXIMUM_PASSWORD_LENGTH = 128

/**
 * The account password, as deleting in Hearth asks for it: prompted for
 * without echo, or read from standard input. It is never printed, and an
 * error about it never carries it.
 */
export const accountPassword = Effect.fn("cli.delete.password")(function* (
  fromStdin: boolean
) {
  const stdio = yield* Stdio.Stdio
  // A terminal would show the password as it is typed, and wait for an end
  // of input nobody knows to give.
  if (fromStdin && (yield* stdio.stdinIsTerminal)) {
    return yield* usageError(
      "--password-stdin reads a piped password. Leave it out to be asked for it without echo."
    )
  }
  const password = fromStdin
    ? (yield* readStdin(
        PASSWORD_INPUT_BYTES,
        "The password on standard input is longer than Hearth accepts."
      )).replace(/\r?\n$/u, "")
    : (yield* stdio.stdinIsTerminal)
      ? yield* promptPasswordEffect("Account password: ")
      : yield* usageError(
          "Deleting asks for your account password. Pipe it with --password-stdin."
        )
  if (password === "") return yield* usageError("No password was given.")
  if (password.length > MAXIMUM_PASSWORD_LENGTH) {
    return yield* usageError("The password is longer than Hearth accepts.")
  }
  return password
})

/**
 * What deleting takes on the command line, as Hearth asks it: the name typed
 * as `shownBy` shows it, where the final backup goes or that there's none,
 * and the account password.
 */
export const deletionFlags = (shownBy: string) => ({
  confirm: Flag.String("confirm").pipe(
    Flag.withDescription(`Its name, exactly as \`${shownBy}\` shows it`),
    Flag.optional
  ),
  storage: storageFlag,
  noBackup: Flag.Boolean("no-backup").pipe(
    Flag.withDescription("Delete it without a final backup"),
    Flag.withoutNegation,
    Flag.withDefault(false)
  ),
  passwordStdin: Flag.Boolean("password-stdin").pipe(
    Flag.withDescription("Read your account password from standard input"),
    Flag.withoutNegation,
    Flag.withDefault(false)
  ),
})

/**
 * A deletion's request, from `deletionFlags`. Everything the command line
 * can get wrong is refused before any request, and before the password is
 * asked for; `check` runs just before it is.
 */
export const deletionRequest = Effect.fn("cli.delete.request")(function* <E, R>(
  input: {
    readonly confirm: Option.Option<string>
    readonly storage: Option.Option<string | null>
    readonly noBackup: boolean
    readonly passwordStdin: boolean
  },
  check: Effect.Effect<void, E, R>
) {
  const confirmation = Option.getOrUndefined(input.confirm)
  if (confirmation === undefined || confirmation === "") {
    return yield* usageError(
      "Deleting permanently removes it and its data. Type its name with --confirm <name>."
    )
  }
  if (confirmation.length > 256) {
    return yield* usageError("--confirm is longer than any name.")
  }
  if (Option.isSome(input.storage) && input.noBackup) {
    return yield* usageError("Pass --storage or --no-backup, not both.")
  }
  if (Option.isNone(input.storage) && !input.noBackup) {
    return yield* usageError(
      "Say where the final backup goes with --storage <local|destination-id>, or delete without one with --no-backup."
    )
  }
  // With --json, stderr holds at most one JSON document, which a prompt
  // would break.
  if ((yield* Json) && !input.passwordStdin) {
    return yield* usageError(
      "With --json, pipe your account password with --password-stdin."
    )
  }
  yield* check
  const password = yield* accountPassword(input.passwordStdin)
  return Option.match(input.storage, {
    onNone: () => ({
      confirmation,
      password,
      finalBackup: false as const,
    }),
    onSome: (storageId) => ({
      confirmation,
      password,
      finalBackup: true as const,
      storageId,
    }),
  })
})

/**
 * `kiln delete <id> --confirm <name> (--storage <where> | --no-backup)`,
 * and `kiln <kind> delete`.
 */
export const remove = (kind?: InstanceKind) =>
  Command.make(
    "delete",
    { id: instanceId, ...deletionFlags("kiln info") },
    asking((input) =>
      Effect.gen(function* () {
        const payload = yield* deletionRequest(
          input,
          expectKind(input.id, kind, "delete")
        )
        const { api } = yield* Hearth
        const deleted = yield* api.instances
          .delete({ params: { id: input.id }, payload })
          .pipe(Effect.provideService(RequestTimeout, longRequest))
        return answer(deleted, (result) =>
          line(
            result.continuing
              ? `Deleting ${input.id} goes on in the background; its page in Hearth shows how it ends.`
              : `Deleted ${input.id}.`
          )
        )
      })
    )
  ).pipe(
    described(
      kind,
      (instance) => `Permanently delete ${instance}; asks for your password`
    )
  )
