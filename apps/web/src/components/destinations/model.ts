import { destinationTypes } from "./destination-types"
import { backupStorageProviderName } from "@workspace/contracts/backup-failures"
import { Archive, Cloud, HardDrive } from "lucide-react"
import { AppKindIcon } from "@/components/instance-kind-icon"
import { ownsBackupPassword, canManageApps } from "@/lib/destination-access"
import type { getAccessCapabilities } from "@/server/access"
import type { getAppDestinations } from "@/server/app-destinations"
import type { getBackupStorage } from "@/server/backup-storage"

export type BackupStorage = Awaited<ReturnType<typeof getBackupStorage>>[number]
export type AppStorage = Awaited<ReturnType<typeof getAppDestinations>>[number]
export type Allocation = AppStorage["allocations"][number]
export type Relay = { relayId: string; relayName: string }
export type Capabilities = Awaited<ReturnType<typeof getAccessCapabilities>>

export const purposes = [
  { id: "backup", name: "Backup", icon: Archive },
  { id: "app", name: "App", icon: AppKindIcon },
] as const
export type Purpose = (typeof purposes)[number]["id"]

type Destination = {
  id: string
  name: string
  purpose: Purpose
  type: string
  location: string
  scope: string
  status: string
  error?: string | null
  icon: typeof Cloud
}
export type DestinationRow = Destination &
  (
    | { kind: "local" }
    | {
        kind: "backup"
        backup: BackupStorage
        canEdit: boolean
        canDelete: boolean
      }
    | { kind: "app"; app: AppStorage; canChange: boolean; canRevoke: boolean }
  )

export function destinationRows(
  backups: readonly BackupStorage[],
  apps: readonly AppStorage[],
  relays: readonly Relay[],
  capabilities: Capabilities
): DestinationRow[] {
  const rows: DestinationRow[] = [
    {
      kind: "local",
      id: "local",
      name: "Local Relay storage",
      location: "On the Relay that owns the resource",
      purpose: "backup",
      type: "Local disk",
      scope: "Each Relay",
      status: "Built in",
      icon: HardDrive,
    },
  ]
  const manager = capabilities.canManageBackupStorage
  const userId = capabilities.user.id
  for (const b of backups) {
    const type = destinationTypes[b.kind]
    rows.push({
      kind: "backup",
      purpose: "backup",
      backup: b,
      id: b.id,
      name: b.name,
      location:
        (backupStorageProviderName(b.endpoint) ?? b.endpoint) +
        " / " +
        b.bucket +
        (b.objectPrefix ? " / " + b.objectPrefix : ""),
      type: type.name,
      icon: type.icon,
      scope:
        b.ownerUserId === null
          ? "Platform"
          : b.ownerUserId === userId
            ? "Personal"
            : "Another user",
      status: b.deleting
        ? "Deleting"
        : b.lastError
          ? "Error"
          : b.enabled
            ? "Enabled"
            : "Disabled",
      error: b.lastError,
      canEdit: ownsBackupPassword(b, userId, manager),
      canDelete: manager || b.ownerUserId === userId,
    })
  }
  const relayNames = new Map(relays.map((r) => [r.relayId, r.relayName]))
  for (const a of apps) {
    const type = destinationTypes[a.kind]
    rows.push({
      kind: "app",
      purpose: "app",
      app: a,
      id: a.id,
      name: a.name,
      location: a.legacy
        ? "Direct connection. Recreate to use the gateway."
        : a.objectPrefix + "/",
      type: type.name,
      icon: type.icon,
      scope:
        a.relayScope === "platform"
          ? "Platform"
          : a.relayScope === "account"
            ? "All my Relays"
            : a.relayScope.map((id) => relayNames.get(id) ?? id).join(", ") ||
              (a.legacy ? "—" : "Relays removed"),
      status: a.legacy
        ? "Legacy"
        : a.pending
          ? "Waiting for Relay"
          : a.enabled
            ? "Enabled"
            : "Paused",
      canRevoke: a.relayScope !== "platform" || capabilities.isPlatformAdmin,
      canChange:
        !a.legacy &&
        (a.relayScope === "platform"
          ? capabilities.isPlatformAdmin
          : a.relayScope === "account"
            ? relays.some((r) => canManageApps(capabilities, r.relayId))
            : a.relayScope.length > 0 &&
              a.relayScope.every((id) => canManageApps(capabilities, id))),
    })
  }
  return rows
}
