const EXPECTED_ERROR_TAGS = new Set([
  "AuthenticationError",
  "DomainConfigurationError",
  // An ID that names no instance, as one mistyped or never made.
  "InstanceNotFoundError",
  // A request its target can't take, said to whoever asked.
  "InvalidRequestError",
  // A Kiln file that can't be used, said to whoever wrote it.
  "KilnFileError",
  // A person's change refused while something else changes what it would:
  // they're told what, and counted by hearth.operation.refused.
  "OperationBusyError",
  "PasswordAttemptsError",
  "PermissionDeniedError",
  "ResourceBeingDeletedError",
  "ResourceDeletionConflictError",
  "ResourceNotFoundError",
  // A request its target's state doesn't allow now, said to whoever asked.
  "StateConflictError",
])

/** Outcomes the app handles on purpose, so they are not reported as errors. */
export function isExpectedAppError(value: unknown): boolean {
  if (typeof value !== "object" || value === null) {
    return false
  }
  if ("name" in value && value.name === "AbortError") return true
  if (!("_tag" in value)) return false
  if (typeof value._tag !== "string") return false
  if (EXPECTED_ERROR_TAGS.has(value._tag)) return true
  if (
    value._tag === "RelayUnavailableError" &&
    "code" in value &&
    // The Relay refused a change it mustn't make now, as to a resource being
    // deleted or one an unfinished restore fences, as it should.
    (value.code === "operation_refused" ||
      // A request it can't do as asked, or about something it hasn't.
      value.code === "invalid_input" ||
      value.code === "file_too_large" ||
      value.code === "not_found" ||
      value.code === "state_conflict" ||
      // A browser asked of a Relay that is away, as while it restarts.
      value.code === "browser_authorization_not_connected")
  ) {
    return true
  }
  if (value._tag !== "RelayResponseError" || !("status" in value)) return false
  return typeof value.status === "number" && value.status < 500
}
