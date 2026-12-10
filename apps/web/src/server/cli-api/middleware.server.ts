import { randomUUID } from "node:crypto"

import {
  CliAuthentication,
  CliCaller,
  CliChanges,
  CliForbidden,
  CliRequests,
  type CliConflict,
  type CliInvalid,
  type CliRelayUnavailable,
  CliUnexpected,
  cliErrors,
  type CliError,
} from "@workspace/contracts"
import { logException } from "@workspace/telemetry"
import { Cause, Effect, Layer, Redacted } from "effect"

import {
  authenticateCliTokenEffect,
  type CliPrincipal,
} from "@/effect/cli-access"
import { Database } from "@/effect/database"
import { isExpectedAppError } from "@/observability/error-policy"

import { cliRefusal, cliRelayFailure, refusals } from "./errors.server"

type Fields = Pick<
  CliError,
  "message" | "retryable" | "detail" | "requestId"
> & {
  readonly reason?:
    | CliInvalid["reason"]
    | CliConflict["reason"]
    | CliRelayUnavailable["reason"]
}
const errorClasses = Object.fromEntries(
  cliErrors.map((error) => [error.identifier, error])
) as unknown as Record<CliError["_tag"], new (fields: Fields) => CliError>

const withRequestId = (error: CliError, requestId: string): CliError =>
  new errorClasses[error._tag]({
    message: error.message,
    retryable: error.retryable,
    ...(error.detail ? { detail: error.detail } : {}),
    ...("reason" in error && error.reason
      ? { reason: error.reason }
      : {}),
    requestId,
  })

/**
 * Every request's outermost step: one span named for its endpoint, and
 * whatever it fails with leaves as one of the API's typed errors carrying
 * this request's ID, which the span carries too. Anything that isn't a
 * refusal is reported, as Hearth reports what `runAppEffect` runs, and
 * answered as `CliUnexpected` (or, a Relay's own failure, as the Relay's),
 * never with its own text.
 */
const requests = Layer.succeed(
  CliRequests,
  (httpEffect, { endpoint, group }) => {
    const name = `CliApi.${group.identifier}.${endpoint.identifier}`
    // Built once per endpoint; each request draws its own ID as it runs.
    return Effect.suspend(() => {
      const requestId = randomUUID()
      return httpEffect.pipe(
        Effect.catchCause((cause) => {
          // The CLI hung up: there is no one left to answer.
          if (Cause.hasInterruptsOnly(cause)) return Effect.interrupt
          const failure = Cause.squash(cause)
          const refusal = cliRefusal(failure)
          return (
            refusal
              ? Effect.succeed(refusal)
              : (isExpectedAppError(failure)
                  ? Effect.void
                  : logException(failure, { operation: name })
                ).pipe(
                  Effect.as(
                    cliRelayFailure(failure) ??
                      new CliUnexpected({
                        message: "Hearth could not complete the request.",
                        retryable: false,
                      })
                  )
                )
          ).pipe(
            Effect.flatMap((error) =>
              Effect.fail(withRequestId(error, requestId))
            )
          )
        }),
        Effect.withSpan(name, {
          attributes: { "kiln.cli.request_id": requestId },
        })
      )
    })
  }
)

/** Authenticates the credential and gives the endpoint its caller. */
const authentication = Layer.effect(
  CliAuthentication,
  Effect.gen(function* () {
    const database = yield* Database
    return CliAuthentication.of({
      bearer: (httpEffect, { credential }) =>
        authenticateCliTokenEffect(Redacted.value(credential)).pipe(
          Effect.provideService(Database, database),
          refusals,
          Effect.tap((caller) =>
            Effect.annotateCurrentSpan({
              "kiln.cli.credential_id": caller.credentialId,
              "user.id": caller.user.id,
            })
          ),
          Effect.flatMap((caller) =>
            Effect.provideService(httpEffect, CliCaller, caller)
          )
        ),
    })
  })
)

/** Refuses a read-only credential anything marked as changing something. */
const changes = Layer.succeed(CliChanges, (httpEffect) =>
  Effect.gen(function* () {
    const caller = yield* CliCaller
    if (caller.mode === "read_only") {
      return yield* new CliForbidden({
        message: "This CLI is linked with read-only access.",
        retryable: false,
      })
    }
    return yield* httpEffect
  })
)

/** The CLI API's middleware, as Hearth runs it. */
export const CliApiMiddlewareLive = Layer.mergeAll(
  requests,
  authentication,
  changes
)

/**
 * The caller as Hearth authenticated them, their whole account included:
 * the authentication above gives every request the principal it loaded,
 * though the API's definition, which the CLI shares, names only what the
 * CLI is shown of it.
 */
export const cliPrincipal = Effect.service(CliCaller) as Effect.Effect<
  CliPrincipal,
  never,
  CliCaller
>
