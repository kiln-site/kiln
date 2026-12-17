import type { ScheduleAction } from "@workspace/contracts/schedules"

// Only the clock is editable. The UUID, action and installation-wide scope
// belong to Kiln and do not depend on an admin account or any one Relay.
export const systemSchedules = [
  {
    key: "releases",
    id: "3126c8fb-ad64-4841-9dba-abc89257a221",
    name: "Kiln release checks",
    description:
      "Check for Kiln releases and notify administrators when a new stable version is available. This never installs an update.",
    intervals: [15, 30, 60, 180, 360, 720, 1440],
    defaultInterval: 15,
    defaultOffset: 0,
    action: {
      id: "58d74040-0432-476a-a823-cbd21bf083a1",
      type: "check_updates",
    },
  },
] as const satisfies readonly {
  key: string
  id: string
  name: string
  description: string
  intervals: readonly number[]
  defaultInterval: number
  defaultOffset: number
  action: ScheduleAction
}[]

export type SystemSchedule = (typeof systemSchedules)[number]
export function systemSchedule(id: string) {
  return systemSchedules.find((job) => job.id === id)
}

export function intervalLabel(minutes: number) {
  if (minutes === 1440) return "Daily"
  if (minutes === 60) return "Hourly"
  return minutes < 60
    ? `Every ${minutes} minutes`
    : `Every ${minutes / 60} hours`
}

// Every allowed interval divides a day. Offsets select one phase of that
// interval, so there is no cron expression that can bypass a job's bounds.
export function systemCron(
  job: SystemSchedule,
  interval: number,
  offset: number
) {
  if (
    !job.intervals.some((n) => n === interval) ||
    !Number.isInteger(offset) ||
    offset < 0 ||
    offset >= interval
  )
    throw new Error(
      "Choose an allowed frequency and start time for this system schedule."
    )
  if (interval < 60) return `${offset}-59/${interval} * * * *`
  const hour = Math.floor(offset / 60)
  const hours =
    interval === 1440
      ? hour
      : interval === 60
        ? "*"
        : `${hour}-23/${interval / 60}`
  return `${offset % 60} ${hours} * * *`
}

export function systemTiming(
  job: SystemSchedule,
  cron: string
): { interval: number; offset: number } {
  const [minute, hour] = cron.split(" ")
  const offset =
    Number.parseInt(minute ?? "", 10) +
    60 * (hour === "*" ? 0 : Number.parseInt(hour ?? "", 10))
  const interval = job.intervals.find(
    (n) => offset < n && systemCron(job, n, offset) === cron
  )
  if (!interval) throw new Error("Unknown system schedule frequency")
  return { interval, offset }
}
