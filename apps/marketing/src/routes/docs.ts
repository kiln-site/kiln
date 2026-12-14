import { createFileRoute } from "@tanstack/react-router"
import { DEFAULT_KILN_GIT_REPO } from "@workspace/contracts"

// One response for browsers, curl and agents, even through a shared cache.
const guide = `Kiln CLI and agent skills

Install the CLI with npm install --global kiln-cli (Node.js 20+).
Run kiln about for the installed version, documentation and source.

kiln skill show apps         Read the App deployment guide offline
kiln skill install           Install the agent skill in this project
kiln skill install --global  Install it for your user account

Self-hosting guide  ${DEFAULT_KILN_GIT_REPO}/blob/main/docs/self-hosting.md
Source code         ${DEFAULT_KILN_GIT_REPO}
`

export const Route = createFileRoute("/docs")({
  server: {
    handlers: {
      GET: () =>
        new Response(guide, {
          headers: {
            "Content-Type": "text/plain; charset=utf-8",
            "Cache-Control": "public, max-age=300, no-transform",
            "X-Content-Type-Options": "nosniff",
          },
        }),
    },
  },
})
