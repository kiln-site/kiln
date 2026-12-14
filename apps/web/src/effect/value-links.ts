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
import type {
  InstalledLink,
  ValueReference,
  EnvironmentEdits,
} from "@/lib/shared-values"

export interface LinkMetadata extends RowDataPacket {
  app_id: string
  name: string
  reference_alias: string | null
  source_id: string
  field: ValueReference["field"]
  installed: number
}

export interface LinkRow extends LinkMetadata {
  app_variable: number
  updated_at: number
  fixed_value: string | null
}

// Call under the scope's exclusive operation lane, before retiring a
// Relay or queuing any of a group's members for deletion.
export const requireEmptyVariableScope = Effect.fn("SharedValues.checkScope")(
  function* (kind: "group" | "relay", id: string) {
    const db = yield* Database
    const rows = yield* db.queryRows<RowDataPacket>(
      "variable_scope_in_use",
      `SELECT 1 FROM ${databaseTable("shared_variable")} WHERE scope_kind=? AND scope_id=? LIMIT 1`,
      [kind, id]
    )
    if (rows.length)
      return yield* new StateConflictError({
        message:
          "Delete the shared variables in this " +
          (kind === "relay" ? "Relay" : "group") +
          " first.",
      })
  }
)

// Use the same ownership information before apply and inside the save
// transaction. An App variable outlives every recipe that references it.
const linkRows =
  () => `SELECT l.app_id,l.name,l.reference_alias,l.source_id,l.field,
    l.installed,l.updated_at,l.fixed_value,
    EXISTS (SELECT 1 FROM ${databaseTable("shared_variable")} v
             WHERE v.id=l.source_id AND v.scope_kind='app' AND v.scope_id=l.app_id) AS app_variable
  FROM ${databaseTable("value_link")} l WHERE l.app_id=?`

export const appValueLinks = Effect.fn("SharedValues.links")(function* (
  appId: string
) {
  const db = yield* Database
  return yield* db.queryRows<LinkRow>("value_links", linkRows(), [appId])
})

// A source approved for a recipe line follows that line. Other manual
// grants (including inputs used by multiple lines) belong to the App.
export function recipeReleases(
  link: LinkRow,
  held: ReadonlyArray<string>,
  before: ReadonlyMap<string, string>,
  after: ReadonlyMap<string, string>
) {
  if (link.app_variable || !held.includes(link.name)) return false
  const matches = (text: string | undefined) => {
    if (appVariableReference(text) === link.name) return true
    const ref = sourceReference(text)
    return (
      ref &&
      ref.key === link.reference_alias &&
      ref.field === referenceField(link.field)
    )
  }
  return matches(before.get(link.name)) && !matches(after.get(link.name))
}

// Installed links accompany a recipe's saved environment. An edit to that
// line releases it. A manual link instead reserves an otherwise unused key.
export const reconcileLinks = Effect.fn("SharedValues.reconcile")(function* (
  tx: DatabaseTransaction,
  appId: string,
  before: string,
  after: string,
  installed: ReadonlyArray<InstalledLink> = [],
  replace: ReadonlyArray<string> = [],
  edits?: EnvironmentEdits
) {
  const table = databaseTable("value_link")
  const old = appEnvironmentVariables(before)
  const next = appEnvironmentVariables(after)
  const current = yield* tx.queryRows<LinkRow>(`${linkRows()} FOR UPDATE`, [
    appId,
  ])

  const release = (link: LinkRow) =>
    Effect.gen(function* () {
      if (link.app_variable)
        return yield* new StateConflictError({
          message: "Edit this App variable in Variables.",
        })
      yield* tx.execute(`DELETE FROM ${table} WHERE app_id=? AND name=?`, [
        appId,
        link.name,
      ])
    })
  const released = new Set(edits?.release.map((r) => r.name))
  const links = current.filter((link) => !released.has(link.name))
  if (edits) {
    const byName = new Map(current.map((link) => [link.name, link]))
    if (links.length + edits.approve.length > 1024)
      return yield* new StateConflictError({
        message: "Too many environment variables.",
      })
    for (const r of edits.release) {
      const oldLink = byName.get(r.name)
      if (
        !oldLink ||
        oldLink.installed ||
        oldLink.source_id !== r.sourceId ||
        Number(oldLink.updated_at) !== r.revision
      )
        return yield* new StateConflictError({
          message: "A source changed. Reopen the environment.",
        })
      yield* release(oldLink)
      byName.delete(r.name)
    }
    const reserved = new Set(
      Array.from(byName.values())
        .filter((l) => !l.installed || old.get(l.name) === next.get(l.name))
        .map((l) => l.name)
    )
    for (const grant of edits.approve) {
      const text = next.get(grant.name)
      if (
        reserved.has(grant.name) ||
        (text === undefined
          ? !!grant.alias
          : appVariableReference(text) !== grant.name)
      )
        return yield* new StateConflictError({
          message: "Choose an unused environment name for " + grant.name + ".",
        })
      reserved.add(grant.name)
    }
  }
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
      if (recipeReleases(link, replace, old, next)) {
        yield* release(link)
        continue
      }
      keep.add(link.name)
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
    else keep.add(link.name)
  }
  const now = yield* Clock.currentTimeMillis
  const add = installed.filter(
    (l) => !keep.has(l.name) && (l.field === "value" || next.has(l.name))
  )
  for (const grant of edits?.approve ?? [])
    add.push({
      name: grant.name,
      sourceId: grant.source.id,
      field: grant.source.field,
      manual: true,
      ...(grant.alias ? { alias: grant.alias } : {}),
    })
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
    if (link.reference_alias && keep.has(link.name))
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
