import * as React from "react"
import { useInfiniteQuery, useQuery } from "@tanstack/react-query"
import { Link } from "@tanstack/react-router"
import { CircleCheck, History, Settings2, Siren } from "lucide-react"

import { Button } from "@workspace/ui/components/button"
import { Skeleton } from "@workspace/ui/components/skeleton"
import { cn } from "@workspace/ui/lib/utils"

import { AlertChannelsCard } from "@/components/alerts/alert-channels-card"
import { AlertRow } from "@/components/alerts/alert-row"
import { InfoSection, InfoSectionLink } from "@/components/info-page"
import { alertScope, openAlertLimit, type AlertScope } from "@/lib/alerts"
import { canAccessKilnAlerts } from "@/lib/navigation-destinations"
import type { AlertContent } from "@/lib/notifications"
import {
  accessCapabilitiesQueryOptions,
  openAlertsQueryOptions,
  resolvedAlertsQueryOptions,
} from "@/lib/query-options"

const scopes = [
  { label: "All", scope: undefined },
  { label: "Instances", scope: "instance" },
  { label: "Kiln", scope: "kiln" },
] as const

// Only so many of a scope are listed.
const atMost = (count: number) =>
  count >= openAlertLimit ? `${openAlertLimit}+` : count

/**
 * What's wrong now and what was, for whatever this person can see. Alerts
 * about their instances and about Kiln itself can be looked at apart.
 */
export function AlertsPage({ scope }: { scope: AlertScope | undefined }) {
  const { data: access } = useQuery(accessCapabilitiesQueryOptions())
  const open = useQuery(openAlertsQueryOptions())
  const resolved = useInfiniteQuery(resolvedAlertsQueryOptions(scope))
  const platformAdmin = access?.isPlatformAdmin ?? false
  const shown = open.data?.filter(
    (alert) => !scope || alertScope(alert) === scope
  )
  const history = resolved.data?.pages.flat()
  return (
    <div className="grid gap-4">
      <div className="flex flex-wrap items-center gap-3">
        {access && canAccessKilnAlerts(access) ? (
          <nav
            aria-label="Which alerts"
            className="flex items-center border bg-background/45 p-0.5"
          >
            {scopes.map(({ label, scope: value }) => {
              const count = open.data?.filter(
                (alert) => !value || alertScope(alert) === value
              ).length
              return (
                <Link
                  key={label}
                  to="/monitoring/alerts"
                  search={{ scope: value }}
                  aria-current={scope === value ? "page" : undefined}
                  className={cn(
                    "flex h-8 items-center gap-2 px-3 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground",
                    scope === value && "bg-accent text-foreground"
                  )}
                >
                  {label}
                  {count ? (
                    <span className="text-destructive tabular-nums">
                      {atMost(count)}
                    </span>
                  ) : null}
                </Link>
              )
            })}
          </nav>
        ) : null}
        <InfoSectionLink to="/settings/notifications" className="ml-auto">
          <Settings2 />
          Notification settings
        </InfoSectionLink>
      </div>
      <div
        className={cn(
          "grid gap-4",
          platformAdmin && "lg:grid-cols-[minmax(0,1fr)_21rem] lg:items-start"
        )}
      >
        <div className="grid min-w-0 gap-4">
          <InfoSection
            title="Open"
            icon={<Siren />}
            content="flush"
            status={
              shown?.length ? (
                <span className="text-xs text-destructive tabular-nums">
                  {atMost(shown.length)}
                </span>
              ) : null
            }
          >
            <AlertList
              alerts={shown}
              empty={
                <>
                  <CircleCheck className="size-4 text-emerald-400 light:text-emerald-700" />
                  Nothing is wrong.
                </>
              }
              failed={open.isError}
              platformAdmin={platformAdmin}
            />
          </InfoSection>
          <InfoSection title="Resolved" icon={<History />} content="flush">
            <AlertList
              alerts={history}
              empty="Nothing in the last 90 days."
              failed={resolved.isError}
              platformAdmin={platformAdmin}
            />
            {resolved.hasNextPage ? (
              <div className="flex justify-center border-t p-3">
                <Button
                  size="sm"
                  variant="outline"
                  disabled={resolved.isFetchingNextPage}
                  onClick={() => void resolved.fetchNextPage()}
                >
                  Show older
                </Button>
              </div>
            ) : null}
          </InfoSection>
        </div>
        {/* Where they're sent for everyone is up to those who run Kiln. */}
        {platformAdmin ? (
          <div className="min-w-0">
            <AlertChannelsCard />
          </div>
        ) : null}
      </div>
    </div>
  )
}

function AlertList({
  alerts,
  empty,
  failed,
  platformAdmin,
}: {
  alerts: ReadonlyArray<AlertContent> | undefined
  empty: React.ReactNode
  failed: boolean
  platformAdmin: boolean
}) {
  if (!alerts)
    return failed ? (
      <p className="flex h-15 items-center px-4 text-sm text-muted-foreground">
        Could not load alerts.
      </p>
    ) : (
      <div className="flex h-15 items-center px-4">
        <Skeleton className="h-8 w-full" />
      </div>
    )
  if (!alerts.length)
    return (
      <p className="flex h-15 items-center gap-2 px-4 text-sm text-muted-foreground">
        {empty}
      </p>
    )
  return (
    <div className="divide-y divide-border/60">
      {alerts.map((alert) => (
        <AlertRow
          key={alert.alertId}
          alert={alert}
          platformAdmin={platformAdmin}
        />
      ))}
    </div>
  )
}
