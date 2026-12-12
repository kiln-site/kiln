import { randomUUID } from "node:crypto"
import {
  parseCliRelaySubject,
  type ServiceResourceLimits,
} from "@workspace/contracts"
import { Clock, Effect } from "effect"
import type { RowDataPacket } from "mysql2/promise"
import { Database } from "@/effect/database"
import { InvalidRequestError } from "@/effect/errors"
import { developmentBypassUserId } from "@/lib/development-bypass"
import { databaseTable } from "@/lib/database-config"
import { CurrentOperation, type Asker } from "@/operations/operation"
import {
  applyChanges,
  changesSchema,
  differences,
  fieldsSchema,
  type Fields,
  type Section,
} from "./configuration-history"

export interface HistoryTarget {
  id: string
  kind: "app" | "database" | "server" | "relay"
  relayId: string
}

export interface RestoreGuard {
  expected: Fields
  version: number
  head: number
}

export function serviceFields(
  services: Record<string, ServiceResourceLimits>
): Fields {
  return Object.fromEntries(
    Object.entries(services).flatMap(([service, limits]) => [
      [service + "/memoryBytes", limits.memoryBytes],
      [service + "/cpuMillis", limits.cpuMillis],
    ])
  )
}

export function servicesFromFields(fields: Fields) {
  const services = new Map<string, ServiceResourceLimits>()
  for (const [path, value] of Object.entries(fields)) {
    const [service, key] = path.split("/")
    if (
      !service ||
      (key !== "cpuMillis" && key !== "memoryBytes") ||
      typeof value !== "number"
    )
      continue
    const limits = services.get(service) ?? {
      cpuMillis: null,
      memoryBytes: null,
    }
    limits[key] = value
    services.set(service, limits)
  }
  return Object.fromEntries(services)
}

const stream = "target_id=? AND target_kind=? AND relay_id=? AND section=?"
const key = (target: HistoryTarget, section: Section) => [
  target.id,
  target.kind,
  target.relayId,
  section,
]
const table = () => databaseTable("configuration_revision")

interface Row extends RowDataPacket {
  version: number
  operation_id: string
  occurred_at: number | string
  checkpoint_name: string | null
  actor_id: string
  actor_name: string | null
  source: string
  restored_from: number | null
  changes: string
  snapshot: string | null
  confirmed: number
}

export const staleConfiguration = () =>
  new InvalidRequestError({
    message:
      "These settings have changed. Refresh history and review the changes again.",
  })

// The section's write lane is already held. Persist the reversible part
// before contacting a Relay. If a reply or confirmation was lost, reconcile
// the proposal against the next authoritative read under this same lane.
const prepareRevision = Effect.fn("Configuration.prepare")(function* (
  asker: Asker,
  target: HistoryTarget,
  section: Section,
  before: Fields,
  after: Fields,
  restore?: RestoreGuard
) {
  const db = yield* Database
  const operation = yield* CurrentOperation
  if (!operation)
    return yield* Effect.die(
      new Error("Configuration changes require an operation")
    )
  const args = key(target, section)
  const [last] = yield* db.queryRows<Row>(
    "configuration.head",
    `SELECT version, confirmed, operation_id, CAST(changes AS CHAR) AS changes
         FROM ${table()} WHERE ${stream} ORDER BY version DESC LIMIT 1`,
    args
  )
  let head = last?.version ?? 0
  if (last && !last.confirmed) {
    const landed = changesSchema
      .parse(JSON.parse(last.changes))
      .every((c) => (before[c.path] ?? null) === c.after)
    yield* db.execute(
      "configuration.reconcile",
      landed
        ? `UPDATE ${table()} SET confirmed=1 WHERE operation_id=?`
        : `DELETE FROM ${table()} WHERE operation_id=? AND confirmed=0`,
      [last.operation_id]
    )
    if (!landed) head--
  }
  if (restore && restore.head !== head) return yield* staleConfiguration()
  const now = yield* Clock.currentTimeMillis
  const append = (previous: Fields, next: Fields, observed: boolean) => {
    const changes = differences(previous, next)
    if (!changes.length) return Effect.succeed(false)
    const version = ++head
    return db
      .execute(
        "configuration.stage",
        `INSERT INTO ${table()}
          (target_id, target_kind, relay_id, section, version, operation_id,
           actor_id, source, occurred_at, restored_from, changes, snapshot, confirmed)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          ...args,
          version,
          observed ? randomUUID() : operation.id,
          observed ? "" : asker.person.id,
          observed
            ? "observed"
            : parseCliRelaySubject(asker.subject)
              ? "cli"
              : "web",
          now,
          observed ? null : (restore?.version ?? null),
          JSON.stringify(changes),
          (version - 1) % 50 === 0 ? JSON.stringify(previous) : null,
          observed ? 1 : 0,
        ]
      )
      .pipe(Effect.as(true))
  }
  // Changes made outside the tracked operations must be their own version.
  // Otherwise reverting the next edit could restore an unrelated older value.
  if (head) {
    const previous =
      restore?.expected ?? (yield* revisionAt(target, section, head)).fields
    const drift = yield* append(previous, before, true)
    if (drift && restore) return yield* staleConfiguration()
  }
  return {
    insert: append(before, after, false),
    confirm: db
      .execute(
        "configuration.confirm",
        `UPDATE ${table()} SET confirmed=1 WHERE operation_id=?`,
        [operation.id]
      )
      .pipe(Effect.asVoid),
  }
})

export const stageRevision = Effect.fn("Configuration.stage")(function* (
  ...args: Parameters<typeof prepareRevision>
) {
  const revision = yield* prepareRevision(...args)
  const changed = yield* revision.insert
  return { changed, confirm: changed ? revision.confirm : Effect.void }
})

// Hearth owns these names, so the name and its revision can commit together.
export const recordRename = Effect.fn("Configuration.rename")(function* (
  asker: Asker,
  target: HistoryTarget,
  previous: string,
  name: string,
  restore: RestoreGuard | undefined,
  write: Effect.Effect<void, Error, Database>
) {
  const db = yield* Database
  // Commit a detected external change even when a stale restore is refused.
  // Only the new edit belongs in the rename transaction.
  const revision = yield* prepareRevision(
    asker,
    target,
    "name",
    { name: previous },
    { name },
    restore
  )
  return yield* db.transaction("configuration.rename", () =>
    Effect.gen(function* () {
      const changed = yield* revision.insert
      yield* write
      if (changed) yield* revision.confirm
      return changed
    })
  )
})

export const listRevisions = Effect.fn("Configuration.history")(function* (
  target: HistoryTarget,
  section: Section,
  before?: number
) {
  const db = yield* Database
  const rows = yield* db.queryRows<Row>(
    "configuration.history",
    `SELECT r.version, r.checkpoint_name, r.operation_id, r.occurred_at, r.actor_id,
            u.name AS actor_name, r.source, r.restored_from, CAST(r.changes AS CHAR) AS changes
       FROM ${table()} r LEFT JOIN ${databaseTable("user")} u ON u.id=r.actor_id
      WHERE ${stream} AND confirmed=1 AND version<? ORDER BY version DESC LIMIT 51`,
    [...key(target, section), before ?? 4294967296]
  )
  return {
    more: rows.length > 50,
    revisions: rows.slice(0, 50).map((row) => ({
      version: row.version,
      operationId: row.operation_id,
      checkpoint: row.checkpoint_name,
      at: Number(row.occurred_at),
      actor:
        row.source === "observed"
          ? "External change"
          : (row.actor_name ??
            (row.actor_id === developmentBypassUserId
              ? "Kiln Developer"
              : "Former user")),
      source: row.source,
      from: row.restored_from,
      changes: changesSchema.parse(JSON.parse(row.changes)),
    })),
  }
})

// Each block starts with the state immediately before its first change.
// v0 is the original state. Never replay more than one block.
export const revisionAt = Effect.fn("Configuration.version")(function* (
  target: HistoryTarget,
  section: Section,
  version?: number
) {
  const db = yield* Database
  const args = key(target, section)
  const [last] = yield* db.queryRows<Row>(
    "configuration.latest",
    `SELECT version FROM ${table()} WHERE ${stream} AND confirmed=1 ORDER BY version DESC LIMIT 1`,
    args
  )
  const head = last?.version ?? 0
  const end = version ?? head
  if (!head || end > head) return yield* staleConfiguration()
  const start = Math.floor((Math.max(1, end) - 1) / 50) * 50 + 1
  const rows = yield* db.queryRows<Row>(
    "configuration.read",
    `SELECT version, CAST(snapshot AS CHAR) AS snapshot, CAST(changes AS CHAR) AS changes
       FROM ${table()} WHERE ${stream} AND confirmed=1 AND version BETWEEN ? AND ?
      ORDER BY version`,
    [...args, start, Math.max(1, end)]
  )
  const first = rows[0]
  if (!first?.snapshot || rows.length !== Math.max(1, end) - start + 1)
    return yield* staleConfiguration()
  let fields = fieldsSchema.parse(JSON.parse(first.snapshot))
  for (const row of rows)
    if (row.version <= end)
      fields = applyChanges(
        fields,
        changesSchema.parse(JSON.parse(row.changes))
      )
  return { head, fields, version: end }
})
