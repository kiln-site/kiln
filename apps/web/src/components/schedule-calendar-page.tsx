import * as React from "react"
import { useSuspenseQuery } from "@tanstack/react-query"
import { Link } from "@tanstack/react-router"
import { ChevronLeft, ChevronRight, ListTodo } from "lucide-react"
import { Result } from "effect"

import { nextScheduleOccurrence } from "@workspace/contracts/schedules"
import { Button } from "@workspace/ui/components/button"
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@workspace/ui/components/tooltip"
import { cn } from "@workspace/ui/lib/utils"
import { IdentityName } from "@/components/identity-name"
import {
  ActionIcon,
  HideKilnAutomationsButton,
  scheduleNextRun,
  useScopedSchedules,
  type Schedule,
} from "@/components/schedule-presentation"
import { automationScope } from "@/components/schedule-scope"
import { schedulesQueryOptions } from "@/lib/query-options"
import {
  timeZoneOffsetMinutes,
  timeZoneShortName,
  useBrowserTimeZone,
} from "@/lib/schedule-timing"

const hour = 3_600_000
const day = 24 * hour
const hours = Array.from({ length: 24 }, (_, i) => i)
const columns =
  "grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-2 px-3 @3xl:grid-cols-[minmax(14rem,26%)_minmax(0,1fr)_5rem] @3xl:px-4"
const strip =
  "col-span-full row-start-2 flex gap-0.5 @3xl:col-span-1 @3xl:col-start-2 @3xl:row-start-1"

function calendarFormat(timeZone: string) {
  return {
    clock: new Intl.DateTimeFormat("en-US", {
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
      timeZone,
    }),
    date: new Intl.DateTimeFormat("en-US", {
      month: "short",
      day: "numeric",
      timeZone,
    }),
    timeZone,
  }
}

type CalendarFormat = ReturnType<typeof calendarFormat>

export function ScheduleCalendarPage() {
  const { data, dataUpdatedAt } = useSuspenseQuery(schedulesQueryOptions())
  const timeZone = useBrowserTimeZone()
  // The schedules query refreshes throughout the day. Advance the axis on
  // the local hour without adding another timer or redrawing on every poll.
  const offset = timeZoneOffsetMinutes(timeZone, dataUpdatedAt) * 60_000
  const start = Math.floor((dataUpdatedAt + offset) / hour) * hour - offset
  return <Calendar schedules={data} start={start} timeZone={timeZone} />
}

const Calendar = React.memo(function Calendar({
  schedules,
  start,
  timeZone,
}: {
  schedules: Schedule[]
  start: number
  timeZone: string
}) {
  const {
    scopedSchedules,
    selectedScope,
    kilnHidden,
    setKilnHidden,
    hasKilnAutomations,
    kilnHidesScoped,
  } = useScopedSchedules(schedules)
  const [daysAhead, setDaysAhead] = React.useState(0)
  const from = start + daysAhead * day
  const format = React.useMemo(() => calendarFormat(timeZone), [timeZone])
  const { date, clock } = format
  const startZone = timeZoneShortName(timeZone, from)
  const endZone = timeZoneShortName(timeZone, from + day)
  const rows = React.useMemo(
    () =>
      scopedSchedules
        .flatMap((schedule) => {
          const next = scheduleNextRun(schedule, selectedScope)
          return next ? [{ schedule, at: next.getTime() }] : []
        })
        .sort(
          (a, b) =>
            a.at - b.at || a.schedule.name.localeCompare(b.schedule.name)
        ),
    [scopedSchedules, selectedScope]
  )
  return (
    <div className="@container mx-auto w-full max-w-[90rem] px-3 pb-3 sm:px-5 sm:pb-5">
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <div className="flex items-center gap-1">
          <Button
            variant="outline"
            size="icon"
            aria-label="Previous 24 hours"
            disabled={!daysAhead}
            onClick={() => setDaysAhead(daysAhead - 1)}
          >
            <ChevronLeft />
          </Button>
          <Button
            variant="outline"
            disabled={!daysAhead}
            onClick={() => setDaysAhead(0)}
          >
            Now
          </Button>
          <Button
            variant="outline"
            size="icon"
            aria-label="Next 24 hours"
            onClick={() => setDaysAhead(daysAhead + 1)}
          >
            <ChevronRight />
          </Button>
        </div>
        <div
          aria-live="polite"
          className="order-last w-full text-xs font-medium @lg:order-none @lg:ml-1 @lg:w-auto"
        >
          {date.format(from)} {clock.format(from)}
          {startZone !== endZone && ` ${startZone}`} – {date.format(from + day)}{" "}
          {clock.format(from + day)}
          <span className="ml-1.5 text-muted-foreground">{endZone}</span>
        </div>
        <div className="ml-auto flex items-center gap-4">
          <div className="type-meta hidden items-center gap-3 text-muted-foreground @3xl:flex">
            <span className="flex items-center gap-1.5">
              <span className="size-2.5 bg-primary" />
              Next run
            </span>
            <span className="flex items-center gap-1.5">
              <span className="size-2.5 bg-primary/50" />
              Later runs
            </span>
          </div>
          {hasKilnAutomations && (
            <HideKilnAutomationsButton
              hidden={kilnHidden}
              onHiddenChange={setKilnHidden}
            />
          )}
        </div>
      </div>
      <div className="divide-y divide-border/60 border bg-card/40">
        <div
          className={cn(
            columns,
            "type-technical-label sticky top-0 z-10 bg-card py-2.5 text-muted-foreground"
          )}
        >
          <span>Schedule</span>
          <div
            className={cn(strip, "font-mono text-[0.6875rem] tracking-normal")}
          >
            {hours.map(
              (i) =>
                i % 3 === 0 && (
                  <span
                    key={i}
                    className={cn("flex-1", i % 6 !== 0 && "hidden @lg:block")}
                  >
                    {clock.format(from + i * hour)}
                  </span>
                )
            )}
          </div>
          <span className="text-right">Next run</span>
        </div>
        {rows.map(({ schedule, at }) => (
          <CalendarRow
            key={schedule.id}
            schedule={schedule}
            at={at}
            from={from}
            format={format}
          />
        ))}
        {!rows.length && (
          <div className="flex flex-col items-center gap-3 px-4 py-12 text-center text-sm text-muted-foreground">
            {kilnHidesScoped
              ? "Kiln automations are hidden. Show them with the Kiln button."
              : "No upcoming runs for this selection."}
            <Button variant="outline" asChild>
              <Link to="/automations/schedules" search={automationScope}>
                View schedules
              </Link>
            </Button>
          </div>
        )}
      </div>
    </div>
  )
})

const CalendarRow = React.memo(function CalendarRow({
  schedule,
  at,
  from,
  format,
}: {
  schedule: Schedule
  at: number
  from: number
  format: CalendarFormat
}) {
  const action = schedule.actions[0]
  const times = React.useMemo(
    () => scheduledHours(schedule.cron, at, from),
    [schedule.cron, at, from]
  )
  return (
    <div className={cn(columns, "py-3 hover:bg-muted/30")}>
      <Link
        className="group min-w-0 outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
        to="/automations/history"
        search={(previous) => ({
          ...automationScope(previous),
          schedule: schedule.id,
        })}
      >
        <IdentityName
          icon={
            action ? (
              <ActionIcon type={action.type} className="size-4" />
            ) : (
              <ListTodo className="size-4" />
            )
          }
          name={schedule.name}
          nameClassName="group-hover:text-primary-ink"
          meta={
            schedule.targets.length === 1
              ? schedule.targets[0]?.name
              : `${schedule.targets.length} targets`
          }
        />
        <span className="sr-only">View history</span>
      </Link>
      <div
        className={strip}
        role="group"
        aria-label={`Scheduled hours for ${schedule.name}`}
      >
        {hours.map((i) => {
          const time = times.get(i)
          return time === undefined ? (
            <span key={i} className="h-6 flex-1 bg-muted" />
          ) : (
            <RunTile
              key={time}
              first={i === times.keys().next().value}
              next={time === at}
              label={`${format.date.format(time)} · ${format.clock.format(time)} ${timeZoneShortName(format.timeZone, time)}`}
            />
          )
        })}
      </div>
      <time
        dateTime={new Date(at).toISOString()}
        className="text-right font-mono text-xs"
      >
        {format.clock.format(at)}
        <span className="block text-[0.6875rem] text-muted-foreground">
          {format.date.format(at)}
        </span>
      </time>
    </div>
  )
})

// Keep even hourly schedules to one tab stop. Arrow keys move between
// scheduled hours and skip empty tiles.
function focusAdjacentRun(event: React.KeyboardEvent<HTMLButtonElement>) {
  if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return
  event.preventDefault()
  const direction =
    event.key === "ArrowLeft" ? "previousElementSibling" : "nextElementSibling"
  let tile = event.currentTarget[direction]
  while (tile && !(tile instanceof HTMLButtonElement)) tile = tile[direction]
  tile?.focus()
}

function RunTile({
  first,
  next,
  label,
}: {
  first: boolean
  next: boolean
  label: string
}) {
  const [open, setOpen] = React.useState(false)
  const description = `${label} · ${next ? "Next run" : "First run this hour"}`
  return (
    <Tooltip open={open} onOpenChange={setOpen}>
      <TooltipTrigger
        aria-label={description}
        tabIndex={first ? 0 : -1}
        onKeyDown={focusAdjacentRun}
        className={cn(
          "h-6 flex-1 hover:bg-primary focus-visible:outline-2 focus-visible:outline-ring data-[state=instant-open]:bg-primary",
          next ? "bg-primary" : "bg-primary/50"
        )}
        onClick={() => setOpen(true)}
      />
      <TooltipContent sideOffset={5}>{description}</TooltipContent>
    </Tooltip>
  )
}

// Start with the scheduler's next run, then skip to the end of each
// occupied hour. Even per-minute schedules only need one lookup per tile.
function scheduledHours(cron: string, at: number, from: number) {
  const times = new Map<number, number>()
  const nextFrom = (start: number) =>
    Result.getOrElse(
      Result.try(() => nextScheduleOccurrence(cron, start - 1).getTime()),
      () => Infinity
    )
  let next = at < from ? nextFrom(from) : at
  while (next < from + day) {
    const index = Math.floor((next - from) / hour)
    times.set(index, next)
    next = nextFrom(from + (index + 1) * hour)
  }
  return times
}
