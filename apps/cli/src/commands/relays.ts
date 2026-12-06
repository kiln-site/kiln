import type { CliRelay, CliRelayInfo } from "@workspace/contracts"
import { Effect } from "effect"
import { Command } from "effect/cli"

import { asking, Hearth, longRequest, RequestTimeout } from "../api.js"
import { answer, formatBytes, line, lines, tableOr } from "../output.js"
import { relayId } from "../params.js"

// `kiln relays list`, `kiln relay info <relay-id>` and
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

const info = Command.make(
  "info",
  { relayId },
  asking(({ relayId }) =>
    Effect.gen(function* () {
      const { api } = yield* Hearth
      const found = yield* api.relays.info({ params: { relayId } })
      return answer(found, describe)
    })
  )
).pipe(Command.withDescription("Show a Relay, and its node's capacity"))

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

function describe({ node, relay }: CliRelayInfo): string {
  return lines([
    `Name: ${relay.name}`,
    `ID: ${relay.id}`,
    `Status: ${relay.status}`,
    `Version: ${relay.version ?? "unknown"}`,
    `Platform: ${platformOf(relay) || "unknown"}`,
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
  ])
}

function usage(value: { totalBytes: number; usedBytes: number | null }) {
  return `${value.usedBytes === null ? "unknown" : formatBytes(value.usedBytes)} / ${formatBytes(value.totalBytes)}`
}

export const relays = Command.make("relays").pipe(
  Command.withDescription("Relays: the nodes that run your instances"),
  Command.withSubcommands([list])
)

export const relay = Command.make("relay").pipe(
  Command.withDescription("One Relay"),
  Command.withSubcommands([info, mountHostFiles])
)
