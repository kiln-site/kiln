// Apart from schedules.ts, which parses cron with cron-parser and Luxon, so
// browsers can read a schedule's cron without loading them.

export const scheduleCronAliases = {
  daily: "0 0 * * *",
  hourly: "0 * * * *",
  monthly: "0 0 1 * *",
  weekly: "0 0 * * 0",
} as const

export type ScheduleCronAlias = keyof typeof scheduleCronAliases

export function normalizeScheduleCron(value: string): string {
  const normalized = value.trim().toLowerCase()
  return scheduleCronAliases[normalized as ScheduleCronAlias] ?? value.trim()
}
