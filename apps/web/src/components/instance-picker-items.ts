import { engineLabel } from "@/components/database/database-presentation"
import type { InstancePickerItem } from "@/components/instance-picker"
import {
  kilnPresentation,
  kilnVersion,
} from "@/components/kiln/kiln-presentation"
import { tunnelStatus } from "@/components/tunnel/tunnel-data"
import type { AppDirectoryEntry } from "@/lib/app-route"
import type { ManagedDatabaseDirectoryEntry } from "@/lib/database-route"
import type { RelayDirectoryEntry } from "@/lib/relay-route"
import type { SidebarInstance } from "@/lib/relay-selectors"
import { kilnReleaseLabel } from "@/lib/release-version"
import type { KilnPlatformHost } from "@/server/platform"
import type { TunnelsResult } from "@/server/tunnels"

export const kilnPickerKey = "kiln"

// Kiln itself, shown through the Relay on its host like the other pickers
// show it, with the status of its services.
export function kilnPickerItem(
  host: KilnPlatformHost | null
): InstancePickerItem {
  const version = kilnVersion(host?.status ?? null)
  const relayId = host?.relayId ?? ""
  return {
    identity: { id: relayId, kind: "relay", platform: true, relayId },
    key: kilnPickerKey,
    meta:
      [version ? kilnReleaseLabel(version) : null, host?.relayName]
        .filter(Boolean)
        .join(" · ") || "Hearth",
    name: "Kiln",
    searchText: `hearth platform ${host?.relayName ?? ""}`,
    status: host
      ? kilnPresentation(host)
      : { label: "Hearth", tone: "neutral" },
  }
}

export function sidebarPickerKey(
  kind: InstancePickerItem["identity"]["kind"],
  relayId: string,
  id: string
) {
  return `${kind}:${relayId}:${id}`
}

export function serverPickerItem(
  instance: SidebarInstance
): InstancePickerItem {
  return {
    identity: {
      brickId: instance.brickId,
      id: instance.id,
      implementation: instance.implementation,
      kind: "server",
      relayId: instance.relayId,
    },
    key: sidebarPickerKey("server", instance.relayId, instance.id),
    meta: `${instance.implementation} ${instance.version} · ${instance.id}`,
    name: instance.name,
    searchText: `${instance.id} ${instance.relayName}`,
  }
}

export function relayPickerItem(
  relay: RelayDirectoryEntry
): InstancePickerItem {
  return {
    identity: { id: relay.id, kind: "relay", relayId: relay.id },
    key: sidebarPickerKey("relay", relay.id, relay.id),
    meta: `${relay.nodeArch ?? "unknown"} · ${
      relay.nodeVersion ? kilnReleaseLabel(relay.nodeVersion) : relay.id
    }`,
    name: relay.name,
    searchText: `${relay.id} ${relay.nodeVersion ?? ""}`,
  }
}

export function databasePickerItem(
  database: ManagedDatabaseDirectoryEntry
): InstancePickerItem {
  return {
    identity: { id: database.id, kind: "database", relayId: database.relayId },
    key: sidebarPickerKey("database", database.relayId, database.id),
    meta: `${engineLabel(database.engine)} · ${database.id}`,
    name: database.name,
    searchText: `${database.id} ${database.relayName}`,
  }
}

export function appPickerItem(app: AppDirectoryEntry): InstancePickerItem {
  return {
    identity: { id: app.id, kind: "app", relayId: app.relayId },
    key: sidebarPickerKey("app", app.relayId, app.id),
    meta: `App · ${app.id}`,
    name: app.name,
    searchText: `${app.id} ${app.relayName}`,
  }
}

export function tunnelPickerItem(
  tunnel: TunnelsResult["tunnels"][number]
): InstancePickerItem {
  return {
    identity: { id: tunnel.id, kind: "tunnel", relayId: "" },
    key: sidebarPickerKey("tunnel", "", tunnel.id),
    meta: `Tailscale · ${tunnel.id}`,
    name: tunnel.name,
    searchText: `${tunnel.id} ${tunnel.domains.join(" ")}`,
    // The Relays' inventories don't list tunnels; their gateways say.
    status: tunnelStatus(tunnel),
  }
}
