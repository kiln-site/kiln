import { ResourceType } from "@workspace/contracts/instance-kind"
import { Schema } from "effect"

export class DatabaseError extends Schema.TaggedError<DatabaseError>()(
  "DatabaseError",
  {
    operation: Schema.String,
    cause: Schema.Defect(),
  }
) {
  override get message() {
    return `Database operation ${this.operation} failed`
  }
}

export class MigrationError extends Schema.TaggedError<MigrationError>()(
  "MigrationError",
  {
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  }
) {}

export class FilePinLimitError extends Schema.TaggedError<FilePinLimitError>()(
  "FilePinLimitError",
  { limit: Schema.Number }
) {
  override get message() {
    return `This server already has ${this.limit} pinned files`
  }
}

export class BackupLimitError extends Schema.TaggedError<BackupLimitError>()(
  "BackupLimitError",
  {
    kind: Schema.Literals(["quantity", "size"]),
    limit: Schema.Number,
    used: Schema.Number,
  }
) {
  // Retention makes room for new backups, so the only limit that refuses
  // one is a platform ceiling of none, which turns backups off.
  override get message() {
    return "Backups are turned off for this resource"
  }
}

export class BackupStorageError extends Schema.TaggedError<BackupStorageError>()(
  "BackupStorageError",
  {
    code: Schema.String,
    operation: Schema.String,
    reason: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  }
) {
  override get message() {
    return this.reason
  }
}

export class CacheError extends Schema.TaggedError<CacheError>()("CacheError", {
  operation: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message() {
    return `Cache operation ${this.operation} failed`
  }
}

export class CredentialError extends Schema.TaggedError<CredentialError>()(
  "CredentialError",
  {
    operation: Schema.String,
    cause: Schema.Defect(),
  }
) {
  override get message() {
    return `Credential operation ${this.operation} failed`
  }
}

export class CliAccessError extends Schema.TaggedError<CliAccessError>()(
  "CliAccessError",
  {
    code: Schema.Literals([
      "access_denied",
      "authentication_required",
      "authorization_pending",
      "conflict",
      "expired_token",
      "forbidden",
      "invalid_grant",
      "invalid_request",
      "not_found",
      "rate_limited",
      "slow_down",
      "unexpected_error",
    ]),
    message: Schema.String,
    retryable: Schema.Boolean,
    cause: Schema.optional(Schema.Defect()),
  }
) {}

export class AuthenticationError extends Schema.TaggedError<AuthenticationError>()(
  "AuthenticationError",
  {
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  }
) {}

/** Too many wrong account passwords lately: none is checked until it passes. */
export class PasswordAttemptsError extends Schema.TaggedError<PasswordAttemptsError>()(
  "PasswordAttemptsError",
  { message: Schema.String }
) {}

/** Too many wrong two-factor codes lately: none is checked until it passes. */
export class TwoFactorAttemptsError extends Schema.TaggedError<TwoFactorAttemptsError>()(
  "TwoFactorAttemptsError",
  { message: Schema.String }
) {}

/** Something asks for a fresh second factor the account hasn't set up. */
export class TwoFactorRequiredError extends Schema.TaggedError<TwoFactorRequiredError>()(
  "TwoFactorRequiredError",
  { message: Schema.String }
) {}

export class RelayUnavailableError extends Schema.TaggedError<RelayUnavailableError>()(
  "RelayUnavailableError",
  {
    message: Schema.String,
    code: Schema.optional(Schema.String),
    requestId: Schema.optional(Schema.String),
    retryable: Schema.optional(Schema.Boolean),
    /**
     * For a change: `unknown` when the Relay may have applied it but its
     * answer never came, so it mustn't simply be sent again.
     */
    outcome: Schema.optional(Schema.Literals(["unknown"])),
    cause: Schema.optional(Schema.Defect()),
  }
) {}

export class RelayResponseError extends Schema.TaggedError<RelayResponseError>()(
  "RelayResponseError",
  {
    message: Schema.String,
    status: Schema.Number,
    cause: Schema.optional(Schema.Defect()),
  }
) {}

export class PermissionDeniedError extends Schema.TaggedError<PermissionDeniedError>()(
  "PermissionDeniedError",
  { message: Schema.String }
) {}

/**
 * What was asked can't be done as asked, as a verb an instance's kind
 * doesn't have or a value its kind doesn't take. Its message says why, for
 * whoever asked.
 */
export class InvalidRequestError extends Schema.TaggedError<InvalidRequestError>()(
  "InvalidRequestError",
  { message: Schema.String }
) {}

/**
 * What was asked can't be done while its target is as it is, as restoring
 * into a game server that runs. Its message says what to do, for whoever
 * asked.
 */
export class StateConflictError extends Schema.TaggedError<StateConflictError>()(
  "StateConflictError",
  { message: Schema.String }
) {}

export class ResourceNotFoundError extends Schema.TaggedError<ResourceNotFoundError>()(
  "ResourceNotFoundError",
  {
    resource: Schema.String,
    message: Schema.String,
  }
) {}

/** A vanity domain change that would strand game server domains' records. */
export class DomainConfigurationError extends Schema.TaggedError<DomainConfigurationError>()(
  "DomainConfigurationError",
  { message: Schema.String }
) {}

/**
 * A Kiln file that can't be used as it is written, or a change by hand to
 * what one set. Said to whoever wrote the file or asked for the change.
 */
export class KilnFileError extends Schema.TaggedError<KilnFileError>()(
  "KilnFileError",
  {
    message: Schema.String,
    /**
     * The same in Hearth's words alone, when `message` carries a parser's,
     * GitHub's or a Relay's own, or quotes the file: what is said where
     * only Hearth's words go. One without it says nothing else.
     */
    summary: Schema.optional(Schema.String),
  }
) {}

/**
 * A hostname that's taken: by another game server or app (its `holder`), or
 * by a DNS record Kiln didn't make.
 */
export class HostnameInUseError extends Schema.TaggedError<HostnameInUseError>()(
  "HostnameInUseError",
  {
    holder: Schema.NullOr(
      Schema.Struct({
        relayId: Schema.String,
        resourceId: Schema.String,
        resourceType: ResourceType,
      })
    ),
    hostname: Schema.String,
    message: Schema.String,
  }
) {}

export class ExternalServiceError extends Schema.TaggedError<ExternalServiceError>()(
  "ExternalServiceError",
  {
    service: Schema.String,
    message: Schema.String,
    /**
     * Why the service turned the request away, when `message` is Hearth's
     * own words for it and none of the service's: safe to say to whoever
     * asked. Left out for any other failure, whose message may quote the
     * service.
     */
    refusal: Schema.optional(
      Schema.Literals([
        "forbidden",
        "not_found",
        "not_included",
        "rate_limited",
        "too_large",
      ])
    ),
    cause: Schema.optional(Schema.Defect()),
  }
) {}

export class TailscaleOrchestrationError extends Schema.TaggedError<TailscaleOrchestrationError>()(
  "TailscaleOrchestrationError",
  {
    phase: Schema.Literals([
      "validation",
      "apply",
      "dns",
      "prepare",
      "rollback",
      "finalize",
      "cleanup",
    ]),
    reason: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  }
) {
  override get message() {
    return this.reason
  }
}

/** An email wasn't sent. Its message is what the email service answered. */
export class EmailError extends Schema.TaggedError<EmailError>()("EmailError", {
  message: Schema.String,
}) {}

export type AppError =
  | AuthenticationError
  | BackupLimitError
  | BackupStorageError
  | CacheError
  | CliAccessError
  | CredentialError
  | DatabaseError
  | EmailError
  | ExternalServiceError
  | FilePinLimitError
  | InvalidRequestError
  | PermissionDeniedError
  | RelayResponseError
  | RelayUnavailableError
  | ResourceNotFoundError
  | StateConflictError
  | TailscaleOrchestrationError

/**
 * A read Hearth started while rendering a page and couldn't finish. The
 * browser receives it in place of the result, so its message is shown.
 */
export class RenderReadError extends Schema.TaggedError<RenderReadError>()(
  "RenderReadError",
  { message: Schema.String }
) {}

// Exporting or importing Hearth's own database; `reason` is MySQL's.
export class KilnDatabaseError extends Schema.TaggedError<KilnDatabaseError>()(
  "KilnDatabaseError",
  {
    operation: Schema.Literals(["export", "import"]),
    // Why an import was refused before it ran anything.
    refusal: Schema.optional(
      Schema.Literals([
        "too_large",
        "not_kiln_export",
        "changed",
        "other_schema",
        "no_recent_backup",
      ])
    ),
    reason: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  }
) {
  override get message() {
    return this.reason
  }
}
