import {
  isKilnNightlyVersion,
  isKilnReleaseVersion,
} from "@workspace/contracts"
import { Effect, Option } from "effect"
import { Argument, Command } from "effect/cli"

import { cliGitRepository, cliRelease, cliVersion } from "../distribution.js"
import { answer, answering, lines } from "../output.js"
import { guides, skillBundle } from "../skill-bundle.js"

const topics = Object.keys(guides) as Array<keyof typeof guides>

export const about = Command.make(
  "about",
  {},
  answering(() =>
    Effect.sync(() => {
      const release = cliRelease && isKilnReleaseVersion(cliRelease)
      const ref = release ? `v${cliVersion}` : "main"
      const channel = release
        ? isKilnNightlyVersion(cliVersion)
          ? "nightly"
          : "stable"
        : "development"
      const { version, digest } = skillBundle()
      return answer(
        {
          version,
          channel,
          repository: cliGitRepository,
          source: `${cliGitRepository}/tree/${ref}`,
          docs: `${cliGitRepository}/blob/${ref}/apps/cli/README.md`,
          kilnFile: `${cliGitRepository}/blob/${ref}/docs/kiln-file.md`,
          skill: { version, digest, topics },
        },
        (info) =>
          lines([
            `Kiln CLI ${version} (${channel})`,
            "Read the offline guide with `kiln skill show` or `kiln skill show apps`.",
            `Topics: ${topics.join(", ")}`,
            `CLI reference: ${info.docs}`,
            `Kiln file: ${info.kilnFile}`,
            `Source: ${info.source}`,
          ])
      )
    })
  )
).pipe(
  Command.withDescription("Show the CLI version, guides and source repository")
)

const show = Command.make(
  "show",
  {
    topic: Argument.Literals("topic", topics).pipe(
      Argument.withDescription("Guide to read, defaulting to the overview"),
      Argument.optional
    ),
  },
  answering(({ topic }) => {
    const name = Option.getOrElse(topic, () => "overview" as const)
    return Effect.succeed(
      answer(
        { topic: name, version: cliVersion, content: guides[name] },
        ({ content }) => content
      )
    )
  })
).pipe(
  Command.withDescription(
    "Read the bundled Kiln agent skill or one topic offline"
  )
)

export const skill = Command.make("skill").pipe(
  Command.withDescription("Read the Kiln CLI skill for coding agents"),
  Command.withSubcommands([show])
)
