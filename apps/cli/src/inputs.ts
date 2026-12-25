import { createReadStream } from "node:fs"
import { stat } from "node:fs/promises"
import { basename } from "node:path"

import {
  CPU_LIMIT_MILLIS_PER_CORE,
  APP_ENVIRONMENT_NAME_PATTERN,
  appEnvironmentReserved,
  appEnvironmentUnreadLine,
  appEnvironmentVariables,
  sourceReference,
  isContext,
  CliSourceId,
  CliFilePath,
  CliKilnDatabaseKey,
  CliRegistryLoginId,
  CliVariableName,
  isInstanceId,
  MINIMUM_CPU_LIMIT_MILLIS,
  MINIMUM_INSTANCE_DISK_LIMIT_BYTES,
  MINIMUM_MEMORY_LIMIT_BYTES,
} from "@workspace/contracts"
import * as NodeStream from "@effect/platform-node/NodeStream"
import { Effect, Option, Result, Schema, Stdio, Stream } from "effect"
import { Flag } from "effect/cli"

import {
  type CliCommandError,
  commandError,
  exitCodes,
  usageError,
} from "./errors.js"
import { ordinal } from "./output.js"

// What the changing commands take beyond IDs and paths: limits, Brick
// variables, where a backup goes, and text from standard input. Each is
// refused before any request when it can't be valid, as a usage error.

const NO_LIMIT = "none"

// A parser's refusal: what it expected, which the usage error shows.
class Refused extends Error {}

const refusedMessage = (error: unknown) =>
  error instanceof Refused ? error.message : "is invalid"

const diskExpectation =
  "a size with a unit of at least 0.1GiB, such as 25GiB, or none"
const memoryExpectation =
  "a size with a unit of at least 64MiB, such as 4GiB, or none"

/** Bytes, or null for `none`. */
function parseDiskBytes(value: string): number | null {
  if (value.trim().toLowerCase() === NO_LIMIT) return null
  const bytes = parseSize(value)
  if (bytes === null || bytes < MINIMUM_INSTANCE_DISK_LIMIT_BYTES) {
    throw new Refused(diskExpectation)
  }
  return bytes
}

/** Bytes, or null for `none`. */
function parseMemoryBytes(value: string): number | null {
  if (value.trim().toLowerCase() === NO_LIMIT) return null
  // Docker's shorthand, as in 4096M or 4G, means binary units.
  const bytes = parseSize(
    value.trim().replace(/^(\d+(?:\.\d+)?)\s*([MG])$/iu, "$1$2iB")
  )
  if (bytes === null || bytes < MINIMUM_MEMORY_LIMIT_BYTES) {
    throw new Refused(memoryExpectation)
  }
  return bytes
}

/** Thousandths of a core, so 1.5 cores is 1500, or null for `none`. */
function parseCpuMillis(value: string): number | null {
  if (value.trim().toLowerCase() === NO_LIMIT) return null
  const millis = Math.round(Number(value.trim()) * CPU_LIMIT_MILLIS_PER_CORE)
  if (
    !/^\d+(?:\.\d+)?$/u.test(value.trim()) ||
    millis < MINIMUM_CPU_LIMIT_MILLIS
  ) {
    throw new Refused("a number of cores of at least 0.1, such as 1.5, or none")
  }
  return millis
}

const units: Record<string, number> = {
  B: 1,
  KB: 1_000,
  MB: 1_000 ** 2,
  GB: 1_000 ** 3,
  TB: 1_000 ** 4,
  KIB: 1_024,
  MIB: 1_024 ** 2,
  GIB: 1_024 ** 3,
  TIB: 1_024 ** 4,
}

function parseSize(value: string): number | null {
  const match = /^(\d+(?:\.\d+)?)\s*(B|KIB|MIB|GIB|TIB|KB|MB|GB|TB)$/iu.exec(
    value.trim()
  )
  if (!match) return null
  const bytes = Math.round(
    Number(match[1]) * (units[match[2]!.toUpperCase()] ?? 0)
  )
  return Number.isSafeInteger(bytes) && bytes > 0 ? bytes : null
}

const limitFlag = (
  name: string,
  description: string,
  parse: (value: string) => number | null
) =>
  Flag.String(name).pipe(
    Flag.withDescription(description),
    Flag.mapTryCatch(parse, refusedMessage),
    Flag.optional
  )

/**
 * `--memory`, `--cpu` and `--disk`: each left out stays as it is, and
 * `none` is no limit.
 */
export const limitFlags = {
  memory: limitFlag(
    "memory",
    "Memory limit, such as 4GiB (at least 64MiB), or none",
    parseMemoryBytes
  ),
  cpu: limitFlag(
    "cpu",
    "CPU limit in cores, such as 1.5 (at least 0.1), or none",
    parseCpuMillis
  ),
  disk: limitFlag(
    "disk",
    "Disk limit, such as 25GiB (at least 0.1GiB), or none",
    parseDiskBytes
  ),
}

type LimitInput = {
  readonly [K in keyof typeof limitFlags]: Option.Option<number | null>
}

/** The limits a command changes, as the CLI API's patch; empty for none. */
export function limitsPatch(input: LimitInput) {
  return {
    ...Option.match(input.memory, {
      onNone: () => ({}),
      onSome: (memoryBytes) => ({ memoryBytes }),
    }),
    ...Option.match(input.cpu, {
      onNone: () => ({}),
      onSome: (cpuMillis) => ({ cpuMillis }),
    }),
    ...Option.match(input.disk, {
      onNone: () => ({}),
      onSome: (diskBytes) => ({ diskBytes }),
    }),
  }
}

// A name as the CLI API takes it, which is a Brick input's key.
const isBrickKey = Schema.is(CliVariableName)

/**
 * `name=value` pairs. The value is everything after the first `=`, so it may
 * hold `=` itself, and is sent as the text it is: Hearth reads it as its
 * Brick's input holds it, a number or a boolean where that is what it asks.
 */
const parseVariableAssignments = assignmentsOf(
  (name) => isBrickKey(name),
  "name=value, with the name a Brick gives the variable (lowercase letters, digits and underscores, up to 48), such as max_players=20"
)

const isKilnDatabaseKey = Schema.is(CliKilnDatabaseKey)

// `key=database-id` pairs: a database a Kiln file names, and the one on
// the Relay used for it.
const parseKilnDatabases = assignmentsOf(
  (key, id) => isKilnDatabaseKey(key) && isInstanceId(id),
  "key=database-id, with the key the Kiln file gives the database and its full 12-character ID, such as main=a1b2c3d4e5f6"
)

/**
 * Reads `name=value` pairs, each one `valid` takes, refusing any other
 * with `refusal`.
 */
function assignmentsOf(
  valid: (name: string, value: string) => boolean,
  refusal: string
) {
  return (assignments: ReadonlyArray<string>): Record<string, string> => {
    const read: Record<string, string> = {}
    for (const assignment of assignments) {
      const separator = assignment.indexOf("=")
      const name = assignment.slice(0, separator).trim()
      const value = assignment.slice(separator + 1)
      if (separator <= 0 || !valid(name, value)) throw new Refused(refusal)
      read[name] = value
    }
    return read
  }
}

/** `--kiln-database key=id`, repeatable: a Kiln file's databases. */
export const kilnDatabaseFlag = Flag.String("kiln-database").pipe(
  Flag.withDescription(
    "With --kiln-file, use a database already on its Relay for one the file names, key=database-id; the file's other databases are made"
  ),
  Flag.atLeast(0),
  Flag.mapTryCatch(parseKilnDatabases, refusedMessage)
)

/** `--variable name=value`, repeatable: a Brick's inputs. */
export const variableFlag = Flag.String("variable").pipe(
  Flag.withDescription("Set a Brick variable, name=value"),
  Flag.atLeast(0),
  Flag.mapTryCatch(parseVariableAssignments, refusedMessage)
)

/** `--variable-file <path|->`: a Brick's inputs, a secret among them. */
export const variableFileFlag = Flag.String("variable-file").pipe(
  Flag.withDescription(
    "Read Brick variables as name=value lines from a file, or - for standard input, to keep secrets out of shell history. --variable wins over it"
  ),
  Flag.optional
)

/**
 * A game server's startup as flags: `--variable`, and the two that name a
 * variable of their own, which win over a `--variable` of it.
 */
export const variableFlags = {
  variable: variableFlag,
  variableFile: variableFileFlag,
  gameVersion: Flag.String("game-version").pipe(
    Flag.withDescription("Set the Brick's version variable"),
    Flag.optional
  ),
  javaVersion: Flag.String("java-version").pipe(
    Flag.withDescription("Set the Brick's java_version variable"),
    Flag.optional
  ),
}

/**
 * What a command sets of its Brick's variables: a file's lines, then the
 * command line's over them.
 */
export const variablesOf = Effect.fn("cli.variables.read")(function* (input: {
  readonly variable: Record<string, string>
  readonly variableFile: Option.Option<string>
  readonly gameVersion?: Option.Option<string>
  readonly javaVersion?: Option.Option<string>
}) {
  const read = Option.isSome(input.variableFile)
    ? yield* readAssignments(input.variableFile.value)
    : []
  if (Option.isSome(input.variableFile) && read.length === 0) {
    return yield* usageError("The --variable-file has no variables in it.")
  }
  // Named by where it is, not quoted: it may be a secret misplaced.
  const wrong = read.findIndex(({ name }) => !isBrickKey(name))
  if (wrong !== -1) {
    return yield* usageError(
      `The ${ordinal(wrong + 1)} variable in the --variable-file isn't named by an input's key, as \`kiln bricks list\` shows it, such as max_players.`
    )
  }
  const version = Option.getOrUndefined(input.gameVersion ?? Option.none())
  const java = Option.getOrUndefined(input.javaVersion ?? Option.none())
  const variables: Record<string, string> = {
    ...Object.fromEntries(read.map(({ name, value }) => [name, value])),
    ...input.variable,
    ...(java === undefined ? {} : { java_version: java }),
    ...(version === undefined ? {} : { version }),
  }
  return variables
})

/** `--storage local|<destination-id>`: null for the Relay's own disk. */
export const storageFlag = Flag.String("storage").pipe(
  Flag.withDescription(
    "Where the backup goes: local for the Relay, or a destination's ID"
  ),
  Flag.filterMap(
    (value: string): Option.Option<string | null> =>
      value === "local"
        ? Option.some(null)
        : isInstanceId(value)
          ? Option.some(value)
          : Option.none(),
    () => "local, or a destination's 12-character ID"
  ),
  Flag.optional
)

const isFilePath = Schema.is(CliFilePath)

/**
 * Where a file goes in an instance's files when the command names none:
 * the local file's name, or the URL's decoded last segment.
 */
export function defaultRemotePath(source: string, url: URL | null) {
  const name = url
    ? Result.try(() => basename(decodeURIComponent(url.pathname))).pipe(
        Result.getOrElse(() => "")
      )
    : basename(source)
  return name !== "" && name !== "/" && name !== "." && isFilePath(name)
    ? Effect.succeed(name)
    : Effect.fail(
        usageError(
          url
            ? "The URL has no file name to save it as. Name the destination after it."
            : `${source} has no file name to save it as. Name the destination after it.`
        )
      )
}

// Text read from `input`, refused once it passes `maximumBytes` without
// reading the rest.
const boundedText = (
  input: Stream.Stream<Uint8Array, CliCommandError>,
  maximumBytes: number,
  tooLarge: string
) =>
  Effect.gen(function* () {
    const chunks: Array<Uint8Array> = []
    let size = 0
    yield* Stream.runForEach(input, (chunk) => {
      size += chunk.byteLength
      if (size > maximumBytes) {
        return Effect.fail(
          commandError({
            code: "input_too_large",
            exitCode: exitCodes.usage,
            message: tooLarge,
          })
        )
      }
      chunks.push(chunk)
      return Effect.void
    })
    // Refused rather than sent with what doesn't decode replaced.
    return yield* Effect.try({
      try: () => utf8.decode(Buffer.concat(chunks)),
      catch: () =>
        commandError({
          code: "invalid_input",
          exitCode: exitCodes.usage,
          message: "This isn't UTF-8 text, which is all this takes.",
        }),
    })
  })

// Its byte order mark, if any, is kept: the text is sent as it is.
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })

/**
 * Standard input as text, refused once it passes `maximumBytes` without
 * reading the rest.
 */
export const readStdin = Effect.fn("cli.stdin.read")(function* (
  maximumBytes: number,
  tooLarge: string
) {
  const stdio = yield* Stdio.Stdio
  return yield* boundedText(
    stdio.stdin.pipe(
      Stream.mapError((cause) =>
        commandError({
          cause,
          code: "stdin_failed",
          exitCode: exitCodes.usage,
          message: "Could not read standard input.",
        })
      )
    ),
    maximumBytes,
    tooLarge
  )
})

const localFailure = (cause: unknown, path: string) =>
  commandError({
    cause,
    code: "local_file_unavailable",
    exitCode: exitCodes.usage,
    message: `Could not read ${path}.`,
  })

/**
 * The text of a local file, or of standard input for `-`, refused once it
 * passes `maximumBytes`. A file that large is refused before it is read,
 * and one that grows past it while it is read is refused there.
 */
export const readText = Effect.fn("cli.text.read")(function* (
  source: string,
  maximumBytes: number,
  tooLarge: string
) {
  if (source === "-") return yield* readStdin(maximumBytes, tooLarge)
  const details = yield* Effect.tryPromise({
    try: () => stat(source),
    catch: (cause) => localFailure(cause, source),
  })
  if (!details.isFile()) {
    return yield* usageError(`${source} is not a regular file.`)
  }
  if (details.size > maximumBytes) return yield* usageError(tooLarge)
  return yield* boundedText(
    NodeStream.fromReadable<Uint8Array, CliCommandError>({
      evaluate: () => createReadStream(source),
      onError: (cause) => localFailure(cause, source),
    }),
    maximumBytes,
    tooLarge
  )
})

// The most an App's environment holds, in characters, and so in bytes at
// most three times that. A Brick's variables fit in less.
const MAXIMUM_ASSIGNMENTS_LENGTH = 65_536
const assignmentsTooLarge = `Variables read from a file are at most ${MAXIMUM_ASSIGNMENTS_LENGTH.toLocaleString("en-US")} characters.`

/**
 * What a file, or standard input for `-`, sets, read as an env file and as
 * an App's environment is: quotes around a value are taken off, comments
 * and blank lines set nothing, and a later line wins.
 */
export const readAssignments = Effect.fn("cli.assignments.read")(function* (
  source: string
) {
  const text = yield* readText(
    source,
    MAXIMUM_ASSIGNMENTS_LENGTH * 3,
    assignmentsTooLarge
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

export const isRegistryLoginId = Schema.is(CliRegistryLoginId)

/** `--registry-login <id>`, repeatable: saved logins an App pulls with. */
export const registryLoginFlag = Flag.String("registry-login").pipe(
  Flag.withDescription(
    "Pull its private images with this saved login, by its ID from `kiln registries list`; repeat it for several registries"
  ),
  Flag.filter(
    isRegistryLoginId,
    () => "a login's ID. Run `kiln registries list` to find it"
  ),
  Flag.atLeast(0)
)

// Include the field as well as its destination so a recipe changing
// between review and creation can't substitute a password.
export const bindFlag = Flag.String("bind").pipe(
  Flag.withDescription(
    "Approve an instance field for an App, e.g. DB_HOST=mysql.host@a1b2c3d4e5f6"
  ),
  Flag.atLeast(0),
  Flag.mapTryCatch((values) => {
    const seen = new Set<string>()
    return values.map((text) => {
      const [name, value, extra] = text.split("=")
      const [field, id, more] = value?.split("@") ?? []
      const ref = sourceReference("{{ " + field + " }}")
      if (
        !name ||
        !APP_ENVIRONMENT_NAME_PATTERN.test(name) ||
        appEnvironmentReserved(name) ||
        seen.has(name) ||
        extra !== undefined ||
        more !== undefined ||
        !ref ||
        isContext(ref.key) ||
        !id ||
        !isInstanceId(id)
      )
        throw new Refused(
          "Use NAME=alias.field@instance-id once per environment variable."
        )
      seen.add(name)
      return { name, alias: ref.key, field: ref.field, sourceId: id }
    })
  }, refusedMessage)
)
export const sharedVariableFlag = Flag.String("shared-variable").pipe(
  Flag.withDescription(
    "Approve an App input by shared variable ID, NAME=variable-id"
  ),
  Flag.atLeast(0),
  Flag.mapTryCatch(
    assignmentsOf(
      (name, id) =>
        APP_ENVIRONMENT_NAME_PATTERN.test(name) &&
        !appEnvironmentReserved(name) &&
        Schema.is(CliSourceId)(id),
      "Use NAME=variable-id."
    ),
    refusedMessage
  ),
  Flag.map((entries) =>
    Object.entries(entries).map(([name, sourceId]) => ({ name, sourceId }))
  )
)
