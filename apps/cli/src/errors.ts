import { cliErrors, type CliError } from "@workspace/contracts"
import { Duration, Predicate, Schema, SchemaIssue } from "effect"
import { CliError as ParseError } from "effect/cli"
import { HttpClientError } from "effect/http"

// Read only when an error is told, so the cycle through `kinds.ts`, which
// makes errors of its own, never reads either before it is defined.
import { instanceKinds, listKinds } from "./kinds.js"

/**
 * How the CLI exits, a format scripts depend on: keep each code's meaning.
 */
export const exitCodes = {
  ok: 0,
  failure: 1,
  usage: 2,
  unauthenticated: 3,
  forbidden: 4,
  network: 5,
  // A wait gave up.
  timeout: 6,
  interrupted: 130,
} as const

/**
 * Every way a command fails, whatever failed: Hearth's refusal, the network,
 * an answer the CLI can't read, or the command line itself. `code` is stable
 * for scripts; `message`, `detail` and `hint` (what to do about it) are for
 * people.
 */
export class CliCommandError extends Schema.TaggedError<CliCommandError>()(
  "CliCommandError",
  {
    code: Schema.String,
    message: Schema.String,
    retryable: Schema.Boolean,
    exitCode: Schema.Number,
    requestId: Schema.optional(Schema.String),
    detail: Schema.optional(Schema.String),
    hint: Schema.optional(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  }
) {}

export function commandError(input: {
  cause?: unknown
  code: string
  detail?: string
  exitCode?: number
  hint?: string
  message: string
  requestId?: string
  retryable?: boolean
}): CliCommandError {
  return CliCommandError.make({
    code: input.code,
    message: input.message,
    retryable: input.retryable ?? false,
    exitCode: input.exitCode ?? exitCodes.failure,
    ...(input.requestId === undefined ? {} : { requestId: input.requestId }),
    ...(input.detail === undefined ? {} : { detail: input.detail }),
    ...(input.hint === undefined ? {} : { hint: input.hint }),
    ...(input.cause === undefined ? {} : { cause: input.cause }),
  })
}

export function usageError(message: string): CliCommandError {
  return commandError({
    code: "invalid_arguments",
    exitCode: exitCodes.usage,
    message,
  })
}

/**
 * A command-line error in the CLI's words, naming the argument or flag and
 * what it takes. Never the value given, nor effect/cli's own message, which
 * quotes it: a secret pasted in the wrong place would land on stderr, and
 * in CI logs.
 */
export function parseErrorMessage(error: ParseError.CliError): string {
  switch (error._tag) {
    case "InvalidValue": {
      const name =
        error.kind === "argument" ? `<${error.option}>` : `--${error.option}`
      const expected = error.expected.replace(/^Expected:?\s*/u, "")
      // A count, as "2 occurrences", is the one value effect/cli makes up.
      if (/^\d+ (?:occurrences|values)$/u.test(error.value)) {
        return `${name} takes ${expected}.`
      }
      if (error.kind === "flag" && error.value === "") {
        return `${name} needs a value: ${expected}.`
      }
      // A primitive's own expectation can quote the value too, as a path's
      // does; a value this short is no secret, and may be a bound's digits.
      return error.value.length >= 4 && expected.includes(error.value)
        ? `${name} doesn't take that value.`
        : `${name} takes ${expected}.`
    }
    case "UnexpectedArgument":
      return error.arguments.length === 1
        ? "This command takes one argument fewer than it was given."
        : `This command takes ${error.arguments.length} arguments fewer than it was given.`
    case "UnrecognizedOption":
      return `Unknown flag${flagName(error.option)}${within(error.command)}.${suggesting(error.suggestions)}`
    case "UnknownSubcommand": {
      const elsewhere = commandElsewhere(error.subcommand, error.parent ?? [])
      return `Unknown command${within(error.parent)}.${elsewhere ? ` Did you mean \`${elsewhere}\`?` : suggesting(error.suggestions)}`
    }
    case "MissingOption":
      return `--${error.option} is required.`
    case "MissingArgument":
      return `<${error.argument}> is required.`
    case "ShowHelp": {
      const [first] = error.errors
      return first ? parseErrorMessage(first) : "Run `kiln help` for usage."
    }
    case "UserError":
      return error.userMessage ?? "The command failed."
    // The CLI's own words: a rule of a command's, or two flags of the
    // CLI's with one name.
    case "ValidationError":
    case "DuplicateOption":
      return error.message
  }
}

// A flag's name as typed, when it is spelled as the CLI spells its own.
const flagName = (option: string) =>
  /^(?:-[A-Za-z]|--[a-z][a-z0-9-]{0,31})$/u.test(option) ? ` ${option}` : ""

const within = (command: ReadonlyArray<string> | undefined) =>
  command && command.length > 0 ? ` for \`${command.join(" ")}\`` : ""

const suggesting = (suggestions: ReadonlyArray<string>) =>
  suggestions.length > 0 ? ` Did you mean ${suggestions.join(" or ")}?` : ""

// Commands people guess for one instance, and the command each is, after
// `kiln` or a kind noun (`kiln server`). Only a word found here is shown:
// it is the CLI's own, and quotes nothing else that was typed.
const instanceGuesses: Record<string, string> = {
  start: "power <id> start",
  stop: "power <id> stop",
  restart: "power <id> restart",
  reboot: "power <id> restart",
  kill: "power <id> kill",
  rm: "delete <id>",
  remove: "delete <id>",
  destroy: "delete <id>",
  status: "info <id>",
  show: "info <id>",
  inspect: "info <id>",
  describe: "info <id>",
  redeploy: "deploy <id>",
  rebuild: "deploy <id>",
  mv: "rename <id> <name>",
  resize: "limits <id>",
  tail: "logs <id> --follow",
  exec: "console <id> <command>",
  run: "console <id> <command>",
  send: "console <id> <command>",
  rcon: "console <id> <command>",
}

// Commands people guess after `kiln` alone.
const topLevelGuesses: Record<string, string> = {
  ls: "list",
  ps: "list",
  upload: "files upload <id> <source>",
  download: "files download <id> <path>",
  read: "files read <id> <path>",
  cat: "files read <id> <path>",
  write: "files write <id> <path>",
  create: "servers create <relay-id> <brick> --name <name>",
  new: "servers create <relay-id> <brick> --name <name>",
}

// What a kind noun (`kiln server`) offers beyond every kind's verbs.
const kindOnly: Record<string, ReadonlyArray<string>> = {
  console: ["server"],
}

/**
 * The command a word typed where no command is called lives at, as
 * `restart` is `kiln power <id> restart`: under a kind noun, that noun's
 * own where it has one, and under a kind's list, the generic one.
 */
function commandElsewhere(
  typed: string,
  parent: ReadonlyArray<string>
): string | null {
  const word = typed.toLowerCase()
  if (!Object.hasOwn(instanceGuesses, word)) {
    return parent.length <= 1 && Object.hasOwn(topLevelGuesses, word)
      ? `kiln ${topLevelGuesses[word]}`
      : null
  }
  const command = instanceGuesses[word]!
  const [noun] = parent.slice(1)
  if (parent.length === 2 && noun && isOneOf(instanceKinds, noun)) {
    // One the noun's kind lacks has nothing to point to.
    const only = kindOnly[command.split(" ")[0]!]
    return only === undefined || only.includes(noun)
      ? `kiln ${noun} ${command}`
      : null
  }
  // Under a kind's list (`kiln servers`), or `kiln` alone.
  return parent.length <= 1 ||
    (noun !== undefined && isOneOf(Object.values(listKinds), noun))
    ? `kiln ${command}`
    : null
}

const isOneOf = (words: ReadonlyArray<string>, word: string) =>
  words.includes(word)

/**
 * Why a request to Hearth gave up: no answer within `timeout`. What it asked
 * may still be in progress.
 */
export class RequestTimedOut extends Schema.TaggedError<RequestTimedOut>()(
  "RequestTimedOut",
  { timeout: Schema.Duration }
) {}

// Each API refusal's code, as v1 named it, and how the CLI exits on it.
const refusals: Record<CliError["_tag"], { code: string; exitCode: number }> = {
  CliUnauthenticated: {
    code: "authentication_required",
    exitCode: exitCodes.unauthenticated,
  },
  CliForbidden: { code: "forbidden", exitCode: exitCodes.forbidden },
  CliNotFound: { code: "not_found", exitCode: exitCodes.failure },
  CliConflict: { code: "conflict", exitCode: exitCodes.failure },
  CliInvalid: { code: "invalid_request", exitCode: exitCodes.failure },
  CliRateLimited: { code: "rate_limited", exitCode: exitCodes.failure },
  CliRelayUnavailable: {
    code: "relay_unavailable",
    exitCode: exitCodes.failure,
  },
  CliUnexpected: { code: "unexpected_error", exitCode: exitCodes.failure },
}

const isApiRefusal = (error: unknown): error is CliError =>
  cliErrors.some((refusal) => error instanceof refusal)

// Refusals Hearth answers before changing anything.
const refusedUnchanged = new Set<string>([
  "CliUnauthenticated",
  "CliForbidden",
  "CliNotFound",
  "CliConflict",
  "CliInvalid",
  "CliRateLimited",
])

/**
 * Whether Hearth refused a request before changing anything. Any other
 * failure, a request that got no answer or one Hearth failed, may have
 * changed something anyway.
 */
export const refusedBeforeChanging = (cause: unknown): boolean =>
  Predicate.hasProperty(cause, "_tag") &&
  Predicate.isString(cause._tag) &&
  refusedUnchanged.has(cause._tag)

/** Whatever a command failed with, as the one error the CLI reports. */
export function toCommandError(error: unknown): CliCommandError {
  if (error instanceof CliCommandError) return error
  if (isApiRefusal(error)) {
    return commandError({
      ...refusals[error._tag],
      // An instance its Relay failed to create, or a Relay that failed the
      // request itself, told apart from a Relay that can't be reached or a
      // state that may pass.
      ...(error._tag === "CliConflict" && error.reason === "creation_failed"
        ? { code: "creation_failed" }
        : {}),
      ...(error._tag === "CliRelayUnavailable" &&
      error.reason === "relay_failed"
        ? { code: "relay_failed" }
        : {}),
      message: error.message,
      retryable: error.retryable,
      ...(error.requestId === undefined ? {} : { requestId: error.requestId }),
      ...(error.detail === undefined ? {} : { detail: error.detail }),
    })
  }
  if (HttpClientError.isHttpClientError(error)) return httpError(error)
  // Hearth's client marks an answer it couldn't decode (`answerNotUnderstood`),
  // so a schema error left is the CLI API's refusal of a request before it
  // was sent.
  if (error instanceof Schema.SchemaError) return requestRefused(error.issue)
  if (ParseError.isCliError(error)) return usageError(parseErrorMessage(error))
  return commandError({
    cause: error,
    code: "unexpected_error",
    message: "The CLI failed unexpectedly.",
  })
}

/**
 * An answer from Hearth that doesn't decode as its endpoint declares. The
 * schema's text quotes what didn't fit, which is the answer itself.
 */
export function answerNotUnderstood(): CliCommandError {
  return commandError({
    code: "invalid_response",
    message: "Hearth returned a response the CLI does not understand.",
    detail: "The answer doesn't match what this version of the CLI expects.",
  })
}

// A key one member of a union lacks only says the value is the other's.
const missingKey = "kiln-cli/errors/missing-key"

const formatIssues = SchemaIssue.makeFormatterStandardSchemaV1({
  leafHook: (issue) =>
    issue._tag === "MissingKey"
      ? missingKey
      : SchemaIssue.defaultLeafHook(issue),
})

/**
 * A value the CLI API's request schema refuses, as a usage error naming the
 * request's field and the rule it breaks. Never the value: it can be a
 * secret or a file's content. The CLI API's parse options don't report it,
 * so the schema's message doesn't quote it either.
 */
function requestRefused(issue: SchemaIssue.Issue): CliCommandError {
  const { issues } = formatIssues(issue)
  const broken =
    issues.find((found) => found.message !== missingKey) ?? issues[0]
  const field = (broken?.path ?? [])
    .map((key) => String(typeof key === "object" ? key.key : key))
    .join(".")
  const rule =
    broken === undefined || broken.message === missingKey
      ? "it is incomplete"
      : broken.message
  return usageError(
    `The CLI API doesn't take that ${field || "request"}: ${rule}.`
  )
}

/**
 * A request that failed, said without its URL: a request's or a redirect's
 * query can carry a signature, and a cause's or a response's text can quote
 * them.
 */
function httpError(error: HttpClientError.HttpClientError): CliCommandError {
  const { reason } = error
  switch (reason._tag) {
    case "TransportError":
    case "InvalidUrlError": {
      if (reason.cause instanceof RequestTimedOut) {
        return commandError({
          code: "network_error",
          exitCode: exitCodes.network,
          message: `${origin(reason.request.url)} didn't answer within ${Duration.format(reason.cause.timeout)}.`,
          detail:
            "What was asked may still be in progress; check before trying again.",
        })
      }
      const code = systemCode(reason.cause)
      const hint = code ? unreachableHearth(code) : null
      return commandError({
        code: "network_error",
        exitCode: exitCodes.network,
        message: `Could not reach ${origin(reason.request.url)}.`,
        retryable: true,
        ...(code ? { detail: code } : {}),
        ...(hint ? { hint } : {}),
      })
    }
    case "StatusCodeError":
      return statusError(reason.response, reason.request)
    default:
      // An answer with a status no endpoint declares, such as a proxy's
      // error page, keeps its status; one that succeeded but can't be read
      // is a response the CLI doesn't understand.
      return "response" in reason && !isSuccess(reason.response.status)
        ? statusError(reason.response, reason.request)
        : commandError({
            code: "invalid_response",
            message: "Hearth returned a response the CLI does not understand.",
          })
  }
}

// What to try when Hearth can't be reached, by the system error's code.
function unreachableHearth(code: string): string | null {
  switch (code) {
    case "ECONNREFUSED":
    case "EHOSTUNREACH":
    case "ENETUNREACH":
    case "ETIMEDOUT":
      return "Check that Hearth is running at that address and this network can reach it; `--url` or `kiln login` sets the address."
    case "ENOTFOUND":
    case "EAI_AGAIN":
      return "Its name doesn't resolve from here; check the address with `kiln profile list`, or set it with `--url` or `kiln login`."
    case "DEPTH_ZERO_SELF_SIGNED_CERT":
    case "SELF_SIGNED_CERT_IN_CHAIN":
    case "UNABLE_TO_VERIFY_LEAF_SIGNATURE":
    case "UNABLE_TO_GET_ISSUER_CERT_LOCALLY":
    case "CERT_HAS_EXPIRED":
    case "ERR_TLS_CERT_ALTNAME_INVALID":
      return "Hearth's TLS certificate isn't one this machine trusts for that address. Give Hearth a trusted certificate, or trust its CA with NODE_EXTRA_CA_CERTS."
    default:
      return null
  }
}

function statusError(
  response: {
    readonly status: number
    readonly headers: Record<string, string>
  },
  request: { readonly url: string }
): CliCommandError {
  const status = response.status
  if (status >= 300 && status < 400) {
    const location = publicLocation(response.headers.location, request.url)
    return commandError({
      code: `http_${status}`,
      message: `Hearth answered HTTP ${status}, a redirect, which the CLI doesn't follow.`,
      detail: location
        ? `It points to ${location}; use that address with --url or \`kiln login\`.`
        : "Use Hearth's own address with --url or `kiln login`.",
    })
  }
  return commandError({
    code: `http_${status}`,
    exitCode:
      status === 401
        ? exitCodes.unauthenticated
        : status === 403
          ? exitCodes.forbidden
          : exitCodes.failure,
    message: `Hearth returned HTTP ${status}.`,
    retryable: status === 502 || status === 503 || status === 504,
    ...(status === 502 || status === 503 || status === 504
      ? {
          detail:
            "No Kiln error details were returned; the request may have failed at a proxy in front of Hearth.",
        }
      : {}),
  })
}

const isSuccess = (status: number) => status >= 200 && status < 300

function origin(url: string): string {
  return URL.canParse(url) ? new URL(url).origin : "Hearth"
}

// Where a redirect points, without credentials, query or fragment.
function publicLocation(
  location: string | undefined,
  from: string
): string | null {
  if (!location || !URL.canParse(location, from)) return null
  const url = new URL(location, from)
  return `${url.origin}${url.pathname}`
}

/**
 * A system error's code, such as ENOENT or ECONNREFUSED: what went wrong,
 * without the message, which can name an address, a path or what a file
 * holds. It is the only part of a cause the CLI shows.
 */
export function systemCode(cause: unknown, depth = 0): string | null {
  if (!Predicate.isObject(cause) || depth >= 5) return null
  if (
    "code" in cause &&
    Predicate.isString(cause.code) &&
    /^[A-Z][A-Z0-9_]{2,40}$/u.test(cause.code)
  ) {
    return cause.code
  }
  return "cause" in cause ? systemCode(cause.cause, depth + 1) : null
}
