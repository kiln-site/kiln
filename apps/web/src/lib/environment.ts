import { Option } from "effect"
import type { Redacted } from "effect"

import {
  DEFAULT_KILN_GIT_REPO,
  kilnGitRepositoryRawUrl,
} from "@workspace/contracts"

import type { VersionedSecret } from "../../keyring.mjs"
import { rootDomainForHostname } from "@/lib/domain-name"
import { hearthPublicIp } from "@/lib/public-ip"
import { hearthSettings, readHearthSetting } from "@/lib/settings"

export interface EmailDeliveryConfig {
  apiKey: Redacted.Redacted<string>
  from: string
}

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
    kilnGitRepositoryRawUrl(kilnGitRepository(), "apps/bricks/bricks.yml")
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

// The port Hearth listens on.
function hearthPort(): number {
  const port = Number(process.env.PORT?.trim())
  return Number.isInteger(port) && port > 0 && port < 65_536 ? port : 3000
}

// Where Hearth is reached without a saved address, best first: its public
// IP, then its machine itself.
function fallbackOrigins(): Array<string> {
  const ip = hearthPublicIp()
  const port = hearthPort()
  return [
    ...(ip ? [`http://${ip}:${port}`] : []),
    `http://127.0.0.1:${port}`,
    `http://localhost:${port}`,
  ].map((origin) => new URL(origin).origin)
}

/**
 * Hearth's address: the one saved, else its public IP, else its machine
 * itself (docs/kiln-settings.md#hearths-address).
 */
export function kilnPublicUrl(): URL {
  return new URL(
    Option.getOrElse(
      readHearthSetting(hearthSettings.publicUrl),
      () => fallbackOrigins()[0]!
    )
  )
}

/**
 * Hearth's public IP and machine addresses, where it's always reached so a
 * wrong address can't lock everyone out, that a request to `host` was sent
 * to. Only those: another service can answer at the same IP on another
 * port, so a page from one of them isn't trusted for a request sent
 * elsewhere.
 */
export function recoveryOrigins(
  host: string | null | undefined
): Array<string> {
  return fallbackOrigins().filter((origin) => new URL(origin).host === host)
}

/** Whether a request from `origin`, sent to `host`, is from Hearth's own page. */
export function isHearthOrigin(
  origin: string | undefined,
  host: string | undefined
): boolean {
  if (!origin) return false
  return (
    origin === kilnPublicUrl().origin ||
    origin === betterAuthUrl().origin ||
    recoveryOrigins(host).includes(origin)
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

export function emailDeliveryConfig(): EmailDeliveryConfig | null {
  const apiKey = readHearthSetting(hearthSettings.resendApiKey)
  const from = readHearthSetting(hearthSettings.resendFromEmail)
  return Option.isSome(apiKey) && Option.isSome(from)
    ? { apiKey: apiKey.value, from: from.value }
    : null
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
