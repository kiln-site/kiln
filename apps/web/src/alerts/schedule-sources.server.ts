import {
  relayScheduleOutcomesSchema,
  scheduleFailure,
  scheduleRunSchema,
  type ScheduleFailure,
} from "@workspace/contracts/schedules"
import type { RowDataPacket } from "mysql2/promise"
import { Clock, Effect, Option } from "effect"

import type { AlertCondition } from "@/alerts/decisions"
import { failureIsNews } from "@/alerts/instance-sources.server"
import type { AlertSource } from "@/alerts/worker.server"
import { Database } from "@/effect/database"
import { promiseEffect } from "@/effect/promise"
import { scheduleReadersEffect } from "@/effect/schedule-readers"
import { databaseTable } from "@/lib/database-config"
import { relayConnected, relayRpc } from "@/lib/relay-connection"
import { listPersistedRelaysEffect } from "@/lib/relay-registry"
import { systemOwner } from "@/lib/system-schedules"
import { jsonValue } from "@/server/schedule-deployment.server"

interface ScheduleRow extends RowDataPacket {
  created_by: string
  /** Whether Hearth runs it whole, rather than each Relay its part. */
  in_hearth: number
  name: string
  relay_id: string
  revision: number
  schedule_id: string
}

interface HearthRunRow extends RowDataPacket {
  /** How the one before it went. */
  previous_status: string | null
  run_json: unknown
  schedule_id: string
  status: string
}

/** How a schedule does somewhere it runs: null works, undefined can't be told. */
type Outcome = ScheduleFailure | null | undefined

/** Schedules whose newest run failed, wholly or in part, wherever they run. */
export const failedSchedulesSource: AlertSource = {
  every: "1 minute",
  kinds: ["schedule.failed"],
  name: "schedules",
  patience: { opensAfterMs: 0, recoversAfterMs: 0 },
  read: Effect.gen(function* () {
    const database = yield* Database
    const now = yield* Clock.currentTimeMillis
    const rows = yield* database.queryRows<ScheduleRow>(
      "alerts.schedules",
      `SELECT DISTINCT schedule.id AS schedule_id, schedule.name,
              schedule.created_by, schedule.revision, target.relay_id,
              schedule.hearth_next_run_at IS NOT NULL AS in_hearth
         FROM ${databaseTable("schedule")} schedule
         JOIN ${databaseTable("schedule_target")} target
           ON target.schedule_id = schedule.id
        WHERE schedule.deleted_at IS NULL AND schedule.enabled = TRUE`
    )
    const onRelays = rows.filter((row) => !row.in_hearth)
    const [inHearth, onRelay] = yield* Effect.all(
      [
        hearthOutcomesEffect(rows.filter((row) => row.in_hearth)),
        relayOutcomesEffect(new Set(onRelays.map((row) => row.relay_id))),
      ],
      { concurrency: "unbounded" }
    )
    const schedules = new Map<
      string,
      { outcomes: Array<Outcome>; row: ScheduleRow }
    >()
    for (const row of rows) {
      const known = schedules.get(row.schedule_id)
      if (known && row.in_hearth) continue
      const outcomes: Array<Outcome> = known?.outcomes ?? []
      if (row.in_hearth) outcomes.push(inHearth.get(row.schedule_id))
      else {
        const relay = onRelay.get(row.relay_id)
        // One turned off runs nothing.
        if (relay === null) continue
        outcomes.push(relay?.get(row.schedule_id))
      }
      schedules.set(row.schedule_id, { outcomes, row })
    }
    const failing = [...schedules].flatMap(([id, { outcomes, row }]) => {
      const failures = outcomes.filter((outcome) => outcome != null)
      // A failure from before it was last saved keeps an alert open, but says
      // nothing of one that failed since, as on another Relay.
      const current = failures.filter(
        ({ revision }) => revision === row.revision
      )
      return failures.length
        ? [{ failures: current.length ? current : failures, id, row }]
        : []
    })
    const readers = yield* scheduleReadersEffect(failing.map(({ id }) => id))
    return {
      conditions: failing.map(({ failures, id, row }): AlertCondition => ({
        key: scheduleKey(id),
        // Saving it again, or turning it back on, doesn't make an earlier
        // failure new.
        news: failures.some(
          ({ finishedAt, revision }) =>
            revision === row.revision && now - finishedAt < failureIsNews
        ),
        subject: {
          detail: failureDetail(failures),
          kiln: readers.get(id)?.kiln ?? false,
          kind: "schedule.failed",
          name: row.name,
          scheduleId: id,
        },
      })),
      outcome: (key) => {
        const found = schedules.get(key.slice(scheduleKey("").length))
        // One deleted or turned off isn't among them.
        if (!found) return "ended"
        // A Relay that's away can't say, nor one that has yet to run it.
        return found.outcomes.includes(undefined) ? "unknown" : "recovered"
      },
    }
  }),
}

const scheduleKey = (scheduleId: string) => `schedule.failed:${scheduleId}`

/**
 * How the schedules of these Relays do, by the runs each Relay keeps. Null for
 * a Relay that's turned off, and none for one that can't say now.
 */
const relayOutcomesEffect = Effect.fnUntraced(function* (
  relayIds: ReadonlySet<string>
) {
  const outcomes = new Map<
    string,
    ReadonlyMap<string, ScheduleFailure | null> | null
  >()
  if (!relayIds.size) return outcomes
  const relays = new Map(
    (yield* listPersistedRelaysEffect()).map((relay) => [relay.id, relay])
  )
  yield* Effect.forEach(
    relayIds,
    (id) =>
      Effect.gen(function* () {
        const relay = relays.get(id)
        if (!relay?.enabled) {
          outcomes.set(id, null)
          return
        }
        if (!relayConnected(id)) return
        const answer = yield* promiseEffect(async () =>
          relayScheduleOutcomesSchema.parse(
            await relayRpc(relay, "schedule.outcomes", {}, 15_000)
          )
        ).pipe(
          Effect.tapCause((cause) =>
            Effect.logWarning(
              "A Relay couldn't say how its schedules do",
              { "kiln.relay.id": id },
              cause
            )
          ),
          Effect.option
        )
        if (Option.isSome(answer))
          outcomes.set(
            id,
            new Map(
              answer.value.outcomes.map(({ failure, scheduleId }) => [
                scheduleId,
                failure,
              ])
            )
          )
      }),
    { concurrency: 8, discard: true }
  )
  return outcomes
})

/** How the schedules Hearth runs itself do, by the runs it keeps. */
const hearthOutcomesEffect = Effect.fnUntraced(function* (
  schedules: ReadonlyArray<ScheduleRow>
) {
  const outcomes = new Map<string, Outcome>()
  if (!schedules.length) return outcomes
  const owners = new Map(
    schedules.map((row) => [row.schedule_id, row.created_by])
  )
  const ids = [...owners.keys()]
  const database = yield* Database
  const run = databaseTable("schedule_run")
  // Runs that say how it does: one missed, or with nothing to do, says neither
  // that it works nor that it doesn't.
  const settled = "('succeeded', 'failed', 'partial', 'interrupted')"
  const rows = yield* database.queryRows<HearthRunRow>(
    "alerts.hearthScheduleRuns",
    `SELECT newest.schedule_id, newest.status,
            IF(newest.status = 'succeeded', NULL, newest.run_json) AS run_json,
            (SELECT previous.status FROM ${run} previous
              WHERE previous.schedule_id = schedule.id
                AND previous.relay_id IS NULL
                AND previous.status IN ${settled}
              ORDER BY previous.scheduled_at DESC, previous.id DESC
              LIMIT 1 OFFSET 1) AS previous_status
       FROM ${databaseTable("schedule")} schedule
       JOIN ${run} newest ON newest.id = (
         SELECT each_one.id FROM ${run} each_one
          WHERE each_one.schedule_id = schedule.id
            AND each_one.relay_id IS NULL AND each_one.status IN ${settled}
          ORDER BY each_one.scheduled_at DESC, each_one.id DESC LIMIT 1)
      WHERE schedule.id IN (${ids.map(() => "?").join(", ")})`,
    ids
  )
  for (const row of rows) {
    if (row.status === "succeeded") {
      outcomes.set(row.schedule_id, null)
      continue
    }
    // Kiln's own checks run often and try again by themselves, so one that
    // failed once is nobody's to do something about.
    if (
      owners.get(row.schedule_id) === systemOwner &&
      (row.previous_status ?? "succeeded") === "succeeded"
    )
      continue
    const newest = scheduleRunSchema.safeParse(jsonValue(row.run_json))
    if (newest.success)
      outcomes.set(row.schedule_id, scheduleFailure(newest.data))
  }
  return outcomes
})

// "Lobby and 2 more: The backup destination is full".
function failureDetail(failures: ReadonlyArray<ScheduleFailure>) {
  const first = failures.find(({ target }) => target !== null) ?? failures[0]
  const others = failures.reduce((total, { targets }) => total + targets, 0) - 1
  const where = first?.target
    ? `${first.target}${others > 0 ? ` and ${others} more` : ""}`
    : null
  return (
    [where, first?.error ?? null]
      .filter((part) => part !== null)
      .join(": ")
      .slice(0, 280) || null
  )
}
