import {
  isKilnNightlyVersion,
  isKilnReleaseVersion,
} from "@workspace/contracts"
import { Effect, Option } from "effect"
import { Argument, Command, Flag } from "effect/cli"

import { cliGitRepository, cliRelease, cliVersion } from "../distribution.js"
import { answer, answering, lines } from "../output.js"
import { guides, skillBundle } from "../skill-bundle.js"
import { manageSkill, type SkillResult } from "../skill-install.js"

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
            "Run `kiln skill install` in a project or add --global for all projects.",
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

const global = Flag.Boolean("global").pipe(
  Flag.withDefault(false),
  Flag.withDescription(
    "Use your home directory instead of the current directory"
  )
)
const dryRun = Flag.Boolean("dry-run").pipe(
  Flag.withDefault(false),
  Flag.withDescription(
    "Preview the destination and its current state without writing"
  )
)

function describeSkill(result: SkillResult) {
  const { state, scope, installedVersion, version, links, changed } = result
  const suffix = scope === "global" ? " --global" : ""
  const advice = {
    current: changed
      ? "Start a new agent session to load the skill."
      : links.some((link) => link.state === "missing")
        ? `Run \`kiln skill install${suffix}\` to add missing links.`
        : "",
    missing: `Run \`kiln skill install${suffix}\` to install the bundled skill.`,
    outdated: `Run \`kiln skill update${suffix}\` to match this CLI.`,
    modified: `Local edits detected. Kiln will leave this copy untouched. Back up your changes and move it elsewhere, then run \`kiln skill install${suffix}\`.`,
    unmanaged: `Another tool installed this copy. Kiln will leave it untouched. To let Kiln manage it, remove it with that tool, such as \`npx skills remove kiln-cli${suffix}\`, then run \`kiln skill install${suffix}\`.`,
  }
  return lines([
    `Kiln CLI skill (${scope}): ${state}`,
    `Bundled: ${version}`,
    ...(installedVersion ? [`Installed: ${installedVersion}`] : []),
    `Path: ${result.path}`,
    ...links.map((link) => `${link.state}: ${link.path}`),
    ...(result.dryRun ? ["Preview only. No files changed."] : []),
    ...(advice[state] ? [advice[state]] : []),
  ])
}

const manage = (action: "status" | "install" | "update") =>
  answering(
    ({ global, dryRun = false }: { global: boolean; dryRun?: boolean }) =>
      manageSkill(action, { global, dryRun }, skillBundle()).pipe(
        Effect.map((result) => answer(result, describeSkill))
      )
  )

const status = Command.make("status", { global }, manage("status")).pipe(
  Command.withDescription(
    "Check the installed skill against this CLI and list agent links"
  )
)
const install = Command.make(
  "install",
  { global, dryRun },
  manage("install")
).pipe(
  Command.withDescription(
    "Install the bundled skill in .agents/skills and link it for coding agents"
  )
)
const update = Command.make(
  "update",
  { global, dryRun },
  manage("update")
).pipe(
  Command.withDescription(
    "Refresh an unmodified Kiln-managed skill from this executable"
  )
)

export const skill = Command.make("skill").pipe(
  Command.withDescription(
    "Read, install or update the Kiln CLI skill for coding agents"
  ),
  Command.withSubcommands([show, status, install, update])
)
