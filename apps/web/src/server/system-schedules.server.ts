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
import { PermissionDeniedError } from "@/effect/errors"
import { promiseEffect } from "@/effect/promise"
import { forkAppWorker } from "@/effect/runtime"
import { databaseTable as t } from "@/lib/database-config"
import { isPlatformAdmin } from "@/lib/access-control"
import { listPersistedRelaysEffect } from "@/lib/relay-registry"
import { keepAllInstancesOn } from "@/lib/schedule-all-instances.server"
import type { AuthenticatedUser } from "@/lib/auth-session"
import { scheduleSettingsKey } from "@/lib/schedule-lanes"
import {
  canonicalJson,
  systemDeleteRefusal,
  systemEditIssue,
  systemSchedule,
  systemOwner,
  systemSchedules,
  systemScheduleTargets,
  systemTimingIssue,
  type SystemSchedule,
  type SystemSchedulePlan,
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
// chose within the automation's bounds. Their targets stay on the Relay they
// name while it's enabled; only one that's missing or gone asks the Relays
// which is Kiln's host.

/**
 * Refuses a person's change to one of Kiln's own automations: deleting it
 * (`next` null), or changing anything but its timing, which must stay
 * within its bounds, and whether it runs. Only an administrator may change
 * those. Other schedules pass. Saving and deleting a schedule ask this first.
 */
export function refuseKilnAutomationChange(
  existing: SystemSchedulePlan & {
    readonly createdBy: string
    readonly id: string
  },
  next:
    | (SystemSchedulePlan & { readonly tagIds?: ReadonlyArray<string> })
    | null,
  person: AuthenticatedUser
): void {
  if (existing.createdBy !== systemOwner) return
  if (next === null) throw new Error(systemDeleteRefusal)
  const job = systemSchedule(existing.id)
  if (!job || !isPlatformAdmin(person))
    throw PermissionDeniedError.make({
      message: "Only an administrator can change Kiln’s automations",
    })
  const refused = systemEditIssue(job, existing, next)
  if (refused) throw new Error(refused)
}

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

/** What ensuring one automation did, and on which Relay. */
type Ensured =
  | { readonly status: "intact" | "changed"; readonly relayId: string }
  | { readonly status: "needsHost" }

const ensureOne = Effect.fnUntraced(function* (
  tx: DatabaseTransaction,
  job: SystemSchedule,
  hostRelayId: string | null,
  now: number
) {
  const [row] = yield* tx.queryRows<ScheduleRow>(
    `SELECT name, cron_expression, enabled, revision, created_by, deleted_at,
            hearth_next_run_at
       FROM ${t("schedule")} WHERE id=? FOR UPDATE`,
    [job.id]
  )
  const targets = yield* tx.queryRows<
    RowDataPacket & {
      enabled: number | null
      relay_id: string
      target_id: string
      target_kind: string
    }
  >(
    `SELECT target.target_id, target.target_kind, target.relay_id,
            relay.enabled
       FROM ${t("schedule_target")} target
       LEFT JOIN ${t("relay")} relay ON relay.id = target.relay_id
      WHERE target.schedule_id=?`,
    [job.id]
  )
  const kept = targets.find((target) => Boolean(target.enabled))?.relay_id
  const kilnRelayId = kept ?? hostRelayId
  if (!kilnRelayId) return { status: "needsHost" } satisfies Ensured
  const definition = scheduleDefinitionSchema.parse({
    actions: job.actions,
    continueOnFailure: false,
    // A chosen time stays unless it no longer fits the bounds.
    cron:
      row && !systemTimingIssue(job, row.cron_expression, now)
        ? row.cron_expression
        : job.cron,
    // Whether it runs is people's to choose, kept when it was deleted
    // underneath it, as with its Relay; a new one starts on.
    enabled: row ? Boolean(row.enabled) : true,
    id: job.id,
    name: job.name,
    revision: row ? row.revision + 1 : 1,
    targets: systemScheduleTargets(job, kilnRelayId),
  })
  if (!row) {
    yield* insertSchedule(tx, definition, systemOwner, now)
    return { status: "changed", relayId: kilnRelayId } satisfies Ensured
  }
  const actions = yield* tx.queryRows<
    RowDataPacket & { action_config: unknown }
  >(
    `SELECT action_config FROM ${t("schedule_action")}
      WHERE schedule_id=? ORDER BY position`,
    [job.id]
  )
  const intact =
    row.deleted_at === null &&
    row.created_by === systemOwner &&
    row.name === job.name &&
    // A turned-off schedule has no next run.
    (!row.enabled || Boolean(row.hearth_next_run_at)) &&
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
  if (intact)
    return { status: "intact", relayId: kilnRelayId } satisfies Ensured
  yield* tx.execute(
    `UPDATE ${t("schedule")}
        SET name=?, cron_expression=?, enabled=?, continue_on_failure=FALSE,
            revision=?, created_by=?, deleted_at=NULL, updated_at=?
      WHERE id=?`,
    [
      definition.name,
      definition.cron,
      definition.enabled,
      definition.revision,
      systemOwner,
      now,
      job.id,
    ]
  )
  for (const table of ["schedule_action", "schedule_target", "schedule_tag"])
    yield* tx.execute(`DELETE FROM ${t(table)} WHERE schedule_id=?`, [job.id])
  yield* insertScheduleParts(tx, definition, now)
  return { status: "changed", relayId: kilnRelayId } satisfies Ensured
})

/**
 * Creates, or puts back, each of Kiln's own automations, on the Relay its
 * targets name, or else Kiln's host's. Reports whether one needs the host
 * and wasn't given it.
 */
export const ensureSystemSchedules = operation<{
  readonly hostRelayId: string | null
}>()({
  name: "schedule.ensureSystem",
  doing: "Preparing Kiln's automations",
  locks: () =>
    systemSchedules.map((job) => exclusive(scheduleSettingsKey(job.id))),
  run: ({ input }) =>
    Effect.gen(function* () {
      const db = yield* Database
      const now = yield* Clock.currentTimeMillis
      const ensure = (job: SystemSchedule, hostRelayId: string | null) =>
        db.transaction("schedules.ensureSystem", (tx) =>
          ensureOne(tx, job, hostRelayId, now)
        )
      const ensured = new Map<SystemSchedule, Ensured>()
      for (const job of systemSchedules)
        ensured.set(job, yield* ensure(job, input.hostRelayId))
      // One added since the others were made joins them on Kiln's Relay,
      // without asking the Relays where Kiln runs.
      const [placed] = [...ensured.values()].flatMap((result) =>
        result.status === "needsHost" ? [] : [result.relayId]
      )
      if (placed)
        for (const [job, result] of ensured)
          if (result.status === "needsHost")
            ensured.set(job, yield* ensure(job, placed))
      const results = [...ensured.values()]
      const changed = results.flatMap((result) =>
        result.status === "changed" ? [result.relayId] : []
      )
      // Everyone's All instances goes where Kiln's is, as when that moved
      // off a Relay that was turned off.
      const anchor = [...ensured].find(([job]) => job.target === "all")?.[1]
      if (anchor && anchor.status !== "needsHost") {
        const moved = yield* db.transaction(
          "schedules.keepAllInstances",
          (tx) => keepAllInstancesOn(tx, anchor.relayId, now)
        )
        if (moved.length) changed.push(anchor.relayId)
      }
      publishScheduleCollectionChange(changed)
      return {
        changed: changed.length > 0,
        needsHost: results.some((result) => result.status === "needsHost"),
      }
    }),
  changed: ({ changed }) => changed,
})

const ensureKilnAutomations = Effect.fn("schedules.ensureSystem")(function* () {
  const { needsHost } = yield* runOperation(
    ensureSystemSchedules,
    { hostRelayId: null },
    { user: null }
  )
  if (!needsHost) return
  // Asking which Relay is Kiln's host costs a request to each. A Hearth
  // apart from every Relay has none, and its automations, which Hearth
  // runs, go on the first Relay it has.
  const hostRelayId =
    (yield* promiseEffect(kilnHostRelayId)) ??
    (yield* listPersistedRelaysEffect()).find((relay) => relay.enabled)?.id
  if (hostRelayId)
    yield* runOperation(ensureSystemSchedules, { hostRelayId }, { user: null })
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
      Effect.repeat(Schedule.spaced("5 minutes")),
      Effect.asVoid
    )
  )
}
