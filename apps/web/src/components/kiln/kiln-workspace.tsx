import * as React from "react"
import { useQueryClient, useSuspenseQuery } from "@tanstack/react-query"
import { getRouteApi, Link, useRouterState } from "@tanstack/react-router"

import { SectionNavigation } from "@/components/section-navigation"
import { InfraSyncButton } from "@/components/infra-sync-button"
import { HearthMark } from "@/components/hearth-mark"
import { InfraUpdatesButton } from "@/components/infra-layout"
import {
  KilnRefreshButton,
  KilnRepairButton,
} from "@/components/kiln/kiln-actions"
import {
  kilnPresentation,
  kilnVersion,
  useVisibleKilnHost,
} from "@/components/kiln/kiln-presentation"
import { WorkspaceFrame } from "@/components/workspace-frame"
import {
  WorkspaceCopyValueButton,
  WorkspaceHeader,
  WorkspaceIdentity,
  WorkspaceMetaSeparator,
} from "@/components/workspace-header"
import {
  systemPages,
  systemDestination,
  homeDestinations,
  kilnDestinations,
} from "@/lib/navigation-destinations"
import {
  instanceInventoryScope,
  recheckInstanceObservations,
} from "@/lib/instance-inventory"
import { accessCapabilitiesQueryOptions, queryKeys } from "@/lib/query-options"

const root = getRouteApi("__root__")
const pages = [...homeDestinations, ...kilnDestinations]

// Everyone can select Kiln. Its service inventory and controls stay admin-only.
export const KilnWorkspaceShell = React.memo(function KilnWorkspaceShell({
  children,
}: {
  children: React.ReactNode
}) {
  const page = useRouterState({
    select: (state) => {
      const path = state.matches.at(-1)?.pathname
      return (
        pages.find(
          ({ to }) => path === to || path?.startsWith(`${to}/`) === true
        ) ?? systemDestination
      )
    },
  })
  const system = systemPages.some((item) => item.to === page.to)
  const { data: access } = useSuspenseQuery(accessCapabilitiesQueryOptions())
  const host = useVisibleKilnHost(access.isPlatformAdmin, system)
  const status = host?.status ?? null
  const version = kilnVersion(status)
  const presentation = kilnPresentation(host)
  const url = root.useLoaderData().homeUrl
  return (
    <WorkspaceFrame
      header={
        <WorkspaceHeader
          identity={
            <WorkspaceIdentity name="Kiln" title={page.label} statusConfirmed>
              {host && presentation.tone !== "success" && (
                <>
                  <span className="shrink-0">{presentation.label}</span>
                  <WorkspaceMetaSeparator />
                </>
              )}
              {version && (
                <>
                  <span className="shrink-0 font-mono">{version}</span>
                  <WorkspaceMetaSeparator />
                </>
              )}
              {host && (
                <span className="hidden min-w-0 items-center gap-1.5 @[32rem]:inline-flex">
                  <span className="truncate">On {host.relayName}</span>
                  <WorkspaceMetaSeparator />
                </span>
              )}
              <WorkspaceCopyValueButton
                label="Kiln's address"
                value={status?.hearthUrl ?? new URL(url).origin}
              />
            </WorkspaceIdentity>
          }
          actions={
            system ? (
              <div className="flex shrink-0 items-center gap-2">
                {host && status?.canManage && (
                  <KilnRepairButton relayId={host.relayId} />
                )}
                {access.canUpdateRelays && <InfraUpdatesButton />}
                <KilnRefreshButton />
              </div>
            ) : page.to === "/dashboard" ? (
              <DashboardActions canUpdate={access.canUpdateRelays} />
            ) : null
          }
        />
      }
    >
      <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-card">
        {system && (
          <SectionNavigation
            label="System tools"
            title="System"
            className="mx-3 mt-2 sm:mx-5"
            sections={systemPages}
            renderLink={(item, props) => (
              <Link
                to={item.to}
                preload="intent"
                activeOptions={{ exact: true, includeSearch: false }}
                {...props}
              />
            )}
          />
        )}
        <React.Suspense fallback={<div className="min-h-0 flex-1 bg-card" />}>
          {system && !host && page.to !== systemDestination.to ? (
            <KilnUnreported />
          ) : (
            children
          )}
        </React.Suspense>
      </div>
    </WorkspaceFrame>
  )
})

function DashboardActions({ canUpdate }: { canUpdate: boolean }) {
  const client = useQueryClient()
  return (
    <div className="flex shrink-0 items-center gap-2">
      {canUpdate && <InfraUpdatesButton />}
      <InfraSyncButton
        label="Refresh dashboard"
        sync={() =>
          Promise.all([
            recheckInstanceObservations(client, {
              queryKey: instanceInventoryScope(),
              type: "active",
            }),
            client.refetchQueries({
              queryKey: queryKeys.servers.directory,
              type: "active",
            }),
            ...[
              queryKeys.access.capabilities,
              queryKeys.appDeployments.all({}),
              queryKeys.instanceFavorites,
              queryKeys.kilnPlatform.all,
              queryKeys.notifications,
              queryKeys.apps.directory,
              queryKeys.databases.directory,
              queryKeys.relays,
              queryKeys.tunnels,
            ].map((queryKey) =>
              client.refetchQueries({ queryKey, exact: true, type: "active" })
            ),
          ])
        }
      />
    </div>
  )
}

export function KilnUnreported() {
  return (
    <section className="grid min-h-0 flex-1 place-items-center overflow-y-auto bg-card px-6 text-center">
      <div className="max-w-md">
        <HearthMark className="mx-auto mb-4 size-11 opacity-70" />
        <p className="type-card-title">No Relay reports Kiln's services</p>
        <p className="type-meta mt-2 text-muted-foreground">
          A Relay shows Hearth, its database, and the Traefik in front of them
          here when it runs on their Docker host, whether it installed them or
          they were deployed with Compose or Coolify.
        </p>
      </div>
    </section>
  )
}
