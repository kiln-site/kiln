import type { AccountPolicy } from "@/lib/account-policy"
import { isAccountEnabled } from "@/lib/account-policy"

import type { AuthSession } from "@/lib/auth"

import { auth } from "@/lib/auth"
import { resolveDisplayName } from "@/lib/display-name"
import { developmentBypassUserId } from "@/lib/development-bypass"
import { developmentBypassEnabled } from "@/lib/environment"
import type { PlatformRole } from "@/lib/permissions"
import { platformRoles } from "@/lib/permissions"

export const DEV_BYPASS_COOKIE = "kiln-dev-auth-bypass"

export interface AuthenticatedUser extends AccountPolicy {
  statusChangedAt?: string | null
  statusReason?: string | null
  manuallyVerifiedBy?: string | null
  email: string
  emailVerified: boolean
  id: string
  isDevelopmentBypass: boolean
  name: string
  role: PlatformRole
  twoFactorEnabled: boolean
}

export interface AuthenticatedRealtimeIdentity {
  sessionId: string
  user: AuthenticatedUser
}

export async function getSessionFromHeaders(
  headers: Headers
): Promise<AuthSession | null> {
  return auth.api.getSession({ headers })
}

export async function getAuthenticatedUserFromHeaders(
  headers: Headers
): Promise<AuthenticatedUser | null> {
  return (
    (await getAuthenticatedRealtimeIdentityFromHeaders(headers))?.user ?? null
  )
}

export function developmentUser(): AuthenticatedUser {
  return {
    email: "developer@kiln.local",
    emailVerified: true,
    status: "enabled",
    emailVerifiedAt: new Date(0).toISOString(),
    manuallyVerifiedAt: null,
    legacyVerificationRecordedAt: null,
    id: developmentBypassUserId,
    isDevelopmentBypass: true,
    name: "Kiln Developer",
    role: "admin",
    twoFactorEnabled: false,
  }
}

export async function getAuthenticatedRealtimeIdentityFromHeaders(
  headers: Headers
): Promise<AuthenticatedRealtimeIdentity | null> {
  if (hasDevelopmentBypass(headers)) {
    return {
      sessionId: `development:${developmentBypassUserId}`,
      user: developmentUser(),
    }
  }

  const session = await getSessionFromHeaders(headers)
  if (!session) return null
  return {
    sessionId: session.session.id,
    user: authenticatedUserFromSession(session.user),
  }
}

/** The person a Better Auth session's user is, as Hearth checks them. */
export function authenticatedUserFromSession(
  user: AuthSession["user"]
): AuthenticatedUser {
  return {
    status: isAccountEnabled({
      status: user.status === "disabled" ? "disabled" : "enabled",
      statusExpiresAt: user.statusExpiresAt,
    })
      ? "enabled"
      : "disabled",
    statusExpiresAt: dateString(user.statusExpiresAt),
    statusChangedAt: dateString(user.statusChangedAt),
    statusReason: user.statusReason ?? null,
    emailVerifiedAt: dateString(user.emailVerifiedAt),
    manuallyVerifiedAt: dateString(user.manuallyVerifiedAt),
    manuallyVerifiedBy: user.manuallyVerifiedBy ?? null,
    legacyVerificationRecordedAt: dateString(user.legacyVerificationRecordedAt),
    email: user.email,
    emailVerified: user.emailVerified,
    id: user.id,
    isDevelopmentBypass: false,
    name: resolveDisplayName(user.name, user.email),
    role: platformRole((user as typeof user & { role?: string }).role),
    twoFactorEnabled:
      (user as typeof user & { twoFactorEnabled?: boolean }).twoFactorEnabled ??
      false,
  }
}

function platformRole(role: string | undefined): PlatformRole {
  return platformRoles.includes(role as PlatformRole)
    ? (role as PlatformRole)
    : "user"
}

export async function requireAuthenticatedUserFromHeaders(
  headers: Headers
): Promise<AuthenticatedUser> {
  const user = await getAuthenticatedUserFromHeaders(headers)
  if (!user) throw new Error("Authentication required")
  return user
}

export function hasDevelopmentBypass(headers: Headers): boolean {
  if (!developmentBypassEnabled()) return false
  const cookies = headers.get("cookie") ?? ""
  return cookies
    .split(";")
    .some((cookie) => cookie.trim() === `${DEV_BYPASS_COOKIE}=enabled`)
}

function dateString(value: Date | string | null | undefined): string | null {
  return value ? new Date(value).toISOString() : null
}
