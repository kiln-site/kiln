import {
  CliConflict,
  CliForbidden,
  CliInvalid,
  CliNotFound,
  CliRateLimited,
  CliRelayUnavailable,
  CliUnauthenticated,
  cliErrors,
  type CliError,
} from "@workspace/contracts"
import { Effect, Predicate, Schema } from "effect"
import { HttpApiError } from "effect/http-api"

import {
  CliAccessError,
  RelayResponseError,
  RelayUnavailableError,
} from "@/effect/errors"

const isCliError = Schema.is(Schema.Union(cliErrors))

const tagOf = (cause: unknown) =>
  Predicate.hasProperty(cause, "_tag") && Predicate.isString(cause._tag)
    ? cause._tag
    : null

const messageOf = (cause: unknown, fallback: string) =>
  cause instanceof Error && cause.message ? cause.message : fallback

// Short and safe to show, as the CLI prints it beside the message.
const detailOf = (text: string) =>
  text.length <= 240 ? text : `${text.slice(0, 237)}...`

/**
 * Tells an endpoint's refusals to the CLI as typed errors. Any other failure
 * is a defect, which `CliRequests` reports and answers as `CliUnexpected`,
 * never with its own text.
 */
export const refusals = <A, E, R>(
  effect: Effect.Effect<A, E, R>
): Effect.Effect<A, CliError, R> =>
  Effect.catch(effect, (cause) => {
    const refusal = cliRefusal(cause)
    return refusal ? Effect.fail(refusal) : Effect.die(cause)
  })

/**
 * How a failure the CLI API meets is told to the CLI: one of Hearth's
 * refusals as the typed error it is, or null for anything else, which
 * `CliRequests` reports and answers as `CliUnexpected`.
 */
export function cliRefusal(cause: unknown): CliError | null {
  if (isCliError(cause)) return cause
  if (HttpApiError.HttpApiSchemaError.is(cause)) {
    // An answer that doesn't fit its own schema is Hearth's mistake.
    if (cause.kind === "Body" || cause.kind === "ResponseHeaders") return null
    return new CliInvalid({
      message: "The request contains invalid input.",
      retryable: false,
      detail: detailOf(`${cause.kind}: ${cause.cause.message}`),
    })
  }
  if (cause instanceof CliAccessError) return fromCliAccessError(cause)
  if (cause instanceof RelayUnavailableError) {
    return new CliRelayUnavailable({
      // A Relay that answered says why in words meant for people; one that
      // didn't leaves only what failed to reach it, which isn't.
      message: cause.code ? cause.message : "Hearth could not reach the Relay.",
      retryable: cause.retryable ?? true,
      ...(cause.requestId
        ? { detail: `Relay request ${cause.requestId}` }
        : {}),
    })
  }
  if (cause instanceof RelayResponseError) {
    const refusal = { message: cause.message, retryable: false }
    if (cause.status === 400) return new CliInvalid(refusal)
    if (cause.status === 403) return new CliForbidden(refusal)
    if (cause.status === 404) return new CliNotFound(refusal)
    if (cause.status === 409) return new CliConflict(refusal)
    return new CliRelayUnavailable({
      message: cause.message,
      retryable: cause.status >= 500,
    })
  }
  switch (tagOf(cause)) {
    case "AuthenticationError":
      return new CliForbidden({
        message: messageOf(cause, "The password is incorrect."),
        retryable: false,
      })
    case "PasswordAttemptsError":
      return new CliRateLimited({
        message: messageOf(cause, "Too many attempts. Try again later."),
        retryable: true,
      })
    case "PermissionDeniedError":
      return new CliForbidden({
        message: messageOf(cause, "You do not have permission to do this."),
        retryable: false,
      })
    case "InstanceNotFoundError":
    case "ResourceNotFoundError":
      return new CliNotFound({
        message: messageOf(cause, "Not found."),
        retryable: false,
      })
    case "OperationBusyError":
      return new CliConflict({
        message: messageOf(cause, "Something else is changing this now."),
        retryable: true,
      })
    case "SftpUnavailableError":
      return new CliConflict({
        message: messageOf(cause, "SFTP is unavailable."),
        retryable: false,
      })
    case "ResourceBeingDeletedError":
    case "ResourceDeletionConflictError":
      return new CliConflict({
        message: messageOf(cause, "This is being deleted."),
        retryable: false,
      })
    default:
      return null
  }
}

// The refusals Hearth's CLI credential checks make, as typed errors.
function fromCliAccessError(cause: CliAccessError): CliError | null {
  const refusal = {
    message: cause.message,
    retryable: cause.retryable,
    ...(cause.detail ? { detail: cause.detail } : {}),
  }
  switch (cause.code) {
    case "authentication_required":
    case "expired_token":
    case "invalid_grant":
      return new CliUnauthenticated(refusal)
    case "access_denied":
    case "forbidden":
      return new CliForbidden(refusal)
    case "not_found":
      return new CliNotFound(refusal)
    case "conflict":
    case "sftp_unavailable":
      return new CliConflict(refusal)
    case "rate_limited":
    case "slow_down":
      return new CliRateLimited(refusal)
    case "relay_operation_failed":
    case "relay_unavailable":
      return new CliRelayUnavailable(refusal)
    case "invalid_request":
    case "authorization_pending":
      return new CliInvalid(refusal)
    case "unexpected_error":
      return null
  }
}
