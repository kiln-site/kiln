import { resolveKilnGitRepository } from "@workspace/contracts"
import release from "../../../release.json" with { type: "json" }

export const cliRelease = process.env.KILN_VERSION?.trim()
export const cliVersion = cliRelease || release.releaseLine
export const cliGitRepository = resolveKilnGitRepository(
  process.env.KILN_GIT_REPO
)
export const cliDefaultUrl =
  process.env.KILN_CLI_DEFAULT_URL ?? "https://kiln.site"
