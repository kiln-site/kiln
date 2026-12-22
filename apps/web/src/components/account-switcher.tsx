import * as React from "react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import type { QueryClient } from "@tanstack/react-query"
import { Check, LoaderCircle, UserRoundPlus, Users } from "lucide-react"

import { Switch } from "@workspace/ui/components/switch"
import { showToast } from "@workspace/ui/components/sonner"
import { cn } from "@workspace/ui/lib/utils"

import { AccountAvatar, UserAvatar } from "@/components/account-avatar"
import { InfoHint } from "@/components/info-page"
import { forkPromise, recoverPromise } from "@/effect/promise"
import { useChangeAdminView } from "@/components/admin-view-change"
import { clearAppearanceCache } from "@/lib/appearance"
import type { AuthenticatedUser } from "@/lib/auth-session"
import {
  announceActiveAccount,
  browserAccountsQueryKey,
  maximumBrowserAccounts,
  type BrowserAccount,
} from "@/lib/browser-accounts"
import {
  getBrowserAccounts,
  switchBrowserAccountSession,
} from "@/server/browser-accounts"

export const addAccountHref = "/?addAccount=true"

const browserAccountsQueryOptions = {
  queryKey: browserAccountsQueryKey,
  queryFn: () => getBrowserAccounts(),
  staleTime: 30_000,
}

// Only signing out needs it here, so other pages don't load it to start.
const loadAuthClient = () => import("@/lib/auth-client")

/** Loads what the account menu shows and what its sign out runs. */
export function prefetchBrowserAccounts(queryClient: QueryClient) {
  void queryClient.prefetchQuery(browserAccountsQueryOptions)
  forkPromise(loadAuthClient)
}

export function useBrowserAccounts(enabled = true) {
  return useQuery({ ...browserAccountsQueryOptions, enabled })
}

/** Makes `account` active for every Kiln tab and opens it here. */
export async function switchToAccount(account: BrowserAccount) {
  // Even the account shown as active is activated again: another tab may
  // have switched since this list loaded.
  const result = await recoverPromise(
    async () => {
      await switchBrowserAccountSession({
        data: { sessionId: account.sessionId },
      })
      return true
    },
    (cause) => {
      showToast({
        type: "error",
        message:
          cause instanceof Error ? cause.message : "Could not switch accounts",
      })
      return false
    }
  )
  if (!result) return false
  announceActiveAccount(account.userId)
  clearAppearanceCache()
  window.location.assign("/")
  return true
}

/** Signs every account out of this browser. */
export async function signOutAllAccounts() {
  const { authClient } = await loadAuthClient()
  const { error } = await authClient.signOut()
  if (error) throw error
  announceActiveAccount(null)
  clearAppearanceCache()
  window.location.assign("/")
}

const menuRowClassName =
  "flex w-full items-center gap-2.5 px-2 text-left text-sm transition-colors hover:bg-accent hover:text-accent-foreground focus-visible:ring-2 focus-visible:ring-ring/45 focus-visible:outline-none disabled:pointer-events-none disabled:opacity-45"

/**
 * The account menu's identity section: the active account, the others signed
 * in on this browser, and a way to add another.
 */
export const AccountSwitcherSection = React.memo(
  function AccountSwitcherSection({
    onNavigate,
    user,
  }: {
    onNavigate: () => void
    user: AuthenticatedUser
  }) {
    const accounts = useBrowserAccounts(!user.isDevelopmentBypass)
    const [switchingTo, setSwitchingTo] = React.useState<string | null>(null)
    const atLimit = (accounts.data?.length ?? 0) >= maximumBrowserAccounts

    return (
      <div className="grid gap-0.5">
        {user.isDevelopmentBypass || (!accounts.data && accounts.isError) ? (
          <div className="flex items-center gap-2.5 px-2 py-2">
            <AccountAvatar name={user.name} userId={user.id} />
            <div className="min-w-0 flex-1">
              <p className="truncate text-sm font-medium">{user.name}</p>
              <p className="truncate text-xs text-muted-foreground">
                {user.email}
              </p>
            </div>
            <Check className="size-4 shrink-0 text-primary-ink" aria-hidden />
          </div>
        ) : null}
        {user.isDevelopmentBypass ? null : (
          <>
            {accounts.isPending ? (
              <div className="flex h-11 items-center gap-2.5 px-2 text-xs text-muted-foreground">
                <LoaderCircle className="size-4 animate-spin" />
                Loading accounts
              </div>
            ) : null}
            {accounts.data?.map((account) => (
              <button
                key={account.sessionId}
                type="button"
                className={cn(menuRowClassName, "h-11")}
                aria-current={account.active ? true : undefined}
                aria-label={
                  account.active
                    ? `Continue as ${account.name}`
                    : `Switch to ${account.name} (${account.email})`
                }
                disabled={switchingTo !== null}
                onClick={() => {
                  if (account.active) {
                    onNavigate()
                    return
                  }
                  setSwitchingTo(account.sessionId)
                  void switchToAccount(account).then((switched) => {
                    if (!switched) {
                      setSwitchingTo(null)
                      void accounts.refetch()
                    }
                  })
                }}
              >
                <UserAvatar
                  name={account.name}
                  pictureDigest={account.pictureDigest}
                  userId={account.userId}
                />
                <span className="min-w-0 flex-1">
                  <span
                    className={cn(
                      "block truncate",
                      account.active && "font-medium"
                    )}
                  >
                    {account.name}
                  </span>
                  <span className="block truncate text-xs text-muted-foreground">
                    {account.email}
                  </span>
                </span>
                {switchingTo === account.sessionId ? (
                  <LoaderCircle className="size-4 shrink-0 animate-spin" />
                ) : account.active ? (
                  <Check
                    className="size-4 shrink-0 text-primary-ink"
                    aria-hidden
                  />
                ) : null}
              </button>
            ))}
            {atLimit ? (
              <p className="px-2 py-2 text-xs text-muted-foreground">
                Up to {maximumBrowserAccounts} accounts can be signed in on this
                browser.
              </p>
            ) : (
              <a
                href={addAccountHref}
                className={cn(menuRowClassName, "h-9")}
                onClick={onNavigate}
              >
                <UserRoundPlus className="size-4" />
                <span>Add another account</span>
              </a>
            )}
            <a
              href="/accounts"
              className={cn(menuRowClassName, "h-9")}
              onClick={onNavigate}
            >
              <Users className="size-4" />
              <span>Manage accounts</span>
            </a>
          </>
        )}
        {user.role === "admin" && <PersonalViewSwitch user={user} />}
      </div>
    )
  }
)

function PersonalViewSwitch({ user }: { user: AuthenticatedUser }) {
  const switchId = React.useId()
  const [pending, setPending] = React.useState<boolean | null>(null)
  const applyView = useChangeAdminView()
  const changing = pending !== null
  const changeView = async (personal: boolean) => {
    setPending(personal)
    await recoverPromise(
      async () => {
        await applyView(user.id, personal)
        setPending(null)
      },
      () => {
        setPending(null)
        showToast({ type: "error", message: "Could not switch views" })
      }
    )
  }
  return (
    <>
      <div className="-mx-1 my-1 h-px bg-border" />
      <div className={cn(menuRowClassName, "h-9 gap-1")}>
        <label htmlFor={switchId} className="cursor-pointer whitespace-nowrap">
          Personal view
        </label>
        <InfoHint label="About personal view" title="Personal view">
          Show only what you own or what’s shared with you. Platform admin pages
          still show everything.
        </InfoHint>
        {/* A disabled button loses focus to the mobile sidebar, dismissing
            its popover. Keep focus here while ignoring repeated clicks. */}
        <Switch
          id={switchId}
          className="ml-auto"
          checked={pending ?? Boolean(user.adminView)}
          aria-disabled={changing}
          onCheckedChange={(checked) => {
            if (!changing) void changeView(checked)
          }}
        />
      </div>
    </>
  )
}

/** Prefetches the account list when the pointer or focus nears a trigger. */
export function useBrowserAccountsPrefetch(enabled: boolean) {
  const queryClient = useQueryClient()
  return React.useMemo(
    () =>
      enabled
        ? {
            onFocus: () => prefetchBrowserAccounts(queryClient),
            onPointerEnter: () => prefetchBrowserAccounts(queryClient),
          }
        : {},
    [enabled, queryClient]
  )
}
