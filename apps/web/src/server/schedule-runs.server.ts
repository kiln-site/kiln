import {
  relayFinishedRunsSchema,
  type relayScheduleOverviewSchema,
  type ScheduleRun,
} from "@workspace/contracts/schedules"
import { Effect } from "effect"
import type { ResultSetHeader, RowDataPacket } from "mysql2/promise"
import type { z } from "zod"

import { promiseEffect } from "@/effect/promise"
import { databasePool } from "@/lib/database"
import { databaseTable } from "@/lib/database-config"
import { relayConnected, relayRpc } from "@/lib/relay-connection"
import { listPersistedRelays, type PersistedRelay } from "@/lib/relay-registry"
import {
  groupRows,
  publishScheduleCollectionChange,
  scheduleReconciliationConcurrency,
} from "@/server/schedule-deployment.server"

// The runs Hearth keeps of the schedules its Relays run on their own clocks.

type RelayScheduleOverview = z.infer<typeof relayScheduleOverviewSchema>

interface StoredScheduleIdRow extends RowDataPacket {
  id: string
}

// The last run each Relay recorded that Hearth has. Forgotten when Hearth
// restarts, which then goes through what each still keeps once more.
const collected = new Map<string, number>()
// Relays whose runs couldn't be collected, to say so once.
const failing = new Set<string>()

// How many finished runs of a schedule are kept per Relay. A Relay keeps as
// many in all, so listing its runs never brings back one that was removed.
const historyLimit = 1_000

/**
 * Runs that say how a schedule does, for SQL. One that was missed, or had
 * nothing to do, says neither that it works nor that it doesn't.
 */
export const settledRunStatuses =
  "'succeeded', 'failed', 'partial', 'interrupted'"

/**
 * Brings in the runs each connected Relay finished since the last time, so
 * Hearth knows how they went without anyone opening Schedules. A Relay that
 * can't answer now is asked for the same ones the next time.
 */
export async function collectScheduleRuns(): Promise<void> {
  const [rows] = await databasePool.query<
    Array<{ relay_id: string; schedule_id: string } & RowDataPacket>
  >(
    `SELECT DISTINCT target.relay_id, target.schedule_id
       FROM ${databaseTable("schedule_target")} target
       JOIN ${databaseTable("schedule")} schedule
         ON schedule.id = target.schedule_id
      WHERE schedule.deleted_at IS NULL
        AND schedule.hearth_next_run_at IS NULL`
  )
  const byRelay = groupRows(rows, (row) => row.relay_id)
  if (!byRelay.size) return
  const relays = (await listPersistedRelays()).filter(
    ({ enabled, id }) => enabled && byRelay.has(id) && relayConnected(id)
  )
  await Effect.runPromise(
    Effect.forEach(
      relays,
      (relay) =>
        promiseEffect(() =>
          collectRelayRuns(
            relay,
            new Set(byRelay.get(relay.id)?.map((row) => row.schedule_id))
          )
        ).pipe(
          Effect.andThen(Effect.sync(() => failing.delete(relay.id))),
          Effect.catchCause((cause) => {
            if (failing.has(relay.id)) return Effect.void
            failing.add(relay.id)
            return Effect.logWarning(
              "Could not collect a Relay's schedule runs",
              { "kiln.relay.id": relay.id },
              cause
            )
          })
        ),
      { concurrency: scheduleReconciliationConcurrency, discard: true }
    )
  )
}

async function collectRelayRuns(
  relay: PersistedRelay,
  scheduleIds: ReadonlySet<string>
) {
  for (let more = true; more;) {
    const page = relayFinishedRunsSchema.parse(
      await relayRpc(
        relay,
        "schedule.finished-runs",
        { after: collected.get(relay.id) ?? 0 },
        15_000
      )
    )
    const runs = page.runs.filter((run) => scheduleIds.has(run.scheduleId))
    if (runs.length) {
      await importRelayScheduleOverview(relay.id, { deployments: [], runs })
      for (const scheduleId of new Set(runs.map((run) => run.scheduleId)))
        await pruneScheduleRuns(relay.id, scheduleId)
    }
    collected.set(relay.id, page.cursor)
    more = page.more
  }
}

async function pruneScheduleRuns(relayId: string, scheduleId: string) {
  const table = databaseTable("schedule_run")
  // Its newest that says how it does stays whatever came since, as
  // occurrences that overlapped a long run do: its alert goes by that.
  const [expired] = await databasePool.query<StoredScheduleIdRow[]>(
    `SELECT id FROM ${table}
      WHERE schedule_id = ? AND relay_id = ? AND status <> 'running'
        AND id <> COALESCE((
          SELECT newest.id FROM ${table} newest
           WHERE newest.schedule_id = ? AND newest.relay_id = ?
             AND newest.status IN (${settledRunStatuses})
           ORDER BY newest.scheduled_at DESC, newest.id DESC LIMIT 1), '')
      ORDER BY scheduled_at DESC, id DESC
      LIMIT 1000 OFFSET ${historyLimit - 1}`,
    [scheduleId, relayId, scheduleId, relayId]
  )
  if (expired.length)
    await databasePool.query(`DELETE FROM ${table} WHERE id IN (?)`, [
      expired.map(({ id }) => id),
    ])
}

/** Keeps what a Relay says it holds and has run of its schedules. */
export async function importRelayScheduleOverview(
  relayId: string,
  overview: Pick<RelayScheduleOverview, "deployments" | "runs">
) {
  const [storedDeploymentIds, storedRunIds] = await Promise.all([
    loadStoredScheduleIds(
      "schedule_deployment",
      "schedule_id",
      relayId,
      overview.deployments.map((deployment) => deployment.scheduleId)
    ),
    loadStoredScheduleIds(
      "schedule_run",
      "id",
      relayId,
      overview.runs.map((run) => run.id)
    ),
  ])
  const now = Date.now()
  let changed = false
  for (const deployment of overview.deployments) {
    // updated_at is assigned first so it compares against the stored row and
    // only moves when something changes, keeping affectedRows meaningful.
    // Counted applied by the same rule as a reply to sending it: only
    // once the Relay has the newest revision and generation Hearth issued.
    // A Relay that names no generation has none.
    const [result] = await databasePool.execute<ResultSetHeader>(
      `INSERT INTO ${databaseTable("schedule_deployment")}
         (schedule_id, relay_id, desired_revision, acknowledged_revision,
          acknowledged_generation, status, next_run_at, last_error,
          created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'applied', ?, NULL, ?, ?)
       ON DUPLICATE KEY UPDATE
         updated_at = IF(
           VALUES(acknowledged_revision) > COALESCE(acknowledged_revision, 0)
             OR VALUES(acknowledged_generation)
               > COALESCE(acknowledged_generation, 0)
             OR (VALUES(acknowledged_revision) >= desired_revision
               AND VALUES(acknowledged_generation) >= desired_generation
               AND NOT (status <=> 'applied'
                 AND next_run_at <=> VALUES(next_run_at)
                 AND last_error IS NULL)),
           VALUES(updated_at), updated_at),
         status = IF(VALUES(acknowledged_revision) >= desired_revision
             AND VALUES(acknowledged_generation) >= desired_generation,
           'applied', status),
         next_run_at = IF(VALUES(acknowledged_revision) >= desired_revision
             AND VALUES(acknowledged_generation) >= desired_generation,
           VALUES(next_run_at), next_run_at),
         last_error = IF(VALUES(acknowledged_revision) >= desired_revision
             AND VALUES(acknowledged_generation) >= desired_generation,
           NULL, last_error),
         acknowledged_generation = GREATEST(
           COALESCE(acknowledged_generation, 0),
           VALUES(acknowledged_generation)),
         acknowledged_revision = GREATEST(
           COALESCE(acknowledged_revision, 0),
           VALUES(acknowledged_revision))`,
      [
        deployment.scheduleId,
        relayId,
        deployment.acknowledgedRevision,
        deployment.acknowledgedRevision,
        deployment.acknowledgedGeneration ?? 0,
        deployment.nextRunAt,
        now,
        now,
      ]
    )
    changed ||=
      !storedDeploymentIds.has(deployment.scheduleId) || result.affectedRows > 1
  }
  for (const run of overview.runs) {
    const result = await importScheduleRun(relayId, run, now)
    changed ||= !storedRunIds.has(run.id) || result.affectedRows > 1
  }
  if (changed) publishScheduleCollectionChange([relayId])
}

async function loadStoredScheduleIds(
  table: "schedule_deployment" | "schedule_run",
  idColumn: "id" | "schedule_id",
  relayId: string,
  ids: ReadonlyArray<string>
): Promise<Set<string>> {
  if (ids.length === 0) return new Set()
  const placeholders = ids.map(() => "?").join(", ")
  const [rows] = await databasePool.query<StoredScheduleIdRow[]>(
    `SELECT ${idColumn} AS id
       FROM ${databaseTable(table)}
      WHERE relay_id = ?
        AND ${idColumn} IN (${placeholders})`,
    [relayId, ...ids]
  )
  return new Set(rows.map((row) => row.id))
}

export async function importScheduleRun(
  relayId: string,
  run: ScheduleRun,
  now: number
) {
  // updated_at is assigned first so an unchanged run is not reported as changed.
  const [result] = await databasePool.execute<ResultSetHeader>(
    `INSERT INTO ${databaseTable("schedule_run")}
       (id, schedule_id, relay_id, scheduled_at, status, run_json,
        created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE
       updated_at = IF(status <=> VALUES(status)
           AND run_json <=> VALUES(run_json),
         updated_at, VALUES(updated_at)),
       status = IF(relay_id = VALUES(relay_id), VALUES(status), status),
       run_json = IF(relay_id = VALUES(relay_id), VALUES(run_json), run_json)`,
    [
      run.id,
      run.scheduleId,
      relayId,
      run.scheduledAt,
      run.status,
      JSON.stringify(run),
      now,
      now,
    ]
  )
  return result
}
