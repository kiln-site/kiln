import {
  compareKilnReleaseVersions,
  isKilnReleaseVersion,
  kilnVersionHeader,
} from "@workspace/contracts"
import { Context, Effect, Layer, Option, Ref } from "effect"

import { cliVersion } from "./distribution.js"
import { commandError, type CliCommandError } from "./errors.js"

// Hearth and the CLI are released together, and nothing tells one's API to
// the other's version. A CLI of another version than Hearth sees it only as
// a failure: an answer it can't read, a request Hearth refuses as invalid,
// or an endpoint one of them doesn't have. Hearth names its version on each
// answer (`kilnVersionHeader`), and a failure of that kind says which side
// to update.

/**
 * The Kiln version Hearth named on its latest answer to this command, if
 * it named one. Each run of the command line has its own.
 */
export class HearthVersion extends Context.Service<
  HearthVersion,
  Ref.Ref<Option.Option<string>>
>()("kiln-cli/hearth-version/HearthVersion") {
  static readonly layer = Layer.effect(
    HearthVersion,
    Ref.make(Option.none<string>())
  )
}

/** Notes the version an answer of Hearth's names, or that it named none. */
export const noteHearthVersion = (
  headers: Readonly<Record<string, string | undefined>>
) =>
  Effect.serviceOption(HearthVersion).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.void,
        onSome: (version) =>
          Ref.set(
            version,
            // Shown on the terminal, so only a version, never other text.
            Option.liftPredicate(
              headers[kilnVersionHeader],
              isKilnReleaseVersion
            )
          ),
      })
    )
  )

// What a CLI and Hearth of different versions fail with.
const mismatchCodes = new Set([
  "invalid_response",
  "invalid_request",
  "not_found",
  "http_400",
  "http_404",
  "http_405",
])

/**
 * `error`, saying which to update when Hearth runs another Kiln version
 * than this CLI and the error is one that difference causes.
 */
export const withVersionHint = (error: CliCommandError) =>
  Effect.serviceOption(HearthVersion).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.succeed(Option.none<string>()),
        onSome: Ref.get,
      })
    ),
    Effect.map((hearth) => {
      if (Option.isNone(hearth) || !mismatchCodes.has(error.code)) return error
      const hint = versionHint(hearth.value)
      return hint === null
        ? error
        : commandError({
            code: error.code,
            message: error.message,
            retryable: error.retryable,
            exitCode: error.exitCode,
            hint: error.hint ? `${hint} ${error.hint}` : hint,
            ...(error.requestId === undefined
              ? {}
              : { requestId: error.requestId }),
            ...(error.detail === undefined ? {} : { detail: error.detail }),
            ...(error.cause === undefined ? {} : { cause: error.cause }),
          })
    })
  )

function versionHint(hearth: string): string | null {
  switch (compareKilnReleaseVersions(cliVersion, hearth)) {
    case 0:
      return null
    case -1:
      return `Hearth runs Kiln ${hearth}, newer than this CLI (${cliVersion}). Run \`kiln update\`.`
    case 1:
      return `This CLI (${cliVersion}) is newer than Hearth, which runs Kiln ${hearth}. Update Hearth, or use the CLI of its version.`
    default:
      return `Hearth runs Kiln ${hearth}, and this CLI is ${cliVersion}. Use the CLI of Hearth's version.`
  }
}
