import * as React from "react"
import { createFileRoute } from "@tanstack/react-router"
import { z } from "zod"

import {
  ActivityPage,
  createActivityFiltersStore,
} from "@/components/activity-page"
import {
  activityFilterShape,
  activityRangeIsOrdered,
  type ActivityFilters,
} from "@/lib/activity-query"
import { activityInfiniteQueryOptions } from "@/lib/query-options"
import { openWithInfiniteQuery } from "@/lib/page-reads"
import { pageTitle } from "@/lib/page-title"
import { preloadCollections } from "@/lib/preload-collections"
import { requireGlobalDestinationAccess } from "@/lib/route-access"

const activitySearchSchema = z
  .object(activityFilterShape)
  .refine(activityRangeIsOrdered, "Activity start must be before its end")

export const Route = createFileRoute("/_app/activity")({
  validateSearch: activitySearchSchema,
  loaderDeps: ({ search }) => search,
  beforeLoad: async ({ context }) => {
    await requireGlobalDestinationAccess(context.queryClient, "activity")
  },
  // The scope picker lists every instance from Hearth's own directories.
  loader: async ({ cause, context: { queryClient }, deps }) => {
    await Promise.all([
      // Once open, the list reads for its own filters.
      cause === "stay"
        ? undefined
        : openWithInfiniteQuery(
            queryClient,
            activityInfiniteQueryOptions(deps)
          ),
      preloadCollections(queryClient, "servers", "apps", "databases"),
    ])
  },
  head: () => ({ meta: [{ title: pageTitle("Activity") }] }),
  component: ActivityRoute,
})

function ActivityRoute() {
  const filters = Route.useSearch()
  const [filterStore] = React.useState(() =>
    createActivityFiltersStore(filters)
  )
  React.useLayoutEffect(
    () => filterStore.setFilters(filters),
    [filterStore, filters]
  )
  const updateFilters = React.useCallback(
    (change: Partial<ActivityFilters>) => {
      const nextFilters = { ...filterStore.getSnapshot(), ...change }
      filterStore.setFilters(nextFilters)
      replaceActivityFilterSearch(nextFilters)
    },
    [filterStore]
  )
  return (
    <ActivityPage filterStore={filterStore} onFiltersChange={updateFilters} />
  )
}

function replaceActivityFilterSearch(filters: ActivityFilters): void {
  const url = new URL(window.location.href)
  setActivitySearchParam(url, "app", filters.app)
  setActivitySearchParam(
    url,
    "configuration",
    filters.configuration ? "true" : undefined
  )
  setActivitySearchParam(url, "database", filters.database)
  setActivitySearchParam(url, "from", filters.from)
  setActivitySearchParam(url, "q", filters.q)
  setActivitySearchParam(url, "relay", filters.relay)
  setActivitySearchParam(url, "scope", filters.scope)
  setActivitySearchParam(url, "server", filters.server)
  setActivitySearchParam(url, "source", filters.source)
  setActivitySearchParam(url, "to", filters.to)
  setActivitySearchParam(url, "type", filters.type)
  setActivitySearchParam(url, "user", filters.user)
  History.prototype.replaceState.call(
    window.history,
    window.history.state,
    "",
    `${url.pathname}${url.search}${url.hash}`
  )
}

function setActivitySearchParam(
  url: URL,
  key: keyof ActivityFilters,
  value: string | undefined
): void {
  if (value) url.searchParams.set(key, value)
  else url.searchParams.delete(key)
}
