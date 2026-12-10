import { createServerFn } from "@tanstack/react-start"

import { safeOrigin } from "~/lib/site-origin"

export interface SiteConfig {
  analytics: { scriptUrl: string; websiteId: string } | null
  docsUrl: string
  hearthUrl: string
  // Where the shown install command fetches `/install` from: this site's
  // configured address, or else the one this page was requested at, so a
  // fork that sets none shows its own script rather than kiln.site's.
  installSiteUrl: string
  // Where this site is served, for canonical links and link previews.
  siteUrl: string
}

// Read at request time so one build serves any deployment.
export const getSiteConfig = createServerFn({ method: "GET" }).handler(
  async (): Promise<SiteConfig> => ({
    analytics: analyticsConfig(),
    docsUrl: baseUrl(process.env.KILN_DOCS_URL, "https://docs.kiln.site"),
    hearthUrl: baseUrl(process.env.KILN_HEARTH_URL, "https://panel.kiln.site"),
    installSiteUrl: await installSiteUrl(),
    siteUrl: siteUrl(),
  })
)

/** Where this site is served, from `KILN_SITE_URL`, without a trailing `/`. */
export function siteUrl(): string {
  return baseUrl(process.env.KILN_SITE_URL, "https://kiln.site")
}

// It goes into a shell command people copy, so the configured address and
// the request's pass the same check: only a plain name or address is used.
async function installSiteUrl(): Promise<string> {
  const configured = safeOrigin(process.env.KILN_SITE_URL)
  if (configured) return configured
  const { getRequestUrl } = await import("@tanstack/react-start/server")
  return safeOrigin(getRequestUrl().href) ?? "https://kiln.site"
}

function analyticsConfig(): SiteConfig["analytics"] {
  const scriptUrl = process.env.KILN_WEB_ANALYTICS_URL?.trim()
  const websiteId = process.env.KILN_WEB_ANALYTICS_WEBSITE_ID?.trim()
  if (!scriptUrl || !websiteId || !URL.canParse(scriptUrl)) return null
  const url = new URL(scriptUrl)
  if (url.protocol !== "https:" && url.protocol !== "http:") return null
  return { scriptUrl, websiteId }
}

function baseUrl(configured: string | undefined, fallback: string): string {
  const value = configured?.trim()
  if (!value || !URL.canParse(value)) return fallback
  return value.replace(/\/+$/, "")
}
