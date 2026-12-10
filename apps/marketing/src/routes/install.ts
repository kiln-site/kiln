import { createFileRoute } from "@tanstack/react-router"

import source from "../../install.sh?raw"

// `curl -fsSL https://kiln.site/install | sh` installs Kiln (see
// docs/self-hosting.md). The script is bundled at build time, so kiln.site
// serves the version from the commit it deployed. Plain text, so a browser
// shows it to read before running.
const INSTALL_HEADERS = {
  "Cache-Control": "public, max-age=300",
  "Content-Type": "text/plain; charset=utf-8",
  "X-Content-Type-Options": "nosniff",
} as const

// The script reports the commit it came from with its install stats.
const commit = /^[0-9a-f]{12}/u.exec(
  String(import.meta.env.VITE_KILN_SOURCE_SHA ?? "")
)?.[0]
const script = commit
  ? source.replace('script_version="dev"', `script_version="${commit}"`)
  : source

export const Route = createFileRoute("/install")({
  server: {
    handlers: {
      GET: async ({ request }) => {
        const { recordInstallDownload } =
          await import("~/lib/install-telemetry.server")
        recordInstallDownload(request)
        return new Response(script, { headers: INSTALL_HEADERS })
      },
    },
  },
})
