import { expect, it } from "vite-plus/test"

import { scheduleNextRun, type Schedule } from "./schedule-presentation"
import { calendarEvents, calendarPeriod } from "@/lib/schedule-calendar"

it("does not project stale Relay clocks into past hours or hide a current Relay", () => {
  const yesterday = Date.UTC(2026, 11, 18)
  const now = Date.UTC(2026, 11, 19, 7, 25)
  const next = Date.UTC(2026, 11, 19, 8)
  const deployment = {
    acknowledgedRevision: 1,
    desiredRevision: 1,
    lastError: null,
    status: "applied" as const,
    nextRunAt: new Date(yesterday).toISOString(),
    relayId: "offline",
  }
  const schedule: Schedule = {
    id: "hourly",
    name: "Hourly",
    cron: "0 * * * *",
    enabled: true,
    revision: 1,
    actions: [],
    targets: [],
    runs: [],
    tagIds: [],
    directKeys: [],
    createdBy: "owner",
    createdAt: new Date(yesterday).toISOString(),
    updatedAt: new Date(yesterday).toISOString(),
    hearthNextRunAt: null,
    deployments: [deployment],
  }
  const at = scheduleNextRun(schedule, null, now)
  expect(at).toBeNull()
  expect(
    calendarEvents(
      calendarPeriod(yesterday, "UTC", "day"),
      [],
      schedule.cron,
      at?.getTime() ?? null
    ).flat()
  ).toEqual([])
  schedule.deployments.push({
    ...deployment,
    relayId: "online",
    nextRunAt: new Date(next).toISOString(),
  })
  expect(scheduleNextRun(schedule, null, now)?.getTime()).toBe(next)
})
