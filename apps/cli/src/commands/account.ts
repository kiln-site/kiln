import { Effect, Option } from "effect"
import { Argument, Command } from "effect/cli"

import { asking, Hearth, selected } from "../api.js"
import { Profile, Url } from "../globals.js"
import { answer, answering, line, lines } from "../output.js"
import { signIn, signInFlags, signOut } from "../sign-in.js"
import { updateCliEffect } from "../update.js"

// `kiln login`, `logout`, `whoami` and `update`. Signing in and out is
// `kiln profile add` and `remove`'s too, so both live in ../sign-in.ts.

const login = Command.make(
  "login",
  {
    url: Argument.String("url").pipe(
      Argument.withDescription(
        "Your Hearth's URL; the profile's, or else the active profile's, or Kiln's when left out"
      ),
      Argument.optional
    ),
    ...signInFlags,
  },
  answering((input) =>
    Effect.gen(function* () {
      return yield* signIn({
        ...input,
        profile: Option.getOrUndefined(yield* Profile),
        url: Option.getOrUndefined(Option.orElse(yield* Url, () => input.url)),
      })
    })
  )
).pipe(Command.withDescription("Sign in to Kiln or your Hearth"))

const logout = Command.make(
  "logout",
  {},
  answering(() => Effect.flatMap(selected, signOut))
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
