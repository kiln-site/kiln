import {
  relayScheduleOverviewSchema,
  type ScheduleRun,
} from "@workspace/contracts/schedules"
import { Effect, Schedule } from "effect"
import type { RowDataPacket } from "mysql2/promise"

import { Database } from "@/effect/database"
import { PermissionDeniedError } from "@/effect/errors"
import { promiseEffect, settlePromises } from "@/effect/promise"
import { runAppEffect } from "@/effect/runtime"
import { isPlatformAdmin } from "@/lib/access-control"
import { databaseTable } from "@/lib/database-config"
import { relayRpc } from "@/lib/relay-connection"
import { activeRelay } from "@/lib/relay-registry"
import { relayIsAway } from "@/operations/relay-command"
import type { PersonScheduleStep } from "./schedule-actions.server"
import {
  errorMessage,
  publishScheduleCollectionChange,
  scheduleReconciliationConcurrency,
} from "./schedule-deployment.server"

// A child may finish immediately or contain waits lasting days. Back off
// while it runs and never repeat the request that started it.
const poll = Schedule.min([
  Schedule.exponential("500 millis"),
  Schedule.spaced("15 seconds"),
])

const hearthStatus = Effect.fnUntraced(function* (
  scheduleId: string,
  runId: string
) {
  const db = yield* Database
  const [row] = yield* db.queryRows<
    RowDataPacket & Pick<ScheduleRun, "status">
  >(
    "schedules.childStatus",
    `SELECT status FROM ${databaseTable("schedule_run")}
     WHERE id=? AND schedule_id=? AND relay_id IS NULL`,
    [runId, scheduleId]
  )
  return row?.status
})

export async function scheduleRunSchedule(
  { scheduleId, target, caller }: PersonScheduleStep,
  referenceId: string
): Promise<void> {
  if (target.kind !== "relay" || !isPlatformAdmin(caller.user)) {
    throw PermissionDeniedError.make({
      message: "Only a platform administrator can schedule another schedule",
    })
  }
  if (scheduleId === referenceId)
    throw new Error("A schedule cannot run itself")
  const { runReferencedSchedule, recordReferencedRun } =
    await import("./schedules")
  const started = await runReferencedSchedule(caller, referenceId)
  if ("runId" in started && started.runId) {
    const status = await runAppEffect(
      "schedules.awaitHearthRun",
      hearthStatus(referenceId, started.runId).pipe(
        Effect.repeat({
          schedule: poll,
          while: (status) => status === "running",
        })
      )
    )
    if (!status) throw new Error("The Hearth run could no longer be found")
    if (status !== "succeeded")
      throw new Error(`The Hearth run ended with status ${status}`)
    return
  }

  if (!started.relays.length) throw new Error("The schedule did not start")
  // Even when one Relay refuses, wait for the others before the parent
  // proceeds. A concurrent run of the same schedule cannot answer for ours.
  const results = await settlePromises(
    started.relays,
    async (item) => {
      if (!item.started || !("runId" in item) || !item.runId) {
        throw new Error(item.error ?? "The schedule did not start")
      }
      const relay = await activeRelay(item.relayId)
      const run = await runAppEffect(
        "schedules.awaitRelayRun",
        promiseEffect(async () => {
          const overview = relayScheduleOverviewSchema.parse(
            await relayRpc(
              relay,
              "schedule.overview",
              { scheduleIds: [referenceId] },
              15_000
            )
          )
          return overview.runs.find(
            (run) => run.scheduleId === referenceId && run.id === item.runId
          )
        }).pipe(
          Effect.retry({
            // The Relay keeps running offline. Only retry the read, and
            // give each disconnect a bounded window for reconnection.
            while: relayIsAway,
            schedule: poll.pipe(Schedule.upTo({ duration: "5 minutes" })),
          }),
          Effect.repeat({
            schedule: poll,
            while: (run) => run?.status === "running",
          })
        )
      )
      if (!run) throw new Error("The Relay run could no longer be found")
      await recordReferencedRun(item.relayId, run)
      publishScheduleCollectionChange([item.relayId])
      // A Relay can report overall success when another occurrence already
      // held one of its targets and only the remaining targets ran.
      if (
        run.targetRuns.some((target) => target.status === "skipped_overlap")
      ) {
        throw new Error("Another run was already using a target")
      }
      if (run.status !== "succeeded")
        throw new Error(`The schedule ended with status ${run.status}`)
    },
    scheduleReconciliationConcurrency
  )
  const failed = results.find((result) => result.status === "rejected")
  if (failed)
    throw new Error(
      `Relay ${failed.input.relayId}: ${errorMessage(failed.reason)}`
    )
}
