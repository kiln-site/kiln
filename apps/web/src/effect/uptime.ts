import type { RowDataPacket } from "mysql2/promise"
import { Clock, Effect } from "effect"

import { Database, type DatabaseTransaction } from "@/effect/database"
import { retryDeadlocks } from "@/effect/database-deadlocks"
import { ResourceNotFoundError } from "@/effect/errors"
import { databaseTable } from "@/lib/database-config"
import { publishRealtimeChange } from "@/lib/realtime-source.server"
import {
  dayMs,
  hourMs,
  uptimeDays,
  uptimeDefaults,
  uptimeHours,
  uptimePreferenceDefaults,
  uptimePreferencesSchema,
  uptimeSettingsSchema,
  type UptimeBucket,
  type UptimePreferences,
  type UptimeSettings,
  type UptimeState,
  type UptimeVantage,
} from "@/lib/uptime"
import type { UptimeStanding } from "@/uptime/decisions"

const monitorTable = databaseTable("uptime_monitor")
const stateTable = databaseTable("uptime_state")
const bucketTable = databaseTable("uptime_bucket")
const settingTable = databaseTable("setting")
const preferencesKey = "uptime"

/** Why an App nobody may check from outside isn't checked. */
export const notCovered = "No other Relay can check it"

/** Why an App without a web route isn't checked. */
export const noDomain = "It has no domain"

// Hours are for the last day's chart, and days for a year's uptime.
const keepHoursMs = 8 * dayMs
const keepDaysMs = 400 * dayMs

/** How an App or a Relay stands, and where and from where it was checked. */
export interface UptimeRecord extends UptimeStanding {
  readonly checkedAt: number
  readonly instanceId: string
  /** An App's Relay, or the Relay itself. */
  readonly relayId: string
  /** Whether an App has a web route to check. */
  readonly routed: boolean
  /** Empty for a Relay, which Hearth checks over its own connection. */
  readonly url: string
  readonly vantages: ReadonlyArray<UptimeVantage>
}

/** What one check adds to an instance's history. */
export interface UptimeCounts {
  readonly down: number
  readonly latencyMs: number | null
  readonly up: number
}

/** Has every open tab that shows uptime load it again. */
export function publishUptimeChange() {
  publishRealtimeChange({
    audience: { kind: "authenticated" },
    topics: ["uptime"],
    type: "hearth.invalidate",
  })
}

interface MonitorRow extends RowDataPacket {
  instance_id: string
  enabled: number
  expected_status: number | null
  failures: number | null
  interval_seconds: number | null
  path: string | null
  revision: number
}

/** How an App is checked, which every change numbers anew. */
export interface UptimeMonitor {
  /** 0 until someone changes them. */
  readonly revision: number
  readonly settings: UptimeSettings
}

function readSettings(row: MonitorRow): UptimeSettings {
  const read = uptimeSettingsSchema.safeParse({
    enabled: Boolean(row.enabled),
    expectedStatus: row.expected_status,
    failures: row.failures,
    intervalSeconds: row.interval_seconds,
    path: row.path,
  })
  return read.success
    ? read.data
    : { ...uptimeDefaults, enabled: Boolean(row.enabled) }
}

/** How the Apps whose checks someone changed are checked, by App. */
export const uptimeMonitorsEffect = Effect.fnUntraced(function* () {
  const database = yield* Database
  const rows = yield* database.queryRows<MonitorRow>(
    "uptime.settings",
    `SELECT instance_id, enabled, path, expected_status, interval_seconds,
            failures, revision
       FROM ${monitorTable}`
  )
  return new Map(
    rows.map((row): [string, UptimeMonitor] => [
      row.instance_id,
      { revision: row.revision, settings: readSettings(row) },
    ])
  )
})

interface PreferencesRow extends RowDataPacket {
  setting_value: unknown
}

function readPreferences(value: unknown): UptimePreferences {
  if (value === null || value === undefined) return uptimePreferenceDefaults
  // MariaDB gives JSON as text.
  const saved: unknown = typeof value === "string" ? JSON.parse(value) : value
  const read = uptimePreferencesSchema.safeParse(saved)
  // Nobody who can't be read has said Kiln's Relays may check for them.
  return read.success
    ? read.data
    : { ...uptimePreferenceDefaults, kilnRelays: false }
}

/** How someone wants the Apps they own checked. */
export const uptimePreferencesEffect = Effect.fn("uptime.preferences")(
  function* (userId: string) {
    const database = yield* Database
    const [row] = yield* database.queryRows<PreferencesRow>(
      "uptime.preferences",
      `SELECT setting_value FROM ${settingTable}
        WHERE user_id = ? AND setting_key = ?`,
      [userId, preferencesKey]
    )
    return readPreferences(row?.setting_value)
  }
)

/** Changes these and leaves the others as they are. One at a time a person. */
export const saveUptimePreferencesEffect = Effect.fn("uptime.savePreferences")(
  function* (userId: string, change: Partial<UptimePreferences>) {
    const database = yield* Database
    const saved = yield* uptimePreferencesEffect(userId)
    const now = yield* Clock.currentTimeMillis
    yield* database.execute(
      "uptime.savePreferences",
      `INSERT INTO ${settingTable}
         (id, user_id, setting_key, setting_value, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value),
         updated_at = VALUES(updated_at)`,
      [
        crypto.randomUUID(),
        userId,
        preferencesKey,
        JSON.stringify({ ...saved, ...change }),
        now,
        now,
      ]
    )
  }
)

/** Whose Relays check an App, and how they want it done. */
export interface UptimeOwner {
  /** Null when neither the App nor its Relay is anyone's. */
  readonly ownerId: string | null
  readonly preferences: UptimePreferences
}

export const nobodysUptime: UptimeOwner = {
  ownerId: null,
  preferences: uptimePreferenceDefaults,
}

/** Every App's owner, or its Relay's when it has none, by App. */
export const uptimeOwnersEffect = Effect.fnUntraced(function* () {
  const database = yield* Database
  const rows = yield* database.queryRows<
    PreferencesRow & { app_id: string; owner_id: string | null }
  >(
    "uptime.owners",
    `SELECT app.app_id, COALESCE(app.owner_id, relay.created_by) AS owner_id,
            setting.setting_value
       FROM ${databaseTable("app")} app
       JOIN ${databaseTable("relay")} relay ON relay.id = app.relay_id
       LEFT JOIN ${settingTable} setting
         ON setting.user_id = COALESCE(app.owner_id, relay.created_by)
        AND setting.setting_key = ?`,
    [preferencesKey]
  )
  return new Map(
    rows.map((row): [string, UptimeOwner] => [
      row.app_id,
      {
        ownerId: row.owner_id,
        preferences: readPreferences(row.setting_value),
      },
    ])
  )
})

/**
 * Changes these of how an App is checked and leaves the others as they are,
 * so one person's change never undoes another's opting out. Turned off, it stands nowhere. Turned on, it
 * waits, without an address, for the worker to check or forget it. Asked for
 * something else, it waits too: what one path answered says nothing of another.
 */
export const saveUptimeSettingsEffect = Effect.fn("uptime.saveSettings")(
  function* (
    { appId, relayId }: { readonly appId: string; readonly relayId: string },
    change: Partial<UptimeSettings>
  ) {
    const database = yield* Database
    const now = yield* Clock.currentTimeMillis
    yield* database.transaction("uptime.saveSettings", (tx) =>
      Effect.gen(function* () {
        // Whoever asks may manage Apps on this Relay, not any App they name.
        const found = yield* tx.queryRows(
          `SELECT app_id FROM ${databaseTable("app")}
            WHERE relay_id = ? AND app_id = ? LOCK IN SHARE MODE`,
          [relayId, appId]
        )
        if (!found.length)
          return yield* ResourceNotFoundError.make({
            message: "App not found",
            resource: "app",
          })
        const [row] = yield* tx.queryRows<MonitorRow>(
          `SELECT instance_id, enabled, path, expected_status,
                  interval_seconds, failures, revision
             FROM ${monitorTable} WHERE instance_id = ? FOR UPDATE`,
          [appId]
        )
        const saved = row ? readSettings(row) : uptimeDefaults
        const settings = { ...saved, ...change }
        yield* tx.execute(
          `INSERT INTO ${monitorTable}
             (instance_id, enabled, path, expected_status, interval_seconds,
              failures, revision, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, 1, ?)
           ON DUPLICATE KEY UPDATE enabled = VALUES(enabled),
             path = VALUES(path), expected_status = VALUES(expected_status),
             interval_seconds = VALUES(interval_seconds),
             failures = VALUES(failures), revision = revision + 1,
             updated_at = VALUES(updated_at)`,
          [
            appId,
            settings.enabled ? 1 : 0,
            settings.path,
            settings.expectedStatus,
            settings.intervalSeconds,
            settings.failures,
            now,
          ]
        )
        // After the settings, which `recordUptimeEffect` locks first too.
        if (
          saved.path !== settings.path ||
          saved.expectedStatus !== settings.expectedStatus
        )
          yield* tx.execute(
            `UPDATE ${stateTable}
                SET state = 'unknown', detail = NULL, since = ?, failures = 0,
                    failing_since = NULL, up_at = NULL, latency_ms = NULL,
                    vantages = '[]', checked_at = 0
              WHERE instance_id = ?`,
            [now, appId]
          )
        if (settings.enabled)
          yield* tx.execute(
            `INSERT IGNORE INTO ${stateTable}
               (instance_id, relay_id, routed, url, state, since, failures,
                vantages, checked_at)
             VALUES (?, '', 1, '', 'unknown', ?, 0, '[]', 0)`,
            [appId, now]
          )
        else
          yield* tx.execute(`DELETE FROM ${stateTable} WHERE instance_id = ?`, [
            appId,
          ])
      })
    )
  },
  retryDeadlocks
)

interface StateRow extends RowDataPacket {
  instance_id: string
  checked_at: number | string
  detail: string | null
  failing_since: number | string | null
  failures: number
  latency_ms: number | null
  relay_id: string
  routed: number
  since: number | string
  state: UptimeState
  up_at: number | string | null
  url: string
  vantages: Array<UptimeVantage> | string
}

const when = (value: number | string | null) =>
  value === null ? null : Number(value)

/** How every checked App stands, or every Relay, or one of them, by its ID. */
export const uptimeRecordsEffect = Effect.fnUntraced(function* (
  of: "apps" | "relays",
  instanceId?: string
) {
  const database = yield* Database
  const rows = yield* database.queryRows<StateRow>(
    "uptime.records",
    `SELECT instance_id, relay_id, routed, url, state, detail, since, failures,
            failing_since, up_at, latency_ms, vantages, checked_at
       FROM ${stateTable}
      WHERE instance_id ${of === "relays" ? "=" : "<>"} relay_id${
        instanceId === undefined ? "" : " AND instance_id = ?"
      }`,
    instanceId === undefined ? [] : [instanceId]
  )
  return new Map(
    rows.map((row) => [
      row.instance_id,
      {
        checkedAt: Number(row.checked_at),
        detail: row.detail,
        failingSince: when(row.failing_since),
        failures: row.failures,
        instanceId: row.instance_id,
        latencyMs: row.latency_ms,
        relayId: row.relay_id,
        routed: Boolean(row.routed),
        since: Number(row.since),
        state: row.state,
        upAt: when(row.up_at),
        url: row.url,
        // MariaDB gives JSON as text.
        vantages:
          typeof row.vantages === "string"
            ? (JSON.parse(row.vantages) as Array<UptimeVantage>)
            : row.vantages,
      } satisfies UptimeRecord,
    ])
  )
})

// MySQL takes 65,535 values in a statement, which a few thousand Apps exceed.
const recordsPerStatement = 500
const bucketsPerStatement = 5_000

type FoundUptime = UptimeRecord & {
  readonly counts: UptimeCounts
  /** Of the settings an App was checked by. A Relay has none. */
  readonly revision?: number
}

/**
 * Keeps what one round of checks found, all of it or none, other than of Apps
 * whose settings changed since: a check counts only for those it was made by.
 */
export const recordUptimeEffect = Effect.fnUntraced(function* (
  records: ReadonlyArray<FoundUptime>
) {
  if (!records.length) return
  const database = yield* Database
  yield* database.transaction("uptime.record", (tx) =>
    Effect.gen(function* () {
      for (let at = 0; at < records.length; at += recordsPerStatement)
        yield* recordSome(tx, records.slice(at, at + recordsPerStatement))
    })
  )
}, retryDeadlocks)

// Failures count only once there are enough to call something down, so all but
// the last happened earlier, evenly spread since the first.
const failedAt = ({ checkedAt, counts, failingSince }: FoundUptime) =>
  Array.from({ length: counts.down }, (_, index) =>
    index === counts.down - 1
      ? checkedAt
      : Math.round(
          (failingSince ?? checkedAt) +
            ((checkedAt - (failingSince ?? checkedAt)) * index) /
              (counts.down - 1)
        )
  )

const recordSome = Effect.fnUntraced(function* (
  tx: DatabaseTransaction,
  found: ReadonlyArray<FoundUptime>
) {
  // Held until this commits, so settings saved meanwhile come after it.
  const revisions = new Map(
    (yield* tx.queryRows<
      Pick<MonitorRow, "instance_id" | "revision"> & RowDataPacket
    >(
      `SELECT instance_id, revision FROM ${monitorTable}
        WHERE instance_id IN (${found.map(() => "?").join(", ")})
        LOCK IN SHARE MODE`,
      found.map(({ instanceId }) => instanceId)
    )).map((row) => [row.instance_id, row.revision])
  )
  const records = found.filter(
    ({ instanceId, revision }) =>
      revision === undefined || revision === (revisions.get(instanceId) ?? 0)
  )
  if (!records.length) return
  yield* tx.execute(
    `INSERT INTO ${stateTable}
       (instance_id, relay_id, routed, url, state, detail, since, failures,
        failing_since, up_at, latency_ms, vantages, checked_at)
     VALUES ${records.map(() => "(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").join(", ")}
     ON DUPLICATE KEY UPDATE relay_id = VALUES(relay_id),
       routed = VALUES(routed),
       url = VALUES(url), state = VALUES(state), detail = VALUES(detail),
       since = VALUES(since), failures = VALUES(failures),
       failing_since = VALUES(failing_since), up_at = VALUES(up_at),
       latency_ms = VALUES(latency_ms), vantages = VALUES(vantages),
       checked_at = VALUES(checked_at)`,
    records.flatMap((record) => [
      record.instanceId,
      record.relayId,
      record.routed ? 1 : 0,
      record.url,
      record.state,
      record.detail,
      record.since,
      record.failures,
      record.failingSince,
      record.upAt,
      record.latencyMs,
      JSON.stringify(record.vantages),
      record.checkedAt,
    ])
  )
  const buckets = records.flatMap((record) => {
    const { checkedAt, counts, instanceId } = record
    const failed = failedAt(record)
    return (
      [
        ["hour", hourMs],
        ["day", dayMs],
      ] as const
    ).flatMap(([span, length]) => {
      const startOf = (at: number) => at - (at % length)
      const down = new Map<number, number>()
      for (const at of failed)
        down.set(startOf(at), (down.get(startOf(at)) ?? 0) + 1)
      const rows = [...down].map(([startsAt, failures]) => [
        instanceId,
        span,
        startsAt,
        0,
        failures,
        0,
        0,
      ])
      if (counts.up)
        rows.push([
          instanceId,
          span,
          startOf(checkedAt),
          counts.up,
          0,
          counts.latencyMs ?? 0,
          counts.latencyMs === null ? 0 : 1,
        ])
      return rows
    })
  })
  for (let at = 0; at < buckets.length; at += bucketsPerStatement) {
    const some = buckets.slice(at, at + bucketsPerStatement)
    yield* tx.execute(
      `INSERT INTO ${bucketTable}
         (instance_id, span, starts_at, up_checks, down_checks, latency_ms_sum,
          latency_checks)
       VALUES ${some.map(() => "(?, ?, ?, ?, ?, ?, ?)").join(", ")}
       ON DUPLICATE KEY UPDATE up_checks = up_checks + VALUES(up_checks),
         down_checks = down_checks + VALUES(down_checks),
         latency_ms_sum = latency_ms_sum + VALUES(latency_ms_sum),
         latency_checks = latency_checks + VALUES(latency_checks)`,
      some.flat()
    )
  }
})

/** Forgets how Apps stood that opted out. */
export const forgetUptimeRecordsEffect = Effect.fnUntraced(function* (
  instanceIds: ReadonlyArray<string>
) {
  if (!instanceIds.length) return
  const database = yield* Database
  yield* database.execute(
    "uptime.forget",
    `DELETE FROM ${stateTable}
      WHERE instance_id IN (${instanceIds.map(() => "?").join(", ")})`,
    [...instanceIds]
  )
})

interface BucketRow extends RowDataPacket {
  instance_id: string
  down_checks: number
  latency_checks: number
  latency_ms_sum: number | string
  span: "day" | "hour"
  starts_at: number | string
  up_checks: number
}

/** The last day's hours and the last month's days of these instances. */
export const uptimeHistoryEffect = Effect.fn("uptime.history")(function* (
  instanceIds: ReadonlyArray<string>
) {
  const history = new Map<
    string,
    { days: Array<UptimeBucket>; hours: Array<UptimeBucket> }
  >()
  if (!instanceIds.length) return history
  const database = yield* Database
  const now = yield* Clock.currentTimeMillis
  const rows = yield* database.queryRows<BucketRow>(
    "uptime.history",
    `SELECT instance_id, span, starts_at, up_checks, down_checks, latency_ms_sum,
            latency_checks
       FROM ${bucketTable}
      WHERE instance_id IN (${instanceIds.map(() => "?").join(", ")})
        AND ((span = 'hour' AND starts_at > ?) OR (span = 'day' AND starts_at > ?))
      ORDER BY starts_at`,
    [...instanceIds, now - uptimeHours * hourMs, now - uptimeDays * dayMs]
  )
  for (const row of rows) {
    const past = history.get(row.instance_id) ?? { days: [], hours: [] }
    history.set(row.instance_id, past)
    past[row.span === "day" ? "days" : "hours"].push({
      down: row.down_checks,
      latencyMs: row.latency_checks
        ? Math.round(Number(row.latency_ms_sum) / row.latency_checks)
        : null,
      startsAt: Number(row.starts_at),
      up: row.up_checks,
    })
  }
  return history
})

/** Forgets everything about the uptime of instances being deleted. */
export const removeUptime = Effect.fnUntraced(function* (
  transaction: DatabaseTransaction,
  instanceIds: ReadonlyArray<string>
) {
  if (!instanceIds.length) return
  for (const table of [monitorTable, stateTable, bucketTable])
    yield* transaction.execute(
      `DELETE FROM ${table}
        WHERE instance_id IN (${instanceIds.map(() => "?").join(", ")})`,
      [...instanceIds]
    )
})

/** Forgets everything about a deleted App's uptime. */
export const deleteUptimeEffect = Effect.fn("uptime.delete")(function* (
  appId: string
) {
  const database = yield* Database
  yield* database.transaction("uptime.delete", (transaction) =>
    removeUptime(transaction, [appId])
  )
})

/** Apps that are the copy a move or a copy is making. */
export const copiesBeingMadeEffect = Effect.fnUntraced(function* () {
  const database = yield* Database
  const rows = yield* database.queryRows<
    RowDataPacket & { destination_id: string }
  >(
    "uptime.copies",
    `SELECT destination_id FROM ${databaseTable("resource_migration")}
      WHERE state IN ('running', 'cancelling') AND kind = 'app'`
  )
  return new Set(rows.map((row) => row.destination_id))
})

/**
 * Has a move's copy checked as the App it replaces is, which keeps its own
 * settings for as long as it's there. Asked again, whichever changed last
 * stands. The copy needs them before its web routes: a move cut short leaves
 * it with those, and one that opted out must stay out.
 */
export const copyUptimeSettingsEffect = Effect.fn("uptime.copySettings")(
  function* (fromId: string, toId: string) {
    const database = yield* Database
    yield* database.transaction("uptime.copySettings", (tx) =>
      Effect.gen(function* () {
        yield* tx.execute(
          `DELETE copy FROM ${monitorTable} copy
             JOIN ${monitorTable} old ON old.instance_id = ?
            WHERE copy.instance_id = ? AND copy.updated_at < old.updated_at`,
          [fromId, toId]
        )
        yield* tx.execute(
          `INSERT IGNORE INTO ${monitorTable}
             (instance_id, enabled, path, expected_status, interval_seconds,
              failures, revision, updated_at)
           SELECT ?, enabled, path, expected_status, interval_seconds,
                  failures, revision, updated_at
             FROM ${monitorTable} WHERE instance_id = ?`,
          [toId, fromId]
        )
      })
    )
  },
  retryDeadlocks
)

/**
 * Gives a moved App's copy the uptime history of the App it replaces, and how
 * its address stood: one that stops answering as it moves did answer before.
 * That the old one was stopped says nothing of the copy. With the old one's
 * domains it's checked at their address from the start, even if its Relay goes
 * away before saying so; without, it rests until it has one.
 */
export const moveUptimeEffect = Effect.fn("uptime.move")(function* (
  fromId: string,
  { id: toId, relayId }: { readonly id: string; readonly relayId: string },
  routed: boolean
) {
  const database = yield* Database
  yield* database.execute(
    "uptime.move",
    `UPDATE IGNORE ${bucketTable} SET instance_id = ? WHERE instance_id = ?`,
    [toId, fromId]
  )
  yield* database.execute(
    "uptime.move",
    // The state last, which the others go by.
    `UPDATE IGNORE ${stateTable}
        SET instance_id = ?, relay_id = ?, ${
          routed
            ? `routed = 1, detail = IF(state = 'paused', NULL, detail),
               since = IF(state = 'paused', ?, since),
               checked_at = IF(state = 'paused', 0, checked_at),
               state = IF(state = 'paused', 'unknown', state)`
            : `routed = 0, detail = '${noDomain}', failures = 0,
               failing_since = NULL, latency_ms = NULL, vantages = '[]',
               since = IF(state = 'paused', since, ?), state = 'paused'`
        }
      WHERE instance_id = ?`,
    [toId, relayId, yield* Clock.currentTimeMillis, fromId]
  )
  yield* database.execute(
    "uptime.move",
    `DELETE FROM ${stateTable} WHERE instance_id = ?`,
    [fromId]
  )
})

/** Forgets history past its keeping. */
export const pruneUptimeEffect = Effect.fn("uptime.prune")(function* () {
  const database = yield* Database
  const now = yield* Clock.currentTimeMillis
  yield* database.execute(
    "uptime.prune",
    `DELETE FROM ${bucketTable}
      WHERE (span = 'hour' AND starts_at < ?) OR (span = 'day' AND starts_at < ?)`,
    [now - keepHoursMs, now - keepDaysMs]
  )
  // A check that was under way as its App or Relay was deleted is kept after.
  const orphans = yield* database.queryRows<
    RowDataPacket & { instance_id: string }
  >(
    "uptime.orphans",
    `SELECT kept.instance_id
       FROM (SELECT instance_id FROM ${bucketTable}
              UNION SELECT instance_id FROM ${stateTable}) kept
      WHERE NOT EXISTS (SELECT 1 FROM ${databaseTable("app")} app
                         WHERE app.app_id = kept.instance_id)
        AND NOT EXISTS (SELECT 1 FROM ${databaseTable("relay")} relay
                         WHERE relay.id = kept.instance_id)`
  )
  yield* database.transaction("uptime.prune", (transaction) =>
    removeUptime(
      transaction,
      orphans.map((row) => row.instance_id)
    )
  )
})
