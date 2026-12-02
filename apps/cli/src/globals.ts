import { Flag, GlobalFlag } from "effect/cli"

// What every command takes, wherever it appears on the command line.

export const Profile = GlobalFlag.Setting("profile")({
  flag: Flag.String("profile").pipe(
    Flag.withDescription("Use a named profile"),
    Flag.optional
  ),
})

export const Url = GlobalFlag.Setting("url")({
  flag: Flag.String("url").pipe(
    Flag.withDescription("Use a specific Kiln or Hearth URL (KILN_URL)"),
    Flag.optional
  ),
})

export const Token = GlobalFlag.Setting("token")({
  flag: Flag.String("token").pipe(
    Flag.withDescription("Use a token without saving it (KILN_TOKEN)"),
    Flag.optional
  ),
})

export const Json = GlobalFlag.Setting("json")({
  flag: Flag.Boolean("json").pipe(
    Flag.withDescription(
      "Print one JSON document on stdout, and errors as JSON on stderr"
    ),
    Flag.withDefault(false)
  ),
})

export const globalFlags = [Profile, Url, Token, Json] as const
