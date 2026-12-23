import { Option } from "effect"
import type { Redacted } from "effect"

import {
  DEFAULT_KILN_GIT_REPO,
  kilnGitRepositoryRawUrl,
} from "@workspace/contracts"

import type { VersionedSecret } from "../../keyring.mjs"
import { registeredDomain, rootDomainForHostname } from "@/lib/domain-name"
import { hearthSettings, readHearthSetting } from "@/lib/settings"

/** What Hearth sends email with, and the address it comes from. */
export type EmailDeliveryConfig = { readonly from: string } & (
  | {
      readonly provider: "resend"
      readonly apiKey: Redacted.Redacted<string>
    }
  | {
      readonly provider: "smtp"
      readonly host: string
      readonly password: Redacted.Redacted<string> | undefined
      readonly port: number
      readonly username: string | undefined
    }
)

export type KilnEnvironment = "dev" | "prod"

const DEFAULT_TRUSTED_ORIGINS = [
  "http://localhost:3000",
  "https://hearth.kiln.site",
  "https://hearth.hearth.orb.local",
] as const

export function kilnEnvironment(): KilnEnvironment {
  return readHearthSetting(hearthSettings.environment)
}

export function kilnGitRepository(): string {
  return readHearthSetting(hearthSettings.gitRepository)
}

export interface KilnLegalUrls {
  privacy: string
  terms: string
}

/**
 * Where the panel's Terms of Use and Privacy Policy links go: the site
 * KILN_MARKETING_URL names, or Kiln's website on official images, since
 * they send QuartzDev telemetry. A fork's panel links to a page saying Kiln
 * doesn't run it, naming the panel it came from.
 */
export function kilnLegalUrls(): KilnLegalUrls {
  const configured = webUrl(marketingUrl())
  const site = configured
    ? configured.href.replace(/\/+$/u, "")
    : kilnGitRepository() === DEFAULT_KILN_GIT_REPO
      ? "https://kiln.site"
      : null
  if (site) return { privacy: `${site}/privacy`, terms: `${site}/terms` }
  const notice = new URL("https://kiln.site/forks-legal")
  const panel = webUrl(
    Option.getOrUndefined(readHearthSetting(hearthSettings.publicUrl))
  )
  if (panel) notice.searchParams.set("from", panel.origin)
  return { privacy: notice.href, terms: notice.href }
}

/** Kiln's install script, from KILN_MARKETING_URL's site or Kiln's own. */
export function kilnInstallScriptUrl(): string {
  const configured = webUrl(marketingUrl())
  return `${configured ? configured.href.replace(/\/+$/u, "") : "https://kiln.site"}/install`
}

function marketingUrl(): string | undefined {
  return Option.getOrUndefined(readHearthSetting(hearthSettings.marketingUrl))
}

// An http or https address, so a link built from it can't run script.
function webUrl(value: string | undefined): URL | null {
  if (!value || !URL.canParse(value)) return null
  const url = new URL(value)
  return url.protocol === "https:" || url.protocol === "http:" ? url : null
}

/** The Brick catalog an operator set, rather than the distribution's. */
export function configuredBrickCatalogUrl(): string | null {
  return Option.getOrNull(readHearthSetting(hearthSettings.brickCatalogUrl))
}

export function kilnBrickCatalogUrl(): string {
  return (
    configuredBrickCatalogUrl() ??
    kilnGitRepositoryRawUrl(kilnGitRepository(), "apps/bricks/index.yml")
  )
}

/**
 * The installation ID an operator set explicitly. Without one, Hearth
 * generates and saves its own (see `effect/installation.ts`).
 */
export function configuredKilnInstallationId(): string | null {
  return Option.getOrNull(readHearthSetting(hearthSettings.installationId))
}

export function developmentBypassEnabled(): boolean {
  return kilnEnvironment() === "dev"
}

/**
 * The keyring Hearth encrypts its stored secrets with. Its entries hold the
 * secrets themselves, since `keyring.mjs` also runs before Hearth's bundle
 * does, without Effect; keep them out of logs.
 */
export function betterAuthSecrets(): Array<VersionedSecret> {
  return readHearthSetting(hearthSettings.betterAuthSecrets)
}

export function kilnPublicUrl(): URL {
  return new URL(
    Option.getOrElse(
      readHearthSetting(hearthSettings.publicUrl),
      () => "http://localhost:3000"
    )
  )
}

export function kilnRootDomain(): string {
  return rootDomainForHostname(kilnPublicUrl().hostname)
}

export function betterAuthUrl(): URL {
  return Option.match(readHearthSetting(hearthSettings.betterAuthUrl), {
    onNone: kilnPublicUrl,
    onSome: (configured) => new URL(configured),
  })
}

export function publicSignupEnabled(): boolean {
  return readHearthSetting(hearthSettings.signupsEnabled)
}

// How long a terminal session keeps running with no page open to it.
export function terminalIdleTimeoutMs(): number {
  return readHearthSetting(hearthSettings.terminalIdleTimeoutMinutes) * 60_000
}

export function cliDefaultAccessDays(): number {
  return readHearthSetting(hearthSettings.cliDefaultAccessDays)
}

/**
 * What Hearth sends email with: Resend once it has an API key, or else the
 * SMTP server. Null without either, or without an address to send from, which
 * a Kiln opened at an IP address has to set. It changes while Hearth runs.
 */
export function emailDeliveryConfig(): EmailDeliveryConfig | null {
  const { resendApiKey, resendFromEmail, smtpFromEmail } = hearthSettings
  const apiKey = Option.getOrUndefined(readHearthSetting(resendApiKey))
  const host = Option.getOrUndefined(readHearthSetting(hearthSettings.smtpHost))
  const domain = registeredDomain(kilnPublicUrl().hostname)
  const from = Option.getOrElse(
    readHearthSetting(apiKey ? resendFromEmail : smtpFromEmail),
    () => domain && `Kiln <kiln@${domain}>`
  )
  if (!from) return null
  if (apiKey) return { apiKey, from, provider: "resend" }
  if (!host) return null
  return {
    from,
    host,
    password: Option.getOrUndefined(
      readHearthSetting(hearthSettings.smtpPassword)
    ),
    port: readHearthSetting(hearthSettings.smtpPort),
    provider: "smtp",
    username: Option.getOrUndefined(
      readHearthSetting(hearthSettings.smtpUsername)
    ),
  }
}

export function parseTrustedOrigins(
  ...baseOrigins: Array<string>
): Array<string> {
  const configured = Option.getOrElse(
    readHearthSetting(hearthSettings.trustedOrigins),
    () => ""
  )
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean)
  return Array.from(
    new Set([...baseOrigins, ...DEFAULT_TRUSTED_ORIGINS, ...configured])
  )
}
