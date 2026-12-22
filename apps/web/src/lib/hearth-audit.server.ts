import { randomUUID } from "node:crypto"

import type { RowDataPacket } from "mysql2/promise"
import { Clock, Effect, Predicate } from "effect"

import {
  appIdFromFileRoot,
  isRelayFileRoot,
  parseCliRelaySubject,
  relayOperationRetentionMs,
  scopeType,
} from "@workspace/contracts"
import type {
  RelayControlOperation,
  RelayOperationLookup,
} from "@workspace/contracts"

import {
  changesSchema,
  historySection,
  type Change,
  type Section,
} from "@/lib/configuration-history"
import { configurationSummary, type ConfigurationSummary } from "@/lib/activity"
import { Database } from "@/effect/database"
import { RelayUnavailableError } from "@/effect/errors"
import { databaseTable } from "@/lib/database-config"

/**
 * Hearth's audit of changes: who asked for what, on which resource, and how
 * it went. `relayRpc` records every change it sends a Relay. The table also
 * fits changes Hearth makes on its own, which can record themselves the same
 * way as they move onto it.
 */

export type AuditOutcome =
  | "failed"
  | "not_run"
  | "pending"
  | "succeeded"
  | "unknown"

export interface AuditActor {
  readonly kind: "cli" | "system" | "user"
  readonly credentialId: string | null
  readonly userId: string | null
}

export interface AuditTarget {
  readonly id: string
  readonly kind: string
}

export interface AuditEvent {
  readonly action: string
  readonly actor: AuditActor
  readonly details: Readonly<
    Record<string, string | ConfigurationSummary>
  > | null
  readonly errorCode: string | null
  readonly finishedAt: number | null
  readonly id: string
  readonly occurredAt: number
  readonly operationId: string | null
  readonly outcome: AuditOutcome
  readonly relayId: string | null
  readonly target: AuditTarget
}

/**
 * The actor a Relay request's subject names: a user, a CLI credential acting
 * for a user (`cli/<credential>/<user>`), or Hearth itself.
 */
function auditActorForSubject(subject: string | undefined): AuditActor {
  if (!subject) return { credentialId: null, kind: "system", userId: null }
  const cli = parseCliRelaySubject(subject)
  return cli
    ? { credentialId: cli.credentialId, kind: "cli", userId: cli.userId }
    : { credentialId: null, kind: "user", userId: subject }
}

/** The resource a Relay change acts on, read from its payload. */
export function relayChangeTarget(
  relayId: string,
  operation: RelayControlOperation,
  payload: unknown
): AuditTarget {
  const field = (name: string) =>
    Predicate.isObject(payload) &&
    Predicate.isString((payload as Record<string, unknown>)[name])
      ? ((payload as Record<string, unknown>)[name] as string)
      : null
  const nested =
    Predicate.isObject(payload) &&
    Predicate.isObject((payload as Record<string, unknown>).target)
      ? ((payload as Record<string, unknown>).target as Record<string, unknown>)
      : null
  if (
    nested &&
    Predicate.isString(nested.kind) &&
    Predicate.isString(nested.id)
  ) {
    return { id: nested.id, kind: nested.kind }
  }
  // Power, deploying, limits and web routes name their target's kind beside
  // its ID, for every kind alike.
  if (
    operation === "instance.action" ||
    operation === "instance.deploy" ||
    operation === "instance.limits.write" ||
    operation === "instance.network.routes.write"
  ) {
    const kind = field("kind")
    const id = field("id")
    if (id && (kind === "instance" || kind === "app" || kind === "database")) {
      return { id, kind }
    }
  }
  const [area] = operation.split(".")
  if (area === "instance") {
    // File operations take a file root: a game server's, an App's, or the
    // Relay's own host files.
    const id = field("instanceId")
    if (id) {
      const appId = appIdFromFileRoot(id)
      if (appId) return { id: appId, kind: "app" }
      if (isRelayFileRoot(id)) return { id: relayId, kind: "relay" }
      return { id, kind: "instance" }
    }
  }
  if (area === "app") {
    const id = field("appId") ?? field("id")
    if (id) return { id, kind: "app" }
  }
  if (area === "database") {
    const id = field("databaseId") ?? field("id")
    if (id) return { id, kind: "database" }
  }
  return { id: relayId, kind: "relay" }
}

// Only short, non-secret fields that say what a change was, such as the
// power action; payloads can carry file contents and credentials.
function safeDetails(payload: unknown): Record<string, string> | null {
  if (!Predicate.isObject(payload)) return null
  const record = payload as Record<string, unknown>
  const details: Record<string, string> = {}
  for (const key of ["action", "kind", "mode"]) {
    const value = record[key]
    if (Predicate.isString(value) && value.length <= 64) details[key] = value
  }
  return Object.keys(details).length ? details : null
}

/**
 * Records a Relay change as pending, before it's sent. A durable step sends
 * one again under its ID when its Relay never saw it: its record is the one
 * it has, by whoever it first named, and pending again if all that was
 * known of it was that it hadn't run or couldn't be told. What its Relay
 * said of it stays.
 */
export const recordRelayChangeStarted = Effect.fn(
  "audit.recordRelayChangeStarted"
)(function* (input: {
  readonly operation: RelayControlOperation
  readonly operationId: string
  readonly payload: unknown
  readonly relayId: string
  readonly subject: string | undefined
}) {
  const database = yield* Database
  const now = yield* Clock.currentTimeMillis
  const actor = auditActorForSubject(input.subject)
  const target = relayChangeTarget(
    input.relayId,
    input.operation,
    input.payload
  )
  const details = safeDetails(input.payload)
  yield* database.execute(
    "audit.recordRelayChangeStarted",
    `INSERT INTO ${databaseTable("audit_event")}
       (id, occurred_at, actor_kind, actor_user_id, actor_credential_id,
        action, target_kind, target_id, relay_id, operation_id, outcome,
        details)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)
     ON DUPLICATE KEY UPDATE
       finished_at = IF(outcome IN ('not_run', 'unknown'), NULL, finished_at),
       error_code = IF(outcome IN ('not_run', 'unknown'), NULL, error_code),
       outcome = IF(outcome IN ('not_run', 'unknown'), 'pending', outcome)`,
    [
      randomUUID(),
      now,
      actor.kind,
      actor.userId,
      actor.credentialId,
      input.operation,
      target.kind,
      target.id.slice(0, 128),
      input.relayId,
      input.operationId,
      details ? JSON.stringify(details) : null,
    ]
  )
})

/**
 * Gives a pending Relay change its outcome, as whoever sent it or a pass
 * settling what was left pending found it. One its Relay answered,
 * succeeded or failed, is kept as it is, and so is one its Relay withdrew
 * before it ran. One Hearth could only guess at, as not run or unknown,
 * gives way to what is found later: not run to unknown, and both to an
 * answer. A durable step, which sends one change more than once, settles
 * its own (`settleRelayChange`).
 * A failure keeps only its code: error messages can repeat what was sent,
 * such as a password a database refused.
 */
export const recordRelayChangeFinished = Effect.fn(
  "audit.recordRelayChangeFinished"
)(function* (input: {
  readonly errorCode?: string | undefined
  readonly operationId: string
  readonly outcome: Exclude<AuditOutcome, "pending">
}) {
  const database = yield* Database
  const now = yield* Clock.currentTimeMillis
  yield* database.execute(
    "audit.recordRelayChangeFinished",
    `UPDATE ${databaseTable("audit_event")}
        SET outcome = ?, finished_at = ?, error_code = ?
      WHERE operation_id = ?
        AND (outcome = 'pending'
             OR (outcome = 'not_run'
                 AND COALESCE(error_code, '') <> 'operation_withdrawn'
                 AND ? IN ('unknown', 'succeeded', 'failed'))
             OR (outcome = 'unknown' AND ? IN ('succeeded', 'failed')))`,
    [
      input.outcome,
      now,
      input.errorCode?.slice(0, 64) ?? null,
      input.operationId,
      input.outcome,
      input.outcome,
    ]
  )
})

/**
 * What a send's failure says became of its change: whether its Relay ran
 * it, never had it, or can't be told.
 */
export function relayChangeFailure(error: unknown): {
  readonly errorCode?: string
  readonly outcome: "failed" | "not_run" | "succeeded" | "unknown"
} {
  if (!(error instanceof RelayUnavailableError)) return { outcome: "failed" }
  if (error.outcome === "unknown") {
    return {
      ...(error.code ? { errorCode: error.code } : {}),
      outcome: "unknown",
    }
  }
  // It went through; only its reply was lost.
  if (error.code === "result_unavailable") {
    return { errorCode: error.code, outcome: "succeeded" }
  }
  // An error the Relay sent back carries a code. One without came from the
  // connection, before the Relay had the change.
  if (
    !error.code ||
    error.code === "forbidden" ||
    error.code === "operation_withdrawn" ||
    error.code === "relay_paused" ||
    error.code === "operation_refused" ||
    error.code === "too_many_requests"
  ) {
    return {
      ...(error.code ? { errorCode: error.code } : {}),
      outcome: "not_run",
    }
  }
  return { errorCode: error.code, outcome: "failed" }
}

/**
 * Gives a Relay change the outcome its durable step settled on, whatever
 * was written of it before. The step sends one change again under its ID
 * and asks its Relay's journal how an earlier send went, so it alone knows
 * what became of the change: a send's own write says how that send went,
 * and can land after a later one's.
 */
export const settleRelayChange = Effect.fn("audit.settleRelayChange")(
  function* (input: {
    readonly errorCode?: string | undefined
    readonly operationId: string
    readonly outcome: Exclude<AuditOutcome, "pending">
  }) {
    const database = yield* Database
    const now = yield* Clock.currentTimeMillis
    yield* database.execute(
      "audit.settleRelayChange",
      `UPDATE ${databaseTable("audit_event")}
          SET outcome = ?, finished_at = ?, error_code = ?
        WHERE operation_id = ?`,
      [
        input.outcome,
        now,
        input.errorCode?.slice(0, 64) ?? null,
        input.operationId,
      ]
    )
  }
)

// What a Relay's journal says became of a change, when it says: one it
// withdrew before it ran didn't run.
function answeredOutcome(answer: RelayOperationLookup): {
  readonly errorCode?: string
  readonly outcome: "failed" | "not_run" | "succeeded"
} | null {
  if (answer.status === "succeeded") return { outcome: "succeeded" }
  if (answer.status !== "failed") return null
  return {
    errorCode: answer.code,
    outcome: answer.code === "operation_withdrawn" ? "not_run" : "failed",
  }
}

/**
 * Records a Hearth operation that ended: who ran it, on what, and how it
 * went. A failure keeps only its error's tag, as a Relay change's does.
 * One that's Activity's record of its change (`activity`) is shown there
 * in place of the Relay records of the requests it sent.
 */
export const recordOperationAudit = Effect.fn("audit.recordOperation")(
  function* (input: {
    readonly action: string
    readonly activity: boolean
    readonly summary?: ConfigurationSummary | undefined
    readonly actor: AuditActor
    readonly errorCode?: string | undefined
    readonly finishedAt: number
    readonly occurredAt: number
    readonly operationId: string
    readonly outcome: "failed" | "succeeded"
    readonly relayId?: string | null | undefined
    readonly target: AuditTarget
  }) {
    const database = yield* Database
    yield* database.execute(
      "audit.recordOperation",
      `INSERT INTO ${databaseTable("audit_event")}
         (id, occurred_at, finished_at, actor_kind, actor_user_id,
          actor_credential_id, action, target_kind, target_id, relay_id,
          operation_id, outcome, error_code, activity, details)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        randomUUID(),
        input.occurredAt,
        input.finishedAt,
        input.actor.kind,
        input.actor.userId,
        input.actor.credentialId,
        input.action,
        input.target.kind,
        input.target.id.slice(0, 128),
        input.relayId ?? null,
        input.operationId,
        input.outcome,
        input.errorCode?.slice(0, 64) ?? null,
        input.activity,
        input.summary
          ? JSON.stringify({
              configuration: configurationSummary.parse(input.summary),
            })
          : null,
      ]
    )
  }
)

/** One of Hearth's audit records that Activity shows (`activity`). */
export interface ActivityAuditEvent {
  readonly summary: ConfigurationSummary | null
  readonly revision: {
    section: Section
    version: number
    from: number | null
    changes: Change[]
  } | null
  readonly action: string
  readonly actor: AuditActor
  readonly id: string
  /**
   * When its operation ended, by Hearth's clock: after every request it
   * sent ran and every change it made happened. A Relay's clock may say
   * otherwise of its records of those requests.
   */
  readonly occurredAt: number
  /** The run of its operation, which the requests it sent name. */
  readonly operationId: string | null
  readonly relayId: string
  readonly target: AuditTarget
}

/**
 * Which of those records on one Relay someone's Activity reads, as it reads
 * that Relay's audit: everything there, every game server's, or those of
 * the game servers named.
 */
export interface ActivityAuditQuery {
  /** Goes on after this record, or with no ID, from before this time. */
  readonly before?:
    | { readonly id: string | null; readonly occurredAt: number }
    | undefined
  readonly from?: number | undefined
  readonly to?: number | undefined
  readonly limit: number
  readonly relayId: string
  readonly reach:
    | { readonly kind: "relay" }
    | { readonly kind: "servers" }
    | { readonly kind: "server"; readonly ids: ReadonlyArray<string> }
}

interface ActivityAuditRow extends RowDataPacket {
  summary: string | null
  section: string | null
  version: number | null
  restored_from: number | null
  changes: string | null
  action: string
  actor_credential_id: string | null
  actor_kind: AuditActor["kind"]
  actor_user_id: string | null
  finished_at: number | string
  id: string
  operation_id: string | null
  relay_id: string
  target_id: string
  target_kind: string
}

/**
 * The newest records Activity shows that a query reaches on its Relay, by
 * when each operation ended, newest first: one statement that walks
 * `audit_event_activity_idx` back from the newest on that Relay and stops
 * at the limit.
 */
export const listActivityAuditEvents = Effect.fn("audit.listActivity")(
  function* (query: ActivityAuditQuery) {
    const { reach } = query
    if (reach.kind === "server" && reach.ids.length === 0) return []
    const database = yield* Database
    const rows = yield* database.queryRows<ActivityAuditRow>(
      "audit.listActivity",
      `SELECT id, finished_at, actor_kind, actor_user_id,
              actor_credential_id, action, a.target_kind, a.target_id, a.relay_id,
              JSON_UNQUOTE(JSON_EXTRACT(a.details,'$.configuration')) AS summary,
              a.operation_id, r.version, r.section, r.restored_from,
              CAST(r.changes AS CHAR) AS changes
         FROM ${databaseTable("audit_event")} a
         LEFT JOIN ${databaseTable("configuration_revision")} r ON r.operation_id=a.operation_id AND r.confirmed=1
        WHERE activity = 1 AND a.relay_id = ?
          ${
            query.before === undefined
              ? ""
              : query.before.id === null
                ? "AND finished_at < ?"
                : "AND finished_at <= ? AND (finished_at < ? OR id < ?)"
          }
          ${query.from === undefined ? "" : "AND finished_at >= ?"}
          ${query.to === undefined ? "" : "AND finished_at <= ?"}
          ${reach.kind === "relay" ? "" : "AND a.target_kind = ?"}
          ${
            reach.kind === "server"
              ? `AND a.target_id IN (${reach.ids.map(() => "?").join(", ")})`
              : ""
          }
        ORDER BY finished_at DESC, id DESC
        LIMIT ?`,
      [
        query.relayId,
        ...(query.before === undefined
          ? []
          : query.before.id === null
            ? [query.before.occurredAt]
            : [
                query.before.occurredAt,
                query.before.occurredAt,
                query.before.id,
              ]),
        ...(query.from === undefined ? [] : [query.from]),
        ...(query.to === undefined ? [] : [query.to]),
        ...(reach.kind === "relay" ? [] : [scopeType("server")]),
        ...(reach.kind === "server" ? reach.ids : []),
        Math.max(query.limit, 1),
      ]
    )
    return rows.map((row): ActivityAuditEvent => ({
      summary: row.summary
        ? configurationSummary.parse(JSON.parse(row.summary))
        : null,
      revision:
        row.version && row.changes
          ? {
              section: historySection.parse(row.section),
              version: row.version,
              from: row.restored_from,
              changes: changesSchema.parse(JSON.parse(row.changes)),
            }
          : null,
      action: row.action,
      actor: {
        credentialId: row.actor_credential_id,
        kind: row.actor_kind,
        userId: row.actor_user_id,
      },
      id: row.id,
      occurredAt: Number(row.finished_at),
      operationId: row.operation_id,
      relayId: row.relay_id,
      target: { id: row.target_id, kind: row.target_kind },
    }))
  }
)

interface ActivityRunRow extends RowDataPacket {
  operation_id: string
  relay_id: string
  target_id: string
  target_kind: string
}

/**
 * Of some operation runs, those Activity shows by Hearth's record, with
 * the Relay and the target each was on, whenever it happened: a Relay's
 * record of a request one of them sent is left out wherever it falls, as
 * the run is shown once by Hearth's. By `audit_event_operation_unique`.
 */
export const findActivityRuns = Effect.fn("audit.findActivityRuns")(function* (
  operationIds: ReadonlyArray<string>
) {
  const database = yield* Database
  const runs = new Map<
    string,
    { readonly relayId: string; readonly target: AuditTarget }
  >()
  const unique = [...new Set(operationIds)]
  for (let start = 0; start < unique.length; start += 500) {
    const batch = unique.slice(start, start + 500)
    const rows = yield* database.queryRows<ActivityRunRow>(
      "audit.findActivityRuns",
      `SELECT operation_id, relay_id, target_kind, target_id
           FROM ${databaseTable("audit_event")}
          WHERE operation_id IN (${batch.map(() => "?").join(", ")})
            AND activity = 1 AND relay_id IS NOT NULL`,
      batch
    )
    for (const row of rows) {
      runs.set(row.operation_id, {
        relayId: row.relay_id,
        target: { id: row.target_id, kind: row.target_kind },
      })
    }
  }
  return runs
})

interface PendingRow extends RowDataPacket {
  id: string
  occurred_at: number | string
  operation_id: string
}

const RECONCILE_PAGE = 200
// A Relay forgets a change a while after it finishes. Past that, less a
// margin for the two clocks, its not knowing one says nothing.
const RELAY_REMEMBERS_MS = relayOperationRetentionMs - 24 * 60 * 60_000

/**
 * Settles changes left pending on a Relay, such as by a Hearth restart, by
 * asking the Relay how each went. Changes younger than `olderThan` may still
 * be awaited by this process and are left alone. Returns how many it couldn't
 * settle yet, because they're still running or the Relay didn't answer.
 */
export const reconcilePendingRelayChanges = Effect.fn(
  "audit.reconcilePendingRelayChanges"
)(function* (
  relayId: string,
  olderThan: number,
  lookup: (operationId: string) => Effect.Effect<RelayOperationLookup, unknown>
) {
  const database = yield* Database
  const now = yield* Clock.currentTimeMillis
  let unsettled = 0
  let after: { readonly id: string; readonly occurredAt: number } | null = null
  while (true) {
    const rows: ReadonlyArray<PendingRow> =
      yield* database.queryRows<PendingRow>(
        "audit.pendingRelayChanges",
        `SELECT id, occurred_at, operation_id
         FROM ${databaseTable("audit_event")}
        WHERE relay_id = ? AND outcome = 'pending' AND occurred_at < ?
          ${after ? "AND (occurred_at > ? OR (occurred_at = ? AND id > ?))" : ""}
        ORDER BY occurred_at, id
        LIMIT ${RECONCILE_PAGE}`,
        [
          relayId,
          olderThan,
          ...(after ? [after.occurredAt, after.occurredAt, after.id] : []),
        ]
      )
    for (const row of rows) {
      const answer = yield* lookup(row.operation_id).pipe(Effect.option)
      if (answer._tag === "None" || answer.value.status === "running") {
        unsettled += 1
        continue
      }
      const outcome = answer.value
      const remembered = Number(row.occurred_at) > now - RELAY_REMEMBERS_MS
      yield* recordRelayChangeFinished({
        operationId: row.operation_id,
        ...(answeredOutcome(outcome) ??
          (outcome.status === "unknown" && remembered
            ? { outcome: "not_run" as const }
            : { outcome: "unknown" as const })),
      })
    }
    const last = rows.at(-1)
    if (rows.length < RECONCILE_PAGE || !last) return unsettled
    after = { id: last.id, occurredAt: Number(last.occurred_at) }
  }
})

interface AuditRow extends RowDataPacket {
  action: string
  actor_credential_id: string | null
  actor_kind: AuditActor["kind"]
  actor_user_id: string | null
  details: unknown
  error_code: string | null
  finished_at: number | string | null
  id: string
  occurred_at: number | string
  operation_id: string | null
  outcome: AuditOutcome
  relay_id: string | null
  target_id: string
  target_kind: string
}

/** The newest audit events, optionally for one target, newest first. */
export const listAuditEvents = Effect.fn("audit.list")(function* (options: {
  readonly limit: number
  readonly target?: AuditTarget
}) {
  const database = yield* Database
  const rows = yield* database.queryRows<AuditRow>(
    "audit.list",
    `SELECT * FROM ${databaseTable("audit_event")}
      ${options.target ? "WHERE target_kind = ? AND target_id = ?" : ""}
      ORDER BY occurred_at DESC, id DESC
      LIMIT ?`,
    [
      ...(options.target ? [options.target.kind, options.target.id] : []),
      Math.min(Math.max(options.limit, 1), 500),
    ]
  )
  return rows.map((row): AuditEvent => ({
    action: row.action,
    actor: {
      credentialId: row.actor_credential_id,
      kind: row.actor_kind,
      userId: row.actor_user_id,
    },
    details: Predicate.isObject(row.details)
      ? (row.details as Record<string, string | ConfigurationSummary>)
      : null,
    errorCode: row.error_code,
    finishedAt: row.finished_at === null ? null : Number(row.finished_at),
    id: row.id,
    occurredAt: Number(row.occurred_at),
    operationId: row.operation_id,
    outcome: row.outcome,
    relayId: row.relay_id,
    target: { id: row.target_id, kind: row.target_kind },
  }))
})
