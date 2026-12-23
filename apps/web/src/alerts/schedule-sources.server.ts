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
  volumeAppsEffect,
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
import {
  collectScheduleRuns,
  settledRunStatuses as settled,
} from "@/server/schedule-runs.server"

// How long the failed backup or deployment a run made has to be told of
// before the run is: whoever heard of that isn't told twice.
const stepExplainsFor = 3 * 60_000

type FailedRun = ScheduleRun & { readonly since: number }
type AppOf = (relayId: string, volumeId: string) => string | null | undefined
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
  /**
   * When the first of the failures in a row it ends finished, of those since
   * the schedule was last saved.
   */
  failing_since: unknown
  first_id: string
  id: string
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
          `SELECT failed.id, failed.run_json, first_one.id AS first_id,
                  JSON_EXTRACT(first_one.run_json, '$.finishedAt')
                    AS failing_since
             FROM ${run} failed
             JOIN ${run} first_one ON first_one.id = (
               SELECT failure.id FROM ${run} failure
                WHERE failure.schedule_id = failed.schedule_id
                  AND failure.relay_id <=> failed.relay_id
                  AND failure.status IN (${settled})
                  AND JSON_EXTRACT(failure.run_json, '$.revision')
                    = JSON_EXTRACT(failed.run_json, '$.revision')
                  AND failure.scheduled_at > COALESCE((
                    SELECT MAX(good.scheduled_at) FROM ${run} good
                     WHERE good.schedule_id = failed.schedule_id
                       AND good.relay_id <=> failed.relay_id
                       AND good.status = 'succeeded'
                  ), 0)
                ORDER BY failure.scheduled_at, failure.id LIMIT 1)
            WHERE failed.id IN (${ids.map(() => "?").join(", ")})
              AND failed.status <> 'succeeded'`,
          ids
        )
      : []
    const runs = new Map(failed.map((row) => [row.id, row]))
    const failing = new Map<
      string,
      { runs: Array<FailedRun>; schedule: NewestRunRow }
    >()
    for (const schedule of schedules) {
      const row = schedule.run_id && runs.get(schedule.run_id)
      if (!row) continue
      // Kiln's own checks run often and try again by themselves, so one that
      // failed once is nobody's to do something about.
      if (schedule.created_by === systemOwner && row.first_id === row.id)
        continue
      const parsed = scheduleRunSchema.safeParse(jsonValue(row.run_json))
      if (!parsed.success) continue
      const known = failing.get(schedule.schedule_id) ?? {
        runs: [],
        schedule,
      }
      known.runs.push({ ...parsed.data, since: Number(row.failing_since) })
      failing.set(schedule.schedule_id, known)
    }
    for (const found of failing.values()) {
      // One failure from before it was last saved keeps an alert open, but
      // says nothing of one that failed since, as on another Relay.
      const current = found.runs.filter(
        ({ revision }) => revision === found.schedule.revision
      )
      if (current.length) found.runs = current
    }
    const readers = yield* scheduleReadersEffect([...failing.keys()])
    const { appOf } = yield* volumeAppsEffect(
      new Set(
        [...failing.values()].flatMap(({ runs }) =>
          failedTargets(runs).flatMap(({ target }) =>
            target.kind === "volume" ? [target.relayId] : []
          )
        )
      )
    )
    return {
      conditions: [...failing].map(([scheduleId, found]): AlertCondition => {
        const { runs, schedule } = found
        const toldBy = explainedBy(runs, appOf)
        const waits = toldBy.length ? stepExplainsFor : 0
        return {
          key: scheduleKey(scheduleId),
          // Saving it again, or turning it back on, doesn't make an earlier
          // failure new. The wait counts from the first failure in a row, or
          // one that runs more often than that would never be told of.
          news: runs.some(
            ({ finishedAt, revision, since }) =>
              revision === schedule.revision &&
              now - finishedAt < failureIsNews &&
              now - since >= waits
          ),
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
function explainedBy(
  runs: ReadonlyArray<ScheduleRun>,
  appOf: AppOf
): ReadonlyArray<string> {
  const keys = new Set<string>()
  for (const { attempts, target } of failedTargets(runs)) {
    const steps = attempts.filter(didFail)
    if (!steps.length) return []
    for (const { actionType } of steps) {
      const key = stepFailureKey(actionType, target, appOf)
      if (key === null) return []
      keys.add(key)
    }
  }
  return [...keys]
}

function stepFailureKey(
  action: Attempt["actionType"],
  { id, kind, relayId }: TargetRun["target"],
  appOf: AppOf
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
    case "volume": {
      const appId = appOf(relayId, id)
      return appId
        ? instanceFailureKey("instance.backup-failed", relayId, appId)
        : kilnBackupFailureKey(relayId, "volume", id)
    }
    case "all":
    case "node":
      return null
  }
}
