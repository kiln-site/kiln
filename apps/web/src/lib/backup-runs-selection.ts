import { scopeType } from "@workspace/contracts/instance-kind"
import type { BackupFilters } from "@/components/backups/state"
import type { BackupRunsQuery } from "@/lib/backup-runs"

export const initialBackupOrder = {
  direction: "desc",
  sort: "createdAt",
} as const

export function enabledBackupRelays(
  relays: ReadonlyArray<{ enabled: boolean; id: string; name: string }>
) {
  return relays.flatMap(({ enabled, id, name }) =>
    enabled ? [{ id, relayId: id, relayName: name }] : []
  )
}

// A stale bookmark falls back to the unscoped list, just like the picker.
// Resolve concrete targets against the same readable directories on both
// sides of hydration. Kind-only links can start before any directory arrives.
export function backupRunsSelection(
  { kind, relay, server, volume }: BackupFilters,
  resources: ReadonlyArray<{ id: string; relayId: string }>
): Pick<BackupRunsQuery, "app" | "scope"> {
  const target =
    kind === "app"
      ? "volume"
      : kind === "relay"
        ? "platform"
        : scopeType(kind ?? "server")
  if (!server) return kind ? { scope: { kind: target } } : {}
  if (
    !relay ||
    !resources.some((item) => item.id === server && item.relayId === relay)
  )
    return {}
  // An App is backed up as its volumes. A specific volume needs no
  // discovery, while a whole App includes every volume it owns or uses.
  if (kind === "app") {
    return volume
      ? { scope: { kind: "volume", relayId: relay, targetId: volume } }
      : { app: { appId: server, relayId: relay } }
  }
  return { scope: { kind: target, relayId: relay, targetId: server } }
}
