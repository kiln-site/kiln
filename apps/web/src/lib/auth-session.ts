import { isKilnPage, kilnWorkspaceHeader } from "@/lib/admin-view"
import type { AccountPolicy } from "@/lib/account-policy"
import { isAccountEnabled } from "@/lib/account-policy"

import type { AuthSession } from "@/lib/auth"

import { auth } from "@/lib/auth"
import { resolveDisplayName } from "@/lib/display-name"
import { developmentBypassUserId } from "@/lib/development-bypass"
import { developmentBypassEnabled, kilnPublicUrl } from "@/lib/environment"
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
  // The account keeps its real role. Only browser requests can opt out
  // of its implicit grants, with an exception for the Kiln workspace.
  adminView?: "personal" | "kiln"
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

export function personalViewCookie(userId: string) {
  return `kiln-personal-${kilnPublicUrl().port || "default"}-${encodeURIComponent(userId)}`
}

function browserUser(
  user: AuthenticatedUser,
  headers: Headers
): AuthenticatedUser {
  if (user.role !== "admin") return user
  const cookie = personalViewCookie(user.id) + "=1"
  if (
    !headers
      .get("cookie")
      ?.split(";")
      .some((value) => value.trim() === cookie)
  )
    return user
  return { ...user, adminView: "personal" }
}

// Personal view is a display preference for an existing administrator.
// The workspace marker cannot confer a role. Database downloads and
// proxied platform logs use plain URLs without the RPC workspace header.
export function requestUser(
  user: AuthenticatedUser,
  request: Request
): AuthenticatedUser {
  if (user.adminView !== "personal") return user
  const url = new URL(request.url)
  return isKilnPage(url.pathname) ||
    url.pathname === "/api/kiln/database-export" ||
    (url.pathname.startsWith("/api/console/") &&
      url.searchParams.get("kind") === "platform") ||
    request.headers.get(kilnWorkspaceHeader) === "kiln" ||
    (url.pathname === "/api/realtime" &&
      url.searchParams.get("kilnWorkspace") === "kiln")
    ? { ...user, adminView: "kiln" }
    : user
}

export async function getAuthenticatedRealtimeIdentityFromHeaders(
  headers: Headers
): Promise<AuthenticatedRealtimeIdentity | null> {
  if (hasDevelopmentBypass(headers)) {
    return {
      sessionId: `development:${developmentBypassUserId}`,
      user: browserUser(developmentUser(), headers),
    }
  }

  const session = await getSessionFromHeaders(headers)
  if (!session) return null
  return {
    sessionId: session.session.id,
    user: browserUser(authenticatedUserFromSession(session.user), headers),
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
