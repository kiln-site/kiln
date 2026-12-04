import { requireRelayPermission } from "@/lib/access-control"
import type { AuthenticatedUser } from "@/lib/auth-session"
import type { AccessPermission } from "@/lib/permissions"
import { requireEligibleResourceUser } from "@/server/auth"
import { requiredRelay } from "@/server/managed-database-access"

export async function authorizedRelay(
  relayId: string,
  permission: AccessPermission
) {
  const user = await requireEligibleResourceUser()
  return { relay: await authorizedRelayFor(user, relayId, permission), user }
}

/** The Relay, for someone who has the permission on it. */
export async function authorizedRelayFor(
  user: AuthenticatedUser,
  relayId: string,
  permission: AccessPermission
) {
  await requireRelayPermission({ permission, relayId, user })
  return requiredRelay(relayId)
}
