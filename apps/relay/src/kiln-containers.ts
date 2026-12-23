/**
 * Which containers on the Relay's host are Kiln's, and whose: the Relay's
 * own and its services, and each App's, database's, and game server's.
 * The security inventory scans what's Kiln's, and the Docker cleanup keeps
 * track of the images they run (docker-cleanup.ts).
 */
import { hostname } from "node:os"

import type { RelaySecurityContainer } from "@workspace/contracts"

import type { RelayConfig } from "./config.js"
import { containerName } from "./docker-engine.js"
import { PLATFORM_ROLE_LABEL } from "./platform.js"
import { currentId } from "./instance-keys.js"
import { relayOwnsLabels, relayResourceNames } from "./relay-resources.js"

export type KilnContainerOwner = Pick<
  RelaySecurityContainer,
  "component" | "resource"
>

export function kilnContainerOwner(
  config: Pick<
    RelayConfig,
    "mode" | "resourceNamespace" | "selfContainer" | "serverIdLabel"
  >,
  container: {
    readonly Id: string
    readonly Labels: Readonly<Record<string, string>> | null
    readonly Names: ReadonlyArray<string>
  }
): KilnContainerOwner | null {
  const name = containerName(container)
  const relay = (component: string) => ({
    component,
    resource: { id: "relay", type: "relay" as const },
  })
  const self = config.selfContainer ?? hostname()
  if (name === self || container.Id.startsWith(self)) return relay("Relay")
  const labels = container.Labels ?? {}
  if (!relayOwnsLabels(config, labels)) return null
  // Labels from before 12-character IDs carry old ones.
  const appId = labels["kiln.app.id"]
    ? currentId(labels["kiln.app.id"])
    : undefined
  if (appId) {
    return {
      component: labels["kiln.app.service"] ?? null,
      resource: { id: appId, type: "app" },
    }
  }
  const databaseId = labels["kiln.database.id"]
    ? currentId(labels["kiln.database.id"])
    : undefined
  if (databaseId) {
    return { component: null, resource: { id: databaseId, type: "database" } }
  }
  // A tunnel's containers count with the Relay's own services.
  if (labels["kiln.tunnel.id"]) {
    return relay(
      labels["kiln.tunnel.component"] === "dns"
        ? "CoreDNS"
        : labels["kiln.tunnel.component"] === "https"
          ? "Private HTTPS"
          : "Tailscale"
    )
  }
  const serverId = labels[config.serverIdLabel]
  if (serverId && labels["kiln.relay.managed"] === "true") {
    return {
      component: null,
      resource: { id: currentId(serverId.toLowerCase()), type: "instance" },
    }
  }
  const names = relayResourceNames(config)
  if (name === names.traefikContainer) return relay("Traefik")
  if (name === names.logDrain) return relay("Log drain")
  if (labels["kiln.relay.infrastructure"] === "desktop") return relay("Desktop")
  const role = labels[PLATFORM_ROLE_LABEL]
  if (config.mode === "platform" && role) {
    const platform = { cache: "Valkey", database: "MySQL", hearth: "Hearth" }
    const component = platform[role as keyof typeof platform]
    if (component) return relay(component)
  }
  return null
}
