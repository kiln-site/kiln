import { Schema } from "effect"

// What every CLI API refusal carries: a message safe to show, whether asking
// again may help, the request it answers, so an operator can find it in
// Hearth's traces, and a short detail where there is one.
const fields = {
  message: Schema.String,
  retryable: Schema.Boolean,
  requestId: Schema.optionalKey(Schema.String),
  detail: Schema.optionalKey(Schema.String),
}

/** No credential, or one that is unknown, revoked or expired. */
export class CliUnauthenticated extends Schema.TaggedError<CliUnauthenticated>()(
  "CliUnauthenticated",
  fields,
  { httpApiStatus: 401 }
) {}

/**
 * Not allowed: a permission the caller lacks, a read-only credential asked to
 * change something, an account that is disabled or unverified, or a wrong
 * confirmation or password.
 */
export class CliForbidden extends Schema.TaggedError<CliForbidden>()(
  "CliForbidden",
  fields,
  { httpApiStatus: 403 }
) {}

/**
 * No such instance, Relay or backup, or none the caller may see, so one that
 * exists out of reach answers the same as one that doesn't.
 */
export class CliNotFound extends Schema.TaggedError<CliNotFound>()(
  "CliNotFound",
  fields,
  { httpApiStatus: 404 }
) {}

/**
 * Its state doesn't allow it now; `retryable` when it is only busy.
 * `reason` is `creation_failed` for a game server its Relay failed to create.
 */
export class CliConflict extends Schema.TaggedError<CliConflict>()(
  "CliConflict",
  {
    ...fields,
    reason: Schema.optionalKey(Schema.Literal("creation_failed")),
  },
  { httpApiStatus: 409 }
) {}

/**
 * A malformed request, or a verb the instance's kind doesn't have. `reason`
 * is `too_large` for a file larger than the request takes, which another
 * command may fetch.
 */
export class CliInvalid extends Schema.TaggedError<CliInvalid>()(
  "CliInvalid",
  { ...fields, reason: Schema.optionalKey(Schema.Literal("too_large")) },
  { httpApiStatus: 400 }
) {}

/** Too many attempts, such as wrong passwords, lately. */
export class CliRateLimited extends Schema.TaggedError<CliRateLimited>()(
  "CliRateLimited",
  fields,
  { httpApiStatus: 429 }
) {}

/**
 * The Relay is away or refused. 503, not 502: a CDN in front of Hearth, as
 * Cloudflare, answers an origin's 502 or 504 with a page of its own, and
 * this error's body would never reach the CLI. No error here uses either.
 * `reason` is `relay_failed` when the Relay was reached and failed the
 * request itself, or answered in a way Hearth couldn't read.
 */
export class CliRelayUnavailable extends Schema.TaggedError<CliRelayUnavailable>()(
  "CliRelayUnavailable",
  { ...fields, reason: Schema.optionalKey(Schema.Literal("relay_failed")) },
  { httpApiStatus: 503 }
) {}

/** Anything else. Its message is generic and never the cause's. */
export class CliUnexpected extends Schema.TaggedError<CliUnexpected>()(
  "CliUnexpected",
  fields,
  { httpApiStatus: 500 }
) {}

/** Every way the CLI API refuses, on every endpoint. */
export const cliErrors = [
  CliUnauthenticated,
  CliForbidden,
  CliNotFound,
  CliConflict,
  CliInvalid,
  CliRateLimited,
  CliRelayUnavailable,
  CliUnexpected,
] as const

export type CliError = InstanceType<(typeof cliErrors)[number]>
