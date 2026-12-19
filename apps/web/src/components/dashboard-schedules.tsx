import * as React from "react"
import { Link } from "@tanstack/react-router"
import { useQuery } from "@tanstack/react-query"
import { CalendarClock, History, ChevronRight, ListTodo } from "lucide-react"
import { Result } from "effect"
import { nextScheduleOccurrence } from "@workspace/contracts/schedules"
import {
  Tooltip,
  TooltipTrigger,
  TooltipContent,
} from "@workspace/ui/components/tooltip"
import { cn } from "@workspace/ui/lib/utils"
import { InfoSection, InfoSectionLink } from "@/components/info-page"
import { RelativeTime } from "@/components/relative-time"
import {
  ActionIcon,
  RunStatusDot,
  durationLabel,
  scheduleNextRun,
  type Schedule,
} from "@/components/schedule-presentation"
import { useKilnAutomationsHidden } from "@/lib/kiln-automations-hidden"
import { kilnAutomation } from "@/lib/system-schedules"
import { schedulesQueryOptions } from "@/lib/query-options"

const hour = 3_600_000
const hours = Array.from({ length: 24 }, (_, i) => i)
const clock = new Intl.DateTimeFormat(undefined, {
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
})
const date = new Intl.DateTimeFormat(undefined, {
  month: "short",
  day: "numeric",
})
const row =
  "group flex min-w-0 items-center gap-3 px-4 py-3 text-[0.8125rem] transition-colors hover:bg-muted/50 focus-visible:bg-muted/50"
const columns =
  "grid grid-cols-[minmax(0,1fr)_auto] @md:grid-cols-[minmax(0,1.15fr)_minmax(0,1fr)_4.5rem]"

function summary(schedules: Schedule[]) {
  const next = schedules
    .flatMap((schedule) => {
      const time = scheduleNextRun(schedule)
      return time ? [{ schedule, at: time.getTime() }] : []
    })
    .sort((a, b) => a.at - b.at)
    .slice(0, 6)
  const runs = schedules
    .flatMap((schedule) => schedule.runs.map((run) => ({ schedule, run })))
    .sort((a, b) => b.run.startedAt - a.run.startedAt)
    .slice(0, 5)
  return { next, runs }
}

export default function DashboardSchedules() {
  const [hidden] = useKilnAutomationsHidden()
  const { data, isPending, error, dataUpdatedAt } = useQuery(
    schedulesQueryOptions()
  )
  const { next, runs } = React.useMemo(
    () => summary(data?.filter((s) => !hidden || !kilnAutomation(s)) ?? []),
    [data, hidden]
  )
  const start = Math.floor(dataUpdatedAt / hour) * hour
  return (
    <>
      <InfoSection
        title="Automations"
        content="flush"
        icon={<CalendarClock />}
        action={
          <InfoSectionLink to="/automations/schedules">
            Schedules
          </InfoSectionLink>
        }
      >
        {next.length ? (
          <div className="@container divide-y divide-border/60">
            <div
              className={cn(
                columns,
                "type-technical-label items-center gap-3 bg-muted/20 px-4 py-2 text-muted-foreground"
              )}
            >
              <span>Schedule</span>
              <div className="hidden justify-between font-mono text-[0.625rem] @md:flex">
                {[0, 6, 12, 18].map((i) => (
                  <span className="flex-1" key={i}>
                    {clock.format(start + i * hour)}
                  </span>
                ))}
              </div>
              <span className="text-right">Next run</span>
            </div>
            {next.map(({ schedule, at }) => (
              <Link
                key={schedule.id}
                className={cn(row, columns)}
                to="/automations/history"
                search={{ schedule: schedule.id }}
              >
                <span className="flex min-w-0 items-center gap-2.5">
                  <span className="grid size-7 shrink-0 place-items-center border bg-muted/40 text-muted-foreground group-hover:text-primary-ink">
                    {schedule.actions[0] ? (
                      <ActionIcon
                        type={schedule.actions[0].type}
                        className="size-3.5"
                      />
                    ) : (
                      <ListTodo className="size-3.5" />
                    )}
                  </span>
                  <span className="min-w-0 leading-snug">{schedule.name}</span>
                </span>
                <Timeline at={at} cron={schedule.cron} start={start} />
                <time
                  dateTime={new Date(at).toISOString()}
                  className="text-right font-mono text-xs tabular-nums"
                >
                  {clock.format(at)}
                  {date.format(at) !== date.format(start) && (
                    <span className="block text-[0.6875rem] text-muted-foreground">
                      {date.format(at)}
                    </span>
                  )}
                </time>
              </Link>
            ))}
          </div>
        ) : (
          <p className="p-4 text-[0.8125rem] text-muted-foreground">
            {error
              ? "Couldn’t load schedules."
              : isPending
                ? "Loading schedules…"
                : "No upcoming runs."}
          </p>
        )}
      </InfoSection>
      {runs.length > 0 && (
        <InfoSection
          title="Recent runs"
          icon={<History />}
          content="flush"
          action={
            <InfoSectionLink to="/automations/history">History</InfoSectionLink>
          }
        >
          <div className="@container divide-y divide-border/60">
            {runs.map(({ schedule, run }) => (
              <Link
                key={schedule.id + ":" + run.relayId + ":" + run.id}
                className={row}
                to="/automations/history"
                search={{
                  schedule: schedule.id,
                  run: run.id,
                  runRelay: run.relayId ?? undefined,
                }}
              >
                <span className="min-w-0 flex-1 truncate">{schedule.name}</span>
                <span className="shrink-0 sm:w-24">
                  <RunStatusDot status={run.status} />
                </span>
                <span className="hidden w-16 text-right font-mono text-xs text-muted-foreground @lg:block">
                  {run.status === "running"
                    ? "—"
                    : durationLabel(run.finishedAt - run.startedAt)}
                </span>
                <RelativeTime
                  className="w-24 shrink-0 text-right text-xs text-muted-foreground"
                  timestamp={run.startedAt}
                />
                <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" />
              </Link>
            ))}
          </div>
        </InfoSection>
      )}
    </>
  )
}

// One tile per hour. Jump to the end of each occupied hour so even
// per-minute schedules need at most 24 lookups. The first time is the
// scheduler's actual next run, subsequent hours are projections in UTC.
const Timeline = React.memo(function Timeline({
  at,
  cron,
  start,
}: {
  at: number
  cron: string
  start: number
}) {
  const slots = React.useMemo(() => {
    const times = new Map<number, number>()
    let next = at
    while (next >= start && next < start + 24 * hour) {
      const i = Math.floor((next - start) / hour)
      times.set(i, next)
      next = Result.getOrElse(
        Result.try(() =>
          nextScheduleOccurrence(cron, start + (i + 1) * hour - 1).getTime()
        ),
        () => Infinity
      )
    }
    return times
  }, [at, cron, start])
  return (
    <span className="hidden min-w-0 gap-0.5 @md:flex" aria-hidden>
      {hours.map((i) => {
        const time = slots.get(i)
        if (time === undefined)
          return <span key={i} className="h-5 flex-1 bg-muted" />
        return (
          <Tooltip key={i}>
            <TooltipTrigger asChild>
              <span
                className={cn(
                  "h-5 flex-1 hover:bg-primary",
                  time === at ? "bg-primary" : "bg-primary/50"
                )}
              />
            </TooltipTrigger>
            <TooltipContent>
              {date.format(time)} · {clock.format(time)}
              {time === at ? " · Next run" : " · First run this hour"}
            </TooltipContent>
          </Tooltip>
        )
      })}
    </span>
  )
})
