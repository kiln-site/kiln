import { createServerFn } from "@tanstack/react-start"
import { getRequestHeaders, setCookie } from "@tanstack/react-start/server"
import { z } from "zod"

import {
  listBrowserAccounts,
  rememberActiveBrowserAccount,
  resumeBrowserAccount,
  switchBrowserAccount,
} from "@/lib/browser-accounts.server"
import { auth } from "@/lib/auth"
import type { BrowserAccount, SwitcherAccount } from "@/lib/browser-accounts"
import { developmentBypassEnabled, kilnPublicUrl } from "@/lib/environment"
import {
  getAuthenticatedUserFromHeaders,
  personalViewCookie,
} from "@/lib/auth-session"
import { runOperationPromise } from "@/operations/operation"
import { signOutBrowserAccountOperation } from "@/server/account-access.server"
import {
  leaveDevelopmentBypass,
  requireAuthenticatedUser,
  requireEligibleResourceUser,
} from "@/server/auth"
import { listDevelopmentAccounts } from "@/server/development-accounts.server"

const browserSessionInput = z.object({
  sessionId: z.string().min(1).max(128),
})

export const getBrowserAccounts = createServerFn({ method: "GET" }).handler(
  async (): Promise<Array<BrowserAccount>> =>
    listBrowserAccounts(getRequestHeaders())
)

/** What the account switcher offers: in development, every account. */
export const getSwitcherAccounts = createServerFn({ method: "GET" }).handler(
  async (): Promise<Array<SwitcherAccount>> => {
    const headers = getRequestHeaders()
    if (!developmentBypassEnabled()) return listBrowserAccounts(headers)
    const user = await requireAuthenticatedUser()
    return listDevelopmentAccounts(headers, user.id)
  }
)

export const switchBrowserAccountSession = createServerFn({ method: "POST" })
  .validator(browserSessionInput)
  .handler(async ({ data }) => {
    const headers = getRequestHeaders()
    const switched = await switchBrowserAccount(headers, data.sessionId)
    await leaveDevelopmentBypass(headers)
    return switched
  })

/** Signs this browser in to another account of a development installation. */
export const signInToDevelopmentAccount = createServerFn({ method: "POST" })
  .validator(z.object({ userId: z.string().min(1).max(36) }))
  .handler(async ({ data }) => {
    await requireAuthenticatedUser()
    const headers = getRequestHeaders()
    await auth.api.signInForDevelopment({ headers, body: data })
    await leaveDevelopmentBypass(headers)
  })

export const signOutBrowserAccountSession = createServerFn({ method: "POST" })
  .validator(browserSessionInput)
  .handler(async ({ data }) => {
    await runOperationPromise(
      signOutBrowserAccountOperation,
      { headers: getRequestHeaders(), sessionId: data.sessionId },
      { user: await requireAuthenticatedUser() }
    )
  })

export const resumeBrowserAccountSession = createServerFn({
  method: "POST",
}).handler(() => resumeBrowserAccount(getRequestHeaders()))

export const rememberActiveBrowserAccountSession = createServerFn({
  method: "POST",
}).handler(async () => {
  await requireAuthenticatedUser()
  await rememberActiveBrowserAccount(getRequestHeaders())
})

export const setPersonalView = createServerFn({ method: "POST" })
  .validator(z.boolean())
  .handler(async ({ data }) => {
    const user = await requireEligibleResourceUser()
    if (user.role !== "admin")
      throw new Error("Platform administrator required")
    setCookie(personalViewCookie(user.id), "1", {
      path: "/",
      sameSite: "lax",
      httpOnly: true,
      secure: kilnPublicUrl().protocol === "https:",
      maxAge: data ? 365 * 24 * 60 * 60 : 0,
    })
  })

// Tabs that may render a stale account ask this, so it skips the rendered
// account check that the session helpers apply.
export const getActiveBrowserAccount = createServerFn({
  method: "GET",
}).handler(async () => {
  const user = await getAuthenticatedUserFromHeaders(getRequestHeaders())
  return { id: user?.id ?? null, personal: Boolean(user?.adminView) }
})
