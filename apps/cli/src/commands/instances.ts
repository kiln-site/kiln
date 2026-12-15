import {
  CPU_LIMIT_MILLIS_PER_CORE,
  CliListKind,
  instancePagePath,
  isInstanceId,
  type CliDomain,
  type CliInstanceInfo,
  type CliInstanceRow,
} from "@workspace/contracts"
import { Effect, Option } from "effect"
import { Command, Flag } from "effect/cli"

import { asking, Hearth } from "../api.js"
import {
  aNoun,
  noun,
  nounPlural,
  wrongKind,
  type InstanceKind,
} from "../kinds.js"
import { answer, formatBytes, line, lines, tableOr } from "../output.js"
import { instanceId } from "../params.js"

// `kiln list` and `kiln info`, for every kind, and the kind nouns' `list`
// and `info`, which are the same with the kind fixed.

const relayFilter = Flag.String("relay").pipe(
  Flag.withDescription("Only what this Relay hosts, by its ID"),
  Flag.filter(
    (value: string) => isInstanceId(value),
    () => "a Relay's full 12-character ID"
  ),
  Flag.optional
)

const tagFilter = Flag.String("tag").pipe(
  Flag.withDescription("Only instances with this tag"),
  Flag.optional
)
const listing = (
  kind: CliListKind | undefined,
  relay: Option.Option<string>,
  tag: Option.Option<string>
) =>
  Effect.gen(function* () {
    const { api } = yield* Hearth
    const listed = yield* api.instances.list({
      query: {
        ...(kind ? { kind } : {}),
        ...(Option.isSome(tag) ? { tag: tag.value } : {}),
        ...Option.match(relay, {
          onNone: () => ({}),
          onSome: (id) => ({ relay: id }),
        }),
      },
    })
    return answer(listed, ({ instances }) => {
      const table = tableOr(
        `No ${kind ? nounPlural(kind) : "instances"} found.`,
        [...(kind ? [] : ["KIND"]), "NAME", "STATE", "RELAY", "ID"],
        instances.map((row) => [
          ...(kind ? [] : [row.kind]),
          row.name,
          rowState(row),
          rowRelay(row),
          row.id,
        ])
      )
      return instances.some(
        (row) => row.kind !== "tunnel" && row.state === null
      )
        ? table +
            line(
              "Unknown means Hearth has no current state from the Relay. If it just restarted, check again after it reconnects."
            )
        : table
    })
  })

function rowState(row: CliInstanceRow): string {
  return row.kind === "tunnel" ? "-" : (row.state ?? "unknown")
}

function rowRelay(row: CliInstanceRow): string {
  return row.kind === "tunnel"
    ? row.gateways.map((gateway) => gateway.relayName).join(", ") || "-"
    : row.relayName
}

/** `kiln list`, or with a kind, `kiln <kinds> list`. */
export const list = (kind?: CliListKind) =>
  kind === undefined
    ? Command.make(
        "list",
        {
          kind: Flag.Literals("kind", CliListKind.literals).pipe(
            Flag.withDescription("Only instances of this kind"),
            Flag.optional
          ),
          relay: relayFilter,
          tag: tagFilter,
        },
        asking(({ kind, relay, tag }) =>
          listing(Option.getOrUndefined(kind), relay, tag)
        )
      ).pipe(Command.withDescription("List the instances you can see"))
    : Command.make(
        "list",
        { relay: relayFilter, tag: tagFilter },
        asking(({ relay, tag }) => listing(kind, relay, tag))
      ).pipe(Command.withDescription(`List your ${nounPlural(kind)}`))

/** `kiln info <id>`, or with a kind, `kiln <kind> info <id>`. */
export const info = (kind?: InstanceKind) =>
  Command.make(
    "info",
    { id: instanceId },
    asking(({ id }) =>
      Effect.gen(function* () {
        const { api, session } = yield* Hearth
        const found = yield* api.instances.info({ params: { id }, query: {} })
        if (kind !== undefined && found.kind !== kind) {
          return yield* wrongKind(found, kind, "info")
        }
        return answer(
          { ...found, panelUrl: panelUrl(session.url, found) },
          describe
        )
      })
    )
  ).pipe(
    Command.withDescription(
      kind === undefined
        ? "Show any game server, App, database or tunnel by its ID (a Relay: kiln relay info)"
        : `Show ${aNoun(kind)}`
    )
  )

/**
 * The instance an ID names, refused unless it is of `kind`: what the kind
 * nouns check before a verb that every kind has.
 */
export const expectKind = Effect.fn("cli.instances.expectKind")(function* (
  id: string,
  kind: InstanceKind | undefined,
  verb: string
) {
  if (kind === undefined) return
  const { api } = yield* Hearth
  // Only its kind: nothing more of its Relay holds up the verb.
  const found = yield* api.instances.info({
    params: { id },
    query: { details: "skip" },
  })
  if (found.kind !== kind) return yield* wrongKind(found, kind, verb)
})

// Its page in Hearth, which a gateway shares with its tunnel.
function panelUrl(hearth: string, info: CliInstanceInfo): string {
  const path =
    info.kind === "gateway"
      ? instancePagePath("tunnel", info.tunnel.id)
      : instancePagePath(info.kind, info.id)
  return `${hearth.replace(/\/+$/u, "")}${path}`
}

function describe(info: CliInstanceInfo & { panelUrl: string }): string {
  const common = [
    `Name: ${info.name}`,
    `ID: ${info.id}`,
    `Kind: ${noun(info.kind)}`,
    `Panel: ${info.panelUrl}`,
  ]
  switch (info.kind) {
    case "server":
      return lines([
        ...common,
        `Relay: ${info.relay.name}`,
        ...groupLine(info.group),
        `State: ${info.state ?? "unknown"} (desired ${info.desiredState})`,
        ...(info.stateReason ? [`Reason: ${info.stateReason}`] : []),
        `Game: ${info.game}`,
        `Implementation: ${info.implementation} ${info.version}`,
        `Java: ${info.javaVersion}`,
        ...brickLines(info),
        `Connect: ${info.connectAddress}`,
        ...(info.publicAddress ? [`Public: ${info.publicAddress}`] : []),
        ...domainLines(info.domains),
        ...limitLines(info.limits),
        ...(info.resources
          ? [
              `CPU usage: ${info.resources.cpuPercent.toFixed(1)}%`,
              `Memory usage: ${formatBytes(info.resources.memoryUsedBytes)}`,
              ...(info.resources.storageUsedBytes === null
                ? []
                : [
                    `Disk usage: ${formatBytes(info.resources.storageUsedBytes)}`,
                  ]),
            ]
          : []),
      ])
    case "app":
      return lines([
        ...common,
        `Relay: ${info.relay.name}`,
        ...groupLine(info.group),
        `State: ${info.state ?? "unknown"}`,
        `Created: ${info.createdAt}`,
        ...deploymentLines(info),
        ...deployedLines(info.deployed),
        ...(info.containers
          ? [
              `Containers: ${info.containers.running} of ${info.containers.total} running`,
            ]
          : []),
        ...(info.source ? sourceLines(info.source) : []),
        ...domainLines(info.domains),
        ...serviceLimitLines(info.serviceLimits),
        ...volumeLines(info.volumes),
      ])
    case "database":
      return lines([
        ...common,
        `Relay: ${info.relay.name}`,
        ...groupLine(info.group),
        `State: ${info.state ?? "unknown"}`,
        ...brickLines(info),
        `Engine: ${info.engine}`,
        `Image: ${info.image}`,
        `Database: ${info.databaseName}`,
        `Created: ${info.createdAt}`,
        ...domainLines(info.domains),
        ...(info.limits ? limitLines(info.limits) : []),
        ...(info.diskUsedBytes === null
          ? []
          : [`Disk usage: ${formatBytes(info.diskUsedBytes)}`]),
      ])
    case "tunnel":
      return (
        lines([
          ...common,
          `Domains: ${info.domains.join(", ") || "none"}`,
          "",
        ]) +
        tableOr(
          "No gateways.",
          ["GATEWAY", "STATE", "RELAY", "ID"],
          info.gateways.map((gateway) => [
            gateway.name,
            gateway.state ?? "unknown",
            gateway.relayName,
            gateway.id,
          ])
        )
      )
    case "gateway":
      return lines([
        ...common,
        `Relay: ${info.relay.name}`,
        `State: ${info.state ?? "unknown"}`,
        `Tunnel: ${info.tunnel.name} (${info.tunnel.id})`,
      ])
  }
}

// The Brick it was made from, and where that was read from.
function brickLines(brick: {
  readonly brickId: string | null
  readonly brickSource: string | null
}): Array<string> {
  return [
    `Brick: ${brick.brickId ?? brick.brickSource ?? "unknown"}`,
    ...(brick.brickSource ? [`Brick source: ${brick.brickSource}`] : []),
  ]
}

// The group it is in, which `kiln group info` shows.
function groupLine(
  group: { readonly id: string; readonly name: string } | null
): Array<string> {
  return group ? [`Group: ${group.name} (${group.id})`] : []
}

type AppInfo = Extract<CliInstanceInfo, { kind: "app" }>

// Includes one Hearth started or queued that its Relay doesn't report yet.
function deploymentLines({
  deployed,
  deployment,
  pendingDeployment,
}: AppInfo): Array<string> {
  const starting = pendingDeployment?.started && deployment?.state !== "running"
  const reported = starting
    ? "starting"
    : deployment
      ? `${deployment.state}, started ${deployment.startedAt}${
          deployment.finishedAt ? `, finished ${deployment.finishedAt}` : ""
        }`
      : null
  const attempted = starting ? null : deployment?.commitSha
  return [
    ...(reported ? [`Deployment: ${reported}`] : []),
    ...(attempted && attempted !== deployed?.commitSha
      ? [`Latest attempt commit: ${attempted}`]
      : []),
    ...(pendingDeployment?.queued
      ? [reported ? "Next deployment: queued" : "Deployment: queued"]
      : []),
  ]
}

/** The revision and images confirmed on the Relay, shared with app config. */
export function deployedLines(deployed: AppInfo["deployed"]): Array<string> {
  if (!deployed) return ["Deployed revision and images: unknown"]
  return [
    ...(deployed.commitSha ? [`Deployed commit: ${deployed.commitSha}`] : []),
    ...deployed.images.flatMap((container) => [
      `Deployed image (${container.service}${container.running ? "" : ", stopped"}): ${container.image ?? "unknown"}`,
      `  Image ID: ${container.imageId ?? "unknown"}`,
      `  Registry digest: ${container.imageDigest ?? "unknown"}`,
    ]),
  ]
}

/** The repository an App deploys from, and what it builds there. */
export function sourceLines(
  source: NonNullable<AppInfo["source"]>
): Array<string> {
  return [
    `Configured source: ${source.repository}, branch ${source.branch}`,
    `Builds: ${source.build === "compose" ? "Compose file" : "Dockerfile"} at ${source.path}`,
    `Deploy on push: ${source.autoDeploy ? "on" : "off"}`,
  ]
}

// The rest of each domain is `kiln domains list`'s.
function domainLines(domains: ReadonlyArray<CliDomain> | null): Array<string> {
  if (domains === null) return ["Domains: unknown"]
  if (domains.length === 0) return ["Domains: none"]
  return ["Domains:", ...domains.map((domain) => `  ${domainLine(domain)}`)]
}

// "ingest.example.com → collector:4318 (primary)".
function domainLine(domain: CliDomain): string {
  const at = `${domain.hostname}${domain.path ?? ""}`
  const where = domain.redirect
    ? ` → ${domain.redirect.to}`
    : domain.use === "database" && domain.port !== null
      ? `:${domain.port}`
      : domain.targetPort !== null
        ? ` → ${domain.service ? `${domain.service}:` : "port "}${domain.targetPort}`
        : ""
  const notes = [
    ...(domain.primary ? ["primary"] : []),
    ...(domain.redirect ? ["redirect"] : []),
    ...(domain.use === "join" ? ["join"] : []),
    ...(domain.use === "unrouted" ? ["unrouted"] : []),
    ...(domain.status === "pending" ||
    domain.status === "error" ||
    domain.status === "removing"
      ? [`DNS ${domain.status}`]
      : []),
  ]
  return `${at}${where}${notes.length > 0 ? ` (${notes.join(", ")})` : ""}`
}

// Each of an App's services' memory and CPU limits, as Hearth saved them.
function serviceLimitLines(limits: AppInfo["serviceLimits"]): Array<string> {
  const services = Object.entries(limits)
  if (services.length === 0) return ["Limits: none"]
  return [
    "Limits:",
    ...services.map(
      ([service, { cpuMillis, memoryBytes }]) =>
        `  ${service}: memory ${memoryBytes === null ? "no limit" : formatBytes(memoryBytes)}, CPU ${cpuLimit(cpuMillis, "no limit")}`
    ),
  ]
}

function cpuLimit(millis: number | null, none: string): string {
  return millis === null ? none : `${millis / CPU_LIMIT_MILLIS_PER_CORE} cores`
}

// The volumes an App uses, each with its size; what it mounts, and where,
// is `kiln mounts list`'s.
function volumeLines(volumes: AppInfo["volumes"]): Array<string> {
  if (volumes === null) return ["Volumes: unknown, as its Relay couldn't say"]
  if (volumes.length === 0) return ["Volumes: none"]
  return [
    "Volumes:",
    ...volumes.map(
      (volume) =>
        `  ${volume.name}, ${volume.sizeBytes === null ? "unmeasured" : formatBytes(volume.sizeBytes)}${volume.id ? ` (${volume.id})` : ""}`
    ),
  ]
}

function limitLines(limits: {
  readonly memoryBytes: number | null
  readonly cpuMillis: number | null
  readonly diskBytes: number | null
}): Array<string> {
  const bytes = (value: number | null) =>
    value === null ? "No limit" : formatBytes(value)
  return [
    `Memory limit: ${bytes(limits.memoryBytes)}`,
    `CPU limit: ${cpuLimit(limits.cpuMillis, "No limit")}`,
    `Disk limit: ${bytes(limits.diskBytes)}`,
  ]
}
