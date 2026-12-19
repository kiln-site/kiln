import * as React from "react"
import { Link } from "@tanstack/react-router"
import {
  useInfiniteQuery,
  useQuery,
  useSuspenseQuery,
} from "@tanstack/react-query"
import { Bell, ChevronRight, History, Rocket, Star } from "lucide-react"
import {
  InfoPage,
  InfoPager,
  InfoRailCard,
  InfoSection,
  InfoSectionLink,
} from "@/components/info-page"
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
} from "@/lib/query-options"

export function Dashboard() {
  const { data: access } = useSuspenseQuery(accessCapabilitiesQueryOptions())
  const { data: favorites } = useSuspenseQuery(instanceFavoritesQueryOptions())
  const visits = useRecentPages(access.user.id)
  const directory = useDashboardDirectory(access, favorites, visits)
  const pages = recentPages(access, visits, directory.items)
  const infra = accessibleInfrastructureDestinations(access)
  const canViewDeployments = infra.some((d) => d.to === "/infra/deployments")
  const deployments = useInfiniteQuery({
    ...deploymentsQueryOptions({}),
    enabled: canViewDeployments,
    staleTime: 15_000,
  })
  const rows = canViewDeployments
    ? deployments.data?.pages[0]?.items
    : undefined
  const { data: notifications } = useQuery(notificationsQueryOptions())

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
      if ("resource" in content) note(content.resource.id, createdAt)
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
    <InfoPage rail={<DashboardRail pages={pages} />}>
      <FavoriteGrid
        rows={sorted}
        loading={directory.loading}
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
}: {
  loading: boolean
  failed: boolean
  browse: boolean
  rows: ReturnType<typeof useDashboardDirectory>["starred"]
}) {
  const grid = React.useRef<HTMLDivElement>(null)
  const [columns, setColumns] = React.useState(2)
  // Two rows at most. Unmounted cards don't poll for live inventory.
  React.useEffect(() => {
    const element = grid.current
    if (!element) return
    const observer = new ResizeObserver(([entry]) => {
      if (entry)
        setColumns(
          Math.max(
            1,
            Math.min(4, Math.floor((entry.contentRect.width - 14) / 230))
          )
        )
    })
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
        count > 1 ? (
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
        {rows.length ? (
          <div
            className="grid gap-2.5 p-3"
            style={{
              gridTemplateColumns: "repeat(" + columns + ", minmax(0,1fr))",
            }}
          >
            {rows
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
                      instance={item.instance}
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
                    <InstanceFavoriteToggle {...favorite} name={item.name} />
                  </span>
                </div>
              ))}
          </div>
        ) : (
          <Empty>
            {failed
              ? "Couldn’t load favorites."
              : loading
                ? "Loading favorites…"
                : "Star an instance to keep it here."}
          </Empty>
        )}
      </div>
    </InfoSection>
  )
}

function DeploymentRow({ deployment }: { deployment: Deployment }) {
  const id = deploymentInstanceId(deployment)
  const root = deployment.kind === "database" ? "db" : deployment.kind
  const path = "/" + root + "/" + id
  const summary =
    deployment.kind === "app"
      ? deployment.commitMessage?.split("\n", 1)[0] || deployment.branch
      : deployment.kind === "server"
        ? deployment.brickName
        : null
  return (
    <Link
      to={deployment.canReadLogs ? path + "/logs" : path}
      search={deployment.canReadLogs ? { deployment: deployment.id } : {}}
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

function DashboardRail({ pages }: { pages: ReturnType<typeof recentPages> }) {
  return (
    <>
      <InfoRailCard title="Alerts" icon={<Bell />}>
        <dt className="sr-only">Alerts</dt>
        <dd className="py-4 text-[0.8125rem] text-muted-foreground">
          No alerts to show.
        </dd>
      </InfoRailCard>
      <InfoRailCard title="Recents" icon={<History />}>
        <dt className="sr-only">Recently visited pages</dt>
        <dd className="-mx-3 divide-y divide-border/60">
          {pages.length ? (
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
                      instance={entry.item.instance}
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
