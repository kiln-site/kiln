import { z } from "zod"

/**
 * Kiln's settings: the environment variables someone would change while Kiln
 * runs, which Kiln's Settings page lists and saves for the whole
 * installation, Hearth and every Relay. A saved value is that variable's
 * value from the next start on, exactly as if the container had been started
 * with it, so nothing that reads a setting knows where its value came from.
 * See docs/kiln-settings.md.
 *
 * Only what's worth changing from a page is here. A variable that has to
 * match how a container was started, is only read on first start, or differs
 * by machine stays an environment variable alone.
 */
export interface KilnSetting {
  /** The environment variable. */
  readonly name: string
  readonly group: string
  readonly description: string
  readonly kind: "text" | "secret" | "flag" | "number"
  /** What Kiln uses while it's unset. */
  readonly fallback?: string
  /** Hearth reads it. */
  readonly hearth?: true
  /** Every Relay reads it. */
  readonly relay?: true
  /**
   * Hearth reads it once, as it starts, so a change waits for a restart.
   * Every Relay's does: a Relay reads all of its settings as it starts.
   */
  readonly restart?: true
  /**
   * When a Relay runs this Kiln, that Relay keeps it rather than Hearth,
   * since it starts Hearth with it.
   */
  readonly host?: true
}

const browserSessions = (
  name: string,
  fallback: number,
  description: string
): KilnSetting => ({
  name,
  group: "Sessions and transfers",
  description,
  kind: "number",
  fallback: String(fallback),
  relay: true,
})

export const kilnSettings: ReadonlyArray<KilnSetting> = [
  {
    name: "KILN_URL",
    group: "Address and sign-in",
    description:
      "Where people open Hearth. Invitations, downloads and Relays use it, and sign-in only works there.",
    kind: "text",
    hearth: true,
    restart: true,
    host: true,
  },
  {
    name: "BETTER_AUTH_TRUSTED_ORIGINS",
    group: "Address and sign-in",
    description:
      "Other addresses Hearth is opened at, which sign-in accepts beside KILN_URL, separated by commas.",
    kind: "text",
    hearth: true,
    restart: true,
  },
  {
    name: "KILN_ENABLE_SIGNUPS",
    group: "Address and sign-in",
    description: "Lets anyone who can open Hearth create an account.",
    kind: "flag",
    fallback: "false",
    hearth: true,
  },
  {
    name: "KILN_CLI_DEFAULT_ACCESS_DAYS",
    group: "Address and sign-in",
    description: "How many days a CLI sign-in lasts unless it asks otherwise.",
    kind: "number",
    fallback: "30",
    hearth: true,
  },
  {
    name: "RESEND_API_KEY",
    group: "Email",
    description: "The Resend API key Hearth sends email with.",
    kind: "secret",
    hearth: true,
    restart: true,
  },
  {
    name: "RESEND_FROM_EMAIL",
    group: "Email",
    description: "The address Hearth's email comes from.",
    kind: "text",
    hearth: true,
    restart: true,
  },
  {
    name: "KILN_RELAY_CRASH_RETRY_LIMIT",
    group: "Game servers",
    description:
      "How many times a crashed game server is started again, up to 10.",
    kind: "number",
    fallback: "2",
    relay: true,
  },
  {
    name: "KILN_RELAY_CRASH_RETRY_DELAY_SECONDS",
    group: "Game servers",
    description:
      "How long to wait before starting a crashed game server again.",
    kind: "number",
    fallback: "5",
    relay: true,
  },
  {
    name: "KILN_RELAY_CRASH_STABILITY_SECONDS",
    group: "Game servers",
    description:
      "How long a game server has to stay up for its crashes to be forgotten.",
    kind: "number",
    fallback: "300",
    relay: true,
  },
  {
    name: "MCLOGS_API_URL",
    group: "Game servers",
    description: "Where shared game server logs are uploaded.",
    kind: "text",
    fallback: "https://api.mclo.gs/1/log",
    hearth: true,
    relay: true,
  },
  {
    name: "KILN_RELAY_GAME_PORT_RANGE",
    group: "Relays",
    description:
      "The host ports a Relay gives game servers, Apps and databases, such as 30000-39999.",
    kind: "text",
    fallback: "30000-39999",
    relay: true,
  },
  {
    name: "KILN_RELAY_DISCOVER_PUBLIC_IP",
    group: "Relays",
    description:
      "Looks up a Relay's public address when it wasn't started with one.",
    kind: "flag",
    fallback: "true",
    relay: true,
  },
  {
    name: "KILN_RELAY_RESERVED_MEMORY",
    group: "Relays",
    description:
      "Memory each Relay keeps back for Kiln and the OS, such as 3g. Unset, the Relay works it out from the machine.",
    kind: "text",
    relay: true,
  },
  {
    name: "KILN_RELAY_WORKLOAD_MEMORY_LIMIT",
    group: "Relays",
    description:
      "Runs everything on a Relay under one memory ceiling, so the machine keeps what's reserved.",
    kind: "flag",
    fallback: "true",
    relay: true,
  },
  {
    name: "KILN_BACKUP_TIMEOUT",
    group: "Relays",
    description: "How many minutes a backup may run before it's stopped.",
    kind: "number",
    fallback: "60",
    relay: true,
  },
  {
    name: "KILN_DATABASE_TERMINAL_IDLE_TIMEOUT_MINUTES",
    group: "Sessions and transfers",
    description:
      "How many minutes a terminal keeps running with no page open to it.",
    kind: "number",
    fallback: "15",
    hearth: true,
  },
  browserSessions(
    "KILN_RELAY_BROWSER_SESSIONS_MAX",
    512,
    "How many browser connections a Relay holds at once."
  ),
  browserSessions(
    "KILN_RELAY_BROWSER_SESSIONS_PER_INSTANCE_MAX",
    256,
    "How many of them one game server, App or database may have."
  ),
  browserSessions(
    "KILN_RELAY_BROWSER_SESSIONS_PER_USER_MAX",
    64,
    "How many of them one person may have."
  ),
  browserSessions(
    "KILN_RELAY_BROWSER_SESSIONS_PER_USER_INSTANCE_MAX",
    16,
    "How many of them one person may have on one instance."
  ),
  {
    name: "KILN_RELAY_PASSTHROUGH_MAX",
    group: "Sessions and transfers",
    description:
      "How many transfers may pass through Hearth at once, for all Relays together.",
    kind: "number",
    fallback: "64",
    hearth: true,
  },
  {
    name: "KILN_RELAY_PASSTHROUGH_BYTES_PER_SECOND",
    group: "Sessions and transfers",
    description:
      "Bytes a second those transfers may use together. Unset, there's no limit.",
    kind: "number",
    hearth: true,
  },
  {
    name: "OTEL_SDK_DISABLED",
    group: "Telemetry",
    description: "Turns off every trace, log and metric export.",
    kind: "flag",
    fallback: "false",
    hearth: true,
    relay: true,
    restart: true,
  },
  {
    name: "OTEL_EXPORTER_OTLP_ENDPOINT",
    group: "Telemetry",
    description:
      "The OTLP collector traces, logs and metrics go to. Nothing is exported without one.",
    kind: "text",
    hearth: true,
    relay: true,
    restart: true,
  },
  {
    name: "OTEL_EXPORTER_OTLP_HEADERS",
    group: "Telemetry",
    description:
      "Headers sent to the collector, as name=value pairs separated by commas. Values are URI-decoded.",
    kind: "secret",
    hearth: true,
    relay: true,
    restart: true,
  },
  {
    name: "OTEL_TRACES_EXPORTER",
    group: "Telemetry",
    description: "otlp exports traces; none turns them off.",
    kind: "text",
    fallback: "otlp",
    hearth: true,
    relay: true,
    restart: true,
  },
  {
    name: "OTEL_LOGS_EXPORTER",
    group: "Telemetry",
    description: "otlp exports logs; none turns them off.",
    kind: "text",
    fallback: "otlp",
    hearth: true,
    relay: true,
    restart: true,
  },
  {
    name: "OTEL_METRICS_EXPORTER",
    group: "Telemetry",
    description: "otlp exports metrics, which some collectors refuse.",
    kind: "text",
    fallback: "none",
    hearth: true,
    relay: true,
    restart: true,
  },
  {
    name: "OTEL_TRACES_SAMPLER_ARG",
    group: "Telemetry",
    description: "The share of traces kept, from 0 to 1.",
    kind: "number",
    fallback: "0.05",
    hearth: true,
    relay: true,
    restart: true,
  },
  {
    name: "OTEL_RESOURCE_ATTRIBUTES",
    group: "Telemetry",
    description:
      "Attributes added to everything exported, such as deployment.environment.name=production.",
    kind: "text",
    hearth: true,
    relay: true,
    restart: true,
  },
]

/** The settings Hearth reads, which go over its own environment. */
export const hearthKilnSettings = kilnSettings.filter(
  (setting) => setting.hearth
)

/**
 * The settings a Relay keeps: the ones every Relay reads and, on one that
 * runs Kiln, the ones it starts Hearth with.
 */
export const relayKilnSettings = (
  hostsKiln: boolean
): ReadonlyArray<KilnSetting> =>
  kilnSettings.filter((setting) => setting.relay || (hostsKiln && setting.host))

/**
 * What a setting comes to: its value, or what Kiln uses while it's unset, or
 * nothing. A blank value counts as unset wherever one is read. Two places
 * agree on a setting when this is the same for both.
 */
export function kilnSettingEffective(
  setting: KilnSetting,
  value: string | undefined
): string {
  return value?.trim() ? value.trim() : (setting.fallback ?? "")
}

/** One setting as the page shows it, for the installation. */
export const kilnSettingValueSchema = z.object({
  name: z.string(),
  /** The installation's value; null when unset, and always for a secret. */
  value: z.string().nullable(),
  set: z.boolean(),
  /** Saved from the page, rather than left to the containers. */
  saved: z.boolean(),
  /** Hearth is still running with another value, until it restarts. */
  pending: z.boolean(),
})
export type KilnSettingValue = z.infer<typeof kilnSettingValueSchema>

/**
 * What a Relay is asked with: the installation's values by variable, each as
 * `kilnSettingEffective` gives it, and a secret's as a SHA-256 of that, in
 * hex, so reading never sends one.
 */
export const relaySettingsReadSchema = z.object({
  installation: z.record(z.string().max(120), z.string().max(8_192)),
})

/** What a Relay answers about one setting it keeps. */
export const relaySettingSchema = z.object({
  name: z.string(),
  /** What it runs with from its next start; null when unset or a secret. */
  value: z.string().nullable(),
  saved: z.boolean(),
  /** It's still running with another value, until it restarts. */
  pending: z.boolean(),
  /** It doesn't come to what the installation's does. */
  differs: z.boolean(),
})
export type RelaySetting = z.infer<typeof relaySettingSchema>
export const relaySettingsSchema = z.array(relaySettingSchema)

/** One setting to save; a null value removes what's saved. */
export const kilnSettingWriteSchema = z.object({
  name: z.string().min(1).max(120),
  value: z.string().max(8_192).nullable(),
})
export type KilnSettingWrite = z.infer<typeof kilnSettingWriteSchema>

/**
 * The saved settings with one written or removed. A saved value stands in
 * for the container's, and a blank one leaves the setting unset whatever the
 * container says. Throws, naming the variable, for one that isn't in
 * `catalog`.
 */
export function withKilnSetting(
  catalog: ReadonlyArray<KilnSetting>,
  saved: Readonly<Record<string, string>>,
  write: KilnSettingWrite
): Record<string, string> {
  const setting = catalog.find((candidate) => candidate.name === write.name)
  if (!setting) throw new Error(`${write.name} isn't one of Kiln's settings`)
  const { [write.name]: _removed, ...rest } = saved
  if (write.value === null) return rest
  const value = setting.kind === "secret" ? write.value : write.value.trim()
  if (/[\r\n\0]/u.test(value)) {
    throw new Error(`${write.name} can't hold a line break`)
  }
  return { ...rest, [write.name]: value }
}
