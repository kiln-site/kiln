import { CliPowerAction, type CliInstanceChange } from "@workspace/contracts"
import { Effect, Option, Stdio } from "effect"
import { Argument, Command, Flag } from "effect/cli"

import { asking, Hearth, longRequest, RequestTimeout } from "../api.js"
import { usageError } from "../errors.js"
import { limitFlags, limitsPatch, readStdin, storageFlag } from "../inputs.js"
import { aNoun, type InstanceKind } from "../kinds.js"
import { answer, line, lines } from "../output.js"
import { instanceId } from "../params.js"
import { promptPasswordEffect } from "../password.js"
import { expectKind } from "./instances.js"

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

// What a power action leaves a game server wanting, which its answer shows
// beside what it is now.
const desiredAfter: Record<typeof CliPowerAction.Type, string> = {
  kill: "stopped",
  restart: "running",
  start: "running",
  stop: "stopped",
}

function stateLine(change: CliInstanceChange, desired?: string): string {
  if (change.state === null) return ""
  return ` State: ${
    desired === undefined || change.state === desired
      ? change.state
      : `${change.state} (desired ${desired})`
  }.`
}

// A tunnel's change acts on each of its gateways.
function gatewayLines(change: CliInstanceChange): Array<string> {
  return (change.gateways ?? []).map(
    (gateway) =>
      `Gateway ${gateway.id} on Relay ${gateway.relayId}: ${gateway.error ?? "done"}`
  )
}

/** `kiln power <id> <action>`, and `kiln <kind> power`. */
export const power = (kind?: InstanceKind) =>
  Command.make(
    "power",
    {
      id: instanceId,
      action: Argument.Literals("action", CliPowerAction.literals).pipe(
        Argument.withDescription("start, stop, restart or kill")
      ),
    },
    asking(({ action, id }) =>
      Effect.gen(function* () {
        yield* expectKind(id, kind, "power")
        const { api } = yield* Hearth
        const change = yield* api.instances
          .power({ params: { id }, payload: { action } })
          .pipe(Effect.provideService(RequestTimeout, longRequest))
        return answer(change, (changed) =>
          lines([
            `${powerLabels[action]} requested for ${id}.${stateLine(
              changed,
              changed.kind === "server" ? desiredAfter[action] : undefined
            )}`,
            ...gatewayLines(changed),
          ])
        )
      })
    )
  ).pipe(
    described(kind, (instance) => `Start, stop, restart or kill ${instance}`)
  )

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
        return answer(change, (changed) =>
          lines([
            `Deploy requested for ${id}.${stateLine(changed)}`,
            ...gatewayLines(changed),
          ])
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

/** `kiln limits <id> [--memory] [--cpu] [--disk]`, and `kiln <kind> limits`. */
export const limits = (kind?: InstanceKind) =>
  Command.make(
    "limits",
    { id: instanceId, ...limitFlags },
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
          .limits({ params: { id: input.id }, payload: patch })
          .pipe(Effect.provideService(RequestTimeout, longRequest))
        return answer(change, (changed) =>
          lines([
            `Updated limits for ${input.id}.${stateLine(changed)}`,
            ...gatewayLines(changed),
          ])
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
const accountPassword = Effect.fn("cli.delete.password")(function* (
  fromStdin: boolean
) {
  const stdio = yield* Stdio.Stdio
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
 * `kiln delete <id> --confirm <name> (--storage <where> | --no-backup)`,
 * and `kiln <kind> delete`.
 */
export const remove = (kind?: InstanceKind) =>
  Command.make(
    "delete",
    {
      id: instanceId,
      confirm: Flag.String("confirm").pipe(
        Flag.withDescription("Its name, exactly as `kiln info` shows it"),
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
    },
    asking((input) =>
      Effect.gen(function* () {
        // Everything the command line can get wrong is refused before any
        // request, and before the password is asked for.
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
        yield* expectKind(input.id, kind, "delete")
        const password = yield* accountPassword(input.passwordStdin)
        const { api } = yield* Hearth
        const deleted = yield* api.instances
          .delete({
            params: { id: input.id },
            payload: Option.match(input.storage, {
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
            }),
          })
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
