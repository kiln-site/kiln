import { Cause, Effect, Stdio } from "effect"
import { CliConfig, CliError, CliOutput, Command, GlobalFlag } from "effect/cli"

import { accountCommands } from "./commands/account.js"
import { profile } from "./commands/profile.js"
import { activity } from "./commands/activity.js"
import {
  appBrick,
  autoDeploy,
  config,
  env,
  kilnFile,
  source,
} from "./commands/apps.js"
import { backup, backups } from "./commands/backups.js"
import { bricks, sources } from "./commands/bricks.js"
import { createApp, createDatabase } from "./commands/create.js"
import {
  connect,
  connections,
  disconnect,
  importDump,
  query,
} from "./commands/databases.js"
import { domains } from "./commands/domains.js"
import { files } from "./commands/files.js"
import { about, skill } from "./commands/guides.js"
import { tunnel } from "./commands/tunnels.js"
import { tag, tags } from "./commands/tags.js"
import { group, groups } from "./commands/groups.js"
import { info, list } from "./commands/instances.js"
import { logs } from "./commands/logs.js"
import { mounts } from "./commands/mounts.js"
import { move, moves } from "./commands/move.js"
import { ports } from "./commands/ports.js"
import { registries } from "./commands/registries.js"
import { relay, relays } from "./commands/relays.js"
import { brick, consoleCommand, create, startup } from "./commands/servers.js"
import { deploy, limits, power, remove, rename } from "./commands/verbs.js"
import { variables } from "./commands/variables.js"
import { volumes } from "./commands/volumes.js"
import { wait, watch } from "./commands/watch.js"
import { cliVersion } from "./distribution.js"
import {
  commandError,
  exitCodes,
  parseErrorMessage,
  toCommandError,
  usageError,
} from "./errors.js"
import { globalFlags } from "./globals.js"
import { HearthVersion } from "./hearth-version.js"
import {
  instanceKinds,
  listKinds,
  noun,
  nounPlural,
  type InstanceKind,
} from "./kinds.js"
import { Reported, reportError, writeOut } from "./output.js"

// The whole command tree. Generic verbs take any instance's ID; each kind
// noun is the same verbs with the kind fixed, so adding a verb that every
// kind has is one entry in `verbs` (and, if it's generic, one in the tree).

/** What `kiln <kind> ...` offers for one instance of that kind. */
const verbs = (kind: InstanceKind) => [
  info(kind),
  power(kind),
  deploy(kind),
  rename(kind),
  limits(kind),
  move(kind),
  remove(kind),
  logs(kind),
  wait(kind),
  watch(kind),
  // A game server's own, an App's and a database's.
  ...(kind === "server"
    ? [consoleCommand(kind), brick, startup, ports(kind)]
    : []),
  ...(kind === "app"
    ? [
        ports(kind),
        mounts(true),
        env,
        config,
        appBrick,
        source,
        autoDeploy,
        kilnFile,
      ]
    : []),
  ...(kind === "database"
    ? [connections, connect, disconnect, importDump, query]
    : []),
]

const kindNouns = instanceKinds.map((kind) =>
  Command.make(kind).pipe(
    Command.withDescription(`Commands for one ${noun(kind)}`),
    Command.withSubcommands(verbs(kind))
  )
)

/** How a kind is created from the CLI, where it is. */
const creates = {
  server: create,
  app: createApp,
  database: createDatabase,
} satisfies Partial<Record<keyof typeof listKinds, unknown>>

const kindLists = (Object.keys(listKinds) as Array<keyof typeof listKinds>).map(
  (kind) =>
    Command.make(listKinds[kind]).pipe(
      Command.withDescription(`Your ${nounPlural(kind)}`),
      Command.withSubcommands(
        kind === "tunnel" ? [list(kind)] : [list(kind), creates[kind]]
      )
    )
)

const settings = { version: cliVersion }

export const kiln = Command.make("kiln").pipe(
  Command.withDescription(
    "Manage game servers, Apps, databases, tunnels and Relays. Run `kiln about` for docs and source or `kiln skill show apps` for the offline deployment guide. Run `kiln skill install` to add the guide to this project. Use plural commands to list and create (`kiln apps list`) and singular commands with an ID (`kiln app info <id>`)."
  ),
  Command.withSubcommands([
    { group: "Guides", commands: [about, skill] },
    { group: "Account", commands: [...accountCommands, profile] },
    {
      group: "Instances",
      commands: [
        list(),
        info(),
        power(),
        deploy(),
        rename(),
        limits(),
        move(),
        moves,
        remove(),
        logs(),
        consoleCommand(),
        wait(),
        watch(),
        files,
        domains,
        ports(),
        mounts(),
        groups,
        group,
        tags,
        tag,
      ],
    },
    { group: "Kinds", commands: [...kindLists, ...kindNouns, tunnel] },
    {
      group: "Kiln",
      commands: [
        relays,
        relay,
        volumes,
        variables,
        activity,
        backups,
        backup,
        bricks,
        sources,
        registries,
      ],
    },
  ]),
  Command.withGlobalFlags(globalFlags)
)

/**
 * Runs the command line `Stdio` holds, and answers how the CLI exits.
 * Everything it prints goes through `Stdio`.
 */
export const runCli = Effect.gen(function* () {
  const stdio = yield* Stdio.Stdio
  const args = withHelp(yield* stdio.args)
  const json = jsonRequested(args)
  const presenter: CliOutput.Presenter = {
    present: (event) =>
      Effect.gen(function* () {
        const formatter = yield* CliOutput.Formatter
        switch (event._tag) {
          case "Help":
            return yield* out(
              stdio,
              `${formatter.formatHelpDoc(event.helpDoc)}\n`
            )
          case "Version":
            // `kiln update` and the installer check exactly this.
            return yield* out(stdio, `kiln ${event.version}\n`)
          case "InvalidInvocation":
            // Reported below, as every other error is.
            return
        }
      }),
  }
  return yield* Command.runWith(
    kiln,
    settings
  )(args).pipe(
    Effect.as(exitCodes.ok as number),
    Effect.catchCause((cause) => exitWith(cause, json)),
    Effect.provide(HearthVersion.layer),
    Effect.provideService(CliOutput.Presenter, presenter),
    Effect.provideService(
      CliConfig.CliConfig,
      CliConfig.make({
        builtIns: [GlobalFlag.Help, GlobalFlag.Version, GlobalFlag.Completions],
      })
    )
  )
})

const out = (stdio: Stdio.Stdio, text: string) =>
  Effect.provideService(writeOut(text), Stdio.Stdio, stdio)

function exitWith(cause: Cause.Cause<unknown>, json: boolean) {
  if (Cause.hasInterruptsOnly(cause)) {
    return Effect.failCause(cause as Cause.Cause<never>)
  }
  const error = Cause.squash(cause)
  if (error instanceof Reported) return Effect.succeed(error.exitCode)
  if (CliError.isCliError(error) && error._tag === "ShowHelp") {
    const [first, ...others] = error.errors
    if (first === undefined) return Effect.succeed(exitCodes.ok as number)
    // With --json, stderr is one document: the first error, naming the
    // rest in its detail. A person reads each on its own.
    return Effect.as(
      json
        ? reportError(
            others.length === 0
              ? usageError(parseErrorMessage(first, kiln))
              : commandError({
                  code: "invalid_arguments",
                  exitCode: exitCodes.usage,
                  message: parseErrorMessage(first, kiln),
                  detail: others
                    .map((each) => parseErrorMessage(each, kiln))
                    .join(" "),
                }),
            json
          )
        : Effect.forEach(
            error.errors,
            (each) =>
              reportError(usageError(parseErrorMessage(each, kiln)), json),
            { discard: true }
          ),
      exitCodes.usage as number
    )
  }
  return reportError(toCommandError(error), json)
}

/** Only a `help` in the command position is shorthand for `--help`. */
function withHelp(args: ReadonlyArray<string>): ReadonlyArray<string> {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === "help") {
      // Keep it ahead of any `--` that ends flag parsing.
      return [...args.slice(0, i), "--help=true", ...args.slice(i + 1)]
    }
    // A profile, URL or token can itself be named "help".
    if (arg === "--profile" || arg === "--url" || arg === "--token") {
      i++
    } else if (arg === "--json") {
      if (/^(?:true|false|yes|no|on|off|1|0|y|n)$/u.test(args[i + 1] ?? "")) i++
    } else if (
      arg !== "--no-json" &&
      !/^--(?:profile|url|token|json)=/u.test(arg ?? "")
    ) {
      break
    }
  }
  return args
}

/**
 * Whether the command line asked for JSON, for an error before any command
 * runs; a command itself reads `--json` from its flags.
 */
function jsonRequested(args: ReadonlyArray<string>): boolean {
  const end = args.indexOf("--")
  return (end === -1 ? args : args.slice(0, end)).some(
    (arg) => arg === "--json" || arg === "--json=true"
  )
}
