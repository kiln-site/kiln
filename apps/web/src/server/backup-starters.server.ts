import { attachRelayOwnersEffect } from "@/effect/relay-owners"
import { runAppEffect } from "@/effect/runtime"
import type { AuthenticatedUser } from "@/lib/auth-session"

/**
 * Who or which schedule started each backup, in order, named as `viewer`
 * may see them. Null where nothing says: a schedule since deleted.
 */
export async function backupStarters(
  viewer: AuthenticatedUser,
  backups: ReadonlyArray<{
    createdBy: string | null
    scheduleName: string | null
  }>
): Promise<Array<string | null>> {
  const people = await runAppEffect(
    "backups.people",
    attachRelayOwnersEffect(
      backups.map(({ createdBy }) => ({ createdBy })),
      false
    )
  )
  return backups.map(({ createdBy, scheduleName }, index) => {
    if (!createdBy) return scheduleName
    return createdBy === viewer.id
      ? (viewer.name ?? viewer.email)
      : (people[index]?.ownerName ?? "Deleted user")
  })
}
