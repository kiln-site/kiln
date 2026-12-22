import * as React from "react"
import {
  useQuery,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query"
import { useMatch, useNavigate, useRouter } from "@tanstack/react-router"

import { EmptyServerState } from "@/components/empty-server-state"
import { InstanceRouteFrame } from "@/components/instance-route-frame"
import { InstanceWorkspaceShell } from "@/components/instance-workspace"
import { RelayUnavailableState } from "@/components/relay-unavailable-state"
import {
  accessCapabilitiesQueryOptions,
  relayConnectionQueryOptions,
} from "@/lib/query-options"
import { selectRelayConnectionSummary } from "@/lib/relay-selectors"
import {
  serverWorkspaceQueryOptions,
  type ServerWorkspace,
} from "@/lib/server-workspace"
import { useRouteServerId } from "@/lib/use-server-workspace"

/** The frame around a game server's pages. */
export const ServerRouteShell = React.memo(function ServerRouteShell({
  children,
}: {
  children: React.ReactNode
}) {
  return (
    <InstanceWorkspaceShell>
      <InstanceRouteBoundary>{children}</InstanceRouteBoundary>
    </InstanceWorkspaceShell>
  )
})

function InstanceRouteBoundary({ children }: { children: React.ReactNode }) {
  const serverId = useRouteServerId()
  if (!serverId || serverId === "unavailable") return <RouteEmptyState />
  return (
    <ServerRouteBoundary serverId={serverId}>{children}</ServerRouteBoundary>
  )
}

// The route reads the server's own workspace, usually before it renders; a
// server the page already knew opens at once and its read lands after. The
// fleet is read only to explain an empty state.
function ServerRouteBoundary({
  children,
  serverId,
}: {
  children: React.ReactNode
  serverId: string
}) {
  const opened = useMatch({
    from: "/_app/server/$serverId",
    select: selectOpenedServer,
    shouldThrow: false,
    structuralSharing: true,
  })
  // Read on its own: a failed resolution leaves the match without a server.
  const matchStatus = useMatch({
    from: "/_app/server/$serverId",
    select: (match) => match.status,
    shouldThrow: false,
  })
  const {
    data: route,
    error,
    isError,
  } = useQuery({
    ...serverWorkspaceQueryOptions(serverId),
    select: React.useCallback(
      (workspace: ServerWorkspace) => routeVerdict(workspace, serverId, opened),
      [opened, serverId]
    ),
  })
  const router = useRouter()
  // An open the read disagrees with resolves again, which redirects as a
  // navigation would have: to the list, an invitation, or the canonical URL.
  const misrouted =
    opened?.verified === false && route !== undefined && route !== "open"
  React.useEffect(() => {
    if (misrouted) void router.invalidate()
  }, [misrouted, router])

  // A route whose resolution failed shows the route's error page, with its
  // retry, as the awaited route would have.
  if (matchStatus === "error") return children
  if (isError && (route === undefined || misrouted)) throw error
  if (route === undefined || misrouted)
    return <div className="min-h-0 flex-1 bg-background" />
  if (route === "missing") return <RouteEmptyState />
  return <InstanceRouteFrame serverId={serverId}>{children}</InstanceRouteFrame>
}

interface OpenedServer {
  brickId?: string | null
  id: string
  relayId: string
  verified: boolean
}

function selectOpenedServer(match: {
  context: {
    instance: { brickId?: string | null; id: string; relayId: string } | null
    serverVerified: boolean
  }
}): OpenedServer | undefined {
  const { instance, serverVerified } = match.context
  return instance
    ? {
        brickId: instance.brickId ?? null,
        id: instance.id,
        relayId: instance.relayId,
        verified: serverVerified,
      }
    : undefined
}

// What the server's own read says about the route that opened it. A route
// that opened on a known server, before its read, is confirmed only by the
// same server: its access checks ran for that one.
function routeVerdict(
  workspace: ServerWorkspace,
  serverId: string,
  opened: OpenedServer | undefined
): "missing" | "moved" | "open" {
  if (workspace.status !== "found") return "missing"
  const [instance] = workspace.snapshot.instances
  const canonical = instance?.id === serverId
  const sameServer =
    !opened ||
    opened.verified ||
    (instance?.id === opened.id &&
      instance.relayId === opened.relayId &&
      (instance.brickId ?? null) === opened.brickId)
  return canonical && sameServer ? "open" : "moved"
}

function RouteEmptyState() {
  const queryClient = useQueryClient()
  const connectionQuery = useSuspenseQuery({
    ...relayConnectionQueryOptions(queryClient),
    select: selectRelayConnectionSummary,
  })
  const { data: capabilities } = useSuspenseQuery(
    accessCapabilitiesQueryOptions()
  )
  const navigate = useNavigate()
  const retry = React.useCallback(async () => {
    await connectionQuery.refetch()
  }, [connectionQuery.refetch])
  const configure = React.useCallback(() => {
    void navigate({ to: "/infra/relays" })
  }, [navigate])

  return connectionQuery.data.status === "connected" ? (
    <EmptyServerState canProvision={capabilities.canManageRelays} />
  ) : (
    <RelayUnavailableState
      connection={connectionQuery.data}
      canConfigure={capabilities.canManageRelays}
      onRetry={retry}
      onConfigure={configure}
    />
  )
}
