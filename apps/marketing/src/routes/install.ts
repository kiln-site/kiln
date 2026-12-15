import { createFileRoute } from "@tanstack/react-router"

import { safeOrigin } from "~/lib/site-origin"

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
// from anywhere else sends none. Only a deployment that sets `KILN_SITE_URL`
// to an http(s) origin fills one in, never `siteUrl()`'s kiln.site default,
// so a fork that leaves it unset sends nothing rather than kiln.site its
// stats. The origin goes into executable shell text, so one whose host isn't
// a plain name or address sends nothing too, and a callback puts it in, so
// no `$` in it reads as a replacement pattern.
function served(): string {
  const site = safeOrigin(process.env.KILN_SITE_URL)
  if (!site) return versioned
  return versioned.replace(
    'telemetry_site_url=""',
    () => `telemetry_site_url="${site}/api/telemetry/install"`
  )
}

export const Route = createFileRoute("/install")({
  server: {
    handlers: {
      GET: async ({ request }) => {
        const { recordInstallDownload } =
          await import("~/lib/install-telemetry.server")
        recordInstallDownload(request)
        return new Response(served(), { headers: INSTALL_HEADERS })
      },
    },
  },
})
