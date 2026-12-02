import { cliErrors, type CliError } from "@workspace/contracts"
import { Predicate, Schema } from "effect"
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
  if (error instanceof Schema.SchemaError) {
    return commandError({
      cause: error,
      code: "invalid_response",
      message: "Hearth returned a response the CLI does not understand.",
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

function httpError(error: HttpClientError.HttpClientError): CliCommandError {
  const { reason } = error
  switch (reason._tag) {
    case "TransportError":
    case "InvalidUrlError":
      return commandError({
        cause: reason.cause,
        code: "network_error",
        exitCode: exitCodes.network,
        message: `Could not reach ${origin(reason.request.url)}.`,
        retryable: true,
      })
    case "StatusCodeError": {
      const status = reason.response.status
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
        ...(status === 502
          ? {
              detail:
                "No Kiln error details were returned; the request may have failed at Hearth's proxy.",
            }
          : {}),
      })
    }
    default:
      return commandError({
        cause: reason.cause,
        code: "invalid_response",
        message: "Hearth returned a response the CLI does not understand.",
      })
  }
}

function origin(url: string): string {
  return URL.canParse(url) ? new URL(url).origin : "Hearth"
}

/**
 * What caused an error, for a person reading it: messages only, never a
 * whole object, which could carry a request and its credential.
 */
export function describeCause(cause: unknown, depth = 0): Array<string> {
  if (cause === undefined || cause === null || depth >= 5) return []
  if (cause instanceof Schema.SchemaError) return [normalize(cause.message)]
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
