import * as React from "react"
import { useSuspenseQuery } from "@tanstack/react-query"
import { Link } from "@tanstack/react-router"
import { CalendarDays, ChevronLeft, ChevronRight, ListTodo } from "lucide-react"

import { Button } from "@workspace/ui/components/button"
import { Calendar } from "@workspace/ui/components/calendar"
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@workspace/ui/components/popover"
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
  scheduleRunMatchesScope,
  useScopedSchedules,
  type Schedule,
} from "@/components/schedule-presentation"
import {
  automationScope,
  type ScheduleScope,
} from "@/components/schedule-scope"
import { schedulesQueryOptions } from "@/lib/query-options"
import {
  calendarEvents,
  calendarPeriod,
  calendarStart,
  playheadPosition,
  type CalendarEvent,
  type CalendarPeriod,
  type CalendarStatus,
  type CalendarView,
} from "@/lib/schedule-calendar"
import { timeZoneShortName, useBrowserTimeZone } from "@/lib/schedule-timing"
import { kilnAutomation, systemHistoryLimit } from "@/lib/system-schedules"

const limitedHistory =
  "bg-muted bg-[repeating-linear-gradient(135deg,transparent_0_3px,currentColor_3px_4px)] text-muted-foreground/40"
const columns =
  "grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-2 px-3 @3xl:grid-cols-[minmax(14rem,26%)_minmax(0,1fr)_5rem] @3xl:px-4"
const strip =
  "relative col-span-full row-start-2 flex gap-0.5 @3xl:col-span-1 @3xl:col-start-2 @3xl:row-start-1"
const views = ["day", "week", "month"] as const
const statuses = {
  running: { label: "Running", color: "bg-blue-500" },
  failed: { label: "Failed", color: "bg-red-500" },
  upcoming: { label: "Upcoming", color: "bg-orange-500" },
  succeeded: { label: "Success", color: "bg-emerald-500" },
  partial: { label: "Partial failure", color: "bg-red-500" },
  interrupted: { label: "Interrupted", color: "bg-red-500" },
  missed: { label: "Missed", color: "bg-red-500" },
  noop: { label: "No action", color: "bg-muted-foreground" },
} satisfies Record<CalendarStatus, { label: string; color: string }>

function calendarFormat(timeZone: string) {
  const format = (options: Intl.DateTimeFormatOptions) =>
    new Intl.DateTimeFormat("en-US", { timeZone, ...options })
  return {
    clock: format({ hour: "2-digit", minute: "2-digit", hourCycle: "h23" }),
    date: format({ month: "short", day: "numeric" }),
    weekday: format({ weekday: "short" }),
    day: format({ day: "numeric" }),
    month: format({ month: "long", year: "numeric" }),
    full: format({ month: "short", day: "numeric", year: "numeric" }),
  }
}

type CalendarFormat = ReturnType<typeof calendarFormat>

function oldestRun(schedule: Schedule) {
  return schedule.runs.reduce(
    (oldest, run) => Math.min(oldest, run.scheduledAt),
    Infinity
  )
}

export function ScheduleCalendarPage() {
  const { data, dataUpdatedAt } = useSuspenseQuery(schedulesQueryOptions())
  const timeZone = useBrowserTimeZone()
  // The schedules query refreshes every 15 seconds. Only advance the
  // playhead once a minute, without another timer or repainting every row.
  const minute = Math.floor(dataUpdatedAt / 60_000) * 60_000
  return <ScheduleCalendar schedules={data} now={minute} timeZone={timeZone} />
}

const ScheduleCalendar = React.memo(function ScheduleCalendar({
  schedules,
  now,
  timeZone,
}: {
  schedules: Schedule[]
  now: number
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
  const [view, setView] = React.useState<CalendarView>("day")
  const [selected, setSelected] = React.useState<number | null>(null)
  const start = calendarStart(selected ?? now, timeZone, view)
  const period = React.useMemo(
    () => calendarPeriod(start, timeZone, view),
    [start, timeZone, view]
  )
  const format = React.useMemo(() => calendarFormat(timeZone), [timeZone])
  const position = playheadPosition(period, now)
  // User schedules share a bounded history, filtered by permissions before
  // it reaches the browser. Only claim coverage back to the oldest visible
  // run, even when the selected instance has no runs in that window.
  const oldest = React.useMemo(
    () =>
      schedules.reduce(
        (start, schedule) =>
          kilnAutomation(schedule)
            ? start
            : Math.min(start, oldestRun(schedule)),
        Infinity
      ),
    [schedules]
  )
  const rows = React.useMemo(
    () =>
      scopedSchedules
        .map((schedule) => {
          const historyStart = kilnAutomation(schedule)
            ? schedule.runs.length >= systemHistoryLimit
              ? oldestRun(schedule)
              : 0
            : Math.min(oldest, now)
          const created = Date.parse(schedule.createdAt)
          return {
            schedule,
            at:
              scheduleNextRun(schedule, selectedScope, now)?.getTime() ?? null,
            limitedUntil:
              historyStart > created && period.end > created ? historyStart : 0,
          }
        })
        .filter(
          ({ schedule }) =>
            schedule.enabled ||
            schedule.runs.some(
              (run) =>
                run.scheduledAt >= period.start &&
                run.scheduledAt < period.end &&
                scheduleRunMatchesScope(run, selectedScope)
            )
        )
        .sort(
          (a, b) =>
            (a.at ?? Infinity) - (b.at ?? Infinity) ||
            a.schedule.name.localeCompare(b.schedule.name)
        ),
    [scopedSchedules, selectedScope, period, oldest, now]
  )

  return (
    <div className="@container mx-auto flex h-full w-full max-w-[90rem] flex-col px-3 pb-2 sm:px-5 sm:pb-5">
      <div className="mb-2 flex shrink-0 flex-wrap items-center justify-between gap-2 sm:mb-3">
        <div className="flex min-w-0 items-center gap-1">
          <Button variant="outline" onClick={() => setSelected(null)}>
            Today
          </Button>
          <Button
            variant="outline"
            size="icon"
            aria-label={`Previous ${view}`}
            onClick={() => setSelected(period.previous)}
          >
            <ChevronLeft />
          </Button>
          <PeriodPicker
            period={period}
            format={format}
            onSelect={setSelected}
          />
          <Button
            variant="outline"
            size="icon"
            aria-label={`Next ${view}`}
            onClick={() => setSelected(period.end)}
          >
            <ChevronRight />
          </Button>
        </div>
        <div className="flex items-center gap-2 @max-xl:w-full @max-xl:justify-between">
          <div
            role="group"
            aria-label="Calendar view"
            className="flex divide-x border"
          >
            {views.map((option) => (
              <Button
                key={option}
                variant="ghost"
                aria-pressed={view === option}
                className="h-7 px-3 text-muted-foreground capitalize aria-pressed:bg-accent aria-pressed:text-primary-ink"
                onClick={() => setView(option)}
              >
                {option}
              </Button>
            ))}
          </div>
          {hasKilnAutomations && (
            <HideKilnAutomationsButton
              hidden={kilnHidden}
              onHiddenChange={setKilnHidden}
            />
          )}
        </div>
      </div>
      <section
        aria-label="Schedule timeline"
        className="flex min-h-40 flex-1 scroll-pt-16 flex-col overflow-y-auto border bg-card/40 @3xl:scroll-pt-10"
        style={
          {
            "--playhead": position === null ? undefined : `${100 * position}%`,
          } as React.CSSProperties
        }
      >
        <div
          className={cn(
            columns,
            "type-technical-label sticky top-0 z-10 shrink-0 border-b bg-card py-2.5 text-muted-foreground"
          )}
        >
          <span>Schedule</span>
          <TimeAxis
            period={period}
            format={format}
            current={position !== null && rows.length > 0}
          />
          <span className="text-right">Next run</span>
        </div>
        <div className="relative flex shrink-0 grow flex-col divide-y divide-border/60">
          {rows.map(({ schedule, at, limitedUntil }) => (
            <CalendarRow
              key={schedule.id}
              schedule={schedule}
              at={at}
              limitedUntil={limitedUntil}
              current={position !== null}
              scope={selectedScope}
              period={period}
              format={format}
            />
          ))}
          {position !== null && rows.length > 0 && (
            <div
              className={cn(
                columns,
                "pointer-events-none absolute inset-0 hidden items-stretch border-0 @3xl:grid"
              )}
              aria-hidden
            >
              <div className="relative col-start-2">
                <Playhead />
              </div>
            </div>
          )}
          {!rows.length && (
            <div className="flex grow flex-col items-center justify-center gap-3 px-4 py-4 text-center text-sm text-muted-foreground">
              {kilnHidesScoped
                ? "Kiln automations are hidden. Show them with the Kiln button."
                : "No runs available for this selection."}
              <Button variant="outline" asChild>
                <Link to="/automations/schedules" search={automationScope}>
                  View schedules
                </Link>
              </Button>
            </div>
          )}
        </div>
      </section>
      <div className="type-meta mt-2 flex shrink-0 flex-wrap items-center gap-x-2 gap-y-2 text-muted-foreground sm:mt-3 sm:gap-x-4">
        {(["running", "failed", "upcoming", "succeeded"] as const).map(
          (status) => (
            <span key={status} className="flex items-center gap-1.5">
              <span className={cn("size-2.5", statuses[status].color)} />
              {statuses[status].label}
            </span>
          )
        )}
        {rows.some(({ limitedUntil }) => limitedUntil > period.start) && (
          <span className="flex items-center gap-1.5">
            <span className={cn("size-2.5", limitedHistory)} />
            History may be incomplete
          </span>
        )}
        <span className="ml-auto font-mono @max-[22rem]:hidden">
          {format.clock.format(now)} {timeZoneShortName(timeZone, now)}
        </span>
      </div>
    </div>
  )
})

function PeriodPicker({
  period,
  format,
  onSelect,
}: {
  period: CalendarPeriod
  format: CalendarFormat
  onSelect: (date: number) => void
}) {
  const [open, setOpen] = React.useState(false)
  const { start, end, view } = period
  const from = new Date(start)
  const to = new Date(end - 1)
  const label =
    view === "month"
      ? format.month.format(from)
      : format.full.formatRange(from, to)
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          variant="outline"
          className="min-w-0 shrink font-normal @max-sm:px-1.5"
        >
          <CalendarDays className="text-muted-foreground @max-sm:hidden" />
          <span className="truncate" aria-live="polite">
            {label}
          </span>
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-fit p-0" sideOffset={6}>
        <Calendar
          mode="range"
          selected={{ from, to }}
          defaultMonth={from}
          autoFocus
          onDayClick={(day) => {
            onSelect(day.getTime())
            setOpen(false)
          }}
        />
      </PopoverContent>
    </Popover>
  )
}

function TimeAxis({
  period,
  format,
  current,
}: {
  current: boolean
  period: CalendarPeriod
  format: CalendarFormat
}) {
  return (
    <div
      className={cn(
        strip,
        "font-mono text-[0.6875rem] tracking-normal normal-case"
      )}
    >
      {current && (
        <span
          aria-hidden
          className={cn(playheadTip, "top-full mt-2.5 hidden @3xl:block")}
        />
      )}
      {period.slots.map(({ start }, i) => {
        const { view } = period
        const step = view === "day" ? 3 : 5
        return (
          <span key={start} className="relative h-4 flex-1">
            {view === "week" ? (
              <span className="absolute inset-x-0 text-center">
                {format.weekday.format(start)}
                <span className="hidden @lg:inline">
                  {" "}
                  {format.day.format(start)}
                </span>
              </span>
            ) : i % step === 0 &&
              (view === "month" || i + 1 < period.slots.length) ? (
              <span
                className={cn(
                  "absolute",
                  view === "day" && i % 6 !== 0 && "hidden @lg:inline",
                  view === "month" && "left-1/2 -translate-x-1/2"
                )}
              >
                {view === "day"
                  ? format.clock.format(start)
                  : format.day.format(start)}
              </span>
            ) : null}
          </span>
        )
      })}
    </div>
  )
}

const playheadTip =
  "pointer-events-none absolute left-(--playhead) -translate-x-1/2 border-x-4 border-t-[5px] border-x-transparent border-t-white"

function Playhead({ mobile = false }: { mobile?: boolean }) {
  return (
    <span
      aria-hidden
      className={cn(
        mobile && "@3xl:hidden",
        "pointer-events-none absolute inset-y-0 left-(--playhead) z-[1] w-px -translate-x-1/2 bg-white shadow-[0_0_2px_#000]"
      )}
    >
      {mobile && <span className={cn(playheadTip, "top-0 left-1/2")} />}
    </span>
  )
}

const CalendarRow = React.memo(function CalendarRow({
  schedule,
  at,
  limitedUntil,
  current,
  scope,
  period,
  format,
}: {
  schedule: Schedule
  at: number | null
  limitedUntil: number
  current: boolean
  scope: ScheduleScope | null
  period: CalendarPeriod
  format: CalendarFormat
}) {
  const action = schedule.actions[0]
  const created = Date.parse(schedule.createdAt)
  const tiles = React.useMemo(
    () =>
      calendarEvents(
        period,
        schedule.runs.filter((run) => scheduleRunMatchesScope(run, scope)),
        schedule.cron,
        at
      ),
    [period, schedule.runs, scope, schedule.cron, at]
  )
  const first = tiles.findIndex((tile) => tile.length > 0)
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
        aria-label={`Runs for ${schedule.name}`}
      >
        {tiles.map((events, i) =>
          events.length ? (
            <RunTile
              key={period.slots[i]!.start}
              events={events}
              first={i === first}
              format={format}
              timeZone={period.timeZone}
            />
          ) : (
            <span
              key={period.slots[i]!.start}
              className={cn(
                "h-6 flex-1 bg-muted",
                period.slots[i]!.start < limitedUntil &&
                  period.slots[i]!.end > created &&
                  limitedHistory
              )}
            />
          )
        )}
        {current && <Playhead mobile />}
      </div>
      {at === null ? (
        <span className="text-right text-xs text-muted-foreground">
          {schedule.enabled ? "—" : "Paused"}
        </span>
      ) : (
        <time
          dateTime={new Date(at).toISOString()}
          className="text-right font-mono text-xs"
        >
          {format.clock.format(at)}
          <span className="block text-[0.6875rem] text-muted-foreground">
            {format.date.format(at)}
          </span>
        </time>
      )}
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
  events,
  format,
  timeZone,
}: {
  first: boolean
  events: CalendarEvent[]
  format: CalendarFormat
  timeZone: string
}) {
  const [open, setOpen] = React.useState(false)
  const labels = events.map(({ status, at, count }) => {
    const label =
      status === "upcoming" ? "First upcoming" : statuses[status].label
    return `${label}${count > 1 ? ` × ${count}, latest` : ""} · ${format.clock.format(at)} ${timeZoneShortName(timeZone, at)}`
  })
  const date = format.date.format(events[0]!.at)
  return (
    <Tooltip open={open} onOpenChange={setOpen}>
      <TooltipTrigger
        aria-label={[date, ...labels].join(", ")}
        tabIndex={first ? 0 : -1}
        onKeyDown={focusAdjacentRun}
        className="flex h-6 flex-1 flex-col gap-px hover:brightness-125 focus-visible:outline-2 focus-visible:outline-ring"
        onClick={() => setOpen(true)}
      >
        {events.map(({ status }) => (
          <span
            key={status}
            className={cn("w-full flex-1", statuses[status].color)}
          />
        ))}
      </TooltipTrigger>
      <TooltipContent sideOffset={5} className="flex-col items-start">
        <span className="text-muted-foreground">{date}</span>
        {events.map(({ status }, i) => (
          <span key={status} className="flex items-center gap-1.5">
            <span className={cn("size-2", statuses[status].color)} />
            {labels[i]}
          </span>
        ))}
      </TooltipContent>
    </Tooltip>
  )
}
