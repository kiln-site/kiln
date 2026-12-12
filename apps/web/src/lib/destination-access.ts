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
