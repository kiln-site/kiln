import { publicBrickSource } from "@workspace/contracts"
import { Schema } from "effect"

export class CommandError extends Schema.TaggedError<CommandError>()(
  "CommandError",
  {
    executable: Schema.String,
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  }
) {}

export class DockerEngineError extends Schema.TaggedError<DockerEngineError>()(
  "DockerEngineError",
  {
    /** The request, such as `POST /containers/{id}/start`. */
    operation: Schema.String,
    reason: Schema.String,
    /** The daemon's HTTP status; absent when the socket itself failed. */
    status: Schema.optional(Schema.Number),
    cause: Schema.optional(Schema.Defect()),
  }
) {
  override get message() {
    return this.reason
  }
}

export class RelayOperationError extends Schema.TaggedError<RelayOperationError>()(
  "RelayOperationError",
  {
    operation: Schema.String,
    cause: Schema.Defect(),
  }
) {
  override get message() {
    return `Relay operation ${this.operation} failed`
  }
}

export class MclogsUploadError extends Schema.TaggedError<MclogsUploadError>()(
  "MclogsUploadError",
  {
    reason: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  }
) {
  override get message() {
    return this.reason
  }
}

export class BrickRecipeError extends Schema.TaggedError<BrickRecipeError>()(
  "BrickRecipeError",
  {
    code: Schema.String,
    source: Schema.String,
    reason: Schema.String,
    /** The Brick's ID, once its document has been read. */
    brick: Schema.optional(Schema.String),
    /**
     * Whether the reason is words the Relay wrote for whoever asked, which
     * Hearth may pass on. False for text it only carries: a parser's
     * diagnostic, or a transport's or a remote's own failure.
     */
    refusal: Schema.Boolean,
  }
) {
  // The message reaches whoever asked, the deployment's log and Hearth's
  // record of it, none of which may read the instance's configuration or
  // the Relay's disk. The Brick is named by its ID, or by its HTTPS source
  // without credentials; a local source is a path on the Relay.
  override get message() {
    const named =
      this.brick ??
      (this.source.startsWith("https:")
        ? publicBrickSource(this.source)
        : undefined)
    return named === undefined ? this.reason : `${this.reason} (${named})`
  }
}

/**
 * Something a request named isn't on this Relay. That answers the request,
 * so Hearth gets `not_found` and the Relay doesn't report it as an error.
 */
export class RelayNotFoundError extends Schema.TaggedError<RelayNotFoundError>()(
  "RelayNotFoundError",
  { message: Schema.String }
) {}

/**
 * A request the Relay refuses, in a sentence its own code wrote for whoever
 * asked, which Hearth passes on. It answers the request, so the Relay
 * doesn't report it as an error. `invalid_input` when asking otherwise
 * would do, such as a smaller limit or another port; `state_conflict` when
 * the instance's state is in the way; `operation_refused` when the Relay's
 * own setting forbids it. Never `state_conflict` for what a game server's
 * provisioning can refuse: Hearth reads that there as another request's job
 * (`ProvisioningConflictError`), and leaves what it prepared in place.
 */
export class RelayRefusalError extends Schema.TaggedError<RelayRefusalError>()(
  "RelayRefusalError",
  {
    code: Schema.Literals([
      "invalid_input",
      "operation_refused",
      "state_conflict",
    ]),
    message: Schema.String,
  }
) {}

/**
 * A provisioning request that isn't the one its job was made for: its key,
 * or the instance it names, already has a job for a request with other
 * input. Nothing changed, and that job stays, so Hearth must not undo it as
 * it undoes a prepare that failed. Its message is written for whoever asked.
 */
export class ProvisioningConflictError extends Schema.TaggedError<ProvisioningConflictError>()(
  "ProvisioningConflictError",
  { message: Schema.String }
) {}

export class RelayStateError extends Schema.TaggedError<RelayStateError>()(
  "RelayStateError",
  {
    operation: Schema.String,
    cause: Schema.Defect(),
  }
) {
  override get message() {
    return `Relay state operation ${this.operation} failed`
  }
}

export class RelayIdentityError extends Schema.TaggedError<RelayIdentityError>()(
  "RelayIdentityError",
  {
    operation: Schema.String,
    cause: Schema.Defect(),
  }
) {
  override get message() {
    return `Relay identity operation ${this.operation} failed`
  }
}

export class RelayTlsError extends Schema.TaggedError<RelayTlsError>()(
  "RelayTlsError",
  {
    operation: Schema.String,
    cause: Schema.Defect(),
  }
) {
  override get message() {
    return `Relay TLS operation ${this.operation} failed`
  }
}

export class RelayPairingError extends Schema.TaggedError<RelayPairingError>()(
  "RelayPairingError",
  {
    code: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  }
) {
  override get message() {
    return this.code
  }
}

export class RelayFilesystemError extends Schema.TaggedError<RelayFilesystemError>()(
  "RelayFilesystemError",
  {
    code: Schema.String,
    operation: Schema.String,
    reason: Schema.String,
    /**
     * Whether the reason is words the Relay wrote for whoever asked, which
     * Hearth may pass on. False for the system's own text, which names the
     * Relay's paths.
     */
    refusal: Schema.Boolean,
    cause: Schema.optional(Schema.Defect()),
  }
) {
  override get message() {
    return this.reason
  }
}

/**
 * Browsing or changing a database failed. With `refusal`, its reason is
 * written for whoever asked, as the database's own answer to the SQL they
 * ran, and is passed on with that control code; without, it is the Relay's
 * failure.
 */
export class RelayDatabaseBrowserError extends Schema.TaggedError<RelayDatabaseBrowserError>()(
  "RelayDatabaseBrowserError",
  {
    code: Schema.String,
    reason: Schema.String,
    refusal: Schema.optional(
      Schema.Literals(["invalid_input", "operation_refused", "state_conflict"])
    ),
    cause: Schema.optional(Schema.Defect()),
  }
) {
  override get message() {
    return this.reason
  }
}

export class RelayBackupError extends Schema.TaggedError<RelayBackupError>()(
  "RelayBackupError",
  {
    code: Schema.String,
    operation: Schema.String,
    reason: Schema.String,
    exitCode: Schema.optional(Schema.Number),
    cause: Schema.optional(Schema.Defect()),
  }
) {
  override get message() {
    return this.reason
  }
}

export class RelayRemoteFileError extends Schema.TaggedError<RelayRemoteFileError>()(
  "RelayRemoteFileError",
  {
    code: Schema.String,
    source: Schema.String,
    reason: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  }
) {
  override get message() {
    return this.reason
  }
}

export class RelayPortAllocationError extends Schema.TaggedError<RelayPortAllocationError>()(
  "RelayPortAllocationError",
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

export class RelaySystemUpdateError extends Schema.TaggedError<RelaySystemUpdateError>()(
  "RelaySystemUpdateError",
  {
    phase: Schema.String,
    reason: Schema.String,
    cause: Schema.optional(Schema.Defect()),
    rollbackFailures: Schema.Array(Schema.String),
  }
) {
  override get message() {
    return this.rollbackFailures.length === 0
      ? this.reason
      : `${this.reason}. Rollback also failed: ${this.rollbackFailures.join("; ")}`
  }
}
