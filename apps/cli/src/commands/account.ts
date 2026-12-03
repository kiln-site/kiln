import { spawn } from "node:child_process"
import { arch, hostname, platform } from "node:os"

import {
  cliDeviceCodeResponseSchema,
  cliDeviceTokenResponseSchema,
  type CliDeviceCodeResponse,
} from "@workspace/contracts"
import { Effect, Option, Result, Stdio } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { HttpClientRequest } from "effect/http"

import {
  asking,
  Hearth,
  hearthApi,
  requestOutsideApi,
  selected,
} from "../api.js"
import {
  removeSessionEffect,
  resolveLoginTargetEffect,
  resolveSessionEffect,
  saveSessionEffect,
} from "../config.js"
import { Json, Profile, Url } from "../globals.js"
import {
  answer,
  answering,
  line,
  lines,
  writeErr,
  writeOut,
} from "../output.js"
import { updateCliEffect } from "../update.js"

// `kiln login`, `logout`, `whoami` and `update`. Signing in uses Hearth's
// device flow, which is not part of the CLI API.

const login = Command.make(
  "login",
  {
    url: Argument.String("url").pipe(
      Argument.withDescription("Your Hearth's URL; Kiln's when left out"),
      Argument.optional
    ),
    name: Flag.String("name").pipe(
      Flag.withDescription("Name this CLI credential"),
      Flag.optional
    ),
    open: Flag.Boolean("open").pipe(
      Flag.withDescription("Open a browser to approve the sign-in"),
      Flag.withDefault(true)
    ),
  },
  answering((input) =>
    Effect.gen(function* () {
      const profile = Option.getOrUndefined(yield* Profile)
      const url = Option.getOrUndefined(
        Option.orElse(yield* Url, () => input.url)
      )
      const target = yield* resolveLoginTargetEffect({
        ...(profile ? { profile } : {}),
        ...(url ? { url } : {}),
      })
      const name = Option.getOrElse(
        Option.filter(
          Option.map(input.name, (value) => value.trim()),
          (value) => value !== ""
        ),
        () => `${hostname()} (${platform()}/${arch()})`
      )
      const device = yield* requestOutsideApi(
        HttpClientRequest.post(`${target.url}/api/cli/auth/device`).pipe(
          HttpClientRequest.bodyJsonUnsafe({ name })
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
              "Complete sign-in in your browser.",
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
        profile: target.profile,
        token: token.accessToken,
        url: target.url,
      })
      return answer(
        {
          profile: target.profile,
          url: target.url,
          credential: token.credential,
          storage: saved.protected ? saved.credentialManager : "file",
        },
        () =>
          lines([
            `Logged in to ${target.url} with profile "${target.profile}".`,
            saved.protected
              ? `Credential stored in ${saved.credentialManagerLabel}.`
              : saved.fallbackReason === "manager-failed"
                ? `Warning: ${saved.credentialManagerLabel} could not store the credential; it is stored in the owner-only Kiln config file.`
                : "Warning: No system credential manager is available; the credential is stored in the owner-only Kiln config file.",
          ])
      )
    })
  )
).pipe(Command.withDescription("Sign in to Kiln or your Hearth"))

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

const logout = Command.make(
  "logout",
  {},
  answering(() =>
    Effect.gen(function* () {
      const chosen = yield* selected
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
        ])
      )
    })
  )
).pipe(Command.withDescription("Sign out of the selected profile"))

const whoami = Command.make(
  "whoami",
  {},
  asking(() =>
    Effect.gen(function* () {
      const { api, session } = yield* Hearth
      const found = yield* api.account.whoami()
      return answer(found, ({ credential, user }) =>
        lines([
          `Name: ${user.name}`,
          `Email: ${user.email}`,
          `Access: ${credential.mode.replace("_", " ")}`,
          `Profile: ${session.profile}`,
          `Hearth: ${session.url}`,
        ])
      )
    })
  )
).pipe(Command.withDescription("Show who you are signed in as, and where"))

const updating = (hint?: string) =>
  answering(() =>
    Effect.map(updateCliEffect(), (result) =>
      answer(
        result,
        () =>
          lines([
            result.updated
              ? `Kiln CLI updated to ${result.version}.`
              : `Kiln CLI ${result.version} is already up to date.`,
          ]),
        undefined,
        hint === undefined ? undefined : () => line(hint)
      )
    )
  )

const update = Command.make("update", {}, updating()).pipe(
  Command.withDescription("Update the Kiln CLI itself")
)

// What other tools call it. It updates all the same, says the command's
// name, and is left out of help so there is one way to learn.
const upgrade = Command.make(
  "upgrade",
  {},
  updating("Hint: This command is `kiln update`. Use that name next time.")
).pipe(
  Command.withDescription("Update the Kiln CLI itself, as `kiln update` does"),
  Command.unlisted
)

export const accountCommands = [login, logout, whoami, update, upgrade] as const
