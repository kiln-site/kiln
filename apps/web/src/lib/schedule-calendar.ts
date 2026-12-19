import { DateTime, Result } from "effect"
import {
  nextScheduleOccurrence,
  type ScheduleRun,
} from "@workspace/contracts/schedules"

export type CalendarView = "day" | "week" | "month"
export type CalendarStatus = ScheduleRun["status"] | "upcoming"

const hour = 3_600_000

export function calendarStart(
  at: number,
  timeZone: string,
  view: CalendarView
) {
  return DateTime.startOf(DateTime.makeZonedUnsafe(at, { timeZone }), view)
    .epochMilliseconds
}

export function calendarPeriod(
  start: number,
  timeZone: string,
  view: CalendarView
) {
  const date = DateTime.makeZonedUnsafe(start, { timeZone })
  const shift = (by: number) =>
    DateTime.add(date, { [`${view}s`]: by }).epochMilliseconds
  const end = shift(1)
  // A local day can have 23 or 25 hours. For wider views advance by
  // calendar date so each midnight stays aligned through clock changes.
  const slots = []
  for (let at = start, i = 1; at < end; i++) {
    const until =
      view === "day"
        ? Math.min(at + hour, end)
        : DateTime.add(date, { days: i }).epochMilliseconds
    slots.push({ start: at, end: until })
    at = until
  }
  return { start, end, previous: shift(-1), slots, timeZone, view }
}

export type CalendarPeriod = ReturnType<typeof calendarPeriod>

export function playheadPosition({ slots }: CalendarPeriod, now: number) {
  const i = slots.findIndex((slot) => slot.start <= now && now < slot.end)
  const slot = slots[i]
  if (!slot) return null
  return (i + (now - slot.start) / (slot.end - slot.start)) / slots.length
}

export interface CalendarEvent {
  status: CalendarStatus
  at: number
  count: number
}

// Each slot can contain several outcomes and an upcoming run. Keep the
// last time of each outcome and the first projected time in the slot.
export function calendarEvents(
  period: CalendarPeriod,
  runs: readonly Pick<ScheduleRun, "scheduledAt" | "status">[],
  cron: string,
  nextRun: number | null
) {
  const tiles = period.slots.map((): CalendarEvent[] => [])
  for (const { scheduledAt, status } of runs) {
    if (scheduledAt < period.start || scheduledAt >= period.end) continue
    const tile = tiles[period.slots.findIndex((slot) => scheduledAt < slot.end)]
    if (!tile) continue
    const event = tile.find((item) => item.status === status)
    if (event) {
      event.count++
      event.at = Math.max(event.at, scheduledAt)
    } else {
      tile.push({ status, at: scheduledAt, count: 1 })
    }
  }
  // Skip to the next slot even for per-minute schedules. Never project
  // backwards from the current cron into recorded history.
  const nextFrom = (start: number) =>
    Result.getOrElse(
      Result.try(() => nextScheduleOccurrence(cron, start - 1).getTime()),
      () => Infinity
    )
  let next = nextRun ?? Infinity
  if (next < period.start) next = nextFrom(period.start)
  return tiles.map((tile, index) => {
    const slot = period.slots[index]!
    if (next < slot.end) {
      tile.push({ status: "upcoming", at: next, count: 1 })
      if (slot.end < period.end) next = nextFrom(slot.end)
    }
    return tile.sort((a, b) => a.at - b.at)
  })
}
