import { grantHasPermission } from "@/lib/permissions"
import type { getAccessCapabilities } from "@/server/access"

type Capabilities = Awaited<ReturnType<typeof getAccessCapabilities>>
export function canManageApps(capabilities: Capabilities, relayId: string) {
  return (
    capabilities.isPlatformAdmin ||
    capabilities.grants.some(
      (g) =>
        g.relayId === relayId &&
        g.resourceType === "relay" &&
        grantHasPermission(g, "app.manage")
    )
  )
}

/** Managing a person's destination isn't owning what opens its backups. */
export function ownsBackupPassword(
  storage: { ownerUserId: string | null },
  userId: string,
  canManagePlatformStorage: boolean
): boolean {
  return storage.ownerUserId === null
    ? canManagePlatformStorage
    : storage.ownerUserId === userId
}
