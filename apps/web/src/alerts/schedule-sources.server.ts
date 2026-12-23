import {
  scheduleRunSchema,
  type ScheduleRun,
} from "@workspace/contracts/schedules"
import type { RowDataPacket } from "mysql2/promise"
import { Clock, Effect } from "effect"

import type { AlertCondition } from "@/alerts/decisions"
import {
  failureIsNews,
  instanceFailureKey,
} from "@/alerts/instance-sources.server"
import { kilnBackupFailureKey } from "@/alerts/kiln-sources.server"
import type { AlertSource } from "@/alerts/worker.server"
import { Database } from "@/effect/database"
import { loadedKilnInstallationId } from "@/effect/installation"
import { promiseEffect } from "@/effect/promise"
import { scheduleReadersEffect } from "@/effect/schedule-readers"
import { databaseTable } from "@/lib/database-config"
import { systemOwner } from "@/lib/system-schedules"
import { jsonValue } from "@/server/schedule-deployment.server"
import { collectScheduleRuns } from "@/server/schedule-runs.server"

// How long the failed backup or deployment a run made has to be told of
// before the run is: whoever heard of that isn't told twice.
const stepExplainsFor = 3 * 60_000

// Runs that say how a schedule does. One that was missed, or had nothing to
// do, says neither that it works nor that it doesn't.
const settled = "'succeeded', 'failed', 'partial', 'interrupted'"

type TargetRun = ScheduleRun["targetRuns"][number]
type Attempt = TargetRun["attempts"][number]

interface NewestRunRow extends RowDataPacket {
  created_by: string
  name: string
  revision: number
  run_id: string | null
  schedule_id: string
}

interface FailedRunRow extends RowDataPacket {
  id: string
  /** How the run before it went. */
  previous: ScheduleRun["status"] | null
  run_json: unknown
}

/** Schedules whose newest run failed, wholly or in part, wherever they run. */
export const failedSchedulesSource: AlertSource = {
  every: "1 minute",
  kinds: ["schedule.failed"],
  name: "schedules",
  patience: { opensAfterMs: 0, recoversAfterMs: 0 },
  read: Effect.gen(function* () {
    yield* promiseEffect(collectScheduleRuns)
    const database = yield* Database
    const now = yield* Clock.currentTimeMillis
    const run = databaseTable("schedule_run")
    // Each Relay runs its part of a schedule by itself, and Hearth runs those
    // that are its own whole, whose runs name no Relay.
    const schedules = yield* database.queryRows<NewestRunRow>(
      "alerts.newestScheduleRuns",
      `SELECT site.schedule_id, site.name, site.created_by, site.revision,
              (SELECT newest.id FROM ${run} newest
                WHERE newest.schedule_id = site.schedule_id
                  AND newest.relay_id <=> site.relay_id
                  AND newest.status IN (${settled})
                ORDER BY newest.scheduled_at DESC, newest.id DESC
                LIMIT 1) AS run_id
         FROM (
           SELECT DISTINCT schedule.id AS schedule_id, schedule.name,
                  schedule.created_by, schedule.revision,
                  CASE WHEN schedule.hearth_next_run_at IS NULL
                    THEN target.relay_id END AS relay_id
             FROM ${databaseTable("schedule")} schedule
             JOIN ${databaseTable("schedule_target")} target
               ON target.schedule_id = schedule.id
            WHERE schedule.deleted_at IS NULL AND schedule.enabled = TRUE
         ) site`
    )
    const ids = schedules.flatMap(({ run_id }) => (run_id ? [run_id] : []))
    const failed = ids.length
      ? yield* database.queryRows<FailedRunRow>(
          "alerts.failedScheduleRuns",
          `SELECT failed.id, failed.run_json,
                  (SELECT before_it.status FROM ${run} before_it
                    WHERE before_it.schedule_id = failed.schedule_id
                      AND before_it.relay_id <=> failed.relay_id
                      AND before_it.scheduled_at < failed.scheduled_at
                      AND before_it.status IN (${settled})
                    ORDER BY before_it.scheduled_at DESC LIMIT 1) AS previous
             FROM ${run} failed
            WHERE failed.id IN (${ids.map(() => "?").join(", ")})
              AND failed.status <> 'succeeded'`,
          ids
        )
      : []
    const runs = new Map(failed.map((row) => [row.id, row]))
    const failing = new Map<
      string,
      { runs: Array<ScheduleRun>; schedule: NewestRunRow }
    >()
    for (const schedule of schedules) {
      const row = schedule.run_id && runs.get(schedule.run_id)
      if (!row) continue
      // Kiln's own checks run often and try again by themselves, so one that
      // failed once is nobody's to do something about.
      if (
        schedule.created_by === systemOwner &&
        (row.previous === null || row.previous === "succeeded")
      )
        continue
      const parsed = scheduleRunSchema.safeParse(jsonValue(row.run_json))
      if (!parsed.success) continue
      const known = failing.get(schedule.schedule_id) ?? { runs: [], schedule }
      known.runs.push(parsed.data)
      failing.set(schedule.schedule_id, known)
    }
    const readers = yield* scheduleReadersEffect([...failing.keys()])
    return {
      conditions: [...failing].map(([scheduleId, found]): AlertCondition => {
        const { runs, schedule } = found
        const toldBy = explainedBy(runs)
        const waits = toldBy.length ? stepExplainsFor : 0
        return {
          key: scheduleKey(scheduleId),
          // Saving it again, or turning it back on, doesn't make an earlier
          // failure new.
          news: runs.some(({ finishedAt, revision }) => {
            const age = now - finishedAt
            return (
              revision === schedule.revision &&
              age < failureIsNews &&
              age >= waits
            )
          }),
          subject: {
            detail: failureDetail(runs),
            kiln: readers.get(scheduleId)?.kiln ?? false,
            kind: "schedule.failed",
            name: schedule.name,
            scheduleId,
          },
          toldBy,
        }
      }),
      // One deleted or turned off isn't among them, nor one yet to run.
      outcome: (key) =>
        schedules.some(
          ({ run_id, schedule_id }) =>
            run_id !== null && scheduleKey(schedule_id) === key
        )
          ? "recovered"
          : "ended",
    }
  }),
}

const scheduleKey = (scheduleId: string) => `schedule.failed:${scheduleId}`

const failedTargets = (runs: ReadonlyArray<ScheduleRun>) =>
  runs.flatMap(({ targetRuns }) =>
    targetRuns.filter(
      ({ status }) => status === "failed" || status === "interrupted"
    )
  )

const didFail = ({ status }: Attempt) =>
  status === "failed" ||
  status === "interrupted" ||
  status === "skipped_missing" ||
  status === "unknown"

// "Lobby and 2 more: The backup destination is full".
function failureDetail(runs: ReadonlyArray<ScheduleRun>): string | null {
  const targets = failedTargets(runs)
  const [first] = targets
  const reason =
    first?.error ??
    first?.attempts.find(didFail)?.error ??
    runs.flatMap(({ sequenceAttempts }) => sequenceAttempts).find(didFail)
      ?.error ??
    (runs.some(({ status }) => status === "interrupted")
      ? "It was interrupted before it finished"
      : null)
  const others = targets.length - 1
  const where = first
    ? `${first.target.name}${others > 0 ? ` and ${others} more` : ""}`
    : null
  const why = reason?.split("\n")[0]?.trim() || null
  return (
    [where, why]
      .filter((part) => part !== null)
      .join(": ")
      .slice(0, 280) || null
  )
}

// The alerts that already say why, when all that failed was backing up and
// deploying, which have alerts of their own.
function explainedBy(runs: ReadonlyArray<ScheduleRun>): ReadonlyArray<string> {
  const keys = new Set<string>()
  for (const { attempts, target } of failedTargets(runs)) {
    const steps = attempts.filter(didFail)
    if (!steps.length) return []
    for (const { actionType } of steps) {
      const key = stepFailureKey(actionType, target)
      if (key === null) return []
      keys.add(key)
    }
  }
  return [...keys]
}

function stepFailureKey(
  action: Attempt["actionType"],
  { id, kind, relayId }: TargetRun["target"]
): string | null {
  if (action !== "backup" && action !== "deploy") return null
  switch (kind) {
    case "app":
    case "database":
    case "instance":
      return instanceFailureKey(
        action === "backup"
          ? "instance.backup-failed"
          : "instance.deploy-failed",
        relayId,
        id
      )
    case "relay": {
      const installationId = loadedKilnInstallationId()
      return installationId === null
        ? null
        : kilnBackupFailureKey(relayId, "platform", installationId)
    }
    case "volume":
      return kilnBackupFailureKey(relayId, "volume", id)
    case "all":
    case "node":
      return null
  }
}
