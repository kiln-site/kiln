import {
  relayFingerprintPattern,
  relayJoinIdPattern,
  type CliRelay,
  type CliRelayCapacity,
  type CliRelayInfo,
  type CliRelayJoin,
  type CliRelayUpdated,
} from "@workspace/contracts"
import { Duration, Effect, Option } from "effect"
import { Argument, Command, Flag } from "effect/cli"

import { asking, Hearth, longRequest, RequestTimeout } from "../api.js"
import { commandError, usageError } from "../errors.js"
import { Json } from "../globals.js"
import {
  answer,
  formatBytes,
  line,
  lines,
  tableOr,
  writeOut,
} from "../output.js"
import { relayId } from "../params.js"

// `kiln relays list`, `kiln relays confirm <join>`,
// `kiln relay info <relay-id>`, `kiln relay update <relay-id>` and
// `kiln relay mount-host-files <relay-id>`.

const platformOf = (relay: CliRelay) =>
  [relay.platform, relay.arch].filter(Boolean).join("/")

const list = Command.make(
  "list",
  {},
  asking(() =>
    Effect.gen(function* () {
      const { api } = yield* Hearth
      const listed = yield* api.relays.list()
      return answer(listed, ({ relays }) =>
        tableOr(
          "No Relays found.",
          ["NAME", "STATUS", "VERSION", "PLATFORM", "ID"],
          relays.map((relay) => [
            relay.name,
            relay.status,
            relay.version ?? "-",
            platformOf(relay) || "-",
            relay.id,
          ])
        )
      )
    })
  )
).pipe(Command.withDescription("List the Relays you can see"))

const instancesFlag = Flag.Boolean("instances").pipe(
  Flag.withDescription(
    "List each instance's limits that count against the node's capacity"
  ),
  Flag.withoutNegation,
  Flag.withDefault(false)
)

const info = Command.make(
  "info",
  { relayId, instances: instancesFlag },
  asking(({ instances, relayId }) =>
    Effect.gen(function* () {
      const { api } = yield* Hearth
      const found = yield* api.relays.info({ params: { relayId } })
      return answer(found, (value) => describe(value, instances))
    })
  )
).pipe(
  Command.withDescription(
    "Show a Relay's connection, advertised host, web DNS target and node capacity"
  )
)

// As the Files page's Mount host files button: the Relay restarts with its
// host's filesystem mounted, and puts itself back if that fails.
const mountHostFiles = Command.make(
  "mount-host-files",
  { relayId },
  asking(({ relayId }) =>
    Effect.gen(function* () {
      const { api } = yield* Hearth
      // Hearth waits on the Relay, longer than an ordinary request.
      const mounted = yield* api.relays
        .mountHostFiles({ params: { relayId } })
        .pipe(Effect.provideService(RequestTimeout, longRequest))
      return answer(mounted, ({ status }) =>
        line(
          status === "ready"
            ? `Relay ${relayId} already has its host files mounted.`
            : `Relay ${relayId} is restarting with its host files mounted. Its game servers, Apps and databases keep running.`
        )
      )
    })
  )
).pipe(
  Command.withDescription(
    "Restart a Relay with its host's filesystem mounted, for its Files page"
  )
)

// An IPv6 address in brackets, so its port reads apart from it.
function hostPort({ hostname, port }: { hostname: string; port: number }) {
  return `${hostname.includes(":") && !hostname.startsWith("[") ? `[${hostname}]` : hostname}:${port}`
}

const dnsSources = {
  relay: "Relay public host",
  instance: "game server fallback",
  connection: "Hearth connection fallback",
}

function describe(
  {
    address,
    advertisedHost,
    capacity,
    node,
    relay,
    webDnsTarget,
  }: CliRelayInfo,
  instances: boolean
): string {
  return (
    lines([
      `Name: ${relay.name}`,
      `ID: ${relay.id}`,
      `Status: ${relay.status}`,
      `Version: ${relay.version ?? "unknown"}`,
      `Platform: ${platformOf(relay) || "unknown"}`,
      `Hearth connection: ${hostPort(address)}`,
      `Advertised host (SFTP): ${advertisedHost ?? "unknown"}`,
      webDnsTarget
        ? `Managed web DNS target: ${webDnsTarget.host} (${dnsSources[webDnsTarget.source]})`
        : "Managed web DNS target: unavailable",
      ...(node
        ? [
            `Can provision servers: ${node.canProvisionServers ? "yes" : "no"}`,
            `Node: ${node.name}`,
            `CPU: ${node.cpuCores} cores, ${node.cpuLoadPercent.toFixed(1)}% load`,
            `Memory: ${usage(node.memory)}`,
            `Storage: ${usage(node.storage)}`,
            ...(node.uptimeSeconds === null
              ? []
              : [`Uptime: ${Math.floor(node.uptimeSeconds / 3_600)}h`]),
          ]
        : []),
    ]) + (capacity ? describeCapacity(capacity, instances) : "")
  )
}

const isPortNumber = (value: number) =>
  Number.isInteger(value) && value >= 1 && value <= 65_535

// As Edit connection in Hearth: the address first, since a Relay takes its
// new name itself and can't while Hearth looks for it where it isn't.
const update = Command.make(
  "update",
  {
    relayId,
    name: Flag.String("name").pipe(
      Flag.withDescription("Its new name"),
      Flag.optional
    ),
    hostname: Flag.String("hostname").pipe(
      Flag.withDescription(
        "The hostname or IP address Hearth connects to. The Relay sets its own advertised host."
      ),
      Flag.filter(
        (value) => !/[/\s]/u.test(value),
        () => "a hostname or IP address alone, without https:// or a path"
      ),
      Flag.optional
    ),
    port: Flag.Int("port").pipe(
      Flag.withDescription("The port Hearth reaches it at"),
      Flag.filter(isPortNumber, () => "a port from 1 to 65535"),
      Flag.optional
    ),
  },
  asking(({ hostname, name, port, relayId }) =>
    Effect.gen(function* () {
      if (
        Option.isNone(name) &&
        Option.isNone(hostname) &&
        Option.isNone(port)
      ) {
        return yield* usageError(
          "Say what changes: --name, --hostname or --port."
        )
      }
      const { api } = yield* Hearth
      const updated = yield* api.relays.update({
        params: { relayId },
        payload: {
          ...Option.match(name, {
            onNone: () => ({}),
            onSome: (n) => ({ name: n }),
          }),
          ...Option.match(hostname, {
            onNone: () => ({}),
            onSome: (h) => ({ hostname: h }),
          }),
          ...Option.match(port, {
            onNone: () => ({}),
            onSome: (p) => ({ port: p }),
          }),
        },
      })
      return answer(updated, describeUpdate)
    })
  )
).pipe(
  Command.withDescription(
    "Rename a Relay, or change the hostname and port Hearth reaches it at"
  )
)

function describeUpdate({ address, before, relay }: CliRelayUpdated): string {
  const renamed = before.name !== relay.name
  const hostnameChanged = before.address.hostname !== address.hostname
  const moved = hostnameChanged || before.address.port !== address.port
  if (!renamed && !moved) {
    return line(`Relay ${relay.id} already has that name and address.`)
  }
  return lines([
    `Updated Relay ${relay.id}:`,
    ...(renamed ? [`  Name: ${before.name} -> ${relay.name}`] : []),
    ...(moved
      ? [
          `  Hearth connection: ${hostPort(before.address)} -> ${hostPort(address)}`,
        ]
      : []),
    // Its status may be its own connection to Hearth, which says nothing
    // of the new address.
    ...(hostnameChanged
      ? [
          `The Relay still sets its own advertised host. Check its web DNS target with \`kiln relay info ${relay.id}\`.`,
        ]
      : []),
    `Status: ${relay.status}`,
  ])
}

const isJoinId = (value: string) => relayJoinIdPattern.test(value)

// A join, by the confirm link its installer printed or the ID it carries.
interface JoinReference {
  readonly id: string
  readonly origin: string | null
}

function joinReference(value: string): JoinReference | null {
  const trimmed = value.trim()
  if (isJoinId(trimmed)) return { id: trimmed, origin: null }
  if (!URL.canParse(trimmed)) return null
  const url = new URL(trimmed)
  const id = url.searchParams.get("join")
  return id !== null && isJoinId(id) ? { id, origin: url.origin } : null
}

const joinArgument = Argument.String("join").pipe(
  Argument.withDescription(
    "The confirm link the installer printed (…/infra/relays?join=…), or the join ID it ends with"
  ),
  Argument.mapTryCatch(
    (value) => {
      const reference = joinReference(value)
      if (!reference) throw new Error("not a join")
      return reference
    },
    () =>
      'the link the installer printed after "Confirm this Relay in Hearth", or the join ID it ends with'
  )
)

const fingerprintFlag = Flag.String("fingerprint").pipe(
  Flag.withDescription(
    "The Relay's fingerprint, exactly as its installer printed it; without it, the Relay is only shown"
  ),
  Flag.filter(
    (value) => relayFingerprintPattern.test(value),
    () => "the 43-character fingerprint the installer printed"
  ),
  Flag.optional
)

// How long the CLI follows the Relay being added once it's confirmed:
// pairing goes back and forth with the Relay, normally in seconds.
const ADDING_POLL = Duration.seconds(2)
const ADDING_LIMIT = Duration.minutes(2)

const settled = (join: CliRelayJoin) =>
  join.state !== "confirming" || join.error !== null

// As the Add Relay dialog's button in Hearth, for whoever opened it there:
// the Relay that answered the join is shown, and with the fingerprint its
// installer printed, added.
const confirm = Command.make(
  "confirm",
  {
    join: joinArgument,
    fingerprint: fingerprintFlag,
    name: Flag.String("name").pipe(
      Flag.withDescription(
        "What to call it, instead of the name it gave; not for one Hearth already has"
      ),
      Flag.optional
    ),
  },
  asking(({ fingerprint, join, name }) =>
    Effect.gen(function* () {
      const { api, session } = yield* Hearth
      if (join.origin !== null && join.origin !== new URL(session.url).origin) {
        return yield* usageError(
          `That link is for ${join.origin}, but this CLI uses ${new URL(session.url).origin}. Pick its profile with --profile, or pass --url.`
        )
      }
      const params = { joinId: join.id }
      if (Option.isNone(fingerprint)) {
        const found = yield* api.relays.join({ params })
        return answer(found, describeJoin)
      }
      let joined = yield* api.relays.confirmJoin({
        params,
        payload: {
          fingerprint: fingerprint.value,
          ...Option.match(name, {
            onNone: () => ({}),
            onSome: (n) => ({ name: n }),
          }),
        },
      })
      if (!settled(joined)) {
        // With --json, stdout holds one document.
        if (!(yield* Json))
          yield* writeOut(line("Confirmed. Adding the Relay…"))
        joined = yield* Effect.gen(function* () {
          let current = joined
          while (!settled(current)) {
            yield* Effect.sleep(ADDING_POLL)
            current = yield* api.relays.join({ params })
          }
          return current
        }).pipe(
          Effect.timeoutOrElse({
            duration: ADDING_LIMIT,
            orElse: () => api.relays.join({ params }),
          })
        )
      }
      return answer(joined, describeConfirmed, joinFailure(joined))
    })
  )
).pipe(
  Command.withDescription(
    "Confirm a Relay its installer is waiting on, as Add Relay in Hearth does"
  )
)

function joinFailure(join: CliRelayJoin) {
  if (join.error !== null) {
    return commandError({
      code: "join_failed",
      message: `Hearth couldn't add the Relay: ${join.error}`,
    })
  }
  switch (join.state) {
    case "needs_review":
      return commandError({
        code: "join_needs_review",
        message:
          "The Relay's installation ID changed while it was being added. Choose again in Hearth's Add Relay dialog.",
      })
    case "paired":
    case "confirming":
      return undefined
    default:
      // Refreshed or expired in Hearth meanwhile.
      return commandError({
        code: "join_stopped",
        message:
          "This join ended before the Relay was added. Open Add Relay in Hearth for a new install command.",
      })
  }
}

function describeConfirmed(join: CliRelayJoin): string {
  if (join.state === "paired" && join.pairedRelayId !== null) {
    return lines([
      `Added Relay ${join.pairedRelayId}. Its installer finishes on its own.`,
      `See it with \`kiln relay info ${join.pairedRelayId}\`.`,
    ])
  }
  if (join.state !== "confirming" || join.error !== null) return ""
  return line(
    "Hearth is still adding the Relay. `kiln relays list` shows it once it's added."
  )
}

function describeJoin(join: CliRelayJoin): string {
  const { relay } = join
  switch (join.state) {
    case "waiting":
      return line(
        "No Relay has answered this join yet. Run its install command on the Relay's machine first."
      )
    case "paired":
      return line(`This join already added Relay ${join.pairedRelayId ?? ""}.`)
    case "expired":
    case "revoked":
      return line(
        "This join can't add a Relay any more. Open Add Relay in Hearth for a new install command."
      )
    case "confirming":
      return line(
        join.error === null
          ? "This Relay is being added now."
          : `Adding this Relay stopped: ${join.error}`
      )
    case "announced":
    case "needs_review":
      break
  }
  if (!relay) return ""
  const minutes = Math.max(0, Math.ceil((join.expiresAt - Date.now()) / 60_000))
  return lines([
    `Name: ${relay.name}`,
    `Address: ${relay.address}`,
    `Build: ${relay.build}`,
    `Fingerprint: ${relay.fingerprint}`,
    ...(relay.existing
      ? [
          `Hearth already has it as ${relay.existing.name} (${relay.existing.id}); confirming reconnects it.`,
        ]
      : []),
    ...(join.state === "announced" ? [`Expires in: ${minutes} min`] : []),
    ...(relay.addressTakenBy
      ? [
          `${relay.addressTakenBy.name} (${relay.addressTakenBy.id}) already uses this address; remove it first: it can't be added until then.`,
        ]
      : []),
    "",
    "Not confirmed yet. Compare the fingerprint above with the one its installer printed, then confirm with the installer's:",
    `  kiln relays confirm ${join.id} --fingerprint <fingerprint from the installer>`,
  ])
}

function describeCapacity(
  capacity: CliRelayCapacity,
  instances: boolean
): string {
  const { cpu, disk, memory } = capacity
  return (
    lines([
      "",
      `Memory limits: ${formatBytes(memory.assignableBytes)} assignable of ${formatBytes(memory.poolBytes)}, ${formatBytes(memory.allocatedBytes)} allocated`,
      `Disk limits: ${formatBytes(disk.assignableBytes)} assignable of ${formatBytes(disk.poolBytes)}, ${formatBytes(disk.allocatedBytes)} allocated`,
      `CPU limits: up to ${cores(cpu.limitMillis)} each, ${cores(cpu.allocatedMillis)} allocated (shared, not reserved)`,
      ...(instances
        ? []
        : ["Run with --instances to list what holds the allocation."]),
    ]) +
    (instances
      ? line() +
        tableOr(
          "No instances you can read hold any of it.",
          ["KIND", "NAME", "MEMORY", "CPU", "DISK", "ID"],
          [...capacity.instances]
            .sort(
              (left, right) =>
                (right.limits.memoryBytes ?? 0) - (left.limits.memoryBytes ?? 0)
            )
            .map((instance) => [
              instance.kind,
              instance.name,
              limit(instance.limits.memoryBytes, formatBytes),
              limit(instance.limits.cpuMillis, cores),
              limit(instance.limits.diskBytes, formatBytes),
              instance.id,
            ])
        )
      : "")
  )
}

function cores(millis: number): string {
  const count = millis / 1_000
  return `${count} ${count === 1 ? "core" : "cores"}`
}

function limit(value: number | null, format: (value: number) => string) {
  return value === null ? "none" : format(value)
}

function usage(value: { totalBytes: number; usedBytes: number | null }) {
  return `${value.usedBytes === null ? "unknown" : formatBytes(value.usedBytes)} / ${formatBytes(value.totalBytes)}`
}

export const relays = Command.make("relays").pipe(
  Command.withDescription("Relays: the nodes that run your instances"),
  Command.withSubcommands([list, confirm])
)

export const relay = Command.make("relay").pipe(
  Command.withDescription("Commands for one Relay"),
  Command.withSubcommands([info, update, mountHostFiles])
)
