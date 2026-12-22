import { notFound, redirect } from "@tanstack/react-router"
import type { QueryClient } from "@tanstack/react-query"

import {
  accessibleDestinationsForApp,
  accessibleDestinationsForDatabase,
  accessibleDestinationsForRelay,
  accessibleDestinationsForServer,
  accessibleDestinationsForTunnel,
  accessibleInfrastructureDestinations,
  canAccessActivity,
  canAccessAutomations,
  canAccessBackups,
  canAccessInfrastructureDestination,
  canAccessMonitoring,
  appDestinationHref,
  databaseDestinationHref,
  firstAccessibleAppHref,
  infrastructureDestinations,
  relayDestinationHref,
  serverDestinationHref,
  type AppDestinationId,
  type DatabaseDestinationId,
  type NavigationAccessCapabilities,
  type RelayDestinationId,
  type ServerDestinationId,
  type TunnelDestinationId,
} from "@/lib/navigation-destinations"
import type { AccessPermission } from "@/lib/permissions"
import { accessCapabilitiesQueryOptions } from "@/lib/query-options"

type GlobalProtectedDestination =
  | "access"
  | "activity"
  | "automations"
  | "backups"
  | "monitoring"

export async function routeAccessCapabilities(
  queryClient: QueryClient
): Promise<NavigationAccessCapabilities> {
  return queryClient.ensureQueryData(accessCapabilitiesQueryOptions())
}

// A link from Kiln, a bookmark or another user can name a resource
// hidden by Personal view. Keep its URL so the admin can try it in full
// view without telling the browser whether the resource exists.
export function offerFullView(queryClient: QueryClient) {
  const viewer = queryClient.getQueryData(
    accessCapabilitiesQueryOptions().queryKey
  )
  if (viewer?.user.adminView === "personal")
    throw notFound({ routeId: "/_app", data: "personal-view" })
}

export async function requireGlobalDestinationAccess(
  queryClient: QueryClient,
  destination: GlobalProtectedDestination
): Promise<NavigationAccessCapabilities> {
  const capabilities = await routeAccessCapabilities(queryClient)
  const allowed =
    destination === "access"
      ? capabilities.canManageAccess
      : destination === "activity"
        ? canAccessActivity(capabilities)
        : destination === "automations"
          ? canAccessAutomations(capabilities)
          : destination === "monitoring"
            ? canAccessMonitoring(capabilities)
            : canAccessBackups(capabilities)
  if (allowed) return capabilities
  offerFullView(queryClient)
  throw redirect({ href: firstAccessibleAppHref(capabilities), replace: true })
}

// Kiln's own pages, like the platform's settings, are for platform
// administrators.
export async function requireKilnAccess(
  queryClient: QueryClient
): Promise<void> {
  const capabilities = await routeAccessCapabilities(queryClient)
  if (capabilities.canAdministerKiln) return
  throw redirect({ href: firstAccessibleAppHref(capabilities), replace: true })
}

export async function requireInfrastructureSectionAccess(
  queryClient: QueryClient
): Promise<void> {
  const capabilities = await routeAccessCapabilities(queryClient)
  if (accessibleInfrastructureDestinations(capabilities).length > 0) return
  offerFullView(queryClient)
  throw redirect({ href: firstAccessibleAppHref(capabilities), replace: true })
}

export async function requireInfrastructureDestinationAccess(
  queryClient: QueryClient,
  to: (typeof infrastructureDestinations)[number]["to"]
): Promise<void> {
  const capabilities = await routeAccessCapabilities(queryClient)
  const destination = infrastructureDestinations.find(
    (candidate) => candidate.to === to
  )
  if (
    destination &&
    canAccessInfrastructureDestination(capabilities, destination)
  ) {
    return
  }
  offerFullView(queryClient)
  const fallback =
    accessibleInfrastructureDestinations(capabilities)[0]?.to ??
    firstAccessibleAppHref(capabilities)
  throw redirect({ href: fallback, replace: true })
}

export async function requireServerDestinationAccess(
  queryClient: QueryClient,
  instance: { brickId: string | undefined; id: string; relayId: string } | null,
  destinationId: ServerDestinationId,
  instanceId: string
): Promise<void> {
  if (!instance) return
  const capabilities = await routeAccessCapabilities(queryClient)
  const destinations = accessibleDestinationsForServer(instance, capabilities)
  if (destinations.some((destination) => destination.id === destinationId)) {
    return
  }
  const fallback = destinations[0]
  if (fallback) {
    throw redirect({
      href: serverDestinationHref(fallback, instanceId),
      replace: true,
    })
  }
  throw redirect({ href: firstAccessibleAppHref(capabilities), replace: true })
}

export async function redirectToFirstAccessibleServerDestination(
  queryClient: QueryClient,
  instance: { brickId: string | undefined; id: string; relayId: string } | null,
  instanceId: string
): Promise<never> {
  if (!instance) {
    throw redirect({
      href: `/server/${encodeURIComponent(instanceId)}/console`,
      replace: true,
    })
  }
  const capabilities = await routeAccessCapabilities(queryClient)
  const destination = accessibleDestinationsForServer(instance, capabilities)[0]
  if (destination) {
    throw redirect({
      href: serverDestinationHref(destination, instanceId),
      replace: true,
    })
  }
  throw redirect({ href: firstAccessibleAppHref(capabilities), replace: true })
}

// Allows a workspace destination the person can open. Otherwise, or when no
// destination is asked for, redirects to the first one they can open, or out
// of the workspace.
async function requireResourceDestination<D extends { id: string }>(
  queryClient: QueryClient,
  destinations: (
    capabilities: NavigationAccessCapabilities
  ) => ReadonlyArray<D>,
  href: (destination: D) => string,
  destinationId?: D["id"]
): Promise<void> {
  const capabilities = await routeAccessCapabilities(queryClient)
  const accessible = destinations(capabilities)
  if (accessible.some((destination) => destination.id === destinationId)) {
    return
  }
  const fallback = accessible[0]
  throw redirect({
    href: fallback ? href(fallback) : firstAccessibleAppHref(capabilities),
    replace: true,
  })
}

/**
 * Opens a tunnel's page the viewer may, from what the tunnels' listing says
 * they may do with it, or the first one they may, or the tunnels list.
 */
export function requireTunnelDestinationAccess(
  tunnel: { id: string; permissions: ReadonlyArray<AccessPermission> },
  destinationId?: TunnelDestinationId
): void {
  const accessible = accessibleDestinationsForTunnel(tunnel.permissions)
  if (accessible.some((destination) => destination.id === destinationId)) {
    return
  }
  const fallback = accessible[0]
  if (!fallback) throw redirect({ replace: true, to: "/infra/tunnels" })
  throw redirect({
    params: { tunnelId: tunnel.id },
    replace: true,
    to: fallback.to,
  })
}

type RouteDatabase = Parameters<typeof accessibleDestinationsForDatabase>[0]

export function requireDatabaseDestinationAccess(
  queryClient: QueryClient,
  database: RouteDatabase,
  destinationId: DatabaseDestinationId,
  instanceId: string
): Promise<void> {
  return requireResourceDestination(
    queryClient,
    (capabilities) => accessibleDestinationsForDatabase(database, capabilities),
    (destination) => databaseDestinationHref(destination, instanceId),
    destinationId
  )
}

export function redirectToFirstAccessibleDatabaseDestination(
  queryClient: QueryClient,
  database: RouteDatabase,
  instanceId: string
): Promise<void> {
  return requireResourceDestination(
    queryClient,
    (capabilities) => accessibleDestinationsForDatabase(database, capabilities),
    (destination) => databaseDestinationHref(destination, instanceId)
  )
}

export function requireAppDestinationAccess(
  queryClient: QueryClient,
  app: { id: string; relayId: string },
  destinationId: AppDestinationId,
  instanceId: string
): Promise<void> {
  return requireResourceDestination(
    queryClient,
    (capabilities) => accessibleDestinationsForApp(app, capabilities),
    (destination) => appDestinationHref(destination, instanceId),
    destinationId
  )
}

export function redirectToFirstAccessibleAppDestination(
  queryClient: QueryClient,
  app: { id: string; relayId: string },
  instanceId: string
): Promise<void> {
  return requireResourceDestination(
    queryClient,
    (capabilities) => accessibleDestinationsForApp(app, capabilities),
    (destination) => appDestinationHref(destination, instanceId)
  )
}

export function requireRelayDestinationAccess(
  queryClient: QueryClient,
  relay: { id: string },
  destinationId: RelayDestinationId,
  instanceId: string
): Promise<void> {
  return requireResourceDestination(
    queryClient,
    (capabilities) => accessibleDestinationsForRelay(relay, capabilities),
    (destination) => relayDestinationHref(destination, instanceId),
    destinationId
  )
}

export function redirectToFirstAccessibleRelayDestination(
  queryClient: QueryClient,
  relay: { id: string },
  instanceId: string
): Promise<void> {
  return requireResourceDestination(
    queryClient,
    (capabilities) => accessibleDestinationsForRelay(relay, capabilities),
    (destination) => relayDestinationHref(destination, instanceId)
  )
}
