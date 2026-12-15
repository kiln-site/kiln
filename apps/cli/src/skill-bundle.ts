import { createHash } from "node:crypto"

import overview from "../../../.agents/skills/kiln-cli/SKILL.md" with { type: "text" }
import metadata from "../../../.agents/skills/kiln-cli/agents/openai.yaml" with { type: "text" }
import apps from "../../../.agents/skills/kiln-cli/references/apps.md" with { type: "text" }
import backups from "../../../.agents/skills/kiln-cli/references/backups.md" with { type: "text" }
import bricks from "../../../.agents/skills/kiln-cli/references/bricks.md" with { type: "text" }
import databases from "../../../.agents/skills/kiln-cli/references/databases.md" with { type: "text" }
import files from "../../../.agents/skills/kiln-cli/references/files.md" with { type: "text" }
import hearth from "../../../.agents/skills/kiln-cli/references/hearth.md" with { type: "text" }
import instances from "../../../.agents/skills/kiln-cli/references/instances.md" with { type: "text" }
import logs from "../../../.agents/skills/kiln-cli/references/logs.md" with { type: "text" }
import moves from "../../../.agents/skills/kiln-cli/references/moves.md" with { type: "text" }
import networking from "../../../.agents/skills/kiln-cli/references/networking.md" with { type: "text" }
import relays from "../../../.agents/skills/kiln-cli/references/relays.md" with { type: "text" }
import servers from "../../../.agents/skills/kiln-cli/references/servers.md" with { type: "text" }
import setup from "../../../.agents/skills/kiln-cli/references/setup.md" with { type: "text" }
import storage from "../../../.agents/skills/kiln-cli/references/storage.md" with { type: "text" }
import troubleshooting from "../../../.agents/skills/kiln-cli/references/troubleshooting.md" with { type: "text" }
import { cliVersion } from "./distribution.js"

// Bun embeds the text in the executable. Vite's raw imports read the same
// sources in tests. Only the listed topics can be installed or displayed.
export const guides = {
  overview,
  apps,
  backups,
  bricks,
  databases,
  files,
  hearth,
  instances,
  logs,
  moves,
  networking,
  relays,
  servers,
  setup,
  storage,
  troubleshooting,
}

export interface SkillBundle {
  readonly version: string
  readonly files: Readonly<Record<string, string>>
  readonly digest: string
}

export function skillDigest(files: SkillBundle["files"]): string {
  const entries = Object.entries(files).sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0
  )
  return createHash("sha256").update(JSON.stringify(entries)).digest("hex")
}

export function skillBundle(): SkillBundle {
  const { overview, ...topics } = guides
  const files = {
    "SKILL.md": overview,
    "agents/openai.yaml": metadata,
    ...Object.fromEntries(
      Object.entries(topics).map(([name, content]) => [
        `references/${name}.md`,
        content,
      ])
    ),
  }
  return { version: cliVersion, files, digest: skillDigest(files) }
}
