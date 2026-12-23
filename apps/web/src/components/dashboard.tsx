import * as React from "react"
import { instancePagePath } from "@workspace/contracts/instance-kind"
import { Skeleton } from "@workspace/ui/components/skeleton"
import {
  AddFirstRelayButton,
  useAwaitingFirstRelay,
} from "@/components/relay/pair-first-relay"
import { Link, linkOptions, useHydrated } from "@tanstack/react-router"
import {
  useInfiniteQuery,
  useQuery,
  useSuspenseQuery,
} from "@tanstack/react-query"
import { Cable, Bell, ChevronRight, History, Rocket, Star } from "lucide-react"
import {
  InfoPage,
  InfoPager,
  InfoRailCard,
  InfoSection,
  InfoSectionLink,
} from "@/components/info-page"
import { AlertRow } from "@/components/alerts/alert-row"
import { InstanceCard } from "@/components/instance-card"
import { InstanceFavoriteToggle } from "@/components/instance-favorite"
import { RelativeTime } from "@/components/relative-time"
import { StatusIndicator } from "@/components/status-indicator"
import {
  deploymentInstanceId,
  instanceName,
  statusOf,
  triggerLabel,
  type Deployment,
} from "@/components/app/app-deployment-presentation"
import {
  recentPages,
  useDashboardDirectory,
} from "@/components/dashboard-directory"
import { notificationsQueryOptions } from "@/lib/collections/notifications"
import { accessibleInfrastructureDestinations } from "@/lib/navigation-destinations"
import { useRecentPages, visitedInstance } from "@/lib/recent-pages"
import {
  accessCapabilitiesQueryOptions,
  instanceFavoritesQueryOptions,
  deploymentsQueryOptions,
  openAlertsQueryOptions,
} from "@/lib/query-options"

export function Dashboard() {
  const { data: access } = useSuspenseQuery(accessCapabilitiesQueryOptions())
  const { data: favorites } = useSuspenseQuery(instanceFavoritesQueryOptions())
  const hydrated = useHydrated()
  const awaitingFirstRelay = useAwaitingFirstRelay()
  const visits = useRecentPages(access.user.id)
  const directory = useDashboardDirectory(access, favorites, visits)
  const pages = recentPages(access, visits, directory.items)
  const infra = accessibleInfrastructureDestinations(access)
  const canViewDeployments = infra.some((d) => d.to === "/infra/deployments")
  const deployments = useInfiniteQuery({
    ...deploymentsQueryOptions({}),
    enabled: canViewDeployments,
  })
  const rows = canViewDeployments
    ? deployments.data?.pages[0]?.items
    : undefined
  const notificationsQuery = useQuery(notificationsQueryOptions())
  const notifications = notificationsQuery.data

  // Use the latest activity already visible to this person. Fetching the
  // full Activity page here would request an audit log from every Relay.
  const activity = React.useMemo(() => {
    const latest = new Map<string, number>()
    function note(id: string, at: number) {
      if (at > (latest.get(id) ?? 0)) latest.set(id, at)
    }
    for (const visit of visits) {
      const resource = visitedInstance(visit.path)
      if (resource) note(resource.id, visit.at)
      else if (visit.path.startsWith("/kiln/")) note("kiln", visit.at)
    }
    for (const deployment of rows ?? [])
      note(
        deploymentInstanceId(deployment),
        Date.parse(deployment.finishedAt ?? deployment.startedAt)
      )
    for (const { content, createdAt } of notifications ?? []) {
      if ("resource" in content && content.resource)
        note(content.resource.id, createdAt)
    }
    return latest
  }, [visits, rows, notifications])
  const sorted = [...directory.starred]
    .reverse()
    .sort(
      (a, b) =>
        (activity.get(b.favorite.id) ?? 0) - (activity.get(a.favorite.id) ?? 0)
    )
  return (
    <InfoPage
      rail={
        <DashboardRail
          pages={pages}
          loading={!hydrated || (!pages.length && directory.loading)}
        />
      }
    >
      {awaitingFirstRelay && (
        <InfoSection
          title="Connect your first Relay"
          icon={<Cable />}
          action={<AddFirstRelayButton />}
        />
      )}
      <FavoriteGrid
        rows={sorted}
        loading={
          favorites.length > 0 &&
          (!hydrated ||
            directory.loadingFavorites ||
            (canViewDeployments && deployments.isLoading) ||
            notificationsQuery.isLoading)
        }
        total={favorites.length}
        failed={!!directory.error}
        browse={infra.some((d) => d.to === "/infra/instances")}
      />
      {canViewDeployments && (
        <InfoSection
          icon={<Rocket />}
          title="Recent deployments"
          content="flush"
          action={
            <InfoSectionLink to="/infra/deployments">View all</InfoSectionLink>
          }
        >
          {rows?.length ? (
            <div className="@container divide-y divide-border/60">
              {rows.slice(0, 6).map((deployment) => (
                <DeploymentRow key={deployment.id} deployment={deployment} />
              ))}
            </div>
          ) : (
            <Empty>
              {deployments.error
                ? "Couldn’t load deployments."
                : deployments.isPending
                  ? "Loading deployments…"
                  : "No deployments yet."}
            </Empty>
          )}
        </InfoSection>
      )}
    </InfoPage>
  )
}

function Empty({ children }: { children: React.ReactNode }) {
  return (
    <p className="px-4 py-6 text-[0.8125rem] text-muted-foreground">
      {children}
    </p>
  )
}

function FavoriteGrid({
  rows,
  loading,
  failed,
  browse,
  total,
}: {
  total: number
  loading: boolean
  failed: boolean
  browse: boolean
  rows: ReturnType<typeof useDashboardDirectory>["starred"]
}) {
  const grid = React.useRef<HTMLDivElement>(null)
  const [columns, setColumns] = React.useState(2)
  // Two rows at most. Unmounted cards don't poll for live inventory.
  React.useLayoutEffect(() => {
    const element = grid.current
    if (!element) return
    const measure = () =>
      setColumns(
        Math.max(1, Math.min(4, Math.floor((element.clientWidth - 14) / 230)))
      )
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [])
  const [page, setPage] = React.useState(0)
  const size = columns * 2
  const count = Math.ceil(rows.length / size)
  const index = page < count ? page : 0
  return (
    <InfoSection
      icon={<Star />}
      title="Favorites"
      content="flush"
      action={
        !loading && count > 1 ? (
          <InfoPager
            count={count}
            index={index}
            noun="page of favorites"
            onStep={(step) => setPage((index + step + count) % count)}
          />
        ) : browse ? (
          <InfoSectionLink to="/infra/instances">Instances</InfoSectionLink>
        ) : null
      }
    >
      <div ref={grid}>
        {loading || rows.length ? (
          <div
            className="grid gap-2.5 p-3"
            style={{
              gridTemplateColumns: "repeat(" + columns + ", minmax(0,1fr))",
            }}
          >
            {loading
              ? Array.from({ length: Math.min(size, total) }, (_, index) => (
                  <Skeleton className="h-[70px]" key={index} />
                ))
              : rows
                  .slice(index * size, (index + 1) * size)
                  .map(({ item, favorite }) => (
                    <div
                      key={favorite.id}
                      className="group relative flex min-w-0 items-center gap-1 border bg-card px-3 py-4 transition-colors hover:border-primary/40 hover:bg-muted/40"
                    >
                      <Link
                        className="min-w-0 flex-1 outline-none after:absolute after:inset-0 focus-visible:after:ring-1 focus-visible:after:ring-ring"
                        to={item.to}
                        preload="intent"
                      >
                        <InstanceCard
                          instance={item.identity}
                          status={item.status}
                          name={item.name}
                          meta={item.meta}
                          iconClassName="size-9"
                          iconSizeClassName="size-5"
                          nameClassName="text-[0.8125rem] group-hover:text-primary-ink"
                          showFavorite={false}
                        />
                      </Link>
                      <span className="relative -mr-1">
                        <InstanceFavoriteToggle
                          {...favorite}
                          name={item.name}
                        />
                      </span>
                    </div>
                  ))}
          </div>
        ) : (
          <Empty>
            {failed
              ? "Couldn’t load favorites."
              : "Star an instance to keep it here."}
          </Empty>
        )}
      </div>
    </InfoSection>
  )
}

function DeploymentRow({ deployment }: { deployment: Deployment }) {
  const id = deploymentInstanceId(deployment)
  const search = { deployment: deployment.id }
  const destination = !deployment.canReadLogs
    ? { to: instancePagePath(deployment.kind, id) }
    : deployment.kind === "app"
      ? linkOptions({ to: "/app/$appId/logs", params: { appId: id }, search })
      : deployment.kind === "database"
        ? linkOptions({
            to: "/db/$databaseId/logs",
            params: { databaseId: id },
            search,
          })
        : linkOptions({
            to: "/server/$serverId/logs",
            params: { serverId: id },
            search,
          })
  const summary =
    deployment.kind === "app"
      ? deployment.commitMessage?.split("\n", 1)[0] || deployment.branch
      : deployment.kind === "server"
        ? deployment.brickName
        : null
  return (
    <Link
      {...destination}
      className="group flex min-w-0 items-center gap-3 px-4 py-3 transition-colors hover:bg-muted/50 focus-visible:bg-muted/50"
    >
      <InstanceCard
        className="min-w-0 flex-1"
        instance={{ kind: deployment.kind, id, relayId: deployment.relayId }}
        showStatus={false}
        showFavorite={false}
        name={instanceName(deployment)}
        nameClassName="text-[0.8125rem] group-hover:text-primary-ink"
        meta={[triggerLabel(deployment), summary].filter(Boolean).join(" · ")}
      />
      <span className="shrink-0 sm:w-24">
        <StatusIndicator status={statusOf(deployment)} />
      </span>
      <RelativeTime
        timestamp={Date.parse(deployment.startedAt)}
        className="w-24 shrink-0 text-right text-xs text-muted-foreground"
      />
      <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" />
    </Link>
  )
}

const dashboardAlertCount = 5

// What's wrong now, newest first.
const DashboardAlerts = React.memo(function DashboardAlerts() {
  const { data: alerts } = useQuery(openAlertsQueryOptions())
  const { data: platformAdmin = false } = useQuery({
    ...accessCapabilitiesQueryOptions(),
    select: selectPlatformAdmin,
  })
  return (
    <InfoRailCard
      title="Alerts"
      icon={<Bell />}
      action={
        <Link
          to="/monitoring/alerts"
          className="text-xs text-muted-foreground transition-colors hover:text-foreground"
        >
          View all
        </Link>
      }
    >
      <dt className="sr-only">Alerts</dt>
      {alerts?.length ? (
        <dd className="-mx-3 divide-y divide-border/60">
          {alerts.slice(0, dashboardAlertCount).map((alert) => (
            <AlertRow
              key={alert.alertId}
              alert={alert}
              compact
              platformAdmin={platformAdmin}
            />
          ))}
        </dd>
      ) : (
        <dd className="flex h-13 items-center text-[0.8125rem] text-muted-foreground">
          {alerts ? "Nothing is wrong." : <Skeleton className="h-8 w-full" />}
        </dd>
      )}
    </InfoRailCard>
  )
})

function selectPlatformAdmin(capabilities: { isPlatformAdmin: boolean }) {
  return capabilities.isPlatformAdmin
}

function DashboardRail({
  pages,
  loading,
}: {
  loading: boolean
  pages: ReturnType<typeof recentPages>
}) {
  return (
    <>
      <DashboardAlerts />
      <InfoRailCard title="Recents" icon={<History />}>
        <dt className="sr-only">Recently visited pages</dt>
        <dd className="-mx-3 divide-y divide-border/60">
          {loading ? (
            <Skeleton className="mx-3 my-3 h-5" />
          ) : pages.length ? (
            pages.map((entry) => {
              const to = "page" in entry ? entry.page.to : entry.to
              return (
                <Link
                  to={to}
                  key={to}
                  preload="intent"
                  className="group flex min-h-11 min-w-0 items-center gap-2.5 px-3 py-2 text-[0.8125rem] hover:bg-muted/50 focus-visible:bg-muted/50"
                >
                  {"page" in entry ? (
                    <>
                      <span className="grid size-6 shrink-0 place-items-center text-muted-foreground">
                        <entry.page.icon className="size-4" />
                      </span>
                      <span className="min-w-0 flex-1 truncate group-hover:text-primary-ink">
                        {entry.page.section && (
                          <span className="text-muted-foreground">
                            {entry.page.section}
                            <span className="mx-1.5 text-muted-foreground/60">
                              /
                            </span>
                          </span>
                        )}
                        {entry.page.label}
                      </span>
                    </>
                  ) : (
                    <InstanceCard
                      className="min-w-0 flex-1"
                      iconClassName="size-6 border-transparent bg-transparent"
                      name={entry.item.name}
                      meta={entry.tab}
                      instance={entry.item.identity}
                      showFavorite={false}
                      showStatus={false}
                    />
                  )}
                  <ChevronRight className="size-3.5 shrink-0 text-muted-foreground/60 group-hover:text-foreground" />
                </Link>
              )
            })
          ) : (
            <p className="px-3 py-4 text-[0.8125rem] text-muted-foreground">
              Pages you visit will appear here.
            </p>
          )}
        </dd>
      </InfoRailCard>
    </>
  )
}
