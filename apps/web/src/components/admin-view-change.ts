import { useRouter, type RegisteredRouter } from "@tanstack/react-router"
import { Result } from "effect"

import { recoverPromise } from "@/effect/promise"
import { adminViewStorageKey, resetAdminWorkspace } from "@/lib/admin-view"
import { refreshViewerAccess } from "@/lib/realtime-sync"
import { setPersonalView } from "@/server/browser-accounts"

// The cookie is shared by this browser's tabs. Only this browser should
// reconnect, and each tab chooses its own workspace for the new stream.
export function followAdminView(router: RegisteredRouter) {
  resetAdminWorkspace()
  return recoverPromise(
    () =>
      refreshViewerAccess(router.options.context.queryClient, {
        reconnectStream: true,
      }),
    // The cookie changed but Hearth could not confirm the new identity.
    () => window.location.reload()
  )
}

export function useChangeAdminView() {
  const router = useRouter()
  return async (id: string, personal: boolean) => {
    await setPersonalView({ data: personal })
    Result.try(() =>
      window.localStorage.setItem(adminViewStorageKey(id), String(personal))
    )
    await followAdminView(router)
  }
}
