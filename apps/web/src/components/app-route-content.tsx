import * as React from "react"
import { isNotFound, useRouter, useRouterState } from "@tanstack/react-router"

import { InfraShell } from "@/components/infra-layout"
import { KilnWorkspaceShell } from "@/components/kiln/kiln-workspace"
import { SettingsShell } from "@/components/settings-layout"
import { BackupsShell } from "@/components/backups-layout"
import { MonitoringShell } from "@/components/monitoring/monitoring-layout"
import { GlobalPageToolbar } from "@/components/global-page-toolbar"
import { WorkspaceFrame } from "@/components/workspace-frame"
import { globalSectionFromRouteId, isKilnRoute } from "@/lib/route-sections"
import type { GlobalSection } from "@/lib/route-sections"
import { workspaceRoutes } from "@/lib/workspace-routes"

export function AppRouteContent({ children }: { children: React.ReactNode }) {
  return <AppRouteViewport>{children}</AppRouteViewport>
}

function AppRouteViewport({ children }: { children: React.ReactNode }) {
  const routeFrame = useRouterState({
    select: (state) => {
      const missing = state.matches.find(
        (match) => match.status === "notFound" || match._notFound
      )
      // A parent guard can stop the route before a workspace exists.
      if (missing?.routeId === "/_app") {
        return isNotFound(missing.error) &&
          missing.error.data === "personal-view"
          ? "personal-view"
          : "not-found"
      }
      const routeId = state.matches.at(-1)?.routeId
      if (routeId?.startsWith("/_app/db/")) return "database"
      if (routeId?.startsWith("/_app/app/")) return "app"
      if (routeId?.startsWith("/_app/relay/")) return "relay"
      if (routeId?.startsWith("/_app/tunnel/")) return "tunnel"
      if (isKilnRoute(routeId)) return "kiln"
      return missing ? "not-found" : globalSectionFromRouteId(routeId)
    },
  })

  if (
    routeFrame === "app" ||
    routeFrame === "database" ||
    routeFrame === "relay" ||
    routeFrame === "tunnel"
  ) {
    return (
      <WorkspaceRouteFrame workspace={routeFrame}>
        {children}
      </WorkspaceRouteFrame>
    )
  }
  if (routeFrame === "kiln") {
    return <KilnWorkspaceShell>{children}</KilnWorkspaceShell>
  }
  if (routeFrame === "personal-view") {
    return (
      <WorkspaceFrame header={<GlobalPageToolbar title="Personal view" />}>
        {children}
      </WorkspaceFrame>
    )
  }
  if (routeFrame === "not-found") {
    return <NotFoundRouteFrame>{children}</NotFoundRouteFrame>
  }
  if (routeFrame) {
    return <GlobalRouteFrame section={routeFrame}>{children}</GlobalRouteFrame>
  }
  return (
    <WorkspaceRouteFrame workspace="server">{children}</WorkspaceRouteFrame>
  )
}

// A workspace's frame comes from its layout route, so only pages inside that
// workspace load it. The router loads a route's component before showing it.
function WorkspaceRouteFrame({
  children,
  workspace,
}: {
  children: React.ReactNode
  workspace: keyof typeof workspaceRoutes
}) {
  const Frame = useRouter().routesById[workspaceRoutes[workspace]].options
    .component as React.ComponentType<React.PropsWithChildren>
  return <Frame>{children}</Frame>
}

const NotFoundRouteFrame = React.memo(function NotFoundRouteFrame({
  children,
}: {
  children: React.ReactNode
}) {
  return (
    <WorkspaceFrame header={<GlobalPageToolbar title="Not found" />}>
      {children}
    </WorkspaceFrame>
  )
})

const GlobalRouteFrame = React.memo(function GlobalRouteFrame({
  children,
  section,
}: {
  children: React.ReactNode
  section: Exclude<GlobalSection, null>
}) {
  return (
    <WorkspaceFrame header={<GlobalPageToolbar section={section} />}>
      <div
        data-slot="global-route-content"
        className="min-h-0 min-w-0 flex-1 overflow-y-auto bg-background/55"
      >
        {section === "infra" ? (
          <InfraShell>{children}</InfraShell>
        ) : section === "settings" ? (
          <SettingsShell>{children}</SettingsShell>
        ) : section === "automations" ? (
          <WorkspaceRouteFrame workspace="automations">
            {children}
          </WorkspaceRouteFrame>
        ) : section === "backups" ? (
          <BackupsShell>{children}</BackupsShell>
        ) : section === "monitoring" ? (
          <MonitoringShell>{children}</MonitoringShell>
        ) : (
          children
        )}
      </div>
    </WorkspaceFrame>
  )
})
