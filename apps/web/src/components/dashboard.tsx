import * as React from "react"
import { Link, useNavigate } from "@tanstack/react-router"
import {
  useQuery,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query"
import {
  ArrowRight,
  ChevronRight,
  CircleAlert,
  Plus,
  Variable,
} from "lucide-react"
import { Button } from "@workspace/ui/components/button"
import {
  InstanceStatus,
  type InstanceIdentity,
} from "@/components/instance-card"
import { InstanceTableLink } from "@/components/instance-table-link"
import {
  InstanceFavoriteToggle,
  useInstanceFavoriteKeys,
} from "@/components/instance-favorite"
import { RelativeTime } from "@/components/relative-time"
import type { ChangeVariable } from "@/components/variables-page"
import { library, saved, type Library } from "@/components/value-source"
import {
  markCachedNotificationRead,
  notificationsQueryOptions,
} from "@/lib/collections/notifications"
import { instanceFavoriteKey } from "@/lib/instance-favorites"
import {
  accessibleInfrastructureDestinations,
  settingsDestinations,
} from "@/lib/navigation-destinations"
import { notificationDestination } from "@/lib/notification-links"
import { notificationTitle, notificationDetail } from "@/lib/notification-text"
import type { KilnNotification } from "@/lib/notifications"
import { useRecentInstances } from "@/lib/recent-instances"
import {
  accessCapabilitiesQueryOptions,
  appDirectoryQueryOptions,
  managedDatabaseDirectoryQueryOptions,
  relaysQueryOptions,
  serverDirectoryQueryOptions,
} from "@/lib/query-options"

const VariableDialog = React.lazy(async () => ({
  default: (await import("@/components/variables-page")).ChangeVariable,
}))
const AddFirstInstance = React.lazy(
  () => import("@/components/dashboard-add-instance")
)

export function Dashboard() {
  const { data: access } = useSuspenseQuery(accessCapabilitiesQueryOptions())
  const destinations = accessibleInfrastructureDestinations(access)
  const instances = destinations.some((item) => item.to === "/infra/instances")
  const relays = destinations.some((item) => item.to === "/infra/relays")
  return (
    <div className="@container mx-auto w-full max-w-6xl px-4 py-6 sm:px-8 sm:py-10">
      <Attention admin={access.isPlatformAdmin} />
      <div className="grid gap-9 @3xl:grid-cols-[minmax(0,1fr)_17rem] @3xl:gap-12">
        <section className="min-w-0">
          <div className="mb-4 flex h-8 items-center justify-between gap-2">
            <h2 className="type-card-title">Your instances</h2>
            {instances && (
              <Link
                to="/infra/instances"
                preload="intent"
                className="type-label flex items-center gap-1 text-muted-foreground hover:text-foreground"
              >
                All instances <ArrowRight className="size-3.5" />
              </Link>
            )}
          </div>
          <DashboardInstances
            userId={access.user.id}
            instances={instances}
            relays={relays}
          />
        </section>
        <aside className="min-w-0 space-y-8">
          <DashboardVariables />
          <section>
            <h2 className="type-card-title mb-2">Personal settings</h2>
            {settingsDestinations
              .filter((item) => item.to !== "/settings/billing")
              .map((item) => (
                <Link
                  className="flex items-center gap-3 border-b py-3 text-sm last:border-0 hover:text-primary-ink"
                  key={item.to}
                  to={item.to}
                  preload="intent"
                >
                  <item.icon className="size-4 text-muted-foreground" />
                  {item.label}
                  <ChevronRight className="ml-auto size-3.5 text-muted-foreground" />
                </Link>
              ))}
          </section>
        </aside>
      </div>
    </div>
  )
}

type Row = {
  instance: InstanceIdentity & { kind: "app" | "database" | "server" | "relay" }
  name: string
}
const kinds = {
  app: "App",
  server: "Game server",
  database: "Database",
  relay: "Relay",
}

function DashboardInstances({
  userId,
  instances,
  relays,
}: {
  userId: string
  instances: boolean
  relays: boolean
}) {
  const recent = useRecentInstances(userId)
  const favorites = useInstanceFavoriteKeys()
  const { data: apps } = useSuspenseQuery(appDirectoryQueryOptions())
  const { data: databases } = useSuspenseQuery(
    managedDatabaseDirectoryQueryOptions()
  )
  const { data: nodes } = useSuspenseQuery(relaysQueryOptions())
  const {
    data: servers,
    isLoading,
    error,
  } = useQuery({ ...serverDirectoryQueryOptions(), enabled: instances })
  const { rows, hasWorkloads } = React.useMemo(() => {
    const directory: Row[] = []
    if (instances) {
      for (const app of apps)
        directory.push({
          instance: { kind: "app", id: app.id, relayId: app.relayId },
          name: app.name,
        })
      for (const database of databases)
        directory.push({
          instance: {
            kind: "database",
            id: database.id,
            relayId: database.relayId,
          },
          name: database.name,
        })
      for (const server of servers ?? [])
        directory.push({
          instance: {
            kind: "server",
            id: server.id,
            relayId: server.relayId,
            implementation: server.implementation,
            brickId: server.brickId,
          },
          name: server.name,
        })
    }
    const hasWorkloads = directory.length > 0
    if (relays)
      for (const relay of nodes)
        directory.push({
          instance: { kind: "relay", id: relay.id, relayId: relay.id },
          name: relay.name,
        })
    const byId = new Map(directory.map((row) => [row.instance.id, row]))
    const starred = directory.filter((row) =>
      favorites.has(instanceFavoriteKey(row.instance))
    )
    const opened = recent.flatMap((id) => byId.get(id) ?? [])
    // Keep the short list stable as statuses refresh. Favorites come first,
    // followed by recent visits and a few more choices for new users.
    const choices = new Set([...starred, ...opened])
    for (const row of directory) {
      if (choices.size >= 8) break
      choices.add(row)
    }
    return { rows: Array.from(choices).slice(0, 8), hasWorkloads }
  }, [apps, databases, nodes, servers, instances, relays, recent, favorites])
  return (
    <>
      {rows.length > 0 ? (
        <div className="divide-y overflow-hidden rounded-xl border bg-card">
          {rows.map(({ instance, name }) => (
            <div
              key={instance.id}
              className="flex min-w-0 items-center gap-2 py-1 pr-3 hover:bg-accent/40"
            >
              <InstanceTableLink
                instance={instance}
                name={name}
                meta={kinds[instance.kind]}
              />
              <div className="hidden sm:block">
                <InstanceStatus instance={instance} />
              </div>
              <div className="hidden md:block">
                <InstanceFavoriteToggle {...instance} name={name} />
              </div>
            </div>
          ))}
        </div>
      ) : (
        <div className="rounded-xl border bg-card px-5 py-8 text-sm text-muted-foreground">
          {isLoading
            ? "Loading instances…"
            : !instances && !relays
              ? "Instances will appear here when someone gives you access."
              : "No instances yet."}
        </div>
      )}
      {error && (
        <p className="type-meta mt-3 text-destructive">
          Couldn’t load game servers.
        </p>
      )}
      {!isLoading && !hasWorkloads && (
        <div className="mt-4">
          {relays && !nodes.length ? (
            <Button asChild variant="outline">
              <Link to="/infra/relays">
                Set up a Relay <ArrowRight />
              </Link>
            </Button>
          ) : instances ? (
            <React.Suspense fallback={null}>
              <AddFirstInstance />
            </React.Suspense>
          ) : null}
        </div>
      )}
    </>
  )
}

function variableSummary(data: Library) {
  return data.sources.filter(saved).slice(0, 4)
}
function DashboardVariables() {
  const [edit, setEdit] =
    React.useState<React.ComponentProps<typeof ChangeVariable>["edit"]>()
  const { data, isPending, error } = useQuery(library)
  const variables = React.useMemo(
    () => (data ? variableSummary(data) : []),
    [data]
  )
  return (
    <section>
      <div className="mb-4 flex h-8 items-center justify-between">
        <h2 className="type-card-title">
          <Link
            to="/variables"
            className="flex items-center gap-2 hover:text-primary-ink"
            preload="intent"
          >
            Variables <ChevronRight className="size-4" />
          </Link>
        </h2>
        <Button
          size="sm"
          variant="outline"
          onClick={() => setEdit({ action: "create" })}
          disabled={!data}
        >
          <Plus />
          Add
        </Button>
      </div>
      {variables.length ? (
        <div className="divide-y">
          {variables.map((v) => (
            <button
              key={v.id}
              onClick={() => setEdit({ action: "replace", source: v })}
              className="group flex w-full min-w-0 items-center gap-3 py-2.5 text-left"
            >
              <Variable className="size-4 shrink-0 text-muted-foreground" />
              <div className="min-w-0">
                <div className="truncate font-mono text-xs group-hover:text-primary-ink">
                  {v.label}
                </div>
                <div className="type-meta truncate text-muted-foreground">
                  {v.context}
                </div>
              </div>
            </button>
          ))}
        </div>
      ) : (
        <p className="text-sm leading-relaxed text-muted-foreground">
          {error
            ? "Couldn’t load variables."
            : isPending
              ? "Loading variables…"
              : "Save a setting or secret to use in your apps."}
        </p>
      )}
      {edit && data && (
        <React.Suspense fallback={null}>
          <VariableDialog
            edit={edit}
            scopes={data.scopes}
            close={() => setEdit(undefined)}
          />
        </React.Suspense>
      )}
    </section>
  )
}

function unreadIssues(inbox: KilnNotification[]) {
  return inbox
    .filter(
      ({ content, readAt }) =>
        readAt === null &&
        (content.kind === "resource.disk-limit" ||
          content.kind === "security.report" ||
          content.kind === "kiln.backup-overdue" ||
          (content.kind === "app.deployed" && content.status === "failed") ||
          (content.kind === "resource.migration" &&
            content.outcome === "failed"))
    )
    .slice(0, 3)
}

function Attention({ admin }: { admin: boolean }) {
  const navigate = useNavigate()
  const client = useQueryClient()
  const { data } = useQuery({
    ...notificationsQueryOptions(),
    select: unreadIssues,
  })
  if (!data?.length) return null
  return (
    <section className="mb-7 space-y-2" aria-label="Unread issues">
      {data.map((item) => (
        <button
          key={item.id}
          onClick={() => {
            markCachedNotificationRead(client, item.id)
            void navigate({ href: notificationDestination(item, admin) })
          }}
          className="flex w-full items-center gap-3 rounded-lg border border-amber-500/30 bg-amber-500/10 px-4 py-3 text-left hover:bg-amber-500/15"
        >
          <CircleAlert className="size-4 shrink-0 text-amber-600 dark:text-amber-400" />
          <div className="min-w-0 flex-1">
            <div className="text-sm font-medium">
              {notificationTitle(item.content)}
            </div>
            <div className="type-meta truncate text-muted-foreground">
              {notificationDetail(item.content)}
            </div>
          </div>
          <RelativeTime
            className="type-meta text-muted-foreground"
            timestamp={item.createdAt}
          />
          <ChevronRight className="size-4" />
        </button>
      ))}
    </section>
  )
}
