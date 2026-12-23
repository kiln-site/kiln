import { describe, expect, it } from "vite-plus/test"

import type { BackupCatalogRecord } from "@/effect/backups"
import type { AccessGrant } from "@/lib/access-control"
import { hasBackupPermission } from "@/lib/backup-access"
import type { AuthenticatedUser } from "@/lib/auth-session"

const user = {
  email: "user@example.com",
  emailVerified: true,
  id: "user-1",
  isDevelopmentBypass: false,
  name: "User",
  role: "user",
  twoFactorEnabled: false,
} satisfies AuthenticatedUser

const actions = [
  "backup.read",
  "backup.download",
  "backup.restore",
  "backup.delete",
] as const

// All that decides who may act on a backup.
const backup = {
  createdBy: "another-user",
  relayId: "relay-1",
  targetId: "instance-1",
  targetKind: "instance",
} as BackupCatalogRecord

const grantOn = (
  resourceType: AccessGrant["resourceType"],
  resourceId: string
): AccessGrant => ({
  id: "grant",
  relayId: backup.relayId,
  resourceId,
  resourceType,
  permissions: [...actions],
})

describe("backup access", () => {
  it("keeps platform bundles, which hold Kiln's own secrets, to platform admins", () => {
    const bundle = {
      ...backup,
      artifactKind: "platform_bundle",
      targetId: "kiln",
      targetKind: "platform",
    } as BackupCatalogRecord
    const relayWide = [grantOn("relay", backup.relayId)]
    for (const action of actions) {
      expect(hasBackupPermission(user, relayWide, bundle, action)).toBe(false)
    }
  })

  it("follows access to what was backed up, never who made the backup", () => {
    const own = { ...backup, createdBy: user.id }
    const elsewhere = [grantOn("instance", "another-instance")]
    const here = [grantOn("instance", backup.targetId)]
    for (const action of actions) {
      expect(hasBackupPermission(user, [], own, action)).toBe(false)
      expect(hasBackupPermission(user, elsewhere, own, action)).toBe(false)
      expect(hasBackupPermission(user, here, backup, action)).toBe(true)
    }
  })
})
