import * as React from "react"
import { useQuery, useSuspenseQuery } from "@tanstack/react-query"
import { getRouteApi, Link } from "@tanstack/react-router"
import {
  TerminalSquare,
  Bell,
  BellCheck,
  ChevronRight,
  Plus,
  Variable,
  Layers,
} from "lucide-react"
import { Button } from "@workspace/ui/components/button"
import {
  InfoPage,
  InfoCopyValue,
  InfoSection,
  InfoSectionLink,
  InfoRailCard,
  InfoFact,
} from "@/components/info-page"
import {
  kilnContainerPresentation,
  kilnContainers,
  kilnCopy,
  useVisibleKilnHost,
} from "@/components/kiln/kiln-presentation"
import {
  NotificationRow,
  useNotificationClearing,
} from "@/components/notification-list"
import { StatusIndicator } from "@/components/status-indicator"
import type { ChangeVariable } from "@/components/variables-page"
import { library, saved, type Library } from "@/components/value-source"
import { notificationsQueryOptions } from "@/lib/collections/notifications"
import { canReadSchedules } from "@/lib/navigation-destinations"
import { accessCapabilitiesQueryOptions } from "@/lib/query-options"

const VariableDialog = React.lazy(async () => ({
  default: (await import("@/components/variables-page")).ChangeVariable,
}))
const DashboardSchedules = React.lazy(
  () => import("@/components/dashboard-schedules")
)

export function Dashboard() {
  const { data: access } = useSuspenseQuery(accessCapabilitiesQueryOptions())
  const schedules = canReadSchedules(access)
  return (
    <InfoPage
      rail={
        <>
          {access.isPlatformAdmin && <Services />}
          {schedules && <DashboardVariables compact />}
          <KilnCli />
        </>
      }
    >
      {!schedules && <DashboardVariables compact={false} />}
      <Inbox unreadOnly={schedules} />
      {schedules && (
        <React.Suspense fallback={<InfoSection title="Automations" />}>
          <DashboardSchedules />
        </React.Suspense>
      )}
    </InfoPage>
  )
}

function Services() {
  const host = useVisibleKilnHost(true)
  if (!host?.status) return null
  return (
    <InfoRailCard
      title="Services"
      icon={<Layers />}
      action={<InfoSectionLink to="/kiln/system">System</InfoSectionLink>}
    >
      {kilnContainers(host.status).map((service) => (
        <InfoFact key={service.target} label={kilnCopy[service.target].title}>
          <StatusIndicator status={kilnContainerPresentation(service)} />
        </InfoFact>
      ))}
    </InfoRailCard>
  )
}

const root = getRouteApi("__root__")
function KilnCli() {
  const url = root.useLoaderData().homeUrl
  return (
    <InfoRailCard icon={<TerminalSquare />} title="Kiln CLI">
      {(
        [
          ["Install", "npm install -g kiln-cli"],
          ["Sign in", `kiln login ${new URL(url).origin}`],
        ] as const
      ).map(([label, command]) => (
        <div
          key={label}
          className="space-y-1.5 border-b border-border/60 py-3 last:border-b-0"
        >
          <dt className="type-technical-label text-muted-foreground">
            {label}
          </dt>
          <dd className="flex items-start gap-2">
            <span className="font-mono text-xs text-primary-ink" aria-hidden>
              $
            </span>
            <InfoCopyValue
              className="flex-1 justify-between text-left text-[0.6875rem] [&_span]:wrap-anywhere [&_span]:whitespace-normal [&_svg]:shrink-0"
              label="command"
              value={command}
            />
          </dd>
        </div>
      ))}
    </InfoRailCard>
  )
}

function DashboardVariables({ compact }: { compact: boolean }) {
  const [edit, setEdit] =
    React.useState<React.ComponentProps<typeof ChangeVariable>["edit"]>()
  const { data, isPending, error } = useQuery(library)
  const variables = React.useMemo(
    () => data?.sources.filter(saved).slice(0, 5),
    [data]
  )
  const add = (
    <Button
      size="sm"
      variant={compact ? "outline" : "default"}
      onClick={() => setEdit({ action: "create" })}
      disabled={!data}
    >
      <Plus />
      {compact ? "Add" : "Add variable"}
    </Button>
  )
  const rows = variables?.length ? (
    variables.map((v) => (
      <div key={v.id} className="border-b border-border/60 last:border-b-0">
        <dt className="sr-only">Variable</dt>
        <dd>
          <button
            onClick={() => setEdit({ action: "replace", source: v })}
            className="group flex w-full items-center gap-3 py-3 text-left text-xs"
          >
            {!compact && (
              <span className="grid size-8 shrink-0 place-items-center border bg-muted/40 text-muted-foreground">
                <Variable className="size-4" />
              </span>
            )}
            <span className="min-w-0">
              <span className="block truncate font-mono group-hover:text-primary-ink">
                {v.label}
              </span>
              {!compact && (
                <span className="type-meta block truncate text-muted-foreground">
                  {v.context}
                </span>
              )}
            </span>
            <span className="ml-auto max-w-1/2 truncate text-muted-foreground">
              {compact ? v.context : usage(data?.links ?? [], v.id)}
            </span>
            {!compact && (
              <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" />
            )}
          </button>
        </dd>
      </div>
    ))
  ) : (
    <div>
      <dt className="sr-only">Variables</dt>
      <dd className="py-3 text-[0.8125rem] leading-relaxed text-muted-foreground">
        {error
          ? "Couldn’t load variables."
          : isPending
            ? "Loading variables…"
            : "Save a setting or secret to reuse across apps."}
      </dd>
    </div>
  )
  return (
    <>
      {compact ? (
        <InfoRailCard
          icon={<Variable />}
          title="Variables"
          action={add}
          sections={
            <Link
              to="/variables"
              preload="intent"
              className="flex items-center justify-between border-t px-3 py-2.5 text-xs font-medium text-muted-foreground hover:bg-muted/60 hover:text-foreground"
            >
              All variables
              <ChevronRight className="size-3.5" />
            </Link>
          }
        >
          {rows}
        </InfoRailCard>
      ) : (
        <InfoSection
          icon={<Variable />}
          title="Variables"
          action={
            <>
              {add}
              <InfoSectionLink to="/variables">View all</InfoSectionLink>
            </>
          }
        >
          {rows}
        </InfoSection>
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
    </>
  )
}

function usage(links: Library["links"], id: string) {
  const apps = new Set(
    links.filter((link) => link.sourceId === id).map((link) => link.appId)
  )
  return apps.size === 0
    ? "Not linked"
    : apps.size === 1
      ? "1 app"
      : `${apps.size} apps`
}

function Inbox({ unreadOnly }: { unreadOnly: boolean }) {
  const { data, isPending, error } = useQuery(notificationsQueryOptions())
  const { dismiss } = useNotificationClearing()
  const items = unreadOnly
    ? data?.filter((n) => n.readAt === null).slice(0, 3)
    : data?.slice(0, 6)
  if (unreadOnly && !items?.length && !error) return null
  return (
    <InfoSection
      title={unreadOnly ? "Unread" : "Notifications"}
      icon={<Bell />}
      content="flush"
      action={<InfoSectionLink to="/notifications">Inbox</InfoSectionLink>}
    >
      {items?.length ? (
        <div className="divide-y">
          {items.map((item) => (
            <NotificationRow
              key={item.id}
              variant="popover"
              highlighted={item.readAt === null}
              notification={item}
              onDismiss={dismiss}
            />
          ))}
        </div>
      ) : (
        <div className="grid place-items-center gap-2 p-8 text-sm text-muted-foreground">
          <BellCheck className="size-6" />
          {error
            ? "Couldn’t load notifications."
            : isPending
              ? "Loading notifications…"
              : "You’re all caught up."}
        </div>
      )}
    </InfoSection>
  )
}
