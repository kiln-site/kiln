import {
  type CliAppBrickSetting,
  type CliAppConfig,
  CliAppVariableName,
  type CliConflict,
  CliGitHubRepository,
  CliSourceId,
  CliVariableName,
  MAXIMUM_APP_DOCKERFILE_LENGTH,
  MAXIMUM_APP_FILE_LENGTH,
  appEnvironmentHolds,
  appEnvironmentReserved,
  appEnvironmentUnreadLine,
  appEnvironmentVariables,
  appRepositoryPathSchema,
  githubBranchNameSchema,
} from "@workspace/contracts"
import { Effect, Option, Schema } from "effect"
import { Argument, Command, Flag } from "effect/cli"

import { asking, Hearth, longRequest, RequestTimeout } from "../api.js"
import { commandError, usageError } from "../errors.js"
import { readText, registryLoginFlag, variableFlag } from "../inputs.js"
import { answer, line, lines, tableOr } from "../output.js"
import { instanceId } from "../params.js"
import { deployedLines, sourceLines } from "./instances.js"

// What only an App has: its environment, what it runs and how, the
// repository it deploys from, and the Kiln file it may follow. Each change
// is the one its pages make, and what waits for its next deployment says
// so.

export const deployHint = (id: string) =>
  `It takes effect when the App next deploys: kiln deploy ${id}`

/** `kiln app auto-deploy <id> <on|off>`. */
export const autoDeploy = Command.make(
  "auto-deploy",
  {
    id: instanceId,
    state: Argument.Literals("state", ["on", "off"]).pipe(
      Argument.withDescription("on to deploy each push to its branch, or off")
    ),
  },
  asking(({ id, state }) =>
    Effect.gen(function* () {
      const { api } = yield* Hearth
      const source = yield* api.apps.source({
        params: { id },
        payload: { autoDeploy: state === "on" },
      })
      return answer(source, (saved) =>
        line(
          `Deploy on push is ${saved.autoDeploy ? "on" : "off"} for ${saved.repository}, branch ${saved.branch}.`
        )
      )
    })
  )
).pipe(
  Command.withShortDescription(
    "Turn deploying each push to an App's branch on or off"
  ),
  Command.withDescription(
    "Turn deploying each push to an App's branch on or off. `kiln app info` shows which it is. The rest of its source stays as it is."
  )
)

// Environment.

// The most an environment holds, in characters, and so in bytes at most
// three times that.
const MAXIMUM_ENVIRONMENT_LENGTH = 65_536
const environmentTooLarge = `An App's environment is at most ${MAXIMUM_ENVIRONMENT_LENGTH.toLocaleString("en-US")} characters.`

const isVariableName = Schema.is(CliAppVariableName)
const nameRule =
  "letters, digits and underscores, not starting with a digit, such as DATABASE_URL"

// Checked by the command, which says which one is wrong without quoting
// it: a value typed where a name goes may be a secret.
const variableNames = Argument.String("name").pipe(
  Argument.withDescription("A variable's name"),
  Argument.atLeast(1)
)

const ordinal = (position: number) => {
  const tens = position % 100
  const suffix =
    tens >= 11 && tens <= 13
      ? "th"
      : (({ 1: "st", 2: "nd", 3: "rd" } as Record<number, string>)[
          position % 10
        ] ?? "th")
  return `${position}${suffix}`
}

// A name the Relay keeps for itself, which it would never set.
const reservedName = (name: string) =>
  usageError(
    `${name} is a name the Relay keeps for itself, and sets for no App. Choose another name.`
  )

const joined = (names: ReadonlyArray<string>) =>
  names.length <= 1
    ? (names[0] ?? "")
    : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`

// Hearth refuses changing a variable the App's Kiln file sets, as the next
// deployment would put it back. Said with where the file is and that the
// change is a commit there; any other refusal stands as Hearth said it.
const unlessKilnFileSets =
  (id: string, names: ReadonlyArray<string>) => (refused: CliConflict) =>
    Effect.gen(function* () {
      const { api } = yield* Hearth
      const found = yield* Effect.all(
        [
          api.apps.environment({ params: { id } }),
          api.apps.config({ params: { id } }),
        ],
        { concurrency: "unbounded" }
      ).pipe(Effect.catch(() => Effect.succeed(null)))
      const [environment, config] = found ?? []
      const filed = environment?.variables.find(
        (variable) => variable.kilnFile && names.includes(variable.name)
      )
      const file = config?.kilnFile?.path
      if (filed === undefined || file === undefined) {
        return yield* Effect.fail(refused)
      }
      const source = config?.source ?? null
      return yield* commandError({
        code: "conflict",
        message: `${filed.name} is set by ${file}${source ? ` in ${source.repository}, branch ${source.branch}` : " in its repository"}, the Kiln file this App follows.`,
        hint: `Change it in ${file} and commit it${source ? ` to ${source.branch}` : ""}; ${source?.autoDeploy ? "the push deploys it" : `then run \`kiln deploy ${id}\``}. To set it here instead, stop following the file: \`kiln app kiln-file unfollow ${id}\`.`,
        ...(refused.requestId === undefined
          ? {}
          : { requestId: refused.requestId }),
      })
    })

const envList = Command.make(
  "list",
  { id: instanceId },
  asking(({ id }) =>
    Effect.gen(function* () {
      const { api } = yield* Hearth
      const environment = yield* api.apps.environment({ params: { id } })
      return answer(environment, ({ variables }) =>
        tableOr(
          "No variables.",
          ["NAME", "SET BY"],
          variables.map(({ kilnFile, name }) => [
            name,
            kilnFile ? "Kiln file" : "",
          ])
        )
      )
    })
  )
).pipe(
  Command.withShortDescription("List the names of an App's variables"),
  Command.withDescription(
    "List the names of the variables an App's environment sets, and which its Kiln file set. Values are never shown, here or anywhere else in the CLI. Only someone who can configure the App sees the names."
  )
)

// `KEY=VALUE`: the value is everything after the first `=`, as the shell
// gave it, so it may hold `=`, `#` and quotes. Refused before any request
// as a usage error that says which one it is and never quotes it: text
// before an `=`, or without one, may be a secret given in the wrong place.
const assignmentOf = (assignment: string, index: number) =>
  Effect.gen(function* () {
    const separator = assignment.indexOf("=")
    const name = separator === -1 ? "" : assignment.slice(0, separator)
    if (!isVariableName(name)) {
      return yield* usageError(
        `The ${ordinal(index + 1)} variable to set isn't KEY=VALUE, with KEY ${nameRule}.`
      )
    }
    return { name, value: assignment.slice(separator + 1) }
  })

// What a file says, read as an env file and as the App's environment is:
// quotes around a value are taken off, comments and blank lines set
// nothing, and a later line wins.
const fileVariables = (source: string) =>
  Effect.gen(function* () {
    const text = yield* readText(
      source,
      MAXIMUM_ENVIRONMENT_LENGTH * 3,
      environmentTooLarge
    )
    const where = source === "-" ? "standard input" : source
    const unread = appEnvironmentUnreadLine(text)
    if (unread !== null) {
      return yield* usageError(
        `Line ${unread} of ${where} isn't KEY=VALUE, a comment or blank.`
      )
    }
    return [...appEnvironmentVariables(text)].map(([name, value]) => ({
      name,
      value,
    }))
  })

const envSet = Command.make(
  "set",
  {
    id: instanceId,
    assignment: Argument.String("KEY=VALUE").pipe(
      Argument.withDescription(
        "A variable to set and its value; everything after the first = is the value, as the shell passes it"
      ),
      Argument.variadic()
    ),
    file: Flag.String("file").pipe(
      Flag.withDescription(
        "Read KEY=VALUE lines from a file, or - for standard input, to keep secrets out of shell history. Values keep #, $ and backslashes literally. Quote values to preserve surrounding spaces"
      ),
      Flag.optional
    ),
  },
  asking((input) =>
    Effect.gen(function* () {
      const read = Option.isSome(input.file)
        ? yield* fileVariables(input.file.value)
        : []
      const given = yield* Effect.forEach(input.assignment, (assignment, at) =>
        assignmentOf(assignment, at)
      )
      // A later one wins, the command line's over the file's.
      const set = new Map<string, string>()
      for (const { name, value } of [...read, ...given]) {
        set.delete(name)
        set.set(name, value)
      }
      if (set.size === 0) {
        return yield* usageError(
          "Name a variable to set as KEY=VALUE, or pass --file."
        )
      }
      const reserved = [...set.keys()].find(appEnvironmentReserved)
      if (reserved !== undefined) return yield* reservedName(reserved)
      const unheld = [...set].find(([, value]) => !appEnvironmentHolds(value))
      if (unheld) {
        return yield* usageError(
          `The value of ${unheld[0]} has a line break or a NUL, which an environment can't hold.`
        )
      }
      const { api } = yield* Hearth
      const changed = yield* api.apps
        .changeEnvironment({
          params: { id: input.id },
          payload: {
            set: [...set].map(([name, value]) => ({ name, value })),
            unset: [],
          },
        })
        .pipe(
          Effect.catchTag(
            "CliConflict",
            unlessKilnFileSets(input.id, [...set.keys()])
          )
        )
      return answer(changed, ({ set: written, unchanged }) =>
        lines([
          ...(written.length > 0 ? [`Set ${joined(written)}.`] : []),
          ...(unchanged.length === 1
            ? [`${unchanged[0]} was already that value.`]
            : unchanged.length > 1
              ? [`${joined(unchanged)} were already those values.`]
              : []),
          written.length > 0 ? deployHint(input.id) : "Nothing changed.",
        ])
      )
    })
  )
).pipe(
  Command.withShortDescription("Set variables of an App's environment"),
  Command.withDescription(
    "Set variables of an App's environment, each by its name. Every other line of it stays as it is, and a variable someone else saved meanwhile is kept. A value on the command line lands in your shell's history: pass --file - and give the lines on standard input to keep it out. Values are never printed back. It takes effect when the App next deploys."
  ),
  Command.withExamples([
    {
      command: "kiln app env set <id> NODE_ENV=production LOG_LEVEL=info",
      description: "Set two variables",
    },
    {
      command: "kiln app env set <id> --file - < secrets.env",
      description: "Set the variables in a file, read from standard input",
    },
  ])
)

const envUnset = Command.make(
  "unset",
  { id: instanceId, names: variableNames },
  asking(({ id, names }) =>
    Effect.gen(function* () {
      const wrong = names.findIndex((name) => !isVariableName(name))
      if (wrong !== -1) {
        return yield* usageError(
          `The ${ordinal(wrong + 1)} name isn't a variable's name: ${nameRule}.`
        )
      }
      const { api } = yield* Hearth
      const changed = yield* api.apps
        .changeEnvironment({
          params: { id },
          payload: { set: [], unset: names },
        })
        .pipe(Effect.catchTag("CliConflict", unlessKilnFileSets(id, names)))
      return answer(changed, ({ notSet, removed }) =>
        lines([
          ...(removed.length > 0 ? [`Removed ${joined(removed)}.`] : []),
          ...(notSet.length === 1
            ? [`${notSet[0]} wasn't set.`]
            : notSet.length > 1
              ? [`${joined(notSet)} weren't set.`]
              : []),
          removed.length > 0 ? deployHint(id) : "Nothing changed.",
        ])
      )
    })
  )
).pipe(
  Command.withShortDescription("Remove variables from an App's environment"),
  Command.withDescription(
    "Remove variables from an App's environment, by name. Every other line of it stays as it is; a name it doesn't set changes nothing. It takes effect when the App next deploys."
  )
)

/** `kiln app env list|set|unset <id>`. */
export const env = Command.make("env").pipe(
  Command.withDescription(
    "An App's environment, by variable: names are listed, values are set and never shown"
  ),
  Command.withSubcommands([envList, envSet, envUnset])
)

// Its Brick's questions.

const isBrickKey = Schema.is(CliVariableName)
const keyRule =
  "an input's key, as `kiln app brick <id>` lists it, such as metric_days"

const lockReasons: Record<NonNullable<CliAppBrickSetting["lock"]>, string> = {
  group: "set at install for the whole group",
  init: "set at install",
  "kiln-file": "set by its Kiln file",
  port: "set at install",
  revision: "update the App's Brick in Hearth first",
  storage: "set at install, its data is there",
}

const settingRow = (setting: CliAppBrickSetting) => [
  setting.key,
  setting.label,
  setting.sensitive ? "(hidden)" : String(setting.value ?? "-"),
  setting.lock === null ? "yes" : `no: ${lockReasons[setting.lock]}`,
  setting.options?.join(", ") ?? setting.type,
]

/** `kiln app brick <id> [--variable key=value]`: shown, or changed. */
export const appBrick = Command.make(
  "brick",
  {
    id: instanceId,
    variable: variableFlag,
    file: Flag.String("file").pipe(
      Flag.withDescription(
        "Read key=value lines from a file, or - for standard input, to keep secrets out of shell history"
      ),
      Flag.optional
    ),
    unset: Flag.String("unset").pipe(
      Flag.withDescription(
        "Take this answer away, back to the Brick's default; repeat it for several"
      ),
      Flag.filter(isBrickKey, () => keyRule),
      Flag.atLeast(0)
    ),
  },
  asking((input) =>
    Effect.gen(function* () {
      const read = Option.isSome(input.file)
        ? yield* fileVariables(input.file.value)
        : []
      // Named by where it is, not quoted: it may be a secret misplaced.
      const wrong = read.findIndex(({ name }) => !isBrickKey(name))
      if (wrong !== -1) {
        return yield* usageError(
          `The ${ordinal(wrong + 1)} answer in the file isn't named by ${keyRule}.`
        )
      }
      // The command line's over the file's.
      const set = new Map([
        ...read.map(({ name, value }) => [name, value] as const),
        ...Object.entries(input.variable),
      ])
      const both = input.unset.find((key) => set.has(key))
      if (both !== undefined) {
        return yield* usageError(`Set ${both} or unset it, not both.`)
      }
      const { api } = yield* Hearth
      if (set.size === 0 && input.unset.length === 0) {
        if (Option.isSome(input.file)) {
          return yield* usageError("The file has no answers in it.")
        }
        const shown = yield* api.apps.brick({ params: { id: input.id } })
        return answer(shown, ({ brick, settings }) =>
          brick === null
            ? line("It follows no Brick.")
            : lines([`Brick: ${brick.name}`]) +
              tableOr(
                "It has no answers that can be changed.",
                ["KEY", "LABEL", "ANSWER", "CHANGEABLE", "TAKES"],
                settings.map(settingRow)
              )
        )
      }
      const changed = yield* api.apps.configureBrick({
        params: { id: input.id },
        payload: {
          set: [...set].map(([key, value]) => ({ key, value })),
          unset: input.unset,
        },
      })
      const asked = changed.settings.filter(
        ({ key }) => set.has(key) || input.unset.includes(key)
      )
      return answer(
        changed,
        () =>
          changed.changed
            ? lines([
                `Saved ${joined(asked.map(({ key }) => key))}.`,
                deployHint(input.id),
              ])
            : line("Nothing changed."),
        undefined,
        // Said before the deployment that does it.
        () =>
          changed.changed
            ? lines(
                asked.flatMap(({ key, warning }) =>
                  warning === undefined ? [] : [`Warning: ${key}: ${warning}`]
                )
              )
            : ""
      )
    })
  )
).pipe(
  Command.withShortDescription(
    "Show or change the answers an App was installed with"
  ),
  Command.withDescription(
    "Show the questions the App's Brick asked when it was installed and their answers, or answer them again, such as how long Prometheus keeps its metrics. The App keeps following its Brick, and updates keep the answers. A secret can be replaced where its Brick allows it, and is never shown. An answer that only counts at install is refused. Only someone who can configure the App sees them. It takes effect when the App next deploys."
  ),
  Command.withExamples([
    {
      command: "kiln app brick <id>",
      description: "Show its answers and which can change",
    },
    {
      command:
        "kiln app brick <id> --variable metric_days=180 --variable metric_size=48",
      description: "Change two of them",
    },
    {
      command: "kiln app brick <id> --file - < answers.env",
      description: "Replace a secret, read from standard input",
    },
  ])
)

// Configuration.

const tooLarge = (what: string, most: number) =>
  `${what} sent from here is at most ${most.toLocaleString("en-US")} characters. Deploy a larger one from a repository: kiln app source.`

const sourceTypes: Record<CliAppConfig["sourceType"], string> = {
  compose: "a Compose file",
  dockerfile: "a Dockerfile",
  github: "a repository",
  image: "an image",
}

const characters = (length: number | null) =>
  length === null
    ? "none saved"
    : `${length.toLocaleString("en-US")} characters`

// What it follows, and what of it the file sets.
function kilnFileLine(kilnFile: NonNullable<CliAppConfig["kilnFile"]>): string {
  const sets = [
    ...(kilnFile.command ? ["start command"] : []),
    ...(kilnFile.healthCheck ? ["health check"] : []),
    ...kilnFile.ports.map((port) => `port ${port}`),
  ]
  return `Kiln file: follows ${kilnFile.path}${
    sets.length > 0 ? `, which sets its ${sets.join(", ")}` : ""
  }`
}

const configLines = (config: CliAppConfig) => [
  ...deployedLines(config.deployed),
  `Configured to deploy: ${sourceTypes[config.sourceType]}`,
  ...(config.source ? sourceLines(config.source) : []),
  `Saved image: ${config.image || "-"}`,
  `Start command: ${config.command || "the image's own"}`,
  `Health check: ${config.healthCheck ?? "the image's own, if any"}`,
  `Ports: ${
    config.ports.length === 0
      ? "none"
      : config.ports
          .map(
            ({ containerPort, hostPort, protocol }) =>
              `${hostPort}:${containerPort}${protocol === "udp" ? "/udp" : ""}`
          )
          .join(", ")
  }`,
  `Compose file: ${characters(config.composeLength)}`,
  `Dockerfile: ${characters(config.dockerfileLength)}`,
  ...(config.brick ? [`Brick: ${config.brick.name}`] : []),
  ...(config.kilnFile ? [kilnFileLine(config.kilnFile)] : []),
  // Not said to someone who can't configure it.
  ...(config.registryLogins === null
    ? []
    : [
        `Registry logins: ${
          config.registryLogins
            .map(({ name, registry }) => `${name} (${registry})`)
            .join(", ") || "none"
        }`,
      ]),
  ...(config.containerSettingsApply ? [] : [composeNote]),
]

// What a Compose file runs says its own; these wait for a single container.
const composeNote =
  "It runs a Compose file, whose services say their own start command, health check and ports: these are kept for when it runs a single container."

const fileFlag = (name: string, noun: string) =>
  Flag.String(name).pipe(
    Flag.withDescription(
      `Run this local ${noun}, or - for standard input, replacing the one saved`
    ),
    Flag.optional
  )

const switchFlag = (name: string, description: string) =>
  Flag.Boolean(name).pipe(
    Flag.withDescription(description),
    Flag.withoutNegation,
    Flag.withDefault(false)
  )

/** `kiln app config <id> [changes]`: shown, or changed and shown. */
export const config = Command.make(
  "config",
  {
    id: instanceId,
    image: Flag.String("image").pipe(
      Flag.withDescription(
        "Run this image, such as nginx:alpine or ghcr.io/owner/app:1.2"
      ),
      Flag.map((value) => value.trim()),
      Flag.optional
    ),
    compose: fileFlag("compose", "Compose file"),
    dockerfile: fileFlag("dockerfile", "Dockerfile"),
    command: Flag.String("command").pipe(
      Flag.withDescription(
        "Start its container with this command, in place of the image's own"
      ),
      Flag.optional
    ),
    noCommand: switchFlag(
      "no-command",
      "Start it with the image's own command"
    ),
    healthCheck: Flag.String("health-check").pipe(
      Flag.withDescription(
        "Check its container with this command, run in it, which succeeds while it is healthy, or with an HTTP request, as `GET :3000/health`"
      ),
      Flag.optional
    ),
    noHealthCheck: switchFlag(
      "no-health-check",
      "Check it with the image's own health check, if it has one"
    ),
    registryLogin: registryLoginFlag,
    noRegistryLogins: switchFlag(
      "no-registry-logins",
      "Pull its images without any saved login"
    ),
    // An App's ports are changed one at a time, with `kiln ports`; these
    // are kept out of its help only to say so to a hand used to them.
    publish: Flag.String("publish").pipe(Flag.withHidden, Flag.atLeast(0)),
    noPublish: Flag.Boolean("no-publish").pipe(
      Flag.withHidden,
      Flag.withoutNegation,
      Flag.withDefault(false)
    ),
  },
  asking((input) =>
    Effect.gen(function* () {
      if (input.publish.length > 0 || input.noPublish) {
        return yield* usageError(
          `An App's ports are added, changed and removed one at a time: kiln ports list ${input.id}, then kiln ports add|update|remove ${input.id}.`
        )
      }
      const runs = [
        ...(Option.isSome(input.image) ? ["--image"] : []),
        ...(Option.isSome(input.compose) ? ["--compose"] : []),
        ...(Option.isSome(input.dockerfile) ? ["--dockerfile"] : []),
      ]
      if (runs.length > 1) {
        return yield* usageError(
          `Pass one of ${runs.join(", ")}: an App runs one of them.`
        )
      }
      for (const [given, clears, flag, other] of [
        [
          Option.isSome(input.command),
          input.noCommand,
          "--command",
          "--no-command",
        ],
        [
          Option.isSome(input.healthCheck),
          input.noHealthCheck,
          "--health-check",
          "--no-health-check",
        ],
        [
          input.registryLogin.length > 0,
          input.noRegistryLogins,
          "--registry-login",
          "--no-registry-logins",
        ],
      ] as const) {
        if (given && clears) {
          return yield* usageError(`Pass ${flag} or ${other}, not both.`)
        }
      }
      if (Option.isSome(input.image) && input.image.value === "") {
        return yield* usageError(
          "--image needs an image, such as nginx:alpine."
        )
      }
      if (
        Option.isSome(input.healthCheck) &&
        input.healthCheck.value.trim() === ""
      ) {
        return yield* usageError(
          "--health-check needs a command; pass --no-health-check for the image's own."
        )
      }
      const file = Option.isSome(input.compose)
        ? input.compose.value
        : Option.isSome(input.dockerfile)
          ? input.dockerfile.value
          : null
      // Each as long as the App's configuration holds one. UTF-8 spends at
      // most three bytes on each UTF-16 unit a string's length counts, so a
      // file of more bytes than that can't fit and isn't read further.
      const most = Option.isSome(input.compose)
        ? MAXIMUM_APP_FILE_LENGTH
        : MAXIMUM_APP_DOCKERFILE_LENGTH
      const fileTooLarge = tooLarge(
        Option.isSome(input.compose) ? "A Compose file" : "A Dockerfile",
        most
      )
      const content =
        file === null
          ? null
          : yield* readText(file, most * 3, fileTooLarge).pipe(
              Effect.filterOrFail(
                (text) => text.length <= most,
                () => usageError(fileTooLarge)
              ),
              Effect.filterOrFail(
                (text) => text.trim() !== "",
                () =>
                  usageError(
                    `${file === "-" ? "Standard input" : file} is empty.`
                  )
              )
            )
      const payload = {
        ...(Option.isSome(input.image)
          ? { runs: { image: input.image.value } }
          : content !== null && Option.isSome(input.compose)
            ? { runs: { compose: content } }
            : content !== null
              ? { runs: { dockerfile: content } }
              : {}),
        ...(Option.isSome(input.command)
          ? { command: input.command.value.trim() }
          : input.noCommand
            ? { command: "" }
            : {}),
        ...(Option.isSome(input.healthCheck)
          ? { healthCheck: input.healthCheck.value.trim() }
          : input.noHealthCheck
            ? { healthCheck: null }
            : {}),
        ...(input.registryLogin.length > 0 || input.noRegistryLogins
          ? { registryLogins: input.registryLogin }
          : {}),
      }
      const { api } = yield* Hearth
      if (Object.keys(payload).length === 0) {
        const saved = yield* api.apps.config({ params: { id: input.id } })
        return answer(saved, (shown) => lines(configLines(shown)))
      }
      const changed = yield* api.apps
        .configure({ params: { id: input.id }, payload })
        .pipe(Effect.provideService(RequestTimeout, longRequest))
      // Nothing to deploy for when all it changed is what a Compose App
      // doesn't use, which the note under its configuration says.
      const unused =
        !changed.containerSettingsApply &&
        !("runs" in payload) &&
        !("registryLogins" in payload)
      return answer(changed, (shown) =>
        lines([
          "Saved.",
          ...configLines(shown),
          ...(unused ? [] : [deployHint(input.id)]),
        ])
      )
    })
  )
).pipe(
  Command.withShortDescription("Show or change what an App runs and how"),
  Command.withDescription(
    "Show the deployed commit and images alongside the App's saved configuration, or change its configuration. This includes its source, saved image, start command, health check, published ports, registry logins and the lengths of its saved Compose file and Dockerfile. It omits environment variables (`kiln app env`) and mounted files. Change ports with `kiln ports`. --image, --compose and --dockerfile each make it run that, keeping the others saved. --registry-login replaces the logins it pulls private images with. A setting its Brick or its Kiln file sets is refused, saying where to change it. Changes take effect when it next deploys."
  ),
  Command.withExamples([
    {
      command: "kiln app config <id>",
      description: "Show its configuration",
    },
    {
      command: "kiln app config <id> --image nginx:1.27-alpine",
      description: "Run another image",
    },
    {
      command: "kiln app config <id> --compose ./compose.yaml",
      description: "Run a local Compose file",
    },
    {
      command: "kiln app config <id> --no-command --no-health-check",
      description: "Go back to the image's own command and health check",
    },
  ])
)

// Source.

const isRepository = Schema.is(CliGitHubRepository)
const isSourceId = Schema.is(CliSourceId)

/** `kiln app source <id> --repo <owner/name> [...]`. */
export const source = Command.make(
  "source",
  {
    id: instanceId,
    repo: Flag.String("repo").pipe(
      Flag.withDescription(
        "The GitHub repository to deploy from, owner/name, that a source includes (`kiln sources repos`)"
      ),
      Flag.filter(
        isRepository,
        () => "a repository as owner/name, such as kiln-site/kiln"
      )
    ),
    source: Flag.String("source").pipe(
      Flag.withDescription(
        "The GitHub source to read it through; the one it reads through now, or your one usable source, when left out"
      ),
      Flag.filter(
        isSourceId,
        () => "a source's ID. Run `kiln sources list` to find it"
      ),
      Flag.optional
    ),
    branch: Flag.String("branch").pipe(
      Flag.withDescription(
        "The branch to deploy; the one it deploys now for the same repository, or its default branch, when left out"
      ),
      Flag.map((value) => value.trim()),
      // As Hearth checks it before anything is saved.
      Flag.filter(
        (value) => githubBranchNameSchema.safeParse(value).success,
        () => "a branch's name, such as main"
      ),
      Flag.optional
    ),
    build: Flag.Literals("build", ["dockerfile", "compose"]).pipe(
      Flag.withDescription(
        "What it builds from the repository; what it builds now, or a Dockerfile, when left out"
      ),
      Flag.optional
    ),
    path: Flag.String("path").pipe(
      Flag.withDescription(
        "Where that file is in it; where it is now, or Dockerfile or compose.yaml at the top, when left out"
      ),
      Flag.map((value) => value.trim()),
      Flag.filter(
        (value) => appRepositoryPathSchema.safeParse(value).success,
        () =>
          "a path inside the repository, such as Dockerfile or deploy/compose.yaml"
      ),
      Flag.optional
    ),
    noAutoDeploy: switchFlag(
      "no-auto-deploy",
      "Don't deploy each push to the branch (`kiln app auto-deploy` turns it back on)"
    ),
    deploy: switchFlag("deploy", "Deploy the branch's head once it is saved"),
  },
  asking((input) =>
    Effect.gen(function* () {
      const { api } = yield* Hearth
      const saved = yield* api.apps
        .saveSource({
          params: { id: input.id },
          payload: {
            repository: input.repo,
            deploy: input.deploy,
            ...Option.match(input.source, {
              onNone: () => ({}),
              onSome: (id) => ({ source: id }),
            }),
            ...Option.match(input.branch, {
              onNone: () => ({}),
              onSome: (branch) => ({ branch }),
            }),
            ...Option.match(input.build, {
              onNone: () => ({}),
              onSome: (build) => ({ build }),
            }),
            ...Option.match(input.path, {
              onNone: () => ({}),
              onSome: (path) => ({ path }),
            }),
            ...(input.noAutoDeploy ? { autoDeploy: false } : {}),
          },
        })
        .pipe(Effect.provideService(RequestTimeout, longRequest))
      return answer(saved, (source) =>
        lines([
          `It deploys from ${source.repository}, branch ${source.branch}, building the ${source.build === "compose" ? "Compose file" : "Dockerfile"} at ${source.path}.`,
          `Deploy on push: ${source.autoDeploy ? "on" : "off"}`,
          source.deployQueued
            ? "Its deployment is queued."
            : deployHint(input.id),
        ])
      )
    })
  )
).pipe(
  Command.withShortDescription("Make a GitHub repository an App's source"),
  Command.withDescription(
    "Make a GitHub repository what an App deploys from, in place of an image or a file of its own, which stay saved. It is read through one of your GitHub sources (`kiln sources list`). What you leave out stays as the App's source has it now. An App that follows a Brick deploys what the Brick says, and one that follows a Kiln file builds what the file says; each is refused. With --deploy, its branch is deployed once saved; otherwise on its next deployment or push."
  ),
  Command.withExamples([
    {
      command: "kiln app source <id> --repo owner/site --branch main --deploy",
      description: "Deploy a repository's Dockerfile from main, now",
    },
    {
      command:
        "kiln app source <id> --repo owner/stack --build compose --path deploy/compose.yaml",
      description: "A Compose file elsewhere in a repository",
    },
  ])
)

// Kiln file.

const follow = Command.make(
  "follow",
  { id: instanceId },
  asking(({ id }) =>
    Effect.gen(function* () {
      const { api } = yield* Hearth
      const followed = yield* api.apps
        .followKilnFile({ params: { id } })
        .pipe(Effect.provideService(RequestTimeout, longRequest))
      return answer(
        followed,
        (state) =>
          lines([
            `Following ${state.path ?? "its Kiln file"}.`,
            ...(state.deployError === null
              ? ["The deployment that reads it is queued."]
              : []),
          ]),
        undefined,
        (state) =>
          state.deployError === null
            ? ""
            : line(`Warning: It wasn't deployed: ${state.deployError}`)
      )
    })
  )
).pipe(
  Command.withShortDescription("Have an App follow its repository's Kiln file"),
  Command.withDescription(
    "Have an App that deploys from a repository follow the Kiln file there (kiln.yaml): every deployment reads it again, and what it sets is changed in the repository, not here. Only the App's owner, or an administrator, can, since the file acts as them. A deployment that reads it is asked for at once."
  )
)

const unfollow = Command.make(
  "unfollow",
  { id: instanceId },
  asking(({ id }) =>
    Effect.gen(function* () {
      const { api } = yield* Hearth
      const state = yield* api.apps.unfollowKilnFile({ params: { id } })
      return answer(state, ({ changed }) =>
        line(
          changed
            ? "It no longer follows its Kiln file. It stays as it is, and every setting is yours to change."
            : "It wasn't following a Kiln file. Nothing changed."
        )
      )
    })
  )
).pipe(
  Command.withShortDescription("Stop an App following its Kiln file"),
  Command.withDescription(
    "Stop an App following its Kiln file. It stays as it is, and every setting the file set becomes its own to change."
  )
)

/** `kiln app kiln-file follow|unfollow <id>`. */
export const kilnFile = Command.make("kiln-file").pipe(
  Command.withDescription("Whether an App follows its repository's Kiln file"),
  Command.withSubcommands([follow, unfollow])
)
