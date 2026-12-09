import {
  CliConflict,
  CliForbidden,
  CliInvalid,
  CliNotFound,
  CliRateLimited,
  CliRelayUnavailable,
  CliUnauthenticated,
  cliErrors,
  relayRefusalOf,
  type CliError,
} from "@workspace/contracts"
import { Effect, Predicate, Schema } from "effect"
import { HttpApiError } from "effect/http-api"

import {
  CliAccessError,
  ExternalServiceError,
  KilnFileError,
  RelayResponseError,
  RelayUnavailableError,
} from "@/effect/errors"
import { InstanceCreationFailedError } from "@/server/failed-creation.server"

const isCliError = Schema.is(Schema.Union(cliErrors))

const tagOf = (cause: unknown) =>
  Predicate.hasProperty(cause, "_tag") && Predicate.isString(cause._tag)
    ? cause._tag
    : null

const messageOf = (cause: unknown, fallback: string) =>
  cause instanceof Error && cause.message ? cause.message : fallback

// A name as one word of a shell command, quoted when it must be.
const shellWord = (text: string) =>
  /^[\w@%+=:,./-]+$/u.test(text) ? text : `'${text.replaceAll("'", `'\\''`)}'`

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
  if (cause instanceof RelayUnavailableError) return fromRelay(cause)
  // An answer from the Relay that Hearth couldn't read: its text is
  // Hearth's own parsing, which says nothing the CLI can act on.
  if (cause instanceof RelayResponseError) {
    return new CliRelayUnavailable({
      message: "The Relay answered in a way Hearth couldn't read.",
      retryable: false,
      reason: "relay_failed",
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
    // Its Relay is there and failed to create it: only deleting it helps,
    // which asks for the account password, so the command says so first.
    case "InstanceCreationFailedError":
      return cause instanceof InstanceCreationFailedError
        ? new CliConflict({
            message: `${cause.name} failed to be created on its Relay, so it can only be deleted: \`kiln delete ${cause.id} --confirm ${shellWord(cause.name)} --no-backup\`, which asks for your account password.`,
            retryable: false,
            reason: "creation_failed",
            ...(cause.reason ? { detail: detailOf(cause.reason) } : {}),
          })
        : null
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
    // A verb the instance's kind doesn't have, or a value it doesn't take.
    case "InvalidRequestError":
      return new CliInvalid({
        message: messageOf(cause, "This can't be done as asked."),
        retryable: false,
      })
    // A Kiln file that can't be used: without the parser's or GitHub's own
    // words, which can quote the file, where its message carries them.
    case "KilnFileError":
      return new CliConflict({
        message:
          cause instanceof KilnFileError && cause.summary !== undefined
            ? cause.summary
            : messageOf(cause, "This can't be done now."),
        retryable: false,
      })
    // What its state, a deletion that stopped partway or the backups
    // catalog doesn't allow now, said as the operation says it.
    case "StateConflictError":
    case "ResourceDeletionError":
    case "BackupLimitError":
    case "BackupStorageError":
      return new CliConflict({
        message: messageOf(cause, "This can't be done now."),
        retryable: false,
      })
    // A service's refusal of what the caller named, as a repository or a
    // branch GitHub can't find: only one marked as said in Hearth's own
    // words. Any other failure of a service may quote it, and stays
    // Hearth's to report.
    case "ExternalServiceError":
      return cause instanceof ExternalServiceError ? fromService(cause) : null
    default:
      return null
  }
}

function fromService(cause: ExternalServiceError): CliError | null {
  switch (cause.refusal) {
    case "not_found":
      return new CliNotFound({ message: cause.message, retryable: false })
    case "forbidden":
    case "not_included":
    case "too_large":
      return new CliConflict({ message: cause.message, retryable: false })
    case "rate_limited":
      return new CliRateLimited({ message: cause.message, retryable: true })
    case undefined:
      return null
  }
}

/**
 * A Relay's refusal, typed by its code (`relayRefusals`), with the words the
 * Relay wrote for whoever asked; or, when Hearth never reached it, that it
 * couldn't. Null when the Relay answered with a failure of its own, whose
 * text may name its paths or infrastructure: `cliRelayFailure` answers it.
 */
function fromRelay(cause: RelayUnavailableError): CliError | null {
  const detail = cause.requestId
    ? { detail: `Relay request ${cause.requestId}` }
    : {}
  if (!cause.code) {
    return new CliRelayUnavailable({
      message: "Hearth could not reach the Relay.",
      retryable: cause.retryable ?? true,
      ...detail,
    })
  }
  const refusal = {
    message: cause.message,
    retryable: cause.retryable ?? false,
    ...detail,
  }
  switch (relayRefusalOf(cause.code)) {
    case "forbidden":
      return new CliForbidden(refusal)
    case "invalid":
      return new CliInvalid(
        cause.code === "file_too_large"
          ? { ...refusal, reason: "too_large" }
          : refusal
      )
    case "not_found":
      return new CliNotFound(refusal)
    case "conflict":
      return new CliConflict(refusal)
    case "busy":
      return new CliConflict({ ...refusal, retryable: true })
    case "unavailable":
      return new CliRelayUnavailable(refusal)
    case null:
      return null
  }
}

/**
 * What the CLI is told of a failure Hearth reports rather than passes on: a
 * Relay's own failure as the Relay's, with its request's ID to find it by;
 * anything else as Hearth's. Neither carries the failure's text.
 */
export function cliRelayFailure(cause: unknown): CliError | null {
  if (!(cause instanceof RelayUnavailableError) || !cause.code) return null
  return new CliRelayUnavailable({
    message: "The Relay could not complete the request.",
    retryable: cause.retryable ?? false,
    reason: "relay_failed",
    ...(cause.requestId ? { detail: `Relay request ${cause.requestId}` } : {}),
  })
}

// The refusals Hearth's CLI credential checks make, as typed errors.
function fromCliAccessError(cause: CliAccessError): CliError | null {
  const refusal = { message: cause.message, retryable: cause.retryable }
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
      return new CliConflict(refusal)
    case "rate_limited":
    case "slow_down":
      return new CliRateLimited(refusal)
    case "invalid_request":
    case "authorization_pending":
      return new CliInvalid(refusal)
    case "unexpected_error":
      return null
  }
}
