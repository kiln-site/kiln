import { Config, Result } from "effect"
import { z } from "zod"

import {
  environmentSettings,
  integer,
  matching,
  oneOf,
  readSetting,
  text,
} from "./settings.js"

/**
 * Kiln's settings: what someone would change while Kiln runs, which Kiln's
 * Settings page lists and saves for the whole installation, Hearth and every
 * Relay. Hearth's database holds them. Each is still read as the environment
 * variable it's named for, which Hearth and each Relay put the installation's
 * value in as they start, so nothing that reads a setting knows where its
 * value came from. See docs/kiln-settings.md.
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
  /**
   * What Kiln uses while it's unset. A telemetry setting has none: a
   * release's build decides those, so unset is all that can be said of one.
   */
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
   * Every Relay keeps it, but only the Relay that runs Kiln reads it, and
   * that one restarts itself as it takes a change. So no Relay is left
   * waiting on a restart for it.
   */
  readonly host?: true
  /** Kiln can't run without it, so it can't be cleared. */
  readonly required?: true
  /** One way to write a value that can be written several ways. */
  readonly normal?: (value: string) => string
  /** Reads a value someone gave, failing with why Kiln can't run with it. */
  readonly valid: (name: string) => Config.Config<unknown>
}

const whole =
  (minimum: number, maximum = Number.MAX_SAFE_INTEGER) =>
  (name: string) =>
    integer(name, { minimum, maximum })

// Exactly these two, which every reader takes; not all take `yes` or `1`.
const onOff = (name: string) =>
  matching(
    name,
    (value) => value === "true" || value === "false",
    `${name} must be true or false`
  )

const webUrl = (name: string) =>
  matching(
    name,
    (value) =>
      URL.canParse(value) && /^https?:$/u.test(new URL(value).protocol),
    `${name} must be an http or https URL`
  )

// Where Hearth is opened, which every address Kiln gives out is built on.
const origin = (name: string) =>
  matching(
    name,
    (value) => {
      if (!URL.canParse(value)) return false
      const url = new URL(value)
      return (
        /^https?:$/u.test(url.protocol) &&
        !url.username &&
        !url.password &&
        !url.search &&
        !url.hash &&
        url.pathname === "/"
      )
    },
    `${name} must be an http or https address with nothing after the host, such as https://kiln.example.com`
  )

const exporter = (name: string) =>
  oneOf(name, ["otlp", "none"], `${name} must be otlp or none`)

// As OpenTelemetry writes them: name=value pairs separated by commas, each
// value percent-encoded, which the exporter decodes.
const pairs = (name: string) =>
  matching(
    name,
    (value) =>
      value.split(",").every((pair) => {
        const match = /^[^=\s]+=(.*)$/u.exec(pair.trim())
        return (
          match !== null &&
          Result.isSuccess(Result.try(() => decodeURIComponent(match[1]!)))
        )
      }),
    `${name} must be name=value pairs separated by commas, each value percent-encoded`
  )

const portRange = (name: string) =>
  matching(
    name,
    (value) => {
      const match = /^(\d{1,5})-(\d{1,5})$/u.exec(value)
      const start = Number(match?.[1])
      const end = Number(match?.[2])
      return match !== null && start >= 1 && end <= 65_535 && start <= end
    },
    `${name} must be an ascending port range such as 30000-39999`
  )

const memory = (name: string) =>
  matching(
    name,
    (value) => /^\d+(?:\.\d+)? ?[kmgtp]?(?:i?b)?$/iu.test(value),
    `${name} must be a size like 3g`
  )

const positive = (name: string) =>
  matching(
    name,
    (value) => /^\d+(?:\.\d+)?$/u.test(value) && Number(value) > 0,
    `${name} must be a positive number`
  )

const share = (name: string) =>
  matching(
    name,
    (value) => /^\d+(?:\.\d+)?$/u.test(value) && Number(value) <= 1,
    `${name} must be a number from 0 to 1`
  )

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
  valid: whole(1, 100_000),
})

export const kilnSettings: ReadonlyArray<KilnSetting> = [
  {
    name: "KILN_URL",
    group: "Address and sign-in",
    description:
      "The address people open Hearth at. Changing it moves Kiln there: Hearth restarts, and so does the Relay that runs it.",
    kind: "text",
    hearth: true,
    relay: true,
    host: true,
    restart: true,
    required: true,
    // A trailing slash or a default port is the same address.
    normal: (value) => (URL.canParse(value) ? new URL(value).origin : value),
    valid: origin,
  },
  {
    name: "BETTER_AUTH_TRUSTED_ORIGINS",
    group: "Address and sign-in",
    description:
      "Other addresses Hearth is opened at, which sign-in accepts beside its own, separated by commas.",
    kind: "text",
    hearth: true,
    restart: true,
    valid: text,
  },
  {
    name: "KILN_ENABLE_SIGNUPS",
    group: "Address and sign-in",
    description: "Lets anyone who can open Hearth create an account.",
    kind: "flag",
    fallback: "false",
    hearth: true,
    valid: onOff,
  },
  {
    name: "KILN_CLI_DEFAULT_ACCESS_DAYS",
    group: "Address and sign-in",
    description: "How many days a CLI sign-in lasts unless it asks otherwise.",
    kind: "number",
    fallback: "30",
    hearth: true,
    valid: whole(1, 365),
  },
  {
    name: "RESEND_API_KEY",
    group: "Email",
    description: "The Resend API key Hearth sends email with.",
    kind: "secret",
    hearth: true,
    restart: true,
    valid: text,
  },
  {
    name: "RESEND_FROM_EMAIL",
    group: "Email",
    description: "The address Hearth's email comes from.",
    kind: "text",
    hearth: true,
    restart: true,
    valid: text,
  },
  {
    name: "KILN_RELAY_CRASH_RETRY_LIMIT",
    group: "Game servers",
    description:
      "How many times a crashed game server is started again, up to 10.",
    kind: "number",
    fallback: "2",
    relay: true,
    valid: whole(0, 10),
  },
  {
    name: "KILN_RELAY_CRASH_RETRY_DELAY_SECONDS",
    group: "Game servers",
    description:
      "How long to wait before starting a crashed game server again.",
    kind: "number",
    fallback: "5",
    relay: true,
    valid: whole(0, 300),
  },
  {
    name: "KILN_RELAY_CRASH_STABILITY_SECONDS",
    group: "Game servers",
    description:
      "How long a game server has to stay up for its crashes to be forgotten.",
    kind: "number",
    fallback: "300",
    relay: true,
    valid: whole(15, 3_600),
  },
  {
    name: "MCLOGS_API_URL",
    group: "Game servers",
    description: "Where shared game server logs are uploaded.",
    kind: "text",
    fallback: "https://api.mclo.gs/1/log",
    hearth: true,
    relay: true,
    valid: webUrl,
  },
  {
    name: "KILN_RELAY_GAME_PORT_RANGE",
    group: "Relays",
    description:
      "The host ports a Relay gives game servers, Apps and databases, such as 30000-39999.",
    kind: "text",
    fallback: "30000-39999",
    relay: true,
    valid: portRange,
  },
  {
    name: "KILN_RELAY_DISCOVER_PUBLIC_IP",
    group: "Relays",
    description:
      "Looks up a Relay's public address when it wasn't started with one.",
    kind: "flag",
    fallback: "true",
    relay: true,
    valid: onOff,
  },
  {
    name: "KILN_RELAY_RESERVED_MEMORY",
    group: "Relays",
    description:
      "Memory each Relay keeps back for Kiln and the OS, such as 3g. Unset, the Relay works it out from the machine.",
    kind: "text",
    relay: true,
    valid: memory,
  },
  {
    name: "KILN_RELAY_WORKLOAD_MEMORY_LIMIT",
    group: "Relays",
    description:
      "Runs everything on a Relay under one memory ceiling, so the machine keeps what's reserved.",
    kind: "flag",
    fallback: "true",
    relay: true,
    valid: onOff,
  },
  {
    name: "KILN_BACKUP_TIMEOUT",
    group: "Relays",
    description: "How many minutes a backup may run before it's stopped.",
    kind: "number",
    fallback: "60",
    relay: true,
    valid: whole(1),
  },
  {
    name: "KILN_DATABASE_TERMINAL_IDLE_TIMEOUT_MINUTES",
    group: "Sessions and transfers",
    description:
      "How many minutes a terminal keeps running with no page open to it.",
    kind: "number",
    fallback: "15",
    hearth: true,
    valid: whole(1, 1_440),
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
    valid: whole(1),
  },
  {
    name: "KILN_RELAY_PASSTHROUGH_BYTES_PER_SECOND",
    group: "Sessions and transfers",
    description:
      "Bytes a second those transfers may use together. Unset, there's no limit.",
    kind: "number",
    hearth: true,
    valid: positive,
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
    valid: onOff,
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
    valid: webUrl,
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
    valid: pairs,
  },
  {
    name: "OTEL_TRACES_EXPORTER",
    group: "Telemetry",
    description:
      "otlp exports traces; none turns them off. Unset, this release's default applies.",
    kind: "text",
    hearth: true,
    relay: true,
    restart: true,
    valid: exporter,
  },
  {
    name: "OTEL_LOGS_EXPORTER",
    group: "Telemetry",
    description:
      "otlp exports logs; none turns them off. Unset, this release's default applies.",
    kind: "text",
    hearth: true,
    relay: true,
    restart: true,
    valid: exporter,
  },
  {
    name: "OTEL_METRICS_EXPORTER",
    group: "Telemetry",
    description:
      "otlp exports metrics, which some collectors refuse; none turns them off.",
    kind: "text",
    hearth: true,
    relay: true,
    restart: true,
    valid: exporter,
  },
  {
    name: "OTEL_TRACES_SAMPLER_ARG",
    group: "Telemetry",
    description:
      "The share of traces kept, from 0 to 1. Unset, this release's default applies.",
    kind: "number",
    hearth: true,
    relay: true,
    restart: true,
    valid: share,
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
    valid: pairs,
  },
]

/** The settings Hearth reads, which it puts in its own environment. */
export const hearthKilnSettings = kilnSettings.filter(
  (setting) => setting.hearth
)

/** The settings every Relay reads, which each keeps a copy of. */
export const relayKilnSettings = kilnSettings.filter((setting) => setting.relay)

/**
 * What a setting comes to: its value, or what Kiln uses while it's unset, or
 * nothing. A blank value counts as unset wherever one is read. Two places
 * agree on a setting when this is the same for both.
 */
export function kilnSettingEffective(
  setting: KilnSetting,
  value: string | null | undefined
): string {
  const given = value?.trim() ? value.trim() : (setting.fallback ?? "")
  if (setting.normal && given) return setting.normal(given)
  // A container may spell a switch any way Kiln reads one.
  if (setting.kind !== "flag") return given
  return ON.test(given) ? "true" : OFF.test(given) ? "false" : given
}

const ON = /^(?:1|true|yes|on)$/iu
const OFF = /^(?:0|false|no|off)$/iu

// The longest value a setting holds, however it's saved.
const KILN_SETTING_MAX_LENGTH = 8_192

/**
 * Checks a value someone gave for a setting, and gives it back as it's kept:
 * trimmed unless it's a secret, and null when it's blank, which leaves the
 * setting unset. Throws, naming the variable, for a value Kiln couldn't run
 * with or a variable that isn't one of Kiln's settings.
 */
export function checkedKilnSetting(
  name: string,
  value: string | null
): string | null {
  const setting = kilnSettings.find((candidate) => candidate.name === name)
  if (!setting) throw new Error(`${name} isn't one of Kiln's settings`)
  if (!value?.trim()) {
    if (setting.required) throw new Error(`${name} can't be left unset`)
    return null
  }
  if (value.length > KILN_SETTING_MAX_LENGTH) {
    throw new Error(`${name} can't be longer than 8,192 characters`)
  }
  if (/[\r\n\0]/u.test(value)) {
    throw new Error(`${name} can't hold a line break`)
  }
  readSetting(setting.valid(name), environmentSettings({ [name]: value }))
  if (setting.kind === "secret") return value
  return setting.normal ? setting.normal(value.trim()) : value.trim()
}

/** One setting to save; a null or blank value leaves it unset. */
export const kilnSettingWriteSchema = z.object({
  name: z.string().min(1).max(120),
  value: z.string().max(KILN_SETTING_MAX_LENGTH).nullable(),
})
export type KilnSettingWrite = z.infer<typeof kilnSettingWriteSchema>

/**
 * What Hearth sends a Relay: the settings Relays read, as the installation
 * has them. The Relay keeps them for its next start, but for one its own
 * container sets otherwise, which it keeps until it's told to take the
 * installation's in `force`.
 */
export const relaySettingsWriteSchema = z.object({
  /** The Relay takes settings only from its own installation's Hearth. */
  installationId: z.string().min(1).max(120),
  /** By variable; null where the installation leaves one unset. */
  settings: z.record(z.string().max(120), z.string().max(8_192).nullable()),
  force: z.array(z.string().max(120)).max(200),
})
export type RelaySettingsWrite = z.infer<typeof relaySettingsWriteSchema>

/** Where a Relay stands with the installation's settings. */
export const relaySettingsStateSchema = z.object({
  /**
   * The settings its container sets otherwise, with what it has; null for a
   * secret.
   */
  conflicts: z.array(
    z.object({ name: z.string(), value: z.string().nullable() })
  ),
  /** The ones it runs with another value of until it restarts. */
  pending: z.array(z.string()),
})
export type RelaySettingsState = z.infer<typeof relaySettingsStateSchema>
