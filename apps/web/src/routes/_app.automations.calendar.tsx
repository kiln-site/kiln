import { createFileRoute } from "@tanstack/react-router"

import { ScheduleCalendarPage } from "@/components/schedule-calendar-page"
import { pageTitle } from "@/lib/page-title"
import { schedulesQueryOptions } from "@/lib/query-options"

export const Route = createFileRoute("/_app/automations/calendar")({
  loader: async ({ context }) => {
    await context.queryClient.ensureQueryData(schedulesQueryOptions())
  },
  head: () => ({ meta: [{ title: pageTitle("Schedule Calendar") }] }),
  component: ScheduleCalendarPage,
})
