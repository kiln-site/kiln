import { z } from "zod"

/**
 * Every setting Hearth and the Relay read from their environment, as Kiln's
 * Settings page shows them. A value saved there takes precedence over the
 * variable, which only gives the first value: Hearth keeps its own settings
 * and those for its Relays in its database, and each Relay keeps the ones
 * Hearth sends it in its data volume (see docs/kiln-settings.md).
 *
 * A setting is read where it's used, so the catalog only describes it; the
 * code that reads it still owns its parsing and default.
 */

export type KilnSettingScope = "hearth" | "relay"

/**
 * When a saved value takes effect: `now`, on the next read; `restart`, when
 * what reads it starts again; `startup`, never from here, since it's needed
 * before anything can be read, or it is the machine's to decide.
 */
export type KilnSettingApplies = "now" | "restart" | "startup"

export type KilnSettingInput =
  | { readonly kind: "text"; readonly placeholder?: string }
  | { readonly kind: "url"; readonly protocols: ReadonlyArray<string> }
  | { readonly kind: "secret" }
  | { readonly kind: "flag" }
  | {
      readonly kind: "integer"
      readonly minimum: number
      readonly maximum: number
      readonly unit?: string
    }
  | {
      readonly kind: "choice"
      readonly options: ReadonlyArray<{
        readonly value: string
        readonly label: string
      }>
    }

export interface KilnSettingDefinition {
  /** The environment variable, which is also the setting's key. */
  readonly name: string
  readonly scope: KilnSettingScope
  readonly group: string
  readonly label: string
  readonly description: string
  readonly input: KilnSettingInput
  /** What applies when neither Kiln nor the environment sets it. */
  readonly fallback: string
  readonly applies: KilnSettingApplies
}

const web = { kind: "url", protocols: ["http:", "https:"] } as const
const https = { kind: "url", protocols: ["https:"] } as const
const flag = { kind: "flag" } as const
const secret = { kind: "secret" } as const
const text = (placeholder?: string) =>
  ({ kind: "text", ...(placeholder ? { placeholder } : {}) }) as const
const integer = (minimum: number, maximum: number, unit?: string) =>
  ({ kind: "integer", minimum, maximum, ...(unit ? { unit } : {}) }) as const
const choice = (...options: ReadonlyArray<readonly [string, string]>) =>
  ({
    kind: "choice",
    options: options.map(([value, label]) => ({ label, value })),
  }) as const

type Entry = Omit<KilnSettingDefinition, "scope">

const hearth = (entry: Entry): KilnSettingDefinition => ({
  ...entry,
  scope: "hearth",
})
const relay = (entry: Entry): KilnSettingDefinition => ({
  ...entry,
  scope: "relay",
})

/** The groups each scope's settings are shown in, in order. */
export const kilnSettingGroups: Readonly<
  Record<KilnSettingScope, ReadonlyArray<string>>
> = {
  hearth: [
    "General",
    "Sign-in",
    "Email",
    "Relays",
    "Integrations",
    "Telemetry",
    "Startup",
  ],
  relay: [
    "General",
    "Network",
    "Certificates",
    "Workloads",
    "Backups",
    "Browser sessions",
    "Hosting Kiln",
    "Telemetry",
    "Startup",
  ],
}

const restartHearth = "restart" as const

/**
 * Starts Hearth or a Relay from its container's settings alone, setting the
 * saved ones aside: the way back in when a saved address locks everyone out.
 */
export const IGNORE_SAVED_SETTINGS = "KILN_IGNORE_SAVED_SETTINGS"

const signals = ["TRACES", "LOGS", "METRICS"] as const

// What both Hearth and a Relay read to send their telemetry
// (packages/telemetry).
function telemetrySettings(
  scope: KilnSettingScope
): Array<KilnSettingDefinition> {
  const who = scope === "hearth" ? "Hearth" : "the Relay"
  const applies = "restart" as const
  const entry = (setting: Omit<Entry, "group" | "applies">) => ({
    ...setting,
    scope,
    group: "Telemetry",
    applies,
  })
  const lower = (signal: (typeof signals)[number]) => signal.toLowerCase()
  return [
    entry({
      name: "OTEL_EXPORTER_OTLP_ENDPOINT",
      label: "OTLP endpoint",
      description: `The OpenTelemetry collector ${who} sends traces, logs and metrics to.`,
      input: web,
      fallback: "None",
    }),
    entry({
      name: "OTEL_EXPORTER_OTLP_HEADERS",
      label: "OTLP headers",
      description:
        "Headers sent with telemetry, such as an API key, as name=value pairs separated by commas.",
      input: secret,
      fallback: "None",
    }),
    entry({
      name: "OTEL_RESOURCE_ATTRIBUTES",
      label: "Resource attributes",
      description: `Extra attributes on everything ${who} sends, as name=value pairs.`,
      input: text("deployment.environment=production"),
      fallback: "None",
    }),
    entry({
      name: "OTEL_TRACES_SAMPLER_ARG",
      label: "Trace sampling",
      description: "The share of traces kept, from 0 to 1.",
      input: text("0.1"),
      fallback: "Kiln's default",
    }),
    ...signals.flatMap((signal) => [
      entry({
        name: `OTEL_${signal}_EXPORTER`,
        label: `${signal.charAt(0)}${lower(signal).slice(1)} exporter`,
        description: `Whether ${who} exports ${lower(signal)}.`,
        input: choice(["otlp", "OTLP"], ["none", "None"]),
        fallback: "OTLP when an endpoint is set",
      }),
      entry({
        name: `OTEL_EXPORTER_OTLP_${signal}_ENDPOINT`,
        label: `OTLP ${lower(signal)} endpoint`,
        description: `Where ${lower(signal)} go instead of the OTLP endpoint, used as given.`,
        input: web,
        fallback: "The OTLP endpoint",
      }),
      entry({
        name: `OTEL_EXPORTER_OTLP_${signal}_HEADERS`,
        label: `OTLP ${lower(signal)} headers`,
        description: `Headers sent with ${lower(signal)} instead of the OTLP headers.`,
        input: secret,
        fallback: "The OTLP headers",
      }),
    ]),
    entry({
      name: "OTEL_SDK_DISABLED",
      label: "Telemetry off",
      description: `Turns off all of ${who}'s telemetry.`,
      input: flag,
      fallback: "Off",
    }),
  ]
}

export const kilnSettings: ReadonlyArray<KilnSettingDefinition> = [
  // Hearth
  hearth({
    name: "KILN_URL",
    group: "General",
    label: "Hearth address",
    description:
      "Where people open Hearth. Links in emails, invitations and Relay pairing use it. Sign-in accepts it, and always Hearth's public IP and its machine's own address too, so a wrong one can't lock you out. A Relay that hosts Kiln is sent it too, and routes it once it restarts.",
    input: web,
    fallback:
      "Its KILN_URL variable, else its public IP, else http://127.0.0.1, on its port",
    applies: restartHearth,
  }),
  hearth({
    name: "TZ",
    group: "General",
    label: "Time zone",
    description:
      "Hearth's time zone, as an IANA name such as Europe/London. Schedules keep their own.",
    input: text("UTC"),
    fallback: "UTC",
    applies: restartHearth,
  }),
  hearth({
    name: "KILN_MARKETING_URL",
    group: "General",
    label: "Website",
    description:
      "The site Hearth's Terms of Use and Privacy Policy links and install script come from.",
    input: web,
    fallback: "Kiln's website on official builds",
    applies: "now",
  }),
  hearth({
    name: "KILN_GIT_REPO",
    group: "General",
    label: "Kiln repository",
    description:
      "The GitHub repository Kiln's updates, release notes and default Brick catalog come from, as a URL or owner/repository. Change it to follow a fork.",
    input: text("kiln-site/kiln"),
    fallback: "The repository this build came from",
    applies: "now",
  }),
  hearth({
    name: "KILN_BRICKS_CATALOG_URL",
    group: "General",
    label: "Brick catalog",
    description:
      "Where Hearth reads its built-in Bricks from, in place of the repository's catalog.",
    input: text("https://…/bricks.yml"),
    fallback: "The repository's apps/bricks/bricks.yml",
    applies: "now",
  }),
  hearth({
    name: "KILN_ENABLE_SIGNUPS",
    group: "Sign-in",
    label: "Public sign-up",
    description:
      "Lets anyone with Hearth's address create an account. Without it, people join by invitation.",
    input: flag,
    fallback: "Off",
    applies: "now",
  }),
  hearth({
    name: "BETTER_AUTH_URL",
    group: "Sign-in",
    label: "Sign-in address",
    description:
      "Where sign-in runs, when it isn't Hearth's own address, such as behind a second domain.",
    input: web,
    fallback: "Hearth address",
    applies: restartHearth,
  }),
  hearth({
    name: "BETTER_AUTH_TRUSTED_ORIGINS",
    group: "Sign-in",
    label: "Trusted origins",
    description:
      "Other addresses sign-in accepts requests from, separated by commas.",
    input: text("https://admin.example.com, https://kiln.example.net"),
    fallback: "Hearth address only",
    applies: restartHearth,
  }),
  hearth({
    name: "KILN_CLI_DEFAULT_ACCESS_DAYS",
    group: "Sign-in",
    label: "CLI sign-in lifetime",
    description:
      "How long the CLI stays signed in unless someone picks another time.",
    input: integer(1, 365, "days"),
    fallback: "30 days",
    applies: "now",
  }),
  hearth({
    name: "KILN_DATABASE_TERMINAL_IDLE_TIMEOUT_MINUTES",
    group: "Sign-in",
    label: "Terminal idle timeout",
    description: "How long a terminal keeps running with no page open to it.",
    input: integer(1, 1_440, "minutes"),
    fallback: "15 minutes",
    applies: "now",
  }),
  hearth({
    name: "RESEND_API_KEY",
    group: "Email",
    label: "Resend API key",
    description:
      "Sends invitations, sign-in codes and alerts through Resend. With a sender, new accounts confirm their email.",
    input: secret,
    fallback: "No email",
    applies: restartHearth,
  }),
  hearth({
    name: "RESEND_FROM_EMAIL",
    group: "Email",
    label: "Sender",
    description:
      "The address Kiln's email comes from, on a domain Resend verified.",
    input: text("Kiln <kiln@example.com>"),
    fallback: "No email",
    applies: restartHearth,
  }),
  hearth({
    name: "KILN_RELAY_DIAL_URL",
    group: "Relays",
    label: "Address Relays dial",
    description:
      "Where Relays that can't be reached open their connection to Hearth, when it isn't Hearth's own address.",
    input: web,
    fallback: "Hearth address",
    applies: "now",
  }),
  hearth({
    name: "KILN_RELAY_CONTROL_URL",
    group: "Relays",
    label: "Relay control socket",
    description:
      "The WebSocket address Relays connect to, as ws:// or wss://, when a proxy serves it elsewhere.",
    input: { kind: "url", protocols: ["ws:", "wss:"] },
    fallback: "Address Relays dial",
    applies: "now",
  }),
  hearth({
    name: "KILN_RELAY_PASSTHROUGH_MAX",
    group: "Relays",
    label: "Transfers through Hearth",
    description:
      "How many browser transfers Hearth carries to Relays at once, for all Relays together.",
    input: integer(1, 100_000),
    fallback: "64",
    applies: restartHearth,
  }),
  hearth({
    name: "KILN_RELAY_PASSTHROUGH_BYTES_PER_SECOND",
    group: "Relays",
    label: "Transfer bandwidth",
    description:
      "Bytes a second Hearth carries to Relays for all transfers together.",
    input: integer(1, Number.MAX_SAFE_INTEGER, "bytes/s"),
    fallback: "No limit",
    applies: restartHearth,
  }),
  hearth({
    name: "MCLOGS_API_URL",
    group: "Integrations",
    label: "mclo.gs API",
    description: "Where shared server logs are uploaded.",
    input: web,
    fallback: "https://api.mclo.gs/1/log",
    applies: "now",
  }),
  ...telemetrySettings("hearth"),
  ...(
    [
      ["DB_HOST", "Database host", text()],
      ["DB_PORT", "Database port", integer(1, 65_535)],
      ["DB_NAME", "Database name", text()],
      ["DB_USERNAME", "Database user", text()],
      ["DB_PASSWORD", "Database password", secret],
      ["DB_TABLE_PREFIX", "Table prefix", text()],
      ["CACHE_HOST", "Cache host", text()],
      ["CACHE_PORT", "Cache port", integer(1, 65_535)],
      ["CACHE_DATABASE", "Cache database", integer(0, 15)],
      ["CACHE_USERNAME", "Cache user", text()],
      ["CACHE_PASSWORD", "Cache password", secret],
      ["CACHE_TLS", "Cache TLS", flag],
      ["BETTER_AUTH_SECRETS", "Encryption keyring", secret],
      [
        "KILN_ENVIRONMENT",
        "Environment",
        choice(["prod", "Production"], ["dev", "Development"]),
      ],
      ["KILN_INSTALLATION_ID", "Installation ID", text()],
      ["KILN_SETUP_TOKEN", "Setup code", secret],
      ["KILN_SUPER_USER_EMAIL", "First administrator's email", text()],
      ["KILN_SUPER_USER_PASSWORD", "First administrator's password", secret],
      ["KILN_RELAY_HOST", "Paired Relay host", text()],
      ["KILN_RELAY_PORT", "Paired Relay port", integer(1, 65_535)],
      ["KILN_RELAY_PUBLIC_URL", "Paired Relay public address", https],
      ["KILN_RELAY_BOOTSTRAP_TOKEN", "Paired Relay token", secret],
      ["KILN_GRYPE_PATH", "Grype", text()],
      ["KILN_VULNERABILITY_DB_DIR", "Vulnerability database folder", text()],
      ["HOST", "Listen address", text()],
      ["PORT", "Listen port", integer(1, 65_535)],
    ] as const
  ).map(([name, label, input]) =>
    hearth({
      name,
      group: "Startup",
      label,
      description: startupDescription("hearth", name),
      input,
      fallback: "",
      applies: "startup",
    })
  ),

  // Relays
  relay({
    name: "KILN_GIT_REPO",
    group: "General",
    label: "Kiln repository",
    description:
      "The GitHub repository the Relay's updates come from, as a URL or owner/repository. Change it to follow a fork.",
    input: text("kiln-site/kiln"),
    fallback: "The repository this build came from",
    applies: "restart",
  }),
  relay({
    name: "KILN_RELAY_HOST",
    group: "Network",
    label: "Advertised host",
    description:
      "The name or address browsers and Hearth reach this Relay at, which its certificate is issued for.",
    input: text("relay.example.com"),
    fallback: "The machine's host name",
    applies: "restart",
  }),
  relay({
    name: "KILN_RELAY_PUBLIC_PORT",
    group: "Network",
    label: "Public port",
    description:
      "The port browsers reach the Relay on, when a proxy or port mapping publishes it on another.",
    input: integer(1, 65_535),
    fallback: "The Relay's port",
    applies: "restart",
  }),
  relay({
    name: "KILN_RELAY_GAME_HOST",
    group: "Network",
    label: "Game server host",
    description:
      "Where players connect to game servers. public-ip looks up the machine's public IPv4 address.",
    input: text("play.example.com or public-ip"),
    fallback: "Advertised host",
    applies: "restart",
  }),
  relay({
    name: "KILN_RELAY_GAME_PORT_RANGE",
    group: "Network",
    label: "Game server ports",
    description: "The ports game servers are given, as a range.",
    input: text("30000-39999"),
    fallback: "30000-39999",
    applies: "restart",
  }),
  relay({
    name: "KILN_RELAY_DISCOVER_PUBLIC_IP",
    group: "Network",
    label: "Discover public IP",
    description:
      "Looks up the machine's public address when no advertised host is set.",
    input: flag,
    fallback: "On",
    applies: "restart",
  }),
  relay({
    name: "KILN_RELAY_PROXY",
    group: "Network",
    label: "Proxy",
    description:
      "What serves the Relay and its web routes: itself, Hearth, its own Traefik, or Coolify's proxy. Change it under Proxy on the Relay's Info page, which tries the switch first.",
    input: choice(
      ["none", "None"],
      ["hearth", "Through Hearth"],
      ["traefik", "Traefik"],
      ["coolify", "Coolify"]
    ),
    fallback: "None, or Through Hearth on a Relay that hosts Kiln",
    applies: "startup",
  }),
  relay({
    name: "KILN_RELAY_PUBLIC_URL",
    group: "Network",
    label: "Coolify address",
    description: "The https address Coolify's proxy serves the Relay at.",
    input: https,
    fallback: "From Coolify",
    applies: "restart",
  }),
  relay({
    name: "KILN_RELAY_PUBLIC_ROUTE",
    group: "Network",
    label: "Check public route",
    description:
      "Whether the Relay checks Hearth can reach it directly, before falling back to dialing Hearth.",
    input: choice(["check", "Check"], ["skip", "Don't check"]),
    fallback: "Don't check",
    applies: "restart",
  }),
  relay({
    name: "KILN_RELAY_TLS_MODE",
    group: "Certificates",
    label: "TLS",
    description:
      "managed issues the Relay's own certificate; external uses the files below.",
    input: choice(
      ["managed", "Managed"],
      ["external", "External files"],
      ["development", "Development"]
    ),
    fallback: "Managed",
    applies: "restart",
  }),
  relay({
    name: "KILN_RELAY_TLS_CERT_FILE",
    group: "Certificates",
    label: "Certificate file",
    description:
      "The certificate's path inside the Relay's container, for external TLS.",
    input: text("/certs/relay.pem"),
    fallback: "None",
    applies: "restart",
  }),
  relay({
    name: "KILN_RELAY_TLS_KEY_FILE",
    group: "Certificates",
    label: "Key file",
    description:
      "The private key's path inside the Relay's container, for external TLS.",
    input: text("/certs/relay-key.pem"),
    fallback: "None",
    applies: "restart",
  }),
  relay({
    name: "KILN_RELAY_ACME_EMAIL",
    group: "Certificates",
    label: "ACME email",
    description:
      "The contact Traefik registers with Let's Encrypt. Change it under Proxy on the Relay's Info page, which tries the switch first.",
    input: text("admin@example.com"),
    fallback: "None",
    applies: "startup",
  }),
  relay({
    name: "KILN_RELAY_ACME_CA_SERVER",
    group: "Certificates",
    label: "ACME directory",
    description:
      "Another ACME directory for Traefik, such as Let's Encrypt's staging one.",
    input: https,
    fallback: "Let's Encrypt",
    applies: "restart",
  }),
  relay({
    name: "KILN_RELAY_TRAEFIK_IMAGE",
    group: "Certificates",
    label: "Traefik image",
    description:
      "The image the Relay runs its Traefik from. Change it under Proxy on the Relay's Info page, which tries the switch first.",
    input: text("traefik:v3"),
    fallback: "Kiln's pinned Traefik",
    applies: "startup",
  }),
  relay({
    name: "KILN_RELAY_RESERVED_MEMORY",
    group: "Workloads",
    label: "Memory for Kiln and the OS",
    description:
      "Memory kept away from game servers, Apps and databases, as a size such as 3g.",
    input: text("3g"),
    fallback: "1 GiB, or 2 GiB with Kiln on the machine",
    applies: "restart",
  }),
  relay({
    name: "KILN_RELAY_WORKLOAD_MEMORY_LIMIT",
    group: "Workloads",
    label: "Shared memory ceiling",
    description: "Holds every workload together under what's left.",
    input: flag,
    fallback: "On",
    applies: "restart",
  }),
  relay({
    name: "KILN_RELAY_CRASH_RETRY_LIMIT",
    group: "Workloads",
    label: "Crash restarts",
    description:
      "How many times a crashed workload is started again before it's left stopped.",
    input: integer(0, 10),
    fallback: "2",
    applies: "restart",
  }),
  relay({
    name: "KILN_RELAY_CRASH_RETRY_DELAY_SECONDS",
    group: "Workloads",
    label: "Crash restart delay",
    description: "How long the first restart after a crash waits.",
    input: integer(0, 300, "seconds"),
    fallback: "5 seconds",
    applies: "restart",
  }),
  relay({
    name: "KILN_RELAY_CRASH_STABILITY_SECONDS",
    group: "Workloads",
    label: "Stable after",
    description: "How long a workload runs before its crash count starts over.",
    input: integer(15, 3_600, "seconds"),
    fallback: "300 seconds",
    applies: "restart",
  }),
  relay({
    name: "KILN_RELAY_SCREEN_SHARING_ADDRESS",
    group: "Workloads",
    label: "Screen Sharing address",
    description:
      "Where a Relay in Docker on a Mac reaches the Mac's Screen Sharing, as host:port.",
    input: text("host.docker.internal:5900"),
    fallback: "host.docker.internal:5900",
    applies: "restart",
  }),
  relay({
    name: "MCLOGS_API_URL",
    group: "Workloads",
    label: "mclo.gs API",
    description: "Where the Relay uploads shared server logs.",
    input: web,
    fallback: "https://api.mclo.gs/1/log",
    applies: "restart",
  }),
  relay({
    name: "KILN_BACKUP_TIMEOUT",
    group: "Backups",
    label: "Backup timeout",
    description: "How long one backup may run before it's stopped.",
    input: integer(1, 10_080, "minutes"),
    fallback: "60 minutes",
    applies: "restart",
  }),
  ...(
    [
      ["SESSIONS_MAX", "Sessions", 1, 100_000, "512"],
      ["SESSIONS_PER_INSTANCE_MAX", "Sessions per instance", 1, 100_000, "256"],
      ["SESSIONS_PER_USER_MAX", "Sessions per person", 1, 100_000, "64"],
      [
        "SESSIONS_PER_USER_INSTANCE_MAX",
        "Sessions per person and instance",
        1,
        100_000,
        "16",
      ],
      ["PENDING_HANDSHAKES_MAX", "Pending handshakes", 1, 10_000, "64"],
      [
        "PENDING_HANDSHAKES_PER_IP_MAX",
        "Pending handshakes per address",
        1,
        10_000,
        "16",
      ],
      ["PENDING_FILE_AUTH_MAX", "Pending file sign-ins", 1, 1_024, "16"],
      ["FILE_REPLAYS_MAX", "File replay entries", 1, 1_000_000, "65536"],
      ["OUTBOX_MESSAGES_MAX", "Queued messages per session", 8, 16_384, "256"],
      [
        "OUTBOX_BYTES_MAX",
        "Queued bytes per session",
        65_536,
        67_108_864,
        "2097152",
      ],
    ] as const
  ).map(([suffix, label, minimum, maximum, fallback]) =>
    relay({
      name: `KILN_RELAY_BROWSER_${suffix}`,
      group: "Browser sessions",
      label,
      description:
        "A limit on browsers connected straight to the Relay. A limit under another it depends on must fit within it.",
      input: integer(minimum, maximum),
      fallback,
      applies: "restart",
    })
  ),
  relay({
    name: "KILN_RELAY_BROWSER_SUBLIMITS_ENFORCE",
    group: "Browser sessions",
    label: "Enforce per-person limits",
    description:
      "Holds each person and instance to its share, not only the total.",
    input: flag,
    fallback: "On",
    applies: "restart",
  }),
  relay({
    name: "KILN_URL",
    group: "Hosting Kiln",
    label: "Hearth address",
    description:
      "On a Relay that hosts Kiln, the address it routes to Hearth. It follows Hearth's own address: change that under Hearth.",
    input: web,
    fallback: "The address it installed Kiln with",
    applies: "startup",
  }),
  relay({
    name: "KILN_PLATFORM_PROXY",
    group: "Hosting Kiln",
    label: "Hearth's proxy",
    description:
      "traefik serves an https Hearth address on ports 80 and 443; coolify labels Hearth for Coolify's proxy. Changing it recreates Hearth's container, so it's set where the Relay that hosts Kiln starts.",
    input: choice(
      ["none", "None"],
      ["traefik", "Traefik"],
      ["coolify", "Coolify"]
    ),
    fallback: "None",
    applies: "startup",
  }),
  relay({
    name: "KILN_PLATFORM_HEARTH_PORT",
    group: "Hosting Kiln",
    label: "Hearth's port",
    description:
      "The host port Hearth is published on. Changing it recreates Hearth's container, so it's set where the Relay that hosts Kiln starts.",
    input: integer(1, 65_535),
    fallback: "3000",
    applies: "startup",
  }),
  relay({
    name: "KILN_PLATFORM_HEARTH_BIND",
    group: "Hosting Kiln",
    label: "Hearth's bind address",
    description:
      "The host address Hearth's port is published on. Changing it recreates Hearth's container, so it's set where the Relay that hosts Kiln starts.",
    input: text("0.0.0.0"),
    fallback: "0.0.0.0",
    applies: "startup",
  }),
  ...telemetrySettings("relay"),
  ...(
    [
      [
        "KILN_RELAY_MODE",
        "Mode",
        choice(["node", "Node"], ["platform", "Hosts Kiln"]),
      ],
      ["KILN_RELAY_DATA_DIR", "Data folder", text()],
      ["KILN_RELAY_JOIN", "Join link", secret],
      ["KILN_RELAY_BOOTSTRAP_TOKEN", "Bootstrap token", secret],
      ["KILN_RELAY_BOOTSTRAP_TOKEN_FILE", "Bootstrap token file", text()],
      ["KILN_RELAY_PORT", "Port", integer(1, 65_535)],
      ["KILN_RELAY_SFTP_PORT", "SFTP port", integer(1, 65_535)],
      ["KILN_RELAY_HEALTH_PORT", "Health check port", integer(1, 65_535)],
      ["KILN_RELAY_BIND_HOST", "Bind address", text()],
      ["KILN_RELAY_HOST_ROOT", "Host root", text()],
      ["KILN_RELAY_CONTAINER", "Own container", text()],
      ["KILN_RELAY_RESOURCE_NAMESPACE", "Resource namespace", text()],
      ["KILN_RELAY_HOST_ACCESS", "Host access", flag],
      ["KILN_RELAY_ALLOW_PROVISIONING", "Allow new instances", flag],
      ["KILN_RELAY_SFTP_DEV_AUTH", "Development SFTP sign-in", flag],
      ["KILN_RELAY_DESKTOP_IMAGE", "Desktop image", text()],
      ["KILN_INSTALLATION_ID", "Installation ID", text()],
      ["KILN_PLATFORM_BACKUP_KEY", "Platform backup key", secret],
      ["KILN_RELAY_NAME", "First name", text()],
      ["KILN_RELAY_RESTIC_PATH", "Restic", text()],
      ["KILN_RELAY_SYFT_PATH", "Syft", text()],
      ["KILN_RELAY_DATABASE_GATE_PATH", "Database gate", text()],
      ["KILN_PLATFORM_HEARTH_IMAGE", "Hearth image", text()],
      ["KILN_PLATFORM_DATABASE_IMAGE", "Kiln's database image", text()],
      ["KILN_PLATFORM_CACHE_IMAGE", "Kiln's cache image", text()],
      [
        "KILN_RELAY_PLATFORM_DATABASE_CONTAINER",
        "Kiln's database container",
        text(),
      ],
      ["KILN_RELAY_PLATFORM_DATABASE_NAME", "Kiln's database name", text()],
      [IGNORE_SAVED_SETTINGS, "Ignore saved settings", flag],
    ] as const
  ).map(([name, label, input]) =>
    relay({
      name,
      group: "Startup",
      label,
      description: startupDescription("relay", name),
      input,
      fallback: "",
      applies: "startup",
    })
  ),
]

function startupDescription(scope: KilnSettingScope, name: string): string {
  if (name === IGNORE_SAVED_SETTINGS) {
    return "Starts the Relay from its container's settings alone, setting what's saved here aside: the way back if saved settings cut it off from Hearth. Set it on the container, fix the setting here, then remove it."
  }
  if (scope === "hearth") {
    if (name.startsWith("KILN_RELAY_")) {
      return "Pairs the Relay beside Hearth as it first starts. Change that Relay's own settings under Relays."
    }
    if (name.startsWith("KILN_SUPER_USER_") || name === "KILN_SETUP_TOKEN") {
      return "Only creates the first administrator. Manage accounts from Users."
    }
    if (name === "KILN_INSTALLATION_ID") {
      return "Names this installation from its first start, so it never changes."
    }
    return "Hearth needs it before it can read its saved settings, so it's set where Hearth starts."
  }
  switch (name) {
    case "KILN_RELAY_HOST_ACCESS":
    case "KILN_RELAY_ALLOW_PROVISIONING":
    case "KILN_RELAY_SFTP_DEV_AUTH":
      return "What the Relay allows is its machine's to decide, so Hearth can't widen it. Set it on the Relay's container."
    case "KILN_RELAY_DESKTOP_IMAGE":
      return "The image remote desktops run, with the machine's display. It's the Relay's machine's to choose, so it's set on the Relay's container."
    case "KILN_RELAY_NAME":
      return "Only names the Relay as it first pairs. Rename it from its page."
    case "KILN_RELAY_RESTIC_PATH":
    case "KILN_RELAY_SYFT_PATH":
    case "KILN_RELAY_DATABASE_GATE_PATH":
      return "Where the tool is in the Relay's image, which ships it."
    case "KILN_PLATFORM_HEARTH_IMAGE":
    case "KILN_PLATFORM_DATABASE_IMAGE":
    case "KILN_PLATFORM_CACHE_IMAGE":
      return "Chosen once, as the Relay installs Kiln. Kiln's updates replace Hearth's image after that."
    case "KILN_RELAY_PORT":
    case "KILN_RELAY_SFTP_PORT":
    case "KILN_RELAY_HEALTH_PORT":
    case "KILN_RELAY_BIND_HOST":
      return "Docker publishes this port where the Relay's container is created, so it's set there."
    default:
      return "The Relay needs it before it can read its saved settings, or it never changes after the first start, so it's set on the Relay's container."
  }
}

/** Every setting in one scope, keyed by its name. */
export const kilnSettingsByScope: Readonly<
  Record<KilnSettingScope, ReadonlyMap<string, KilnSettingDefinition>>
> = {
  hearth: new Map(
    kilnSettings
      .filter((setting) => setting.scope === "hearth")
      .map((setting) => [setting.name, setting])
  ),
  relay: new Map(
    kilnSettings
      .filter((setting) => setting.scope === "relay")
      .map((setting) => [setting.name, setting])
  ),
}

/** A setting that can be saved in Kiln, or null for any other name. */
export function editableKilnSetting(
  scope: KilnSettingScope,
  name: string
): KilnSettingDefinition | null {
  const setting = kilnSettingsByScope[scope].get(name)
  return setting && setting.applies !== "startup" ? setting : null
}

const TRUE = /^(?:1|true|yes|on)$/iu
const FALSE = /^(?:0|false|no|off)$/iu

/**
 * A value as Kiln saves it, or why it can't be: trimmed, a switch as true or
 * false, which both Hearth and the Relay read. The reader still checks it
 * against the rest of its settings.
 */
export function normalizeKilnSettingValue(
  setting: KilnSettingDefinition,
  value: string
): { readonly value: string } | { readonly error: string } {
  const input = setting.input
  // A secret keeps its spaces, as a password would.
  const trimmed = input.kind === "secret" ? value : value.trim()
  if (!trimmed.trim()) {
    return { error: `${setting.label} can't be blank. Reset it instead.` }
  }
  if (/[\r\n\0]/u.test(trimmed)) {
    return { error: `${setting.label} must be on one line.` }
  }
  switch (input.kind) {
    case "flag":
      if (TRUE.test(trimmed)) return { value: "true" }
      if (FALSE.test(trimmed)) return { value: "false" }
      return { error: `${setting.label} must be on or off.` }
    case "integer": {
      const parsed = Number(trimmed)
      return /^\d+$/u.test(trimmed) &&
        parsed >= input.minimum &&
        parsed <= input.maximum
        ? { value: String(parsed) }
        : {
            error: `${setting.label} must be a whole number from ${input.minimum} to ${input.maximum}.`,
          }
    }
    case "choice":
      return input.options.some((option) => option.value === trimmed)
        ? { value: trimmed }
        : {
            error: `${setting.label} must be ${input.options.map((option) => option.value).join(", ")}.`,
          }
    case "url": {
      const url = URL.parse(trimmed)
      return url && input.protocols.includes(url.protocol)
        ? { value: trimmed }
        : {
            error: `${setting.label} must be an absolute ${input.protocols.map((protocol) => protocol.slice(0, -1)).join(" or ")} address.`,
          }
    }
    case "secret":
    case "text":
      return trimmed.length > 4_096
        ? { error: `${setting.label} is too long.` }
        : { value: trimmed }
  }
}

// What a Relay reports of its settings, and what Hearth sends it.

export const relaySettingsWriteSchema = z.strictObject({
  /** Every setting Hearth saved for this Relay; any other is cleared. */
  settings: z.record(z.string().min(1).max(128), z.string().max(4_096)),
  /**
   * Hearth's saved address, which a Relay that hosts it routes to; null when
   * Hearth's comes from its environment. Only the Hearth it installed is
   * heard, so another paired Hearth can't move it.
   */
  hearthUrl: z.string().max(4_096).nullable(),
})

export type RelaySettingsWrite = z.infer<typeof relaySettingsWriteSchema>

export const relaySettingsReportSchema = z.object({
  settings: z.array(
    z.object({
      name: z.string(),
      /** Its container's variable; null for a secret, unset or not. */
      environment: z.string().nullable(),
      environmentSet: z.boolean(),
      /** What Hearth last sent it. */
      saved: z.string().nullable(),
      /** What it started with, which a restart replaces with `saved`. */
      active: z.string().nullable(),
      /** Whether its next start changes it, a secret's included. */
      restartPending: z.boolean(),
    })
  ),
  /** Why the Relay started from its environment alone, ignoring `saved`. */
  error: z.string().nullable(),
})

export type RelaySettingsReport = z.infer<typeof relaySettingsReportSchema>
