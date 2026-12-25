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
// Relay or queuing any of a group's members for deletion. A read-only
// workspace can't delete its Relay's first, so they go with the Relay, unless
// an App on another uses one.
export const requireEmptyVariableScope = Effect.fn("SharedValues.checkScope")(
  function* (kind: "group" | "relay", id: string) {
    const db = yield* Database
    const rows = yield* db.queryRows<RowDataPacket>(
      "variable_scope_in_use",
      `SELECT 1 FROM ${databaseTable("shared_variable")} v WHERE scope_kind=? AND scope_id=?
          AND (NOT EXISTS (SELECT 1 FROM ${databaseTable("relay")} r
                             JOIN ${databaseTable("workspace")} w ON w.id=r.workspace_id
                            WHERE r.id=? AND w.status='read_only')
            OR EXISTS (SELECT 1 FROM ${databaseTable("value_link")} l
                         JOIN ${databaseTable("app")} a ON a.app_id=l.app_id
                        WHERE l.source_id=v.id AND a.relay_id<>?)) LIMIT 1`,
      [kind, id, id, id]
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

function pin(pinned: Map<string, string>, alias: string, sourceId: string) {
  const id = pinned.get(alias)
  if (id && id !== sourceId)
    return alias + " already points to another instance in this App."
  pinned.set(alias, sourceId)
}

// Decide which grants survive before provisioning any resources, then make
// the same decision on the rows locked by the save transaction.
export function planLinks(
  links: readonly LinkRow[],
  old: ReadonlyMap<string, string>,
  next: ReadonlyMap<string, string>,
  installed: readonly InstalledLink[],
  replace: readonly string[]
) {
  const keep = new Map<string, LinkRow>()
  const remove: LinkRow[] = []
  const adopt: string[] = []
  const incoming = new Map(installed.map((item) => [item.name, item]))
  const held = new Set(replace)
  for (const link of links) {
    const { name } = link
    const item = incoming.get(name)
    const same =
      item &&
      item.sourceId === link.source_id &&
      item.field === link.field &&
      (!item.alias || item.alias === link.reference_alias)
    if (link.installed) {
      if (
        !same &&
        (held.has(name) || old.get(name) !== next.get(name) || item)
      ) {
        remove.push(link)
        continue
      }
    } else if (same && !item.manual && item.field !== "value") {
      // Take over exactly the approved field, preserving any frozen copy.
      adopt.push(name)
    } else {
      const matches = (text: string | undefined) => {
        if (appVariableReference(text) === name) return true
        const ref = sourceReference(text)
        return (
          ref &&
          ref.key === link.reference_alias &&
          ref.field === referenceField(link.field)
        )
      }
      // A recipe can release its own grants, never an App variable or
      // an independent manual grant that happens to share the name.
      if (!matches(next.get(name))) {
        if (!link.app_variable && held.has(name) && matches(old.get(name))) {
          remove.push(link)
          continue
        }
        if (next.has(name))
          return {
            problem: `Remove ${name} from Variables before setting it directly.`,
          }
      }
    }
    keep.set(name, link)
  }
  const add = installed.filter(
    (l) => !keep.has(l.name) && (l.field === "value" || next.has(l.name))
  )
  const pinned = new Map<string, string>()
  for (const link of keep.values())
    if (link.reference_alias) pinned.set(link.reference_alias, link.source_id)
  for (const item of add) {
    if (!item.alias) continue
    const problem = pin(pinned, item.alias, item.sourceId)
    if (problem) return { problem }
  }
  return { keep, remove, adopt, add, pinned }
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
  const plan = planLinks(links, old, next, installed, replace)
  if (plan.problem !== undefined)
    return yield* new StateConflictError({ message: plan.problem })
  for (const link of plan.remove) yield* release(link)
  for (const name of plan.adopt)
    yield* tx.execute(
      `UPDATE ${table} SET installed=1 WHERE app_id=? AND name=?`,
      [appId, name]
    )
  const now = yield* Clock.currentTimeMillis
  const { add, pinned } = plan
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
  const parameters = []
  for (const item of add) {
    const alias = item.alias ?? defaults.get(item.sourceId) ?? null
    if (alias) {
      const problem = pin(pinned, alias, item.sourceId)
      if (problem) return yield* new StateConflictError({ message: problem })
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
