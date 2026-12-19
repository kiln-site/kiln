import * as React from "react"
import { flushSync } from "react-dom"
import { useRouter } from "@tanstack/react-router"
import { Result } from "effect"

import { recoverPromise } from "@/effect/promise"
import { adminViewStorageKey, resetAdminWorkspace } from "@/lib/admin-view"
import { visitedInstance } from "@/lib/recent-pages"
import { setPersonalView } from "@/server/browser-accounts"

export const AdminViewChange = React.createContext<
  [boolean, (changing: boolean) => void]
>([false, () => {}])

export function useChangingAdminView() {
  return React.useContext(AdminViewChange)[0]
}

export function useChangeAdminView() {
  const router = useRouter()
  const [, setChanging] = React.useContext(AdminViewChange)
  return async (id: string, personal: boolean) => {
    await setPersonalView({ data: personal })
    Result.try(() =>
      window.localStorage.setItem(adminViewStorageKey(id), String(personal))
    )
    // Unmount the workspace and its streams before clearing their data.
    // The account menu stays mounted and usable in the surrounding frame.
    flushSync(() => setChanging(true))
    await recoverPromise(
      async () => {
        const { dbClient, queryClient } = router.options.context
        resetAdminWorkspace()
        router.clearCache()
        await queryClient.cancelQueries()
        await dbClient.cleanup()
        // Only the frame still has observers. Drop all other data and
        // refresh the frame permissions before the route guards run.
        queryClient.removeQueries({ type: "inactive" })
        await queryClient.invalidateQueries({}, { throwOnError: true })
        if (personal && visitedInstance(window.location.pathname)) {
          await router.navigate({ to: "/dashboard", replace: true })
        } else {
          await router.invalidate({ sync: true })
        }
        setChanging(false)
      },
      // The cookie has changed. If the cache reset failed, start clean.
      () => window.location.reload()
    )
  }
}
