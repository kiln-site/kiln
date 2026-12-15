import { createFileRoute } from "@tanstack/react-router"
import { DEFAULT_KILN_GIT_REPO, KILN_FILE_FORMAT } from "@workspace/contracts"

import { installSiteUrl } from "~/lib/site-config"
import { installCommand } from "~/lib/site-origin"

// One response for browsers, curl and agents, even through a shared cache.
function guide(site: string) {
  return `Kiln quick start

Self-host Kiln on Linux
  ${installCommand(site)}

Install just the CLI on Linux or macOS
  ${installCommand(site, "--cli")}

Or use npm with Node.js 20+
  npm install --global kiln-cli

Install the coding agent skill in this project on Linux or macOS
  ${installCommand(site, "--skill")}
  Add --cli to install both or --global for a user-wide skill.

Run kiln about for the installed version, documentation and source.

kiln skill show apps         Read the App deployment guide offline
kiln skill show hearth       Find panel features and setup steps
kiln skill install           Install the agent skill in this project
kiln skill install --global  Install it for your user account

Deploy a GitHub App with a Kiln file (kiln.yaml)

Save kiln.yaml beside the Dockerfile at the repository root. This example
assumes the app listens on 0.0.0.0:3000. Replace app.example.com with your
hostname and set targetPort to your container's port. Omit routes for a worker.

\`\`\`yaml
format: ${KILN_FILE_FORMAT}
build:
  type: dockerfile
  path: Dockerfile
routes:
  - hostname: app.example.com
    targetPort: 3000
\`\`\`

Push both files to main. After kiln login, use kiln relays list and
kiln sources list to find the IDs. Replace the IDs and repository below.

  kiln apps create '<relay-id>' --name my-app --repo owner/my-app \\
    --source '<source-id>' --branch main --kiln-file follow

Kiln requests the first deployment and reads kiln.yaml again on each deploy.

Kiln file format    ${DEFAULT_KILN_GIT_REPO}/blob/main/docs/kiln-file.md
App deployment      ${DEFAULT_KILN_GIT_REPO}/blob/main/.agents/skills/kiln-cli/references/apps.md
Self-hosting guide  ${DEFAULT_KILN_GIT_REPO}/blob/main/docs/self-hosting.md
Source code         ${DEFAULT_KILN_GIT_REPO}
`
}

export const Route = createFileRoute("/docs")({
  server: {
    handlers: {
      GET: async () =>
        new Response(guide(await installSiteUrl()), {
          headers: {
            "Content-Type": "text/plain; charset=utf-8",
            "Cache-Control": "public, max-age=300, no-transform",
            "X-Content-Type-Options": "nosniff",
          },
        }),
    },
  },
})
