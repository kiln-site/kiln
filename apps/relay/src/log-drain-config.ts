/**
 * The configuration of the log drain's collector, Grafana Alloy.
 *
 * Every line is labelled the same way whichever protocol carries it, after
 * OpenTelemetry's names as Loki writes them, so Kiln's logs and what Apps
 * export themselves are found alike: `service_name` is the instance's name
 * in Kiln, `service_instance_id` its ID, `service_namespace` its kind,
 * `container_name` which of its services printed it, and `host_name` the
 * Relay. See docs/log-drain.md.
 */
import { LOKI_PUSH_PATH, type RelayLogDrain } from "@workspace/contracts"

/** Where the machine's own logs come from. */
export interface SystemLogs {
  /** Whether `/var/log` has any. */
  readonly files: boolean
  /** The folder journald keeps its journal in, if it keeps one. */
  readonly journal: string | null
}

export interface LogDrainConfigInput {
  readonly drain: Pick<
    RelayLogDrain,
    "auth" | "otherContainers" | "protocol" | "tenantId"
  >
  /** The drain's address, resolved for an App to its name on its network. */
  readonly url: string
  /** The collector's own container, which it leaves out. */
  readonly containerName: string
  /** What each instance's label holds, with its ID and name in Kiln. */
  readonly instances: ReadonlyArray<{
    readonly id: string
    readonly key: string
    readonly name: string
  }>
  readonly installationId: string | null
  readonly relayName: string
  /** Only containers of this Relay, which shares its Docker host. */
  readonly resourceNamespace: string | null
  /** The Relay's own container: its name, or how its ID starts. */
  readonly self: string
  readonly serverIdLabel: string
  readonly systemLogs: SystemLogs | null
}

/** The collector's folders, as its container has them. */
export const COLLECTOR_CONFIG_DIRECTORY = "/etc/alloy"
export const COLLECTOR_DATA_DIRECTORY = "/data"
export const COLLECTOR_JOURNAL_DIRECTORY = "/host/journal"
export const COLLECTOR_LOG_DIRECTORY = "/host/log"

// Loki turns away lines over a week old as it's set up by default, so older
// ones a container still has aren't sent to be refused.
const OLDEST = "167h"

// Alloy reads a string as Go does, which takes every escape JSON writes for
// text without control characters or lone surrogates; the contract allows
// neither.
const quote = (value: string) => JSON.stringify(value)

const escapeRegex = (value: string) =>
  value.replaceAll(/[\\^$.*+?()[\]{}|]/gu, "\\$&")

// A `$` in what a rule writes starts a group's name.
const literal = (value: string) => value.replaceAll("$", "$$$$")

// How the collector names a container's label.
const metaLabel = (label: string) =>
  `__meta_docker_container_label_${label.replaceAll(/[^a-zA-Z0-9_]/gu, "_")}`

interface Rule {
  readonly action?: "drop" | "keep"
  readonly from: ReadonlyArray<string>
  /** Matches the whole value; anything there is without one. */
  readonly matching?: string
  readonly to?: string
  readonly value?: string
}

function rule(rule: Rule): string {
  return [
    "  rule {",
    `    source_labels = [${rule.from.map(quote).join(", ")}]`,
    // Joined with nothing between them, so a rule for "has any of these" is
    // one for a value that isn't empty.
    `    separator     = ""`,
    `    regex         = ${quote(rule.matching ?? "(.+)")}`,
    ...(rule.action ? [`    action        = ${quote(rule.action)}`] : []),
    ...(rule.to ? [`    target_label  = ${quote(rule.to)}`] : []),
    ...(rule.value === undefined
      ? []
      : [`    replacement   = ${quote(rule.value)}`]),
    "  }",
  ].join("\n")
}

const CONTAINER_NAME = "__meta_docker_container_name"
// Ours to use while labelling, and never sent.
const OURS = "__tmp_ours"
const UUID = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}"

function containerRules(input: LogDrainConfigInput): Array<Rule> {
  const appId = metaLabel("kiln.app.id")
  const appService = metaLabel("kiln.app.service")
  const databaseId = metaLabel("kiln.database.id")
  const serverId = metaLabel(input.serverIdLabel)
  const owner = metaLabel("kiln.relay.owner")
  const services = [
    "kiln.relay.owned",
    "kiln.relay.infrastructure",
    "kiln.relay.storage-gateway",
    "kiln.tunnel.id",
    "io.kiln.platform.role",
  ].map(metaLabel)
  return [
    {
      action: "drop",
      from: [CONTAINER_NAME],
      matching: `/${escapeRegex(input.containerName)}`,
    },
    // Whose a container is, as kiln-containers.ts has it. The Relay's own
    // may have no label to say so.
    {
      from: [CONTAINER_NAME],
      matching: `/${escapeRegex(input.self)}`,
      to: OURS,
      value: "true",
    },
    {
      from: ["__meta_docker_container_id"],
      matching: `${escapeRegex(input.self)}.*`,
      to: OURS,
      value: "true",
    },
    ...(input.installationId
      ? [
          {
            from: [metaLabel("io.kiln.installation")],
            matching: escapeRegex(input.installationId),
            to: OURS,
            value: "true",
          },
        ]
      : []),
    ...(input.resourceNamespace
      ? [
          {
            from: [owner],
            matching: escapeRegex(input.resourceNamespace),
            to: OURS,
            value: "true",
          },
          { action: "keep" as const, from: [OURS] },
        ]
      : // Another Relay's on this host is like any Kiln doesn't manage.
        [appId, appService, databaseId, serverId, ...services].map((label) => ({
          from: [owner],
          to: label,
          value: "",
        }))),
    { from: [CONTAINER_NAME], matching: "/(.*)", to: "container_name" },
    // Kiln's one-off helpers are each named with an ID of their own, which
    // would leave the drain a stream for every run.
    {
      from: [CONTAINER_NAME],
      matching: `/(.+?)-${UUID}`,
      to: "container_name",
    },
    { from: ["container_name"], to: "service_name" },
    { from: [CONTAINER_NAME], to: "service_namespace", value: "docker" },
    // An App's containers are named after their deployment, and its services
    // aren't.
    { from: [appService], to: "container_name" },
    { from: [OURS, ...services], to: "service_namespace", value: "kiln" },
    { from: [appId], to: "service_namespace", value: "app" },
    { from: [databaseId], to: "service_namespace", value: "database" },
    { from: [serverId], to: "service_namespace", value: "game-server" },
    { from: [appId, databaseId, serverId], to: "service_instance_id" },
    ...input.instances.flatMap((instance) => {
      const from = [appId, databaseId, serverId]
      const matching = escapeRegex(instance.key)
      return [
        ...(instance.id === instance.key
          ? []
          : [
              {
                from,
                matching,
                to: "service_instance_id",
                value: instance.id,
              },
            ]),
        ...(instance.name
          ? [
              {
                from,
                matching,
                to: "service_name",
                value: literal(instance.name),
              },
            ]
          : []),
      ]
    }),
    // Still what every container starts as, so nothing above knew it.
    ...(input.drain.otherContainers
      ? []
      : [
          {
            action: "drop" as const,
            from: ["service_namespace"],
            matching: "docker",
          },
        ]),
  ]
}

/** The names in `/var/log` that hold logs, with no `.log` to say so. */
export const SYSTEM_LOG_FILES = ["syslog", "messages", "secure"]

// What syslog copies out of the journal, which is read itself.
const JOURNAL_COPIES = ["auth", "cron", "daemon", "kern", "mail", "ufw", "user"]

function fileSource(besideJournal: boolean): string {
  const names = besideJournal
    ? "*.log"
    : `{${[...SYSTEM_LOG_FILES, "*.log"].join(",")}}`
  return `
local.file_match "system" {
  path_targets = [{
    "__path__"          = ${quote(`${COLLECTOR_LOG_DIRECTORY}/${names}`)},
    "__path_exclude__"  = ${quote(besideJournal ? `${COLLECTOR_LOG_DIRECTORY}/{${JOURNAL_COPIES.join(",")}}.log` : "")},
    "service_namespace" = "system",
  }]
}

discovery.relabel "system" {
  targets = local.file_match.system.targets
${rule({
  from: ["__path__"],
  matching: `${escapeRegex(COLLECTOR_LOG_DIRECTORY)}/(.+)`,
  to: "service_name",
})}
}

loki.source.file "system" {
  targets    = discovery.relabel.system.output
  forward_to = [loki.process.drain.receiver]
  // A line in a file has no time but the one it's read at, so old ones would
  // all arrive as if they were new.
  tail_from_end = true
}
`
}

function journalSource(directory: string): string {
  return `
loki.relabel "journal" {
  forward_to = []
${[
  // Docker's journald driver writes containers there too, which the
  // collector already reads from Docker.
  {
    action: "drop" as const,
    from: ["__journal_container_id"],
  },
  { from: ["__journal_syslog_identifier"], to: "service_name" },
  {
    from: ["__journal__systemd_unit"],
    matching: "(.+?)(?:\\.service)?",
    to: "service_name",
  },
  { from: ["__journal_priority_keyword"], to: "level" },
]
  .map(rule)
  .join("\n")}
}

loki.source.journal "system" {
  path          = ${quote(directory)}
  max_age       = ${quote(OLDEST)}
  labels        = { "service_namespace" = "system" }
  relabel_rules = loki.relabel.journal.rules
  forward_to    = [loki.process.drain.receiver]
}
`
}

const systemSources = ({ files, journal }: SystemLogs) =>
  [
    ...(journal === null ? [] : [journalSource(journal)]),
    ...(files ? [fileSource(journal !== null)] : []),
  ].join("")

/** Where Loki takes logs, given its address with or without the path. */
export function lokiPushUrl(address: string): string {
  const base = address.replace(/\/+$/u, "")
  return base.endsWith(LOKI_PUSH_PATH) ? base : `${base}${LOKI_PUSH_PATH}`
}

function lokiDestination({ drain, url }: LogDrainConfigInput): string {
  const { auth } = drain
  return `
loki.write "drain" {
  endpoint {
    url                 = ${quote(lokiPushUrl(url))}
    max_backoff_period  = "30s"
    max_backoff_retries = 0
${[
  ...(drain.tenantId === null
    ? []
    : [`    tenant_id           = ${quote(drain.tenantId)}`]),
  ...(auth.kind === "bearer"
    ? [`    bearer_token        = ${quote(auth.token)}`]
    : []),
  ...(auth.kind === "basic"
    ? [
        "    basic_auth {",
        `      username = ${quote(auth.username)}`,
        `      password = ${quote(auth.password)}`,
        "    }",
      ]
    : []),
].join("\n")}
  }
}
`
}

// OpenTelemetry's names for the labels, which Loki turns back into them.
const RESOURCE_ATTRIBUTES = {
  container_name: "container.name",
  host_name: "host.name",
  service_instance_id: "service.instance.id",
  service_name: "service.name",
  service_namespace: "service.namespace",
}

function otlpDestination({ drain, url }: LogDrainConfigInput): string {
  const { auth } = drain
  const labels = Object.entries(RESOURCE_ATTRIBUTES)
  return `
otelcol.receiver.loki "drain" {
  output {
    logs = [otelcol.processor.groupbyattrs.drain.input]
  }
}

otelcol.processor.groupbyattrs "drain" {
  keys = [${labels.map(([label]) => quote(label)).join(", ")}]
  output {
    logs = [otelcol.processor.transform.drain.input]
  }
}

otelcol.processor.transform "drain" {
  error_mode = "ignore"
  log_statements {
    context    = "resource"
    statements = [
${labels
  .flatMap(([label, attribute]) => [
    `set(attributes["${attribute}"], attributes["${label}"]) where attributes["${label}"] != nil`,
    `delete_key(attributes, "${label}")`,
  ])
  .map((statement) => `      ${quote(statement)},`)
  .join("\n")}
    ]
  }
  log_statements {
    context    = "log"
    statements = [
      ${quote(`delete_key(attributes, "loki.attribute.labels")`)},
      // When a line was read would make the same one, sent again, another.
      ${quote("set(observed_time_unix_nano, 0)")},
    ]
  }
  output {
    logs = [otelcol.exporter.otlphttp.drain.input]
  }
}
${
  auth.kind === "bearer"
    ? `
otelcol.auth.bearer "drain" {
  token = ${quote(auth.token)}
}
`
    : ""
}
otelcol.exporter.otlphttp "drain" {
  client {
    endpoint = ${quote(url.replace(/\/+$/u, ""))}
${auth.kind === "bearer" ? "    auth     = otelcol.auth.bearer.drain.handler\n" : ""}  }
  retry_on_failure {
    max_elapsed_time = "0s"
  }
  sending_queue {
    block_on_overflow = true
    batch {
      flush_timeout = "1s"
      min_size      = 1000
      max_size      = 5000
      sizer         = "items"
    }
  }
}
`
}

/** The whole file. It holds the drain's credentials, so only root reads it. */
export function logDrainConfig(input: LogDrainConfigInput): string {
  const otlp = input.drain.protocol === "otlp"
  return `logging {
  level = "warn"
}

discovery.docker "containers" {
  host             = "unix:///var/run/docker.sock"
  refresh_interval = "5s"
}

discovery.relabel "containers" {
  targets = discovery.docker.containers.targets
${containerRules(input).map(rule).join("\n")}
}

loki.source.docker "containers" {
  host       = "unix:///var/run/docker.sock"
  targets    = discovery.relabel.containers.output
  forward_to = [loki.process.drain.receiver]
}
${input.systemLogs ? systemSources(input.systemLogs) : ""}
loki.process "drain" {
  stage.drop {
    older_than          = ${quote(OLDEST)}
    drop_counter_reason = "too old"
  }
  stage.static_labels {
    values = { "host_name" = ${quote(input.relayName)} }
  }
  forward_to = [${otlp ? "otelcol.receiver.loki" : "loki.write"}.drain.receiver]
}
${otlp ? otlpDestination(input) : lokiDestination(input)}`
}
