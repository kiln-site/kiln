import { logException } from "@workspace/telemetry"
import {
  scheduleActionSchema,
  scheduleDefinitionSchema,
  scheduleTargetKey,
  scheduleTargetKindSchema,
  type ScheduleDefinition,
} from "@workspace/contracts/schedules"
import { Cause, Clock, Effect, Schedule } from "effect"
import type { RowDataPacket } from "mysql2/promise"

import { Database, type DatabaseTransaction } from "@/effect/database"
import { promiseEffect } from "@/effect/promise"
import { forkAppWorker } from "@/effect/runtime"
import { databaseTable as t } from "@/lib/database-config"
import { scheduleSettingsKey } from "@/lib/schedule-lanes"
import {
  canonicalJson,
  systemOwner,
  systemSchedules,
  systemScheduleTargets,
  systemTimingIssue,
  type SystemSchedule,
} from "@/lib/system-schedules"
import { exclusive } from "@/operations/lanes"
import { operation, runOperation } from "@/operations/operation"
import {
  insertSchedule,
  insertScheduleParts,
  jsonValue,
  kilnHostRelayId,
  publishScheduleCollectionChange,
} from "@/server/schedule-deployment.server"

// Kiln's own automations are ordinary schedules of ordinary actions. Hearth
// creates each once the Relay on Kiln's host is connected, as it does Kiln's
// daily backup, and puts back what it does and targets if that changed: a
// removed Relay takes its targets with it. Its timing is whatever someone
// chose within the automation's bounds.

/** Whether a schedule does and targets exactly what a Kiln automation does. */
function matchesSystemSchedule(
  job: SystemSchedule,
  schedule: Pick<ScheduleDefinition, "actions" | "targets">,
  kilnRelayId: string
) {
  return (
    canonicalJson(schedule.actions) === canonicalJson(job.actions) &&
    canonicalJson(schedule.targets.map(scheduleTargetKey).sort()) ===
      canonicalJson(
        systemScheduleTargets(job, kilnRelayId).map(scheduleTargetKey).sort()
      )
  )
}

interface ScheduleRow extends RowDataPacket {
  cron_expression: string
  created_by: string
  deleted_at: number | null
  enabled: number
  hearth_next_run_at: number | null
  name: string
  revision: number
}

const ensureOne = Effect.fnUntraced(function* (
  tx: DatabaseTransaction,
  job: SystemSchedule,
  kilnRelayId: string,
  now: number
) {
  const [row] = yield* tx.queryRows<ScheduleRow>(
    `SELECT name, cron_expression, enabled, revision, created_by, deleted_at,
            hearth_next_run_at
       FROM ${t("schedule")} WHERE id=? FOR UPDATE`,
    [job.id]
  )
  const definition = scheduleDefinitionSchema.parse({
    actions: job.actions,
    continueOnFailure: false,
    // A chosen time stays unless it no longer fits the bounds.
    cron:
      row && !systemTimingIssue(job, row.cron_expression, now)
        ? row.cron_expression
        : job.cron,
    enabled: true,
    id: job.id,
    name: job.name,
    revision: row ? row.revision + 1 : 1,
    targets: systemScheduleTargets(job, kilnRelayId),
  })
  if (!row) {
    yield* insertSchedule(tx, definition, systemOwner, now)
    return true
  }
  const actions = yield* tx.queryRows<
    RowDataPacket & { action_config: unknown }
  >(
    `SELECT action_config FROM ${t("schedule_action")}
      WHERE schedule_id=? ORDER BY position`,
    [job.id]
  )
  const targets = yield* tx.queryRows<
    RowDataPacket & { target_id: string; target_kind: string; relay_id: string }
  >(
    `SELECT target_id, target_kind, relay_id FROM ${t("schedule_target")}
      WHERE schedule_id=?`,
    [job.id]
  )
  const intact =
    row.deleted_at === null &&
    Boolean(row.enabled) &&
    row.created_by === systemOwner &&
    row.name === job.name &&
    Boolean(row.hearth_next_run_at) &&
    definition.cron === row.cron_expression &&
    matchesSystemSchedule(
      job,
      {
        actions: actions.map((action) =>
          scheduleActionSchema.parse(jsonValue(action.action_config))
        ),
        targets: targets.map((target) => ({
          id: target.target_id,
          kind: scheduleTargetKindSchema.parse(target.target_kind),
          name: "",
          relayId: target.relay_id,
        })),
      },
      kilnRelayId
    )
  if (intact) return false
  yield* tx.execute(
    `UPDATE ${t("schedule")}
        SET name=?, cron_expression=?, enabled=TRUE, continue_on_failure=FALSE,
            revision=?, created_by=?, deleted_at=NULL, updated_at=?
      WHERE id=?`,
    [
      definition.name,
      definition.cron,
      definition.revision,
      systemOwner,
      now,
      job.id,
    ]
  )
  for (const table of ["schedule_action", "schedule_target", "schedule_tag"])
    yield* tx.execute(`DELETE FROM ${t(table)} WHERE schedule_id=?`, [job.id])
  yield* insertScheduleParts(tx, definition, now)
  return true
})

/** Creates, or puts back, each of Kiln's own automations. */
export const ensureSystemSchedules = operation<{
  readonly kilnRelayId: string
}>()({
  name: "schedule.ensureSystem",
  doing: "Preparing Kiln's automations",
  locks: () =>
    systemSchedules.map((job) => exclusive(scheduleSettingsKey(job.id))),
  run: ({ input }) =>
    Effect.gen(function* () {
      const db = yield* Database
      const now = yield* Clock.currentTimeMillis
      let changed = false
      for (const job of systemSchedules) {
        const repaired = yield* db.transaction("schedules.ensureSystem", (tx) =>
          ensureOne(tx, job, input.kilnRelayId, now)
        )
        changed ||= repaired
      }
      if (changed) publishScheduleCollectionChange([input.kilnRelayId])
      return changed
    }),
  changed: (changed) => changed,
})

const ensureKilnAutomations = Effect.fn("schedules.ensureSystem")(function* () {
  const kilnRelayId = yield* promiseEffect(kilnHostRelayId)
  if (!kilnRelayId) return
  yield* runOperation(ensureSystemSchedules, { kilnRelayId }, { user: null })
})

/** Keeps Kiln's own automations in place, from when Hearth starts. */
export function startSystemSchedules() {
  forkAppWorker(
    ensureKilnAutomations().pipe(
      Effect.catchCause((cause) =>
        logException(Cause.squash(cause), {
          operation: "schedules.ensureSystem",
        })
      ),
      Effect.repeat(Schedule.spaced("1 minute")),
      Effect.asVoid
    )
  )
}
