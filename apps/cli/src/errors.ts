import { cliErrors, type CliError } from "@workspace/contracts"
import { Duration, Predicate, Schema } from "effect"
import { CliError as ParseError } from "effect/cli"
import { HttpClientError } from "effect/http"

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
  interrupted: 130,
} as const

/**
 * Every way a command fails, whatever failed: Hearth's refusal, the network,
 * an answer the CLI can't read, or the command line itself. `code` is stable
 * for scripts; `message` and `detail` are for people.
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
    cause: Schema.optional(Schema.Defect()),
  }
) {}

export function commandError(input: {
  cause?: unknown
  code: string
  detail?: string
  exitCode?: number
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

/** Whatever a command failed with, as the one error the CLI reports. */
export function toCommandError(error: unknown): CliCommandError {
  if (error instanceof CliCommandError) return error
  if (isApiRefusal(error)) {
    return commandError({
      ...refusals[error._tag],
      message: error.message,
      retryable: error.retryable,
      ...(error.requestId === undefined ? {} : { requestId: error.requestId }),
      ...(error.detail === undefined ? {} : { detail: error.detail }),
    })
  }
  if (HttpClientError.isHttpClientError(error)) return httpError(error)
  // Its text quotes what didn't fit, which is the answer itself.
  if (error instanceof Schema.SchemaError) {
    return commandError({
      code: "invalid_response",
      message: "Hearth returned a response the CLI does not understand.",
      detail: "The answer doesn't match what this version of the CLI expects.",
    })
  }
  if (ParseError.isCliError(error)) {
    return commandError({
      code: "invalid_arguments",
      exitCode: exitCodes.usage,
      message: error.message,
    })
  }
  return commandError({
    cause: error,
    code: "unexpected_error",
    message: "The CLI failed unexpectedly.",
  })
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
      return commandError({
        code: "network_error",
        exitCode: exitCodes.network,
        message: `Could not reach ${origin(reason.request.url)}.`,
        retryable: true,
        ...(code ? { detail: code } : {}),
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

// A system error's code, such as ECONNREFUSED: what went wrong, without the
// message, which can name the address.
function systemCode(cause: unknown, depth = 0): string | null {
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

/**
 * What caused an error, for a person reading it: messages only, never a
 * whole object, which could carry a request and its credential.
 */
export function describeCause(cause: unknown, depth = 0): Array<string> {
  if (cause === undefined || cause === null || depth >= 5) return []
  // A request's text names its URL, query and all, and a decoding error's
  // quotes what it decoded: neither is ever shown.
  if (
    HttpClientError.isHttpClientError(cause) ||
    cause instanceof Schema.SchemaError
  ) {
    return []
  }
  if (Predicate.isObject(cause) && "issues" in cause) {
    const issues = describeIssues(cause.issues)
    if (issues.length > 0) return issues
  }
  if (cause instanceof Error) {
    return unique([
      normalize(cause.message || cause.name),
      ...describeCause(cause.cause, depth + 1),
    ])
  }
  if (Predicate.isObject(cause)) {
    const message =
      "message" in cause && Predicate.isString(cause.message)
        ? normalize(cause.message)
        : ""
    return unique([
      message,
      ...describeCause("cause" in cause ? cause.cause : undefined, depth + 1),
    ])
  }
  return [normalize(String(cause))].filter(Boolean)
}

function describeIssues(issues: unknown): Array<string> {
  if (!Array.isArray(issues)) return []
  return issues.flatMap((issue: unknown) => {
    if (!Predicate.isObject(issue)) return []
    const message =
      "message" in issue && Predicate.isString(issue.message)
        ? normalize(issue.message)
        : ""
    if (!message) return []
    const path =
      "path" in issue && Array.isArray(issue.path)
        ? issue.path.map(String).join(".")
        : ""
    return [path ? `${path}: ${message}` : message]
  })
}

function normalize(value: string): string {
  return value.trim().replace(/\s+/gu, " ")
}

function unique(details: Array<string>): Array<string> {
  return [...new Set(details.filter(Boolean))]
}
