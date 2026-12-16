import { spawn } from "node:child_process"
import { arch, hostname, platform } from "node:os"

import {
  cliAccountHintSchema,
  cliDeviceCodeResponseSchema,
  cliDeviceTokenResponseSchema,
  type CliDeviceCodeResponse,
} from "@workspace/contracts"
import { Effect, Option, Result, Stdio } from "effect"
import { Flag } from "effect/cli"
import { HttpClientRequest } from "effect/http"

import { Hearth, hearthApi, requestOutsideApi } from "./api.js"
import {
  listProfilesEffect,
  removeSessionEffect,
  resolveLoginTargetEffect,
  resolveSessionEffect,
  saveSessionEffect,
} from "./config.js"
import { commandError, exitCodes, usageError } from "./errors.js"
import { Json } from "./globals.js"
import { answer, lines, writeErr, writeOut } from "./output.js"
import { offerTrust, interactiveTrust } from "./tunnel-trust.js"

// Signing a profile in and out, once, for every command that does:
// `kiln login` and `kiln profile add` sign in the same way, and
// `kiln logout` and `kiln profile remove` sign out the same way. Signing
// in uses Hearth's device flow, which is not part of the CLI API.

/** The flags every way of signing in takes. */
export const signInFlags = {
  name: Flag.String("name").pipe(
    Flag.withDescription("Name this CLI credential"),
    Flag.optional
  ),
  open: Flag.Boolean("open").pipe(
    Flag.withDescription("Open a browser to approve the sign-in"),
    Flag.withDefault(true)
  ),
  email: Flag.String("email").pipe(
    Flag.withDescription(
      "The account you mean to sign in as, which Hearth's page chooses first"
    ),
    Flag.optional
  ),
}

export interface SignIn {
  readonly email: Option.Option<string>
  readonly name: Option.Option<string>
  readonly open: boolean
  /** Only a profile that isn't saved yet, as when adding one. */
  readonly newProfile?: boolean
  readonly profile?: string | undefined
  readonly url?: string | undefined
}

export const signIn = Effect.fn("cli.signIn")(function* (input: SignIn) {
  const accountHint = yield* parseAccountHint(input.email)
  const target = yield* resolveLoginTargetEffect({
    ...(input.profile ? { profile: input.profile } : {}),
    ...(input.url ? { url: input.url } : {}),
  })
  if (input.newProfile && target.existing) {
    return yield* commandError({
      code: "profile_exists",
      exitCode: exitCodes.usage,
      message: `Profile "${target.profile}" already exists. Sign in to it again with \`kiln login --profile ${target.profile}\`, or remove it with \`kiln profile remove ${target.profile}\`.`,
    })
  }
  const name = Option.getOrElse(
    Option.filter(
      Option.map(input.name, (value) => value.trim()),
      (value) => value !== ""
    ),
    () => `${hostname()} (${platform()}/${arch()})`
  )
  const device = yield* requestOutsideApi(
    HttpClientRequest.post(`${target.url}/api/cli/auth/device`).pipe(
      HttpClientRequest.bodyJsonUnsafe({
        name,
        ...(accountHint ? { accountHint } : {}),
      })
    ),
    cliDeviceCodeResponseSchema
  )
  // Signing in can't go on without these. With --json, stdout is for the
  // answer alone, so they are one JSON line on stderr, before any error.
  yield* (yield* Json)
    ? writeErr(
        `${JSON.stringify({
          signIn: {
            url: device.verificationUriComplete,
            code: device.userCode,
          },
        })}\n`
      )
    : writeOut(
        lines([
          `Signing in to ${target.url} with profile "${target.profile}"${accountHint ? ` as ${accountHint}` : ""}.`,
          "Complete sign-in in your browser, where you can choose the account.",
          `URL: ${device.verificationUriComplete}`,
          `Code: ${device.userCode}`,
        ])
      )
  const stdio = yield* Stdio.Stdio
  if (
    input.open &&
    (yield* stdio.stdinIsTerminal) &&
    (yield* stdio.stdoutIsTerminal)
  ) {
    yield* openBrowser(device.verificationUriComplete)
  }
  const token = yield* pollForToken(target.url, device)
  const saved = yield* saveSessionEffect({
    account: token.account,
    profile: target.profile,
    token: token.accessToken,
    url: target.url,
  })
  if (yield* interactiveTrust) {
    const session = {
      profile: target.profile,
      url: target.url,
      token: token.accessToken,
    }
    const api = yield* hearthApi(session)
    yield* offerTrust().pipe(Effect.provideService(Hearth, { api, session }))
  }
  // The hint only chose which account the page offered first.
  const otherAccount =
    accountHint !== undefined &&
    accountHint.toLowerCase() !== token.account.email.toLowerCase()
  return answer(
    {
      profile: target.profile,
      url: target.url,
      account: token.account,
      credential: token.credential,
      storage: saved.protected ? saved.credentialManager : "file",
    },
    () =>
      lines([
        `Logged in to ${target.url} as ${token.account.name} <${token.account.email}> with profile "${target.profile}".`,
        ...(otherAccount
          ? [
              `Note: You asked for ${accountHint}; the browser chose this account.`,
            ]
          : []),
        saved.protected
          ? `Credential stored in ${saved.credentialManagerLabel}.`
          : saved.fallbackReason === "manager-failed"
            ? `Warning: ${saved.credentialManagerLabel} could not store the credential; it is stored in the owner-only Kiln config file.`
            : "Warning: No system credential manager is available; the credential is stored in the owner-only Kiln config file.",
      ])
  )
})

/**
 * Signs a profile out: revokes its credential where Hearth can still be
 * reached, and forgets the profile either way.
 */
export const signOut = Effect.fn("cli.signOut")(function* (chosen: {
  profile?: string
  /** Revoke only the profile's own credential, never KILN_TOKEN's. */
  savedOnly?: boolean
  token?: string
  url?: string
}) {
  const session = yield* resolveSessionEffect({
    ...chosen,
    migrateStoredCredential: false,
  }).pipe(Effect.option)
  // Revoking is best effort: the profile goes either way.
  if (Option.isSome(session)) {
    yield* hearthApi(session.value).pipe(
      Effect.flatMap((api) => api.account.revoke()),
      Effect.ignore
    )
  }
  const result = yield* removeSessionEffect(chosen.profile)
  const { activeProfile, profiles } = yield* listProfilesEffect()
  // Signing out of the active profile leaves no profile in use: say which
  // could be, rather than choosing one.
  const others =
    result.removed && result.profile === activeProfile
      ? profiles.map((profile) => profile.name)
      : []
  return answer(result, () =>
    lines([
      result.removed
        ? `Logged out of profile "${result.profile}".`
        : `Profile "${result.profile}" was not logged in.`,
      ...(result.removed && !result.credentialRemoved
        ? [
            "Warning: The profile was removed, but its system credential could not be deleted.",
          ]
        : []),
      ...(others.length > 0
        ? [
            `Choose another profile with \`kiln profile use <name>\`: ${others.join(", ")}.`,
          ]
        : []),
    ])
  )
})

const parseAccountHint = Effect.fnUntraced(function* (
  email: Option.Option<string>
) {
  if (Option.isNone(email)) return undefined
  const parsed = cliAccountHintSchema.safeParse(email.value.trim())
  if (!parsed.success) {
    return yield* usageError("--email takes the account's email address.")
  }
  return parsed.data
})

const pollForToken = Effect.fn("cli.login.poll")(function* (
  url: string,
  device: CliDeviceCodeResponse
) {
  let delaySeconds = device.interval
  for (;;) {
    yield* Effect.sleep(`${delaySeconds} seconds`)
    const attempt = yield* Effect.result(
      requestOutsideApi(
        HttpClientRequest.post(`${url}/api/cli/auth/token`).pipe(
          HttpClientRequest.bodyJsonUnsafe({ deviceCode: device.deviceCode })
        ),
        cliDeviceTokenResponseSchema
      )
    )
    if (Result.isSuccess(attempt)) return attempt.success
    if (attempt.failure.code === "authorization_pending") continue
    if (attempt.failure.code === "slow_down") {
      delaySeconds = Math.min(delaySeconds + 2, 15)
      continue
    }
    return yield* attempt.failure
  }
})

// Best effort: the URL is printed for when no browser opens.
const openBrowser = (url: string) =>
  Effect.try(() => {
    const command =
      process.platform === "darwin"
        ? "open"
        : process.platform === "win32"
          ? "cmd"
          : "xdg-open"
    const parameters =
      process.platform === "win32" ? ["/c", "start", "", url] : [url]
    const child = spawn(command, parameters, {
      detached: true,
      stdio: "ignore",
    })
    child.on("error", () => undefined)
    child.unref()
  }).pipe(Effect.ignore)
