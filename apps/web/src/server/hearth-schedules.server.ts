import { randomBytes } from "node:crypto"

import { logException } from "@workspace/telemetry"
import {
  nextScheduleOccurrence,
  runsInHearth,
  scheduleActionAppliesToTarget,
  scheduleExecutionIssue,
  scheduleRunSchema,
  scheduleStableId,
  type ScheduleRun,
  type ScheduleAction,
  type ScheduleDefinition,
} from "@workspace/contracts/schedules"
import { Cause, Clock, Effect, Result, Schedule } from "effect"
import type { RowDataPacket } from "mysql2/promise"

import { Database } from "@/effect/database"
import { promiseEffect } from "@/effect/promise"
import { forkAppWorker, runAppEffect } from "@/effect/runtime"
import { isPlatformAdmin, listUserGrants } from "@/lib/access-control"
import { databaseTable as t } from "@/lib/database-config"
import { developmentBypassUserId } from "@/lib/development-bypass"
import { developmentBypassEnabled } from "@/lib/environment"
import { scheduleSettingsKey } from "@/lib/schedule-lanes"
import { scheduleAuthorizationFailure } from "@/lib/schedule-permissions"
import {
  systemHistoryLimit,
  systemOwner,
  systemSchedule,
} from "@/lib/system-schedules"
import { currentActingUser } from "@/operations/acting-user"
import { outsideOperation } from "@/operations/current"
import { shared } from "@/operations/lanes"
import { operation, runOperation } from "@/operations/operation"
import { runHearthStep } from "@/server/schedule-actions.server"
import {
  loadSchedules,
  publishScheduleCollectionChange,
} from "@/server/schedule-deployment.server"

type Definition = ScheduleDefinition & { createdBy: string }
type Claim = { schedule: Definition; due?: number }

// The row lock serializes manual and timed claims. Advancing the clock and
// recording the run together prevents a crash from replaying a side effect.
const claim = operation<Claim>()({
  name: "schedule.claim",
  doing: "Starting this schedule",
  locks: ({ input }) => [shared(scheduleSettingsKey(input.schedule.id))],
  run: ({ input: { schedule, due } }) =>
    Effect.gen(function* () {
      const db = yield* Database
      const now = yield* Clock.currentTimeMillis
      return yield* db.transaction("schedules.claim", (tx) =>
        Effect.gen(function* () {
          const [row] = yield* tx.queryRows<
            RowDataPacket & { hearth_next_run_at: number | null }
          >(
            `SELECT hearth_next_run_at FROM ${t("schedule")} WHERE id=? AND revision=? AND deleted_at IS NULL FOR UPDATE`,
            [schedule.id, schedule.revision]
          )
          if (
            row?.hearth_next_run_at == null ||
            !runsInHearth(schedule.actions)
          )
            return
          if (due !== undefined) {
            if (
              row.hearth_next_run_at !== due ||
              due <= 0 ||
              due > now ||
              !schedule.enabled
            )
              return
            yield* tx.execute(
              `UPDATE ${t("schedule")} SET hearth_next_run_at=? WHERE id=?`,
              [
                nextScheduleOccurrence(schedule.cron, now).getTime(),
                schedule.id,
              ]
            )
          }
          const [active] = yield* tx.queryRows(
            `SELECT id FROM ${t("schedule_run")} WHERE schedule_id=? AND relay_id IS NULL AND status='running' LIMIT 1`,
            [schedule.id]
          )
          if (active && due === undefined) return
          // Kiln's own automations keep their latest runs. Make room for this
          // one under the clock's row lock, never removing a running one.
          const kiln = schedule.createdBy === systemOwner
          if (kiln) {
            const expired = yield* tx.queryRows<RowDataPacket & { id: string }>(
              `SELECT id FROM ${t("schedule_run")}
                WHERE schedule_id=? AND relay_id IS NULL AND status<>'running'
                ORDER BY scheduled_at DESC, id DESC
                LIMIT 1000 OFFSET ${systemHistoryLimit - 1}`,
              [schedule.id]
            )
            if (expired.length)
              yield* tx.execute(
                `DELETE FROM ${t("schedule_run")}
                  WHERE schedule_id=? AND id IN (${expired.map(() => "?").join(",")})`,
                [schedule.id, ...expired.map(({ id }) => id)]
              )
          }
          // Kiln needs its own automations to run: after downtime, the one
          // overdue occurrence runs late rather than being missed, unless it
          // waits for its next time, as an update does.
          const runsLate = kiln && !systemSchedule(schedule.id)?.skipsMissed
          const missed =
            active || (!runsLate && due !== undefined && now - due >= 60_000)
          const run = scheduleRunSchema.parse({
            id: randomBytes(16).toString("hex"),
            scheduleId: schedule.id,
            revision: schedule.revision,
            scheduledAt: due ?? now,
            startedAt: now,
            finishedAt: now,
            status: missed ? "missed" : "running",
            targetRuns: [],
          })
          yield* tx.execute(
            `INSERT INTO ${t("schedule_run")}
        (id,schedule_id,relay_id,scheduled_at,status,run_json,created_at,updated_at)
        VALUES (?,?,NULL,?,?,?,?,?)`,
            [
              run.id,
              schedule.id,
              run.scheduledAt,
              run.status,
              JSON.stringify(run),
              now,
              now,
            ]
          )
          return run
        })
      )
    }),
})

const authorizeStep = Effect.fn("schedules.authorizeStep")(function* (
  schedule: Definition,
  action: ScheduleAction
) {
  const db = yield* Database
  const [row] = yield* db.queryRows<RowDataPacket>(
    "schedules.currentRevision",
    `SELECT id FROM ${t("schedule")} WHERE id=? AND revision=? AND deleted_at IS NULL`,
    [schedule.id, schedule.revision]
  )
  if (!row)
    return yield* Effect.fail(new Error("The schedule changed while running"))
  // Kiln's own automations act as Hearth. Only Kiln creates them, and
  // nobody can change what they do or target (`saveSchedule`).
  if (schedule.createdBy === systemOwner) {
    if (!systemSchedule(schedule.id))
      return yield* Effect.fail(new Error("Unknown Kiln automation"))
    return null
  }
  const user =
    schedule.createdBy === developmentBypassUserId && developmentBypassEnabled()
      ? yield* promiseEffect(async () =>
          (await import("@/lib/auth-session")).developmentUser()
        )
      : yield* currentActingUser(schedule.createdBy, null)
  const grants = isPlatformAdmin(user)
    ? []
    : yield* promiseEffect(() => listUserGrants(user.id))
  const denied = scheduleAuthorizationFailure({
    actions: [action],
    grants,
    user,
    targets: schedule.targets,
    schedulePermission: "schedule.create",
  })
  if (denied) return yield* Effect.fail(new Error(denied))
  return user
})

const writeRun = Effect.fn("schedules.progress")(function* (run: ScheduleRun) {
  const db = yield* Database
  const result = yield* db.execute(
    "schedules.progress",
    `UPDATE ${t("schedule_run")}
    SET status=?,run_json=?,updated_at=? WHERE id=? AND relay_id IS NULL AND status='running'`,
    [
      run.status,
      JSON.stringify(scheduleRunSchema.parse(run)),
      yield* Clock.currentTimeMillis,
      run.id,
    ]
  )
  if (!result.affectedRows)
    return yield* Effect.fail(new Error("Schedule is no longer running"))
})

const waitUnits = {
  milliseconds: 1,
  seconds: 1000,
  minutes: 60000,
  hours: 3600000,
  days: 86400000,
}
const execute = Effect.fn("schedules.execute")(function* (
  schedule: Definition,
  run: ScheduleRun
) {
  const issue = scheduleExecutionIssue(schedule.actions, schedule.targets)
  run.targetRuns = schedule.targets.map((target) => ({
    target,
    id: scheduleStableId(run.id, target.relayId, target.kind, target.id),
    startedAt: run.startedAt,
    finishedAt: run.startedAt,
    error: issue,
    attempts: [],
    status: issue ? "failed" : "noop",
  }))
  // Removing a resource can leave a step without a compatible target.
  // Report the invalid plan before starting any of its other steps.
  if (issue) {
    run.status = "failed"
    run.finishedAt = yield* Clock.currentTimeMillis
    return yield* writeRun(run)
  }
  for (const action of schedule.actions) {
    const startedAt = yield* Clock.currentTimeMillis
    if (action.type === "wait") {
      if (
        !schedule.continueOnFailure &&
        run.targetRuns.every((item) => item.error)
      )
        break
      yield* Effect.sleep(action.duration * waitUnits[action.unit])
      run.sequenceAttempts.push({
        id: scheduleStableId(run.id, action.id),
        actionId: action.id,
        actionType: action.type,
        startedAt,
        finishedAt: yield* Clock.currentTimeMillis,
        status: "succeeded",
        error: null,
      })
    } else {
      const allowed = yield* Effect.result(authorizeStep(schedule, action))
      yield* Effect.forEach(
        run.targetRuns,
        (item) =>
          Effect.gen(function* () {
            const target = item.target
            if (!scheduleActionAppliesToTarget(action, target)) return
            const skip = Boolean(item.error && !schedule.continueOnFailure)
            const result = skip
              ? null
              : Result.isFailure(allowed)
                ? Result.fail(allowed.failure)
                : yield* Effect.result(
                    promiseEffect(() =>
                      runHearthStep({
                        caller: { user: allowed.success, initiator: "system" },
                        action,
                        target,
                        scheduleId: schedule.id,
                        runId: run.id,
                      })
                    )
                  )
            const error =
              result && Result.isFailure(result)
                ? result.failure instanceof Error
                  ? result.failure.message.slice(0, 2000)
                  : "Step failed"
                : null
            item.finishedAt = yield* Clock.currentTimeMillis
            item.error ??= error
            item.status = item.error ? "failed" : "succeeded"
            item.attempts.push({
              id: scheduleStableId(item.id, action.id),
              actionId: action.id,
              actionType: action.type,
              startedAt,
              finishedAt: item.finishedAt,
              status: skip ? "not_run" : error ? "failed" : "succeeded",
              error,
            })
          }),
        { concurrency: 4, discard: true }
      )
    }
    run.finishedAt = yield* Clock.currentTimeMillis
    yield* writeRun(run)
  }
  const failed = run.targetRuns.some((item) => item.status === "failed")
  const succeeded = run.targetRuns.some((item) => item.status === "succeeded")
  run.status = failed
    ? succeeded
      ? "partial"
      : "failed"
    : succeeded
      ? "succeeded"
      : "noop"
  yield* writeRun(run)
})

export async function startHearthSchedule(schedule: Definition, due?: number) {
  const run = await runAppEffect(
    "schedules.start",
    runOperation(claim, { schedule, due }, { user: null })
  )
  if (!run) {
    if (due !== undefined) return
    throw new Error(
      "The schedule is running or has changed. Refresh and try again."
    )
  }
  if (run.status === "running") {
    outsideOperation(() =>
      forkAppWorker(
        execute(schedule, run).pipe(
          Effect.catchCause((cause) =>
            Effect.gen(function* () {
              run.status = "interrupted"
              yield* writeRun(run).pipe(Effect.ignore)
              yield* logException(Cause.squash(cause), {
                operation: "schedules.execute",
              })
            })
          ),
          Effect.ensuring(
            Effect.sync(() =>
              publishScheduleCollectionChange(
                schedule.targets.map((t) => t.relayId)
              )
            )
          )
        )
      )
    )
  }
  return run.id
}

export const runDueSchedules = Effect.fn("schedules.due")(function* () {
  const db = yield* Database
  const due = yield* db.queryRows<
    RowDataPacket & { id: string; hearth_next_run_at: number }
  >(
    "schedules.due",
    `SELECT id,hearth_next_run_at FROM ${t("schedule")} WHERE hearth_next_run_at BETWEEN 1 AND ? AND enabled=TRUE AND deleted_at IS NULL ORDER BY hearth_next_run_at LIMIT 32`,
    [yield* Clock.currentTimeMillis]
  )
  if (!due.length) return
  const schedules = yield* promiseEffect(() => loadSchedules())
  for (const row of due) {
    const schedule = schedules.find((s) => s.id === row.id)
    if (schedule)
      yield* promiseEffect(() =>
        startHearthSchedule(schedule, row.hearth_next_run_at)
      ).pipe(
        Effect.catchCause((cause) =>
          logException(Cause.squash(cause), { operation: "schedules.start" })
        )
      )
  }
})

// Hearth runs as one process. A step may already have affected its target
// before interruption, so never start an unfinished occurrence again.
export const interruptHearthSchedules = Effect.fn("schedules.recover")(
  function* () {
    const db = yield* Database
    const now = yield* Clock.currentTimeMillis
    yield* db.execute(
      "schedules.interrupt",
      `UPDATE ${t("schedule_run")} SET status='interrupted',
    run_json=JSON_SET(run_json,'$.status','interrupted','$.finishedAt',?),updated_at=?
    WHERE relay_id IS NULL AND status='running'`,
      [now, now]
    )
  }
)

export function startHearthSchedules() {
  forkAppWorker(
    runDueSchedules().pipe(
      Effect.catchCause((cause) =>
        logException(Cause.squash(cause), { operation: "schedules.due" })
      ),
      Effect.repeat(Schedule.spaced("10 seconds")),
      Effect.asVoid
    )
  )
}
