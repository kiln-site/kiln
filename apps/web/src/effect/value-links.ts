import type { RowDataPacket } from "mysql2/promise"
import { Clock, Effect } from "effect"
import {
  appEnvironmentVariables,
  referenceField,
  sourceReference,
  appVariableReference,
} from "@workspace/contracts"
import { Database, type DatabaseTransaction } from "@/effect/database"
import { StateConflictError } from "@/effect/errors"
import { databaseTable } from "@/lib/database-config"
import type { InstalledLink, ValueReference } from "@/lib/shared-values"

export interface LinkMetadata extends RowDataPacket {
  app_id: string
  name: string
  reference_alias: string | null
  source_id: string
  field: ValueReference["field"]
  installed: number
}

export interface LinkRow extends LinkMetadata {
  fixed_value: string | null
}

export const appValueLinks = Effect.fn("SharedValues.links")(function* (
  appId: string
) {
  const db = yield* Database
  return yield* db.queryRows<LinkRow>(
    "value_links",
    `SELECT app_id,name,reference_alias,source_id,field,installed,fixed_value FROM ${databaseTable("value_link")} WHERE app_id=?`,
    [appId]
  )
})

// Installed links accompany a recipe's saved environment. An edit to that
// line releases it. A manual link instead reserves an otherwise unused key.
export const reconcileLinks = Effect.fn("SharedValues.reconcile")(function* (
  tx: DatabaseTransaction,
  appId: string,
  before: string,
  after: string,
  installed: ReadonlyArray<InstalledLink> = [],
  replace: ReadonlyArray<string> = []
) {
  const table = databaseTable("value_link")
  const old = appEnvironmentVariables(before)
  const next = appEnvironmentVariables(after)
  const links = yield* tx.queryRows<LinkRow>(
    `SELECT name,installed,field,reference_alias,source_id FROM ${table} WHERE app_id=? FOR UPDATE`,
    [appId]
  )
  const keep = new Set<string>()
  for (const link of links) {
    const same = installed.find(
      (item) =>
        item.name === link.name &&
        item.sourceId === link.source_id &&
        item.field === link.field &&
        (!item.alias || item.alias === link.reference_alias)
    )
    if (!link.installed) {
      // A followed file can take over the exact field the owner just
      // approved. Keep a frozen copy and never swap a source by name.
      if (same && !same.manual && same.field !== "value") {
        yield* tx.execute(
          "UPDATE " + table + " SET installed=1 WHERE app_id=? AND name=?",
          [appId, link.name]
        )
        keep.add(link.name)
        continue
      }
      if (
        next.has(link.name) &&
        appVariableReference(next.get(link.name)) !== link.name &&
        !(
          link.reference_alias &&
          sourceReference(next.get(link.name))?.key === link.reference_alias &&
          sourceReference(next.get(link.name))?.field ===
            referenceField(link.field)
        )
      )
        return yield* new StateConflictError({
          message: `Remove ${link.name} from Variables before setting it directly.`,
        })
      continue
    }
    if (same) {
      keep.add(link.name)
      continue
    }
    if (
      replace.includes(link.name) ||
      old.get(link.name) !== next.get(link.name) ||
      installed.some((item) => item.name === link.name)
    )
      yield* tx.execute(`DELETE FROM ${table} WHERE app_id=? AND name=?`, [
        appId,
        link.name,
      ])
  }
  const now = yield* Clock.currentTimeMillis
  const add = installed.filter(
    (l) => !keep.has(l.name) && (l.field === "value" || next.has(l.name))
  )
  if (!add.length) return
  const missing = [
    ...new Set(
      add.filter((l) => !l.alias && l.field !== "value").map((l) => l.sourceId)
    ),
  ]
  const defaults = new Map<string, string>()
  if (missing.length) {
    const rows = yield* tx.queryRows<
      RowDataPacket & { instance_id: string; alias: string }
    >(
      "SELECT instance_id,alias FROM " +
        databaseTable("instance_alias") +
        " WHERE instance_id IN (" +
        missing.map(() => "?").join(",") +
        ")",
      missing
    )
    for (const row of rows) defaults.set(row.instance_id, row.alias)
  }
  const pinned = new Map<string, string>()
  for (const link of links) {
    if (link.reference_alias && (!link.installed || keep.has(link.name)))
      pinned.set(link.reference_alias, link.source_id)
  }
  const parameters = []
  for (const item of add) {
    const alias = item.alias ?? defaults.get(item.sourceId) ?? null
    if (alias) {
      const id = pinned.get(alias)
      if (id && id !== item.sourceId)
        return yield* new StateConflictError({
          message: alias + " already points to another instance in this App.",
        })
      pinned.set(alias, item.sourceId)
    }
    parameters.push(
      appId,
      item.name,
      item.sourceId,
      item.field,
      item.manual || item.field === "value" ? 0 : 1,
      now,
      alias
    )
  }
  yield* tx.execute(
    "INSERT INTO " +
      table +
      " (app_id,name,source_id,field,installed,updated_at,reference_alias) VALUES " +
      add.map(() => "(?,?,?,?,?,?,?)").join(","),
    parameters
  )
})
