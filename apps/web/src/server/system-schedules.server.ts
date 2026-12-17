import { nextScheduleOccurrence } from "@workspace/contracts/schedules"
import { Clock, Effect } from "effect"

import { Database } from "@/effect/database"
import { databaseTable as t } from "@/lib/database-config"
import { notifyLatestKilnReleaseEffect } from "@/lib/kiln-update-notifications"
import { publishRealtimeChange } from "@/lib/realtime-source.server"
import { isKilnReleaseVersion } from "@/lib/release-version"
import { scheduleSettingsKey } from "@/lib/schedule-lanes"
import {
  systemCron,
  systemSchedule,
  systemSchedules,
  type SystemSchedule,
} from "@/lib/system-schedules"
import { exclusive } from "@/operations/lanes"
import { operation, platformAdministrator } from "@/operations/operation"

export const systemOwner = "kiln:system"

export function publishSystemSchedules() {
  publishRealtimeChange({
    audience: { kind: "platform-admins" },
    topics: ["schedules"],
    type: "hearth.invalidate",
  })
}

// Called on startup, before the clock starts. A restart must never reset
// timing selected by an administrator or replay a claimed occurrence.
export const seedSystemSchedules = operation<void>()({
  name: "schedule.seedSystem",
  doing: "Preparing system schedules",
  locks: () =>
    systemSchedules.map((job) => exclusive(scheduleSettingsKey(job.id))),
  run: () =>
    Effect.gen(function* () {
      const db = yield* Database
      const now = yield* Clock.currentTimeMillis
      for (const job of systemSchedules) {
        const cron = systemCron(job, job.defaultInterval, job.defaultOffset)
        yield* db.execute(
          "schedules.seedSystem",
          `INSERT INTO ${t("schedule")}
         (id, name, cron_expression, enabled, continue_on_failure, revision, created_by, created_at, updated_at, hearth_next_run_at)
         VALUES (?, ?, ?, TRUE, FALSE, 1, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE id = id`,
          [
            job.id,
            job.name,
            cron,
            systemOwner,
            now,
            now,
            nextScheduleOccurrence(cron, now).getTime(),
          ]
        )
      }
    }),
})

export const changeSystemTiming = operation<{
  id: string
  revision: number
  interval: number
  offset: number
}>()({
  name: "schedule.systemTiming",
  doing: "Updating the system schedule",
  authorize: ({ user }) => platformAdministrator(user),
  locks: ({ input }) => [exclusive(scheduleSettingsKey(input.id))],
  run: ({ input }) =>
    Effect.gen(function* () {
      const job = systemSchedule(input.id)
      if (!job)
        return yield* Effect.fail(new Error("System schedule not found"))
      const cron = yield* Effect.try({
        try: () => systemCron(job, input.interval, input.offset),
        catch: () =>
          new Error(
            "Choose an allowed frequency and start time for this system schedule."
          ),
      })
      const db = yield* Database
      const now = yield* Clock.currentTimeMillis
      const changed = yield* db.execute(
        "schedules.changeSystemTiming",
        `UPDATE ${t("schedule")} SET cron_expression=?, hearth_next_run_at=?, revision=revision+1, updated_at=?
       WHERE id=? AND created_by=? AND revision=? AND deleted_at IS NULL`,
        [
          cron,
          nextScheduleOccurrence(cron, now).getTime(),
          now,
          job.id,
          systemOwner,
          input.revision,
        ]
      )
      if (!changed.affectedRows)
        return yield* Effect.fail(
          new Error("The schedule changed. Refresh and try again.")
        )
      publishSystemSchedules()
    }),
  audit: ({ input }) => ({ kind: "schedule", id: input.id }),
})

// Only code-owned tasks can run without a person. Never interpret an
// action, target, or caller supplied by the editor as privileged work.
export const runSystemJob = Effect.fn("schedules.systemJob")(function* (
  job: SystemSchedule
) {
  switch (job.key) {
    case "releases": {
      const version = import.meta.env.VITE_KILN_VERSION
      if (!isKilnReleaseVersion(version)) return false
      yield* notifyLatestKilnReleaseEffect(version)
      return true
    }
  }
})
