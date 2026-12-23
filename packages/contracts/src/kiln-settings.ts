import { Result, type Config } from "effect"
import { z } from "zod"

import {
  environmentSettings,
  matching,
  oneOf,
  readSetting,
  text,
} from "./settings.js"

/**
 * Kiln's settings: what someone would change while Kiln runs, for the whole
 * installation, Hearth and every Relay. Hearth's database holds their values
 * and Kiln's Settings page changes them; each is named for the environment
 * variable that gives it its first value. See docs/kiln-settings.md.
 *
 * A variable that has to match how a container was started, is only read on
 * a first start, or differs by machine isn't one of them.
 */
export interface KilnSetting {
  /** The environment variable it's named for. */
  readonly name: string
  readonly group: string
  readonly description: string
  readonly kind: "text" | "secret" | "flag" | "number"
  /** What Kiln uses while it's unset, as someone would write it. */
  readonly fallback?: string
  /** Hearth reads it. */
  readonly hearth?: true
  /** Every Relay reads it. */
  readonly relay?: true
  /**
   * Hearth reads it only as it starts, so a change waits for Hearth to
   * restart. A Relay reads every one of its settings as it starts.
   */
  readonly restart?: true
  /**
   * The installation has one, whatever a Relay's container sets: a Relay
   * takes Hearth's as it's sent, and acts on it then rather than as it
   * starts.
   */
  readonly installationWide?: true
  /** Kiln can't run without it, so it can't be cleared. */
  readonly required?: true
  /** The one way a value is kept, when it can be written several ways. */
  readonly normal?: (value: string) => string
  /** Reads a value someone gave, failing with why Kiln can't use it. */
  readonly valid: Config.Config<unknown>
}

type Rule = (name: string) => Config.Config<unknown>

const whole =
  (minimum: number, maximum = Number.MAX_SAFE_INTEGER): Rule =>
  (name) =>
    matching(
      name,
      (value) =>
        /^\d+$/u.test(value) &&
        Number(value) >= minimum &&
        Number(value) <= maximum,
      maximum === Number.MAX_SAFE_INTEGER
        ? `${name} must be a whole number of at least ${minimum}`
        : `${name} must be a whole number from ${minimum} to ${maximum}`
    )

export const DEFAULT_NETWORK_POOL = "auto"
export const PRIVATE_NETWORK_RANGE = "10.64.0.0/12"

const ipv4Range = z.cidrv4()

// Count aligned /24 slots in a single RFC 1918 block. Keep 10.128.0.0/10
// for the routes tunnel gateways advertise.
export function privateNetworkPool(value: string) {
  if (!ipv4Range.safeParse(value).success) return null
  const [ip, prefix] = value.split("/")
  const [a, b, c, d] = ip!.split(".").map(Number)
  const size = 2 ** (24 - Number(prefix))
  const start = a! * 65536 + b! * 256 + c!
  if (size < 1 || d !== 0 || start % size !== 0) return null
  if (
    (a === 10 &&
      ((b! < 128 && size <= 32768) || (b! >= 192 && size <= 16384))) ||
    (a === 172 && b! >= 16 && b! <= 31 && size <= 4096) ||
    (a === 192 && b === 168 && size <= 256)
  )
    return { start, size }
  return null
}

export const networkPoolSetting = matching(
  "KILN_RELAY_NETWORK_POOL",
  (value) =>
    value === "auto" ||
    value === "docker" ||
    privateNetworkPool(value) !== null,
  "KILN_RELAY_NETWORK_POOL must be an aligned private IPv4 range from /9 to /24 outside 10.128.0.0/10, such as 10.64.0.0/12, or auto or docker"
)

/** How much of its output each container keeps, unless a setting says. */
export const DEFAULT_CONTAINER_LOG_LIMIT = "100m"

const LOG_LIMIT_UNITS = { k: 1024, m: 1024 ** 2, g: 1024 ** 3 } as const

/**
 * The bytes a log limit such as `100m` comes to, or null for one Kiln can't
 * use: under 1 MB, too little is left to find anything in.
 */
export function containerLogLimitBytes(value: string): number | null {
  const match = /^(\d{1,9})([kmg])b?$/iu.exec(value)
  if (!match) return null
  const unit = match[2]!.toLowerCase() as keyof typeof LOG_LIMIT_UNITS
  const bytes = Number(match[1]) * LOG_LIMIT_UNITS[unit]
  return bytes >= LOG_LIMIT_UNITS.m ? bytes : null
}

export const containerLogLimitSetting = matching(
  "KILN_CONTAINER_LOG_LIMIT",
  (value) => value === "docker" || containerLogLimitBytes(value) !== null,
  "KILN_CONTAINER_LOG_LIMIT must be a size of at least 1m, such as 100m or 1g, or docker"
)

const onOff: Rule = (name) =>
  oneOf(name, ["true", "false"], `${name} must be true or false`)

const webUrl: Rule = (name) =>
  matching(
    name,
    (value) =>
      URL.canParse(value) && /^https?:$/u.test(new URL(value).protocol),
    `${name} must be an http or https URL`
  )

// One that's asked as it's written, which can't be done with a password in it.
const askedUrl: Rule = (name) =>
  matching(
    name,
    (value) => {
      if (!URL.canParse(value)) return false
      const { password, protocol, username } = new URL(value)
      return /^https?:$/u.test(protocol) && !username && !password
    },
    `${name} must be an http or https URL without a username or password`
  )

// Where Hearth is opened, which every address Kiln gives out is built on.
const address: Rule = (name) =>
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

const exporter: Rule = (name) =>
  oneOf(name, ["otlp", "none"], `${name} must be otlp or none`)

// As OpenTelemetry writes them: name=value pairs separated by commas.
const pairs: Rule = (name) =>
  matching(
    name,
    (value) => value.split(",").every((pair) => /^[^=\s]+=/u.test(pair.trim())),
    `${name} must be name=value pairs separated by commas`
  )

const define = (
  name: string,
  rule: Rule,
  setting: Omit<KilnSetting, "name" | "valid">
): KilnSetting => ({ name, ...setting, valid: rule(name) })

const browserSessions = (
  name: string,
  fallback: number,
  description: string
): KilnSetting =>
  define(name, whole(1, 100_000), {
    group: "Sessions and transfers",
    description,
    kind: "number",
    fallback: String(fallback),
    relay: true,
  })

const telemetry = (
  name: string,
  rule: Rule,
  setting: Pick<KilnSetting, "description" | "kind" | "fallback">
): KilnSetting =>
  define(name, rule, {
    group: "Telemetry",
    hearth: true,
    relay: true,
    restart: true,
    ...setting,
  })

export const kilnSettings: ReadonlyArray<KilnSetting> = [
  define("KILN_URL", address, {
    group: "Address and sign-in",
    description:
      "The address people open Hearth at. Changing it moves Kiln there, and passkeys made at the old host stop working.",
    kind: "text",
    hearth: true,
    relay: true,
    restart: true,
    installationWide: true,
    required: true,
    // A trailing slash or a default port is the same address.
    normal: (value) => (URL.canParse(value) ? new URL(value).origin : value),
  }),
  define("BETTER_AUTH_TRUSTED_ORIGINS", text, {
    group: "Address and sign-in",
    description:
      "Other addresses Hearth is opened at, which sign-in accepts beside its own, separated by commas.",
    kind: "text",
    hearth: true,
    restart: true,
  }),
  define("KILN_ENABLE_SIGNUPS", onOff, {
    group: "Address and sign-in",
    description: "Lets anyone who can open Hearth create an account.",
    kind: "flag",
    fallback: "false",
    hearth: true,
  }),
  define("KILN_CLI_DEFAULT_ACCESS_DAYS", whole(1, 365), {
    group: "Address and sign-in",
    description: "How many days a CLI sign-in lasts unless it asks otherwise.",
    kind: "number",
    fallback: "30",
    hearth: true,
  }),
  define("RESEND_API_KEY", text, {
    group: "Email",
    description:
      "Recommended. Hearth sends email through Resend with this API key, whether or not an SMTP server is set.",
    kind: "secret",
    hearth: true,
  }),
  define("RESEND_FROM_EMAIL", text, {
    group: "Email",
    description:
      "The address email sent through Resend comes from, at a domain verified there. Unset, it's kiln@ Kiln's own domain.",
    kind: "text",
    hearth: true,
  }),
  define("SMTP_HOST", text, {
    group: "Email",
    description:
      "Hearth sends email through this SMTP server when no Resend API key is set.",
    kind: "text",
    hearth: true,
  }),
  define("SMTP_PORT", whole(1, 65_535), {
    group: "Email",
    description:
      "The SMTP server's port. 465 is encrypted from the start; any other has to offer STARTTLS before it's sent a password.",
    kind: "number",
    fallback: "587",
    hearth: true,
  }),
  define("SMTP_USERNAME", text, {
    group: "Email",
    description: "The SMTP server's username, if it asks for one.",
    kind: "text",
    hearth: true,
  }),
  define("SMTP_PASSWORD", text, {
    group: "Email",
    description:
      "The password for that username. Changing SMTP_HOST clears it.",
    kind: "secret",
    hearth: true,
  }),
  define("SMTP_FROM_EMAIL", text, {
    group: "Email",
    description:
      "The address email sent through the SMTP server comes from. Unset, it's kiln@ Kiln's own domain.",
    kind: "text",
    hearth: true,
  }),
  // A secret, since whoever has it can say Kiln is up when it isn't.
  define("KILN_HEARTBEAT_URL", askedUrl, {
    group: "Outages",
    description:
      "An address from a monitor outside Kiln, such as Healthchecks.io, Uptime Kuma or Better Stack. Hearth asks for it every minute while Kiln works, and the monitor tells you when that stops.",
    kind: "secret",
    hearth: true,
  }),
  define("KILN_RELAY_CRASH_RETRY_LIMIT", whole(0, 10), {
    group: "Game servers",
    description:
      "How many times a crashed game server is started again, up to 10.",
    kind: "number",
    fallback: "2",
    relay: true,
  }),
  define("KILN_RELAY_CRASH_RETRY_DELAY_SECONDS", whole(0, 300), {
    group: "Game servers",
    description:
      "How many seconds to wait before starting a crashed game server again.",
    kind: "number",
    fallback: "5",
    relay: true,
  }),
  define("KILN_RELAY_CRASH_STABILITY_SECONDS", whole(15, 3_600), {
    group: "Game servers",
    description:
      "How many seconds a game server has to stay up for its crashes to be forgotten.",
    kind: "number",
    fallback: "300",
    relay: true,
  }),
  define("MCLOGS_API_URL", webUrl, {
    group: "Game servers",
    description: "Where shared game server logs are uploaded.",
    kind: "text",
    fallback: "https://api.mclo.gs/1/log",
    hearth: true,
    relay: true,
  }),
  define(
    "KILN_RELAY_GAME_PORT_RANGE",
    (name) =>
      matching(
        name,
        (value) => {
          const match = /^(\d{1,5})-(\d{1,5})$/u.exec(value)
          const start = Number(match?.[1])
          const end = Number(match?.[2])
          return match !== null && start >= 1 && end <= 65_535 && start <= end
        },
        `${name} must be an ascending port range such as 30000-39999`
      ),
    {
      group: "Relays",
      description:
        "The host ports a Relay gives game servers, Apps and databases.",
      kind: "text",
      fallback: "30000-39999",
      relay: true,
    }
  ),
  define("KILN_RELAY_NETWORK_POOL", () => networkPoolSetting, {
    group: "Relays",
    description: `Auto respects custom Docker pools and otherwise uses ${PRIVATE_NETWORK_RANGE} for new networks. Enter a private range that avoids your LAN and VPN, or docker to use Docker’s own settings. Existing networks keep their addresses.`,
    kind: "text",
    fallback: DEFAULT_NETWORK_POOL,
    relay: true,
    installationWide: true,
  }),
  define("KILN_RELAY_DISCOVER_PUBLIC_IP", onOff, {
    group: "Relays",
    description:
      "Looks up a Relay's public address when it wasn't started with one.",
    kind: "flag",
    fallback: "true",
    relay: true,
  }),
  define(
    "KILN_RELAY_RESERVED_MEMORY",
    (name) =>
      matching(
        name,
        (value) => /^\d+(?:\.\d+)? ?[kmgtp]?(?:i?b)?$/iu.test(value),
        `${name} must be a size like 3g`
      ),
    {
      group: "Relays",
      description:
        "Memory each Relay keeps back for Kiln and the OS, such as 3g. Unset, the Relay works it out from its machine.",
      kind: "text",
      relay: true,
    }
  ),
  define("KILN_RELAY_WORKLOAD_MEMORY_LIMIT", onOff, {
    group: "Relays",
    description:
      "Runs everything on a Relay under one memory ceiling, so its machine keeps what's reserved.",
    kind: "flag",
    fallback: "true",
    relay: true,
  }),
  define("KILN_BACKUP_TIMEOUT", whole(1), {
    group: "Relays",
    description: "How many minutes a backup may run before it's stopped.",
    kind: "number",
    fallback: "60",
    relay: true,
  }),
  define("KILN_CONTAINER_LOG_LIMIT", () => containerLogLimitSetting, {
    group: "Logs",
    description:
      "How much of its logs each container keeps on its Relay, such as 100m or 1g, before the oldest are dropped. A log drain keeps them for longer. Enter docker to use Docker’s own settings, which may set no limit. Applies as a container is next created or redeployed.",
    kind: "text",
    fallback: DEFAULT_CONTAINER_LOG_LIMIT,
    relay: true,
    installationWide: true,
    normal: (value) => value.toLowerCase(),
  }),
  define("KILN_DATABASE_TERMINAL_IDLE_TIMEOUT_MINUTES", whole(1, 1_440), {
    group: "Sessions and transfers",
    description:
      "How many minutes a terminal keeps running with no page open to it.",
    kind: "number",
    fallback: "15",
    hearth: true,
  }),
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
  define("KILN_RELAY_PASSTHROUGH_MAX", whole(1), {
    group: "Sessions and transfers",
    description:
      "How many transfers may pass through Hearth at once, for all Relays together.",
    kind: "number",
    fallback: "64",
    hearth: true,
  }),
  define(
    "KILN_RELAY_PASSTHROUGH_BYTES_PER_SECOND",
    (name) =>
      matching(
        name,
        (value) => /^\d+(?:\.\d+)?$/u.test(value) && Number(value) > 0,
        `${name} must be a positive number`
      ),
    {
      group: "Sessions and transfers",
      description:
        "Bytes a second those transfers may use together. Unset, there's no limit.",
      kind: "number",
      hearth: true,
    }
  ),
  telemetry("OTEL_SDK_DISABLED", onOff, {
    description: "Turns off every trace, log and metric export.",
    kind: "flag",
    fallback: "false",
  }),
  telemetry("OTEL_EXPORTER_OTLP_ENDPOINT", webUrl, {
    description:
      "The OTLP collector traces, logs and metrics go to. Unset, this release's own applies.",
    kind: "text",
  }),
  telemetry("OTEL_EXPORTER_OTLP_HEADERS", pairs, {
    description:
      "Headers sent to the collector, as name=value pairs separated by commas, each value percent-encoded.",
    kind: "secret",
  }),
  telemetry("OTEL_TRACES_EXPORTER", exporter, {
    description:
      "otlp exports traces; none turns them off. Unset, this release's default applies.",
    kind: "text",
  }),
  telemetry("OTEL_LOGS_EXPORTER", exporter, {
    description:
      "otlp exports logs; none turns them off. Unset, this release's default applies.",
    kind: "text",
  }),
  telemetry("OTEL_METRICS_EXPORTER", exporter, {
    description:
      "otlp exports metrics, which some collectors refuse; none turns them off.",
    kind: "text",
  }),
  telemetry(
    "OTEL_TRACES_SAMPLER_ARG",
    (name) =>
      matching(
        name,
        (value) => /^\d+(?:\.\d+)?$/u.test(value) && Number(value) <= 1,
        `${name} must be a number from 0 to 1`
      ),
    {
      description:
        "The share of traces kept, from 0 to 1. Unset, this release's default applies.",
      kind: "number",
    }
  ),
  telemetry("OTEL_RESOURCE_ATTRIBUTES", pairs, {
    description:
      "Attributes added to everything exported, such as deployment.environment.name=staging, which replaces the production default.",
    kind: "text",
  }),
]

const byName = new Map(kilnSettings.map((setting) => [setting.name, setting]))

/** The setting a variable names, if it's one of Kiln's. */
export const kilnSetting = (name: string): KilnSetting | undefined =>
  byName.get(name)

/** The settings every Relay reads, which each keeps a copy of. */
export const relayKilnSettings = kilnSettings.filter((setting) => setting.relay)

// The longest value a setting holds.
const MAX_LENGTH = 8_192
const ON = /^(?:1|true|yes|on)$/iu
const OFF = /^(?:0|false|no|off)$/iu

/**
 * Checks a value someone gave a setting, and gives it back as it's kept:
 * trimmed, a switch as `true` or `false`, and null when it's blank, which
 * leaves the setting unset. Throws, naming the variable, for a value Kiln
 * can't use or a variable that isn't one of Kiln's settings.
 */
export function kilnSettingValue(
  name: string,
  given: string | null | undefined
): string | null {
  const setting = byName.get(name)
  if (!setting) throw new Error(`${name} isn't one of Kiln's settings`)
  const trimmed = given?.trim()
  if (!trimmed) return null
  if (trimmed.length > MAX_LENGTH) {
    throw new Error(`${name} can't be longer than 8,192 characters`)
  }
  if (/[\r\n\0]/u.test(trimmed)) {
    throw new Error(`${name} can't hold a line break`)
  }
  // A container may spell a switch any way Kiln reads one.
  const value =
    setting.kind !== "flag"
      ? trimmed
      : ON.test(trimmed)
        ? "true"
        : OFF.test(trimmed)
          ? "false"
          : trimmed
  const read = Result.try(() =>
    readSetting(setting.valid, environmentSettings({ [name]: value }))
  )
  if (Result.isFailure(read)) {
    const cause = read.failure
    // The refusal names the variable, then says where it was read from,
    // which here is the same name again.
    throw new Error(
      (cause instanceof Error ? cause.message : String(cause)).replace(
        / at \[[^\]]*\]$/u,
        ""
      )
    )
  }
  return setting.normal ? setting.normal(value) : value
}

/**
 * Checks a value someone is saving, as `kilnSettingValue` does, and refuses
 * to clear a setting Kiln can't run without.
 */
export function kilnSettingToSave(
  name: string,
  given: string | null | undefined
): string | null {
  const value = kilnSettingValue(name, given)
  if (value === null && byName.get(name)?.required) {
    throw new Error(`${name} can't be left unset`)
  }
  return value
}

/**
 * Whether two values of a setting come to the same thing for whatever reads
 * it: an unset one is its fallback, and a switch is on or off however it's
 * spelled.
 */
export function kilnSettingsAgree(
  setting: KilnSetting,
  one: string | null | undefined,
  other: string | null | undefined
): boolean {
  return effective(setting, one) === effective(setting, other)
}

function effective(
  setting: KilnSetting,
  value: string | null | undefined
): string {
  const given = value?.trim() || setting.fallback || ""
  if (setting.normal) return setting.normal(given)
  if (setting.kind !== "flag") return given
  return ON.test(given) ? "true" : OFF.test(given) ? "false" : given
}

const settingName = z.string().min(1).max(120)
const settingValue = z.string().max(MAX_LENGTH)

/** One setting to save; a null or blank value leaves it unset. */
export const kilnSettingWriteSchema = z.object({
  name: settingName,
  value: settingValue.nullable(),
})
export type KilnSettingWrite = z.infer<typeof kilnSettingWriteSchema>

/**
 * What Hearth sends a Relay (`relay.settings.write`): every setting Relays
 * read, as the installation has it, null for one it leaves unset. A Relay
 * whose own container sets one otherwise keeps its own, unless the setting is
 * in `take`: then it takes the installation's from now on.
 */
export const relaySettingsWriteSchema = z.object({
  /** The installation they belong to; a Relay of another refuses them. */
  installationId: z.string().min(1).max(120),
  settings: z.record(settingName, settingValue.nullable()),
  take: z.array(settingName).max(256),
})
export type RelaySettingsWrite = z.infer<typeof relaySettingsWriteSchema>

/** Where a Relay stands with the installation's settings, as it answers. */
export const relaySettingsAnswerSchema = z.object({
  /**
   * The settings its own container sets otherwise, which it keeps, with what
   * it has; null for a secret.
   */
  differs: z
    .array(z.object({ name: settingName, value: settingValue.nullable() }))
    .max(256),
  /** The settings it took that it runs without until it restarts. */
  restart: z.array(settingName).max(256),
})
export type RelaySettingsAnswer = z.infer<typeof relaySettingsAnswerSchema>
