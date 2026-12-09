import * as React from "react"
import { useQuery } from "@tanstack/react-query"
import { useRouter } from "@tanstack/react-router"

import { accessCapabilitiesQueryOptions } from "@/lib/query-options"

const UserDialog = React.lazy(async () => ({
  default: (await import("@/components/user-dialog")).UserDialog,
}))

const OpenUserContext = React.createContext<((userId: string) => void) | null>(
  null
)

/** Opens a person's dialog over the page, or null for viewers who can't. */
export function useOpenUser() {
  return React.useContext(OpenUserContext)
}

const selectIsPlatformAdmin = (capabilities: { isPlatformAdmin: boolean }) =>
  capabilities.isPlatformAdmin

/**
 * Lets any person shown in Hearth open their dialog where they are, without
 * going to Kiln's Users page. Only platform administrators may, as only
 * they may read a person's profile. Navigating closes it.
 */
export function UserDialogHost({ children }: { children: React.ReactNode }) {
  const { data: isPlatformAdmin = false } = useQuery({
    ...accessCapabilitiesQueryOptions(),
    select: selectIsPlatformAdmin,
  })
  const [userId, setUserId] = React.useState<string | null>(null)
  const close = React.useCallback(() => setUserId(null), [])
  const router = useRouter()
  React.useEffect(
    () => (userId ? router.subscribe("onBeforeNavigate", close) : undefined),
    [router, userId, close]
  )
  return (
    <OpenUserContext value={isPlatformAdmin ? setUserId : null}>
      {children}
      {userId ? (
        <React.Suspense fallback={null}>
          <UserDialog userId={userId} onClose={close} />
        </React.Suspense>
      ) : null}
    </OpenUserContext>
  )
}
