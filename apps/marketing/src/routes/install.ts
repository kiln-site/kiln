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
const versioned = commit
  ? source.replace('script_version="dev"', `script_version="${commit}"`)
  : source

// The script sends its install stats to the site that serves it, and names
// no site itself: a fork's site gets its own installs' stats, and a copy
// from anywhere else sends none. Only an http(s) origin goes in, so nothing
// in it can break out of the script's quotes; anything else leaves the
// script sending nothing.
function served(siteUrl: string): string {
  const site = URL.canParse(siteUrl) ? new URL(siteUrl) : null
  if (site?.protocol !== "https:" && site?.protocol !== "http:") {
    return versioned
  }
  return versioned.replace(
    'telemetry_site_url=""',
    `telemetry_site_url="${site.origin}/api/telemetry/install"`
  )
}

export const Route = createFileRoute("/install")({
  server: {
    handlers: {
      GET: async ({ request }) => {
        const [{ recordInstallDownload }, { siteUrl }] = await Promise.all([
          import("~/lib/install-telemetry.server"),
          import("~/lib/site-config"),
        ])
        recordInstallDownload(request)
        return new Response(served(siteUrl()), { headers: INSTALL_HEADERS })
      },
    },
  },
})
