import * as React from "react"
import { useQuery } from "@tanstack/react-query"
import { useRouter } from "@tanstack/react-router"

import { accessCapabilitiesQueryOptions } from "@/lib/query-options"

const UserDialog = React.lazy(async () => ({
  default: (await import("@/components/user-dialog")).UserDialog,
}))
const WorkspaceDialog = React.lazy(async () => ({
  default: (await import("@/components/workspaces/workspace-dialog"))
    .WorkspaceDialog,
}))

interface Identity {
  readonly id: string
  readonly kind: "user" | "workspace"
}

const HostContext = React.createContext<{
  readonly open: (identity: Identity) => void
  readonly openable: ReturnType<typeof selectOpenable> | undefined
} | null>(null)

/** Opens a person's dialog over the page, or null for viewers who can't. */
export function useOpenUser() {
  const host = React.useContext(HostContext)
  return React.useMemo(
    () =>
      host?.openable?.everyone
        ? (id: string) => host.open({ id, kind: "user" })
        : null,
    [host]
  )
}

/** Opens a workspace's dialog over the page, or null for viewers who can't. */
export function useOpenWorkspace(id: string) {
  const host = React.useContext(HostContext)
  return React.useMemo(
    () =>
      host?.openable?.everyone || host?.openable?.workspaceIds.includes(id)
        ? () => host.open({ id, kind: "workspace" })
        : null,
    [host, id]
  )
}

// Whose dialogs the viewer may open.
const selectOpenable = (capabilities: {
  isPlatformAdmin: boolean
  workspaceIds: ReadonlyArray<string>
}) => ({
  everyone: capabilities.isPlatformAdmin,
  workspaceIds: capabilities.workspaceIds,
})

/**
 * Lets any person or workspace shown in Hearth open its dialog where it is.
 * Only platform administrators may read a person's profile, or a workspace
 * they aren't in. Navigating closes it.
 */
export function IdentityDialogHost({
  children,
}: {
  children: React.ReactNode
}) {
  const { data: openable } = useQuery({
    ...accessCapabilitiesQueryOptions(),
    select: selectOpenable,
  })
  const [shown, setShown] = React.useState<Identity | null>(null)
  const close = React.useCallback(() => setShown(null), [])
  const router = useRouter()
  React.useEffect(
    () => (shown ? router.subscribe("onBeforeNavigate", close) : undefined),
    [router, shown, close]
  )
  const host = React.useMemo(() => ({ open: setShown, openable }), [openable])
  return (
    <HostContext value={host}>
      {children}
      {shown ? (
        <React.Suspense fallback={null}>
          {shown.kind === "user" ? (
            <UserDialog userId={shown.id} onClose={close} />
          ) : (
            <WorkspaceDialog workspaceId={shown.id} onClose={close} />
          )}
        </React.Suspense>
      ) : null}
    </HostContext>
  )
}
