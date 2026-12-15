import {
  compareKilnReleaseVersions,
  isKilnNightlyVersion,
  isKilnReleaseVersion,
  kilnVersionHeader,
} from "@workspace/contracts"
import { Context, Effect, Layer, Option, Ref } from "effect"

import { cliVersion } from "./distribution.js"

// One CLI invocation can make several requests, even reconnect an open
// stream. Record the version Hearth reports and give advice only once.
interface State {
  readonly version?: string
  readonly shown: boolean
}

export class HearthVersion extends Context.Service<
  HearthVersion,
  Ref.Ref<State>
>()("kiln-cli/hearth-version/HearthVersion") {
  static readonly layer = Layer.effect(
    HearthVersion,
    Ref.make<State>({ shown: false })
  )
}

// An open stream may never finish or print a line. Its handler can show
// the hint as soon as the response arrives, even on a quiet connection.
export const OnStreamResponse = Context.Reference<Effect.Effect<void>>(
  "kiln-cli/hearth-version/OnStreamResponse",
  { defaultValue: () => Effect.void }
)

export const noteHearthVersion = (
  headers: Readonly<Record<string, string | undefined>>
) =>
  Effect.gen(function* () {
    // Shown on the terminal, so only a version, never other header text.
    const version = headers[kilnVersionHeader]?.trim()
    if (!isKilnReleaseVersion(version)) return
    const service = yield* Effect.serviceOption(HearthVersion)
    if (Option.isNone(service)) return
    yield* Ref.update(service.value, (state) =>
      state.shown ? state : { version, shown: false }
    )
    yield* Effect.flatten(OnStreamResponse)
  })

// Errors that can result from an incompatible API, whichever side is newer.
const mismatchCodes = new Set([
  "invalid_response",
  "invalid_request",
  "not_found",
  "http_400",
  "http_404",
  "http_405",
  "http_415",
])

/** Only a possible API mismatch adds a hint to an existing JSON error. */
export const takeVersionHint = (json: boolean, errorCode?: string) =>
  Effect.gen(function* () {
    const mismatch = errorCode !== undefined && mismatchCodes.has(errorCode)
    if (json && !mismatch) return null
    const service = yield* Effect.serviceOption(HearthVersion)
    if (Option.isNone(service)) return null
    return yield* Ref.modify(service.value, (state) => {
      if (state.shown || !state.version) return [null, state]
      const hint = versionHint(state.version, mismatch)
      return [hint, hint ? { shown: true } : state]
    })
  })

function versionHint(hearth: string, mismatch: boolean): string | null {
  const order = compareKilnReleaseVersions(cliVersion, hearth)
  const versions = `Hearth runs Kiln ${hearth} and this CLI is ${cliVersion}.`
  if (order === 1 && mismatch) {
    return `${versions} Update Hearth, or install the CLI of its version.`
  }
  if (order !== -1) return null
  // `kiln update` keeps to the CLI's channel, stable or nightly.
  return isKilnNightlyVersion(cliVersion) === isKilnNightlyVersion(hearth)
    ? `${versions} Run \`kiln update\`.`
    : `${versions} Install the CLI of Hearth's version.`
}
