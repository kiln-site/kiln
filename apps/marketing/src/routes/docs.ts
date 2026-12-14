import { createFileRoute } from "@tanstack/react-router"
import { DEFAULT_KILN_GIT_REPO } from "@workspace/contracts"

import { installCommand, safeOrigin } from "~/lib/site-origin"

// One response for browsers, curl and agents, even through a shared cache.
function guide(request: Request) {
  const site =
    safeOrigin(process.env.KILN_SITE_URL) ??
    safeOrigin(request.url) ??
    "https://kiln.site"
  return `Kiln quick start

Self-host Kiln on Linux
  ${installCommand(site)}

Install just the CLI on Linux or macOS
  ${installCommand(site, true)}

Or use npm with Node.js 20+
  npm install --global kiln-cli

Run kiln about for the installed version, documentation and source.

kiln skill show apps         Read the App deployment guide offline
kiln skill install           Install the agent skill in this project
kiln skill install --global  Install it for your user account

Self-hosting guide  ${DEFAULT_KILN_GIT_REPO}/blob/main/docs/self-hosting.md
Source code         ${DEFAULT_KILN_GIT_REPO}
`
}

export const Route = createFileRoute("/docs")({
  server: {
    handlers: {
      GET: ({ request }) =>
        new Response(guide(request), {
          headers: {
            "Content-Type": "text/plain; charset=utf-8",
            "Cache-Control": "public, max-age=300, no-transform",
            "X-Content-Type-Options": "nosniff",
          },
        }),
    },
  },
})
