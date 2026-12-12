import {
  compareKilnReleaseVersions,
  isKilnNightlyVersion,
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
  "http_415",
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
  const order = compareKilnReleaseVersions(cliVersion, hearth)
  if (order === 0) return null
  // The error may have another cause, such as a mistyped ID.
  const versions = `Hearth runs Kiln ${hearth} and this CLI is ${cliVersion}, which may be why.`
  // `kiln update` keeps to the CLI's channel, stable or nightly.
  if (
    order === -1 &&
    isKilnNightlyVersion(cliVersion) === isKilnNightlyVersion(hearth)
  ) {
    return `${versions} Run \`kiln update\`.`
  }
  if (order === 1) {
    return `${versions} Update Hearth, or install the CLI of its version.`
  }
  return `${versions} Install the CLI of Hearth's version.`
}
