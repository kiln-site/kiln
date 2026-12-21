import { createServerFn, createServerOnlyFn } from "@tanstack/react-start"
import { z } from "zod"

import {
  accountChangedMessage,
  rendersOtherAccount,
} from "@/lib/browser-accounts"

// The shared session cookie may have moved to another account since the
// calling tab loaded; refuse to act as that account on the tab's behalf.
function requireRenderedAccount(request: Request, userId: string | null) {
  if (rendersOtherAccount(request, userId))
    throw new Error(accountChangedMessage)
}

const getCurrentIdentity = createServerOnlyFn(async () => {
  const [
    { getRequest },
    { traceAuthRead },
    { getAuthenticatedRealtimeIdentityFromHeaders, requestUser },
  ] = await Promise.all([
    import("@tanstack/react-start/server"),
    import("@/observability/auth-reads.server"),
    import("@/lib/auth-session"),
  ])
  const request = getRequest()
  const identity = await traceAuthRead("Auth.identity", () =>
    getAuthenticatedRealtimeIdentityFromHeaders(request.headers)
  )
  requireRenderedAccount(request, identity?.user.id ?? null)
  return identity && { ...identity, user: requestUser(identity.user, request) }
})

export const getCurrentUser = createServerOnlyFn(
  async () => (await getCurrentIdentity())?.user ?? null
)

const setDevelopmentBypass = createServerOnlyFn(async (enabled: boolean) => {
  const [{ deleteCookie, setCookie }, { DEV_BYPASS_COOKIE }] =
    await Promise.all([
      import("@tanstack/react-start/server"),
      import("@/lib/auth-session"),
    ])
  if (enabled) {
    setCookie(DEV_BYPASS_COOKIE, "enabled", {
      httpOnly: true,
      maxAge: 60 * 60 * 12,
      path: "/",
      sameSite: "lax",
      secure: false,
    })
  } else {
    deleteCookie(DEV_BYPASS_COOKIE, { path: "/" })
  }
})

const readSetupState = createServerOnlyFn(async () => {
  const [{ installationState }, { traceAuthRead }] = await Promise.all([
    import("@/lib/auth-bootstrap"),
    import("@/observability/auth-reads.server"),
  ])
  return traceAuthRead("Auth.installation", installationState)
})

export const getAuthState = createServerFn({ method: "GET" }).handler(
  async () => {
    const {
      developmentBypassEnabled,
      emailDeliveryConfig,
      publicSignupEnabled,
    } = await import("@/lib/environment")
    const user = await getCurrentUser()
    // A database session proves setup is complete. The development
    // bypass also works on an empty installation.
    const setup =
      user && !user.isDevelopmentBypass
        ? { setupRequired: false, setupTokenRequired: false }
        : await readSetupState()
    return {
      ...setup,
      emailDeliveryEnabled: emailDeliveryConfig() !== null,
      developmentBypassEnabled: developmentBypassEnabled(),
      signupEnabled: publicSignupEnabled(),
      user,
    }
  }
)

export const createInitialAdministrator = createServerFn({ method: "POST" })
  .validator(
    z.object({
      displayName: z.string().trim().min(1).max(16),
      email: z.email(),
      password: z.string().min(12).max(128),
      setupToken: z.string().max(256).optional(),
    })
  )
  .handler(async ({ data }) => {
    const { createInitialAdministrator: createAdministrator } =
      await import("@/lib/auth-bootstrap")
    return createAdministrator(data)
  })

export const replacePendingAccountEmail = createServerFn({ method: "POST" })
  .validator(
    z.object({
      currentEmail: z.email(),
      nextEmail: z.email(),
      password: z.string().min(12).max(128),
    })
  )
  .handler(async ({ data }) => {
    const { replacePendingAccountEmail: replaceEmail } =
      await import("@/lib/auth-bootstrap")
    return replaceEmail(data)
  })

export const enableDevelopmentBypass = createServerFn({
  method: "POST",
}).handler(async () => {
  const { developmentBypassEnabled } = await import("@/lib/environment")
  if (!developmentBypassEnabled()) {
    throw new Error("The development login bypass is disabled")
  }
  await setDevelopmentBypass(true)
  return { enabled: true }
})

export const disableDevelopmentBypass = createServerFn({
  method: "POST",
}).handler(async () => {
  await setDevelopmentBypass(false)
  return { enabled: false }
})

export const requireAuthenticatedUser = createServerOnlyFn(async () => {
  const user = await getCurrentUser()
  if (!user) throw new Error("Authentication required")
  return user
})

export const requireAuthenticatedIdentity = createServerOnlyFn(async () => {
  const identity = await getCurrentIdentity()
  if (!identity) throw new Error("Authentication required")
  return identity
})

export const requireVerifiedUser = createServerOnlyFn(async () => {
  const user = await requireAuthenticatedUser()
  const { requireVerifiedAccount } = await import("@/lib/account-policy")
  requireVerifiedAccount(user)
  return user
})

export const requireEligibleResourceUser = createServerOnlyFn(async () => {
  const user = await requireAuthenticatedUser()
  const { requireEligibleAccount } = await import("@/lib/account-policy")
  requireEligibleAccount(user)
  return user
})

export const requireEligibleResourceIdentity = createServerOnlyFn(async () => {
  const identity = await requireAuthenticatedIdentity()
  const { requireEligibleAccount } = await import("@/lib/account-policy")
  requireEligibleAccount(identity.user)
  return identity
})
