import { Effect, Option } from "effect"
import { Argument, Command } from "effect/cli"

import {
  listProfilesEffect,
  useProfileEffect,
  type SavedProfile,
} from "../config.js"
import { Url } from "../globals.js"
import { answer, answering, line, tableOr } from "../output.js"
import { signIn, signInFlags, signOut } from "../sign-in.js"

// `kiln profile ...`: the accounts this CLI is signed in to, one profile
// each, and which one commands use. Adding and removing one signs in and
// out exactly as `kiln login` and `kiln logout` do.

const profileName = Argument.String("name").pipe(
  Argument.withDescription("The profile's name")
)

const accountLabel = (profile: SavedProfile) =>
  profile.account ? profile.account.email : "-"

const list = Command.make(
  "list",
  {},
  answering(() =>
    Effect.map(listProfilesEffect(), (saved) =>
      answer(saved, ({ profiles }) =>
        tableOr(
          "No profiles are saved. Add one with `kiln profile add <name>`.",
          ["", "PROFILE", "ACCOUNT", "HEARTH"],
          profiles.map((profile) => [
            profile.active ? "*" : "",
            profile.name,
            accountLabel(profile),
            profile.url,
          ])
        )
      )
    )
  )
).pipe(Command.withDescription("List saved profiles; * marks the one in use"))

const use = Command.make(
  "use",
  { name: profileName },
  answering(({ name }) =>
    Effect.map(useProfileEffect(name), (profile) =>
      answer(profile, () =>
        line(
          `Using profile "${profile.name}"${profile.account ? ` (${profile.account.email})` : ""} on ${profile.url}.`
        )
      )
    )
  )
).pipe(Command.withDescription("Use a saved profile for every command"))

const add = Command.make(
  "add",
  {
    profile: profileName,
    url: Argument.String("url").pipe(
      Argument.withDescription(
        "Its Hearth's URL; the active profile's, or Kiln's when left out"
      ),
      Argument.optional
    ),
    ...signInFlags,
  },
  answering((input) =>
    Effect.gen(function* () {
      return yield* signIn({
        email: input.email,
        name: input.name,
        open: input.open,
        newProfile: true,
        profile: input.profile,
        url: Option.getOrUndefined(Option.orElse(yield* Url, () => input.url)),
      })
    })
  )
).pipe(
  Command.withDescription(
    "Sign in to another account as a new profile, and use it"
  )
)

const remove = Command.make(
  "remove",
  { name: profileName },
  answering(({ name }) => signOut({ profile: name, savedOnly: true }))
).pipe(Command.withDescription("Sign out of a profile and forget it"))

export const profile = Command.make("profile").pipe(
  Command.withDescription("Switch, add and remove signed-in accounts"),
  Command.withSubcommands([list, use, add, remove])
)
