import type { RowDataPacket } from "mysql2/promise"
import { Clock, Effect } from "effect"

import { Database, type DatabaseTransaction } from "@/effect/database"
import { documentRead } from "@/effect/document-reads"
import {
  BackupStorageError,
  PermissionDeniedError,
  ResourceNotFoundError,
  StateConflictError,
  type DatabaseError,
} from "@/effect/errors"
import { isPlatformAdmin } from "@/lib/access-control"
import { hasSignInSql } from "@/lib/account-sign-in.server"
import type { AuthenticatedUser } from "@/lib/auth-session"
import { advanceAuthorizationRevisionEffect } from "@/lib/authorization-revision"
import { databaseTable } from "@/lib/database-config"
import {
  managesWorkspace,
  roleWithoutLimits,
  totalLimits,
  type MyWorkspaces,
  type OwningWorkspace,
  type RelayWorkspaceOption,
  type WorkspaceDetail,
  type WorkspaceDirectory,
  type WorkspaceLimits,
  type WorkspacePlanView,
  type WorkspaceRole,
  type WorkspaceStatus,
  type WorkspaceView,
} from "@/lib/workspaces"

// Workspaces: who owns each Relay, and how much they may use
// (docs/workspaces.md). Changes to them are in `workspace-changes.ts`.

export const workspaceTable = () => databaseTable("workspace")
export const memberTable = () => databaseTable("workspace_member")
export const allowanceTable = () => databaseTable("workspace_allowance")
export const planTable = () => databaseTable("workspace_plan")

type Read = DatabaseTransaction["queryRows"]
const reading = (name: string) =>
  Effect.map(
    Effect.service(Database),
    (database): Read =>
      (sql, values) =>
        database.queryRows(name, sql, values)
  )

const number = (value: number | string | null) =>
  value === null ? null : Number(value)
const marks = (values: ReadonlyArray<unknown>) =>
  values.map(() => "?").join(", ")

/** What `identityColumns` reads. */
interface IdentityRow {
  given_name: string | null
  id: string
  owner_id: string | null
  owner_name: string | null
}

export interface WorkspaceRow extends RowDataPacket, IdentityRow {
  external_ref: string | null
  /** Whose own it is, if it's anyone's. */
  home_of: string | null
  status: WorkspaceStatus
  status_changed_at: number | string
}

// Whose name and picture a workspace shows until it's given its own: whoever's
// own it is, or else its longest-standing owner.
const ownerSql = (workspace: string, column: "id" | "name") =>
  `(SELECT person.${column} FROM ${memberTable()} owner
      JOIN ${databaseTable("user")} person ON person.id = owner.user_id
     WHERE owner.workspace_id = ${workspace}.id AND owner.role = 'owner'
       AND owner.state = 'active'
     ORDER BY owner.user_id <=> ${workspace}.home_of DESC, owner.created_at,
              owner.user_id
     LIMIT 1)`

/**
 * What a workspace is called: the name it was given, or else its owner's, or
 * Kiln's while it has none. `workspace` is its alias in the query.
 */
export const workspaceNameSql = (workspace: string) =>
  `COALESCE(${workspace}.name, ${ownerSql(workspace, "name")}, 'Kiln')`

// The table is `workspace` in every query that reads these.
const identityColumns = () =>
  `workspace.id, workspace.name AS given_name,
   ${ownerSql("workspace", "id")} AS owner_id,
   ${ownerSql("workspace", "name")} AS owner_name`

/** A workspace as it's shown, with the name `workspaceNameSql` has. */
export const workspaceIdentity = (row: IdentityRow): OwningWorkspace => ({
  id: row.id,
  name: row.given_name ?? row.owner_name ?? "Kiln",
  owner:
    row.owner_id === null || row.owner_name === null
      ? null
      : { id: row.owner_id, name: row.owner_name },
})

/**
 * Whether a workspace holds anything: Relays, people besides whoever's own it
 * is, limits someone gave it, or a connector's name for it. Everyone's own
 * starts without.
 */
export const workspaceHoldsSql = (workspace: string) =>
  `(${workspace}.external_ref IS NOT NULL
    OR EXISTS (SELECT 1 FROM ${databaseTable("relay")} held
             WHERE held.workspace_id = ${workspace}.id)
    OR EXISTS (SELECT 1 FROM ${memberTable()} held
                WHERE held.workspace_id = ${workspace}.id
                  AND NOT (held.user_id <=> ${workspace}.home_of))
    OR EXISTS (SELECT 1 FROM ${allowanceTable()} held
                WHERE held.workspace_id = ${workspace}.id
                  AND held.status = 'active' AND held.automatic = 0))`

const workspaceColumns = () =>
  `${identityColumns()}, workspace.home_of, workspace.status, workspace.status_changed_at,
   workspace.external_ref`

interface AllowanceRow extends RowDataPacket {
  automatic: number
  backup_storage_bytes: number | string | null
  external_ref: string | null
  id: string
  manage_url: string | null
  plan_name: string | null
  quantity: number
  relays: number | null
  workspace_id: string
}

interface MemberRow extends RowDataPacket {
  email: string
  name: string
  platform_role: string | null
  role: WorkspaceRole
  state: "active" | "invited"
  user_id: string
  workspace_id: string
}

// Reads what's committed now. A transaction's plain reads see what was there
// at its first one, which may be before it held the workspace.
export const latest = "LOCK IN SHARE MODE"

// Active allowances, each with its plan's limits, or its own without one.
const readAllowances = (
  read: Read,
  ids: ReadonlyArray<string>,
  locking: typeof latest | "" = ""
) =>
  read<AllowanceRow>(
    `SELECT allowance.id, allowance.workspace_id, allowance.external_ref,
            allowance.quantity, allowance.manage_url, allowance.automatic,
            plan.name AS plan_name,
            IF(plan.id IS NULL, allowance.relays, plan.relays) AS relays,
            IF(plan.id IS NULL, allowance.backup_storage_bytes,
               plan.backup_storage_bytes) AS backup_storage_bytes
       FROM ${allowanceTable()} allowance
       LEFT JOIN ${planTable()} plan ON plan.id = allowance.plan_id
      WHERE allowance.workspace_id IN (${marks(ids)})
        AND allowance.status = 'active'
      ORDER BY allowance.created_at, allowance.id ${locking}`,
    [...ids]
  )

/** Whether an allowance is what a platform role gives, which is no limits. */
const isRoles = ({ automatic, plan_name, relays }: AllowanceRow) =>
  Boolean(automatic) && plan_name === null && relays === null

const limitsOf = (allowances: ReadonlyArray<AllowanceRow>) =>
  totalLimits(
    allowances.map((row) => ({
      backupStorageBytes: number(row.backup_storage_bytes),
      quantity: Number(row.quantity),
      relays: row.relays,
    }))
  )

const readRelayCounts = (
  read: Read,
  ids: ReadonlyArray<string>,
  locking: typeof latest | "" = ""
) =>
  read<RowDataPacket & { amount: number | string; workspace_id: string }>(
    `SELECT workspace_id, COUNT(*) AS amount FROM ${databaseTable("relay")}
      WHERE workspace_id IN (${marks(ids)}) GROUP BY workspace_id ${locking}`,
    [...ids]
  )

// What's kept on destinations the platform provides, each backup at its full
// size. Kiln's own backups are nobody's, and what's on someone's own
// destination costs the platform nothing. A backup linked to another instance
// is the same stored object, so it counts once.
const readStoredBytes = (read: Read, ids: ReadonlyArray<string>) =>
  read<RowDataPacket & { amount: number | string; workspace_id: string }>(
    `SELECT workspace_id, SUM(bytes) AS amount FROM (
       SELECT DISTINCT relay.workspace_id, artifact.storage_id, artifact.bytes,
              COALESCE(backup.linked_from_backup_id, backup.id) AS original_id
         FROM ${databaseTable("relay")} relay
         JOIN ${databaseTable("backup")} backup
           ON backup.relay_id = relay.id AND backup.target_kind <> 'platform'
         JOIN ${databaseTable("backup_artifact")} artifact
           ON artifact.backup_id = backup.id AND artifact.status = 'available'
         JOIN ${databaseTable("backup_storage")} storage
           ON storage.id = artifact.storage_id AND storage.owner_user_id IS NULL
        WHERE relay.workspace_id IN (${marks(ids)})
     ) kept GROUP BY workspace_id`,
    [...ids]
  )

const byWorkspace = <Row extends { workspace_id: string }>(
  rows: ReadonlyArray<Row>
) => {
  const groups = new Map<string, Array<Row>>()
  for (const row of rows) {
    const group = groups.get(row.workspace_id)
    if (group) group.push(row)
    else groups.set(row.workspace_id, [row])
  }
  return groups
}

/** A workspace, held until the transaction ends. */
export const lockWorkspaceRow = Effect.fnUntraced(function* (
  tx: DatabaseTransaction,
  id: string
) {
  const [row] = yield* tx.queryRows<WorkspaceRow>(
    `SELECT ${workspaceColumns()} FROM ${workspaceTable()} workspace
      WHERE workspace.id = ? FOR UPDATE`,
    [id]
  )
  if (!row)
    return yield* new ResourceNotFoundError({
      message: "Workspace not found",
      resource: "workspace",
    })
  return row
})

// For a transaction that holds the workspace.
export const relayRoom = Effect.fnUntraced(function* (
  { queryRows }: DatabaseTransaction,
  id: string
) {
  const allowances = yield* readAllowances(queryRows, [id], latest)
  const counts = yield* readRelayCounts(queryRows, [id], latest)
  return {
    limit: limitsOf(allowances).relays,
    used: Number(counts[0]?.amount ?? 0),
  }
})

const refusalFor = (
  status: WorkspaceStatus,
  { relays: limit }: Pick<WorkspaceLimits, "relays">,
  used: number
): string | null => {
  if (status === "locked") return "This workspace is locked."
  if (limit === null || used < limit)
    return status === "read_only" ? "This workspace is read-only." : null
  if (limit === 0) return "This workspace can't have Relays yet."
  return limit === 1
    ? "This workspace already has its one Relay."
    : `This workspace already has its ${limit} Relays.`
}

/**
 * Why a workspace can't take another Relay from someone, or null when it can.
 * Holds the workspace, so two added at once can't both take the last place,
 * and nobody adds one to a workspace they're being taken out of.
 */
const refusalToAdd = Effect.fnUntraced(function* (
  tx: DatabaseTransaction,
  id: string,
  userId: string
) {
  const row = yield* lockWorkspaceRow(tx, id)
  if (!managesWorkspace(yield* activeRole(tx, id, userId)))
    return "You can't add Relays to that workspace."
  const { limit, used } = yield* relayRoom(tx, id)
  return refusalFor(row.status, { relays: limit }, used)
})

// Someone's role in a workspace the transaction holds.
export const activeRole = Effect.fnUntraced(function* (
  tx: DatabaseTransaction,
  id: string,
  userId: string
) {
  const [member] = yield* tx.queryRows<RowDataPacket & { role: WorkspaceRole }>(
    `SELECT role FROM ${memberTable()}
      WHERE workspace_id = ? AND user_id = ? AND state = 'active' ${latest}`,
    [id, userId]
  )
  return member?.role ?? null
})

interface ManagedRow extends RowDataPacket, IdentityRow {
  role: WorkspaceRole
  status: WorkspaceStatus
}

// The workspaces someone may add a Relay to: their own first, then any other
// they own.
const readManaged = (read: Read, userId: string) =>
  read<ManagedRow>(
    `SELECT ${identityColumns()}, workspace.status, member.role
       FROM ${workspaceTable()} workspace
       JOIN ${memberTable()} member ON member.workspace_id = workspace.id
      WHERE member.user_id = ? AND member.state = 'active'
        AND member.role IN ('owner', 'administrator')
      ORDER BY workspace.home_of <=> member.user_id DESC,
               member.role = 'owner' DESC, workspace.created_at, workspace.id`,
    [userId]
  )

/** The workspaces someone may add a Relay to, and why one can't take any. */
export const relayWorkspaceOptionsEffect = Effect.fn("workspaces.relayOptions")(
  function* (user: AuthenticatedUser) {
    const read = yield* reading("workspaces.relayOptions")
    const rows = yield* readManaged(read, user.id)
    const ids = rows.map(({ id }) => id)
    const [allowances, counts] = ids.length
      ? yield* Effect.all(
          [readAllowances(read, ids), readRelayCounts(read, ids)],
          { concurrency: 2 }
        )
      : [[], []]
    const allowed = byWorkspace(allowances)
    const used = byWorkspace(counts)
    return rows.map((row): RelayWorkspaceOption => ({
      ...workspaceIdentity(row),
      refusal: refusalFor(
        row.status,
        limitsOf(allowed.get(row.id) ?? []),
        Number(used.get(row.id)?.[0]?.amount ?? 0)
      ),
      status: row.status,
    }))
  }
)

/**
 * Refuses to start adding a Relay that would have nowhere to go. Which
 * workspace takes it, and whether it still has room, is settled as it's saved.
 */
export const requireWorkspaceForRelay = Effect.fn("workspaces.relayRoom")(
  function* (user: AuthenticatedUser, chosen: string | undefined) {
    // Nobody's account, whose Relays go where Kiln's first one does.
    if (user.isDevelopmentBypass) return
    const options = yield* relayWorkspaceOptionsEffect(user)
    const candidates = chosen
      ? options.filter(({ id }) => id === chosen)
      : options
    if (candidates.some(({ refusal }) => refusal === null)) return
    return yield* new StateConflictError({
      message:
        candidates[0]?.refusal ?? "You need a workspace with room for a Relay.",
    })
  }
)

/** Whether someone manages a workspace that may have Relays. */
export const managesRelayRoomEffect = Effect.fn("workspaces.managesRoom")(
  function* (userId: string) {
    const read = yield* reading("workspaces.managesRoom")
    const rows = yield* read(
      `SELECT 1 FROM ${memberTable()} member
         JOIN ${workspaceTable()} workspace ON workspace.id = member.workspace_id
         JOIN ${allowanceTable()} allowance
           ON allowance.workspace_id = workspace.id
          AND allowance.status = 'active'
         LEFT JOIN ${planTable()} plan ON plan.id = allowance.plan_id
        WHERE member.user_id = ? AND member.state = 'active'
          AND member.role IN ('owner', 'administrator')
          AND workspace.status <> 'locked'
          AND COALESCE(IF(plan.id IS NULL, allowance.relays, plan.relays), 1) > 0
        LIMIT 1`,
      [userId]
    )
    return rows.length > 0
  }
)

// Few enough to read whole, and shared by the directories one page loads.
const relayWorkspaces = documentRead(
  Effect.gen(function* () {
    const read = yield* reading("workspaces.ofRelays")
    const [relays, rows] = yield* Effect.all(
      [
        read<RowDataPacket & { id: string; workspace_id: string }>(
          `SELECT id, workspace_id FROM ${databaseTable("relay")}`
        ),
        read<RowDataPacket & IdentityRow>(
          `SELECT ${identityColumns()}
             FROM ${workspaceTable()} workspace
            WHERE EXISTS (SELECT 1 FROM ${databaseTable("relay")} relay
                           WHERE relay.workspace_id = workspace.id)`
        ),
      ],
      { concurrency: 2 }
    )
    const workspaces = new Map(
      rows.map((row) => [row.id, workspaceIdentity(row)])
    )
    return new Map(
      relays.flatMap(({ id, workspace_id }) => {
        const workspace = workspaces.get(workspace_id)
        return workspace ? [[id, workspace] as const] : []
      })
    )
  })
)

/**
 * The workspace each Relay is in, by the Relay's ID. It owns the Relay, and
 * so everything on it. For those who may see one of either.
 */
export const relayWorkspacesEffect: () => Effect.Effect<
  ReadonlyMap<string, OwningWorkspace>,
  DatabaseError,
  Database
> = Effect.fn("workspaces.ofRelays")(() => relayWorkspaces)

/** Administrators' own workspaces, whose Relays are the platform's. */
export const administratorWorkspaceIdsEffect = Effect.fn(
  "workspaces.administrators"
)(function* () {
  const read = yield* reading("workspaces.administrators")
  const rows = yield* read<RowDataPacket & { id: string }>(
    `SELECT workspace.id FROM ${workspaceTable()} workspace
       JOIN ${databaseTable("user")} person ON person.id = workspace.home_of
      WHERE person.role = 'admin'`
  )
  return rows.map(({ id }) => id)
})

/** The workspaces someone is in, each of which they may open. */
export const memberWorkspaceIdsEffect = Effect.fn("workspaces.memberOf")(
  function* (userId: string) {
    const read = yield* reading("workspaces.memberOf")
    const rows = yield* read<RowDataPacket & { workspace_id: string }>(
      `SELECT workspace_id FROM ${memberTable()}
        WHERE user_id = ? AND state = 'active' ORDER BY workspace_id`,
      [userId]
    )
    return rows.map((row) => row.workspace_id)
  }
)

/**
 * The workspaces someone is shown, and their owners: those they're in or
 * invited to, and those that own a Relay they have, or are offered, anything
 * on. `relayIds` are the ones they have something on already.
 */
export const shownWorkspacesEffect = Effect.fn("workspaces.shownTo")(function* (
  userId: string,
  relayIds: ReadonlyArray<string>
) {
  const read = yield* reading("workspaces.shownTo")
  const on = [...new Set(relayIds)]
  const rows = yield* read<
    RowDataPacket & { id: string; owner_id: string | null }
  >(
    `SELECT workspace.id, ${ownerSql("workspace", "id")} AS owner_id
         FROM (
           SELECT workspace_id FROM ${memberTable()} WHERE user_id = ?
           UNION SELECT relay.workspace_id
             FROM ${databaseTable("invitation")} offer
             JOIN ${databaseTable("access_grant")} offered
               ON offered.id = offer.access_id AND offered.state = 'pending'
             JOIN ${databaseTable("relay")} relay ON relay.id = offered.relay_id
            WHERE offer.user_id = ? AND offer.expires_at > ?
              AND offer.accepted_at IS NULL AND offer.declined_at IS NULL
              AND offer.revoked_at IS NULL AND offer.cancelled_at IS NULL
           ${
             on.length
               ? `UNION SELECT workspace_id FROM ${databaseTable("relay")}
                   WHERE id IN (${marks(on)})`
               : ""
           }
         ) shown
         JOIN ${workspaceTable()} workspace ON workspace.id = shown.workspace_id`,
    [userId, userId, yield* Clock.currentTimeMillis, ...on]
  )
  return {
    ownerIds: new Set(rows.flatMap((row) => row.owner_id ?? [])),
    workspaceIds: new Set(rows.map((row) => row.id)),
  }
})

/**
 * The Relays of workspaces that are read-only for being over their limit, and
 * whether someone has a tunnel's gateway on each, which no grant says.
 */
export const readOnlyRelaysEffect = Effect.fn("workspaces.readOnlyRelays")(
  function* (userId: string) {
    const read = yield* reading("workspaces.readOnlyRelays")
    const rows = yield* read<RowDataPacket & { gateway: number; id: string }>(
      `SELECT relay.id,
              EXISTS (SELECT 1 FROM ${databaseTable("tunnel_gateway")} gateway
                       WHERE gateway.relay_id = relay.id
                         AND gateway.owner_id = ?) AS gateway
         FROM ${databaseTable("relay")} relay
         JOIN ${workspaceTable()} workspace ON workspace.id = relay.workspace_id
        WHERE workspace.status = 'read_only'`,
      [userId]
    )
    return rows.map(({ gateway, id }) => ({ gateway: Boolean(gateway), id }))
  }
)

/**
 * The workspace a Relay someone adds goes to, with room held for it: the one
 * they chose, or the first of theirs that has any.
 */
export const workspaceForNewRelay = Effect.fnUntraced(function* (
  tx: DatabaseTransaction,
  userId: string,
  chosen: string | null
) {
  if (chosen) {
    const refusal = yield* refusalToAdd(tx, chosen, userId)
    if (refusal) return yield* new StateConflictError({ message: refusal })
    return chosen
  }
  let refusal: string | null = null
  for (const { id } of yield* readManaged(tx.queryRows, userId)) {
    const problem = yield* refusalToAdd(tx, id, userId)
    if (!problem) return id
    // Their own comes first, so that's the one they hear about.
    refusal ??= problem
  }
  return yield* new StateConflictError({
    message: refusal ?? "You need a workspace with room for a Relay.",
  })
})

/**
 * Refuses to pair a Relay Hearth has again for anyone but who added it, or
 * runs the workspace it's in.
 */
export const requireMayPairAgain = Effect.fnUntraced(function* (
  relayId: string,
  userId: string,
  tx?: DatabaseTransaction
) {
  const read = tx?.queryRows ?? (yield* reading("relays.mayPairAgain"))
  const rows = yield* read(
    `SELECT 1 FROM ${databaseTable("relay")} relay
       LEFT JOIN ${memberTable()} member
         ON member.workspace_id = relay.workspace_id AND member.user_id = ?
        AND member.state = 'active'
        AND member.role IN ('owner', 'administrator')
      WHERE relay.id = ?
        AND (relay.created_by = ? OR member.user_id IS NOT NULL)`,
    [userId, relayId, userId]
  )
  if (!rows.length)
    return yield* new PermissionDeniedError({
      message:
        "You can only pair a Relay again if you added it, or run its workspace.",
    })
})

/**
 * Refuses to add a Relay under the ID of one Hearth had, unless it goes back
 * to the workspace that one was removed from. Backups and history are still
 * kept under that ID, and a Relay only says which ID is its own. Taking it to
 * another workspace is for an owner of the one it left, as moving a Relay is.
 */
export const requireMayReturn = Effect.fnUntraced(function* (
  tx: DatabaseTransaction,
  person: {
    readonly admin: boolean
    readonly id: string
    /** May add Relays whatever workspace they're in. */
    readonly relayCreator: boolean
  },
  relay: {
    readonly fingerprint: string
    readonly id: string
    readonly to: string
  }
) {
  if (person.admin) return
  const [removed] = yield* tx.queryRows<
    RowDataPacket & {
      fingerprint: string | null
      left_id: string
      stands: number
    }
  >(
    `SELECT removed.fingerprint, removed.workspace_id AS left_id,
            EXISTS (SELECT 1 FROM ${workspaceTable()} workspace
                     WHERE workspace.id = removed.workspace_id) AS stands
       FROM ${databaseTable("removed_relay")} removed WHERE removed.id = ?`,
    [relay.id]
  )
  const may = !removed
    ? // Removed before Hearth kept where from, when only they added Relays.
      person.relayCreator
    : removed.stands
      ? removed.left_id === relay.to ||
        (yield* activeRole(tx, removed.left_id, person.id)) === "owner"
      : removed.fingerprint === relay.fingerprint
  if (!may)
    return yield* new PermissionDeniedError({
      message:
        "This Relay was removed from another workspace, which its backups and history stay with. Add it back there, or ask an owner of that workspace or a platform administrator to add it.",
    })
})

export const workspaceRelayIds = Effect.fnUntraced(function* (
  tx: DatabaseTransaction,
  id: string
) {
  const rows = yield* tx.queryRows<RowDataPacket & { id: string }>(
    `SELECT id FROM ${databaseTable("relay")}
      WHERE workspace_id = ? ORDER BY id ${latest}`,
    [id]
  )
  return rows.map((row) => row.id)
})

export const memberIds = Effect.fnUntraced(function* (
  tx: DatabaseTransaction,
  id: string
) {
  const rows = yield* tx.queryRows<RowDataPacket & { user_id: string }>(
    `SELECT user_id FROM ${memberTable()} WHERE workspace_id = ?`,
    [id]
  )
  return rows.map((row) => row.user_id)
})

/** Has Relays ask Hearth again what each of these people may do on them. */
export const advancePeople = Effect.fnUntraced(function* (
  tx: DatabaseTransaction,
  people: ReadonlyArray<string>,
  relayIds: ReadonlyArray<string>
) {
  // In one order, so two such changes queue rather than deadlock.
  for (const userId of [...new Set(people)].sort())
    yield* advanceAuthorizationRevisionEffect(tx, {
      targets: relayIds.map((relayId) => ({
        relayId,
        scope: { kind: "subject_relay" },
      })),
      userId,
    })
})

/** Everyone who holds anything on these Relays, however they hold it. */
const holdersOn = Effect.fnUntraced(function* (
  tx: DatabaseTransaction,
  workspaceId: string,
  relayIds: ReadonlyArray<string>
) {
  if (!relayIds.length) return []
  const on = `IN (${marks(relayIds)})`
  const rows = yield* tx.queryRows<RowDataPacket & { user_id: string | null }>(
    `SELECT user_id FROM ${memberTable()}
      WHERE workspace_id = ? AND state = 'active'
     UNION SELECT user_id FROM ${databaseTable("access_grant")}
      WHERE state = 'active' AND relay_id ${on}
     UNION SELECT created_by FROM ${databaseTable("relay")} WHERE id ${on}
     UNION SELECT owner_id FROM ${databaseTable("instance")} WHERE relay_id ${on}
     UNION SELECT owner_id FROM ${databaseTable("database")} WHERE relay_id ${on}
     UNION SELECT owner_id FROM ${databaseTable("app")} WHERE relay_id ${on}
     UNION SELECT owner_id FROM ${databaseTable("tunnel_gateway")}
      WHERE relay_id ${on}`,
    [workspaceId, ...Array.from({ length: 6 }, () => relayIds).flat()]
  )
  return rows.flatMap((row) => (row.user_id ? [row.user_id] : []))
})

/** Whose access a change touched, and where, for open pages and Relays. */
export interface AccessTouched {
  readonly people: ReadonlyArray<string>
  readonly relayIds: ReadonlyArray<string>
}

/** What a change to a workspace touched. */
export interface WorkspaceChange extends AccessTouched {
  /** Everyone in it, and whoever just left. */
  readonly members: ReadonlyArray<string>
  /** Its Relays, when it has another name or owner now. */
  readonly renamed?: ReadonlyArray<string>
}

export const merged = (
  ...touched: ReadonlyArray<AccessTouched>
): AccessTouched => ({
  people: [...new Set(touched.flatMap(({ people }) => people))],
  relayIds: [...new Set(touched.flatMap(({ relayIds }) => relayIds))],
})

/**
 * Brings a workspace's status in line with what it uses, after anything that
 * changes either: over its Relays it's read-only, and back under it isn't.
 * Nothing in it stops or goes away. A locked one stays locked until someone
 * unlocks it. Too much kept in backups only refuses more of them.
 */
export const settleWorkspace = Effect.fnUntraced(function* (
  tx: DatabaseTransaction,
  id: string,
  // An administrator's change to whether it's locked.
  locked?: boolean
) {
  const row = yield* lockWorkspaceRow(tx, id)
  const { limit, used } = yield* relayRoom(tx, id)
  const status: WorkspaceStatus =
    (locked ?? row.status === "locked")
      ? "locked"
      : limit !== null && used > limit
        ? "read_only"
        : "active"
  if (status === row.status)
    return { people: [], relayIds: [] } satisfies AccessTouched
  yield* tx.execute(
    `UPDATE ${workspaceTable()} SET status = ?, status_changed_at = ? WHERE id = ?`,
    [status, yield* Clock.currentTimeMillis, id]
  )
  const relayIds = yield* workspaceRelayIds(tx, id)
  const people = yield* holdersOn(tx, id, relayIds)
  yield* advancePeople(tx, people, relayIds)
  return { people, relayIds } satisfies AccessTouched
})

export const relayWorkspaceId = Effect.fnUntraced(function* (
  read: Read,
  relayId: string,
  locking: typeof latest | "" = ""
) {
  const [relay] = yield* read<RowDataPacket & { workspace_id: string }>(
    `SELECT workspace_id FROM ${databaseTable("relay")}
      WHERE id = ? ${locking}`,
    [relayId]
  )
  return relay?.workspace_id
})

/** The state of the workspace a Relay is in, which limits what's done on it. */
export const relayWorkspaceStatus = Effect.fnUntraced(function* (
  read: Read,
  relayId: string
) {
  const [row] = yield* read<RowDataPacket & { status: WorkspaceStatus }>(
    `SELECT workspace.status FROM ${databaseTable("relay")} relay
       JOIN ${workspaceTable()} workspace ON workspace.id = relay.workspace_id
      WHERE relay.id = ? ${latest}`,
    [relayId]
  )
  return row?.status ?? "active"
})

/**
 * Moves a Relay to a workspace that has room held for it. What the people
 * of both may do on it changes with it.
 */
export const moveRelay = Effect.fnUntraced(function* (
  tx: DatabaseTransaction,
  relayId: string,
  to: string
) {
  const from = yield* relayWorkspaceId(tx.queryRows, relayId, latest)
  if (!from || from === to)
    return { people: [], relayIds: [] } satisfies AccessTouched
  yield* tx.execute(
    `UPDATE ${databaseTable("relay")} SET workspace_id = ? WHERE id = ?`,
    [to, relayId]
  )
  // Whoever holds anything on it, in case either workspace limits it.
  const people = [
    ...(yield* holdersOn(tx, to, [relayId])),
    ...(yield* holdersOn(tx, from, [relayId])),
  ]
  yield* advancePeople(tx, people, [relayId])
  return merged(
    { people, relayIds: [relayId] },
    yield* settleWorkspace(tx, from)
  )
})

/**
 * Refuses a backup to the platform's own destinations once a Relay's
 * workspace keeps as much there as it may.
 */
export const requireBackupStorageRoom = Effect.fnUntraced(function* (
  tx: DatabaseTransaction,
  relayId: string,
  operation: string
) {
  const id = yield* relayWorkspaceId(tx.queryRows, relayId)
  if (!id) return
  const { backupStorageBytes: limit } = limitsOf(
    yield* readAllowances(tx.queryRows, [id])
  )
  if (limit === null) return
  const [stored] = yield* readStoredBytes(tx.queryRows, [id])
  if (Number(stored?.amount ?? 0) < limit) return
  // One that's read-only can't delete backups to make room.
  const mayDelete =
    (yield* relayWorkspaceStatus(tx.queryRows, relayId)) === "active"
  return yield* BackupStorageError.make({
    code: "workspace_storage_full",
    operation,
    reason:
      limit === 0
        ? "This workspace has no backup storage on Kiln's destinations. Back up to a destination of your own."
        : `This workspace's backup storage is full. ${mayDelete ? "Delete a backup, add storage" : "Add storage"}, or back up to a destination of your own.`,
  })
})

const loadViews = Effect.fnUntraced(function* (
  read: Read,
  rows: ReadonlyArray<WorkspaceRow>,
  viewer: AuthenticatedUser
) {
  if (!rows.length) return [] as Array<WorkspaceView>
  const admin = isPlatformAdmin(viewer)
  const ids = rows.map(({ id }) => id)
  const [allowances, relays, stored, members] = yield* Effect.all(
    [
      readAllowances(read, ids),
      readRelayCounts(read, ids),
      readStoredBytes(read, ids),
      read<MemberRow>(
        `SELECT member.workspace_id, member.user_id, member.role, member.state,
                person.name, person.email, person.role AS platform_role
           FROM ${memberTable()} member
           JOIN ${databaseTable("user")} person ON person.id = member.user_id
          WHERE member.workspace_id IN (${marks(ids)})
          ORDER BY member.state, member.role, person.name, person.id`,
        ids
      ),
    ],
    { concurrency: "unbounded" }
  )
  const grouped = {
    allowances: byWorkspace(allowances),
    members: byWorkspace(members),
    relays: byWorkspace(relays),
    stored: byWorkspace(stored),
  }
  return rows.map((row): WorkspaceView => {
    const people = grouped.members.get(row.id) ?? []
    const granted = grouped.allowances.get(row.id) ?? []
    const role =
      people.find(
        ({ state, user_id }) => state === "active" && user_id === viewer.id
      )?.role ?? null
    const canManage =
      admin || (managesWorkspace(role) && row.status !== "locked")
    const lifted = roleWithoutLimits(
      people.find(({ user_id }) => user_id === row.home_of)?.platform_role
    )
    return {
      ...workspaceIdentity(row),
      allowances: granted.map((allowance) => ({
        backupStorageBytes: number(allowance.backup_storage_bytes),
        id: allowance.id,
        keptBy: allowance.external_ref
          ? "connector"
          : lifted && isRoles(allowance)
            ? "role"
            : null,
        // Where it's paid for, which is for whoever runs the workspace.
        manageUrl: canManage ? allowance.manage_url : null,
        plan: allowance.plan_name,
        quantity: Number(allowance.quantity),
        relays: allowance.relays,
      })),
      canManage,
      canOwn: admin || (role === "owner" && row.status !== "locked"),
      limits: limitsOf(granted),
      givenName: row.given_name,
      members: people
        .filter(({ state }) => canManage || state === "active")
        .map((person) => ({
          email: canManage ? person.email : null,
          // Whether an address has an account, and whose, isn't said until
          // its owner accepts.
          ...(person.state === "invited"
            ? { id: person.email, name: person.email }
            : { id: person.user_id, name: person.name }),
          role: person.role,
          state: person.state,
        })),
      own: row.home_of ? { role: lifted, userId: row.home_of } : null,
      role,
      status: row.status,
      statusChangedAt: Number(row.status_changed_at),
      usage: {
        backupStorageBytes: Number(
          grouped.stored.get(row.id)?.[0]?.amount ?? 0
        ),
        relays: Number(grouped.relays.get(row.id)?.[0]?.amount ?? 0),
      },
    }
  })
})

interface InvitedRow extends RowDataPacket, IdentityRow {
  inviter: string | null
  role: WorkspaceRole
}

/** The plan everyone's own workspace starts on, if there is one. */
export const selfServePlan = Effect.fnUntraced(function* (
  read: Read,
  locking: typeof latest | "" = ""
) {
  const [plan] = yield* read<RowDataPacket & { id: string }>(
    `SELECT id FROM ${planTable()} WHERE self_serve = 1
      ORDER BY created_at, id LIMIT 1 ${locking}`
  )
  return plan?.id ?? null
})

/** Someone's workspaces, and those they're invited to. */
export const listMyWorkspacesEffect = Effect.fn("workspaces.mine")(function* (
  viewer: AuthenticatedUser
) {
  const read = yield* reading("workspaces.mine")
  const [rows, invited, plan] = yield* Effect.all(
    [
      read<WorkspaceRow>(
        `SELECT ${workspaceColumns()} FROM ${workspaceTable()} workspace
           JOIN ${memberTable()} member ON member.workspace_id = workspace.id
          WHERE member.user_id = ? AND member.state = 'active'
          ORDER BY workspace.home_of <=> member.user_id DESC,
                   ${workspaceNameSql("workspace")}, workspace.id`,
        [viewer.id]
      ),
      read<InvitedRow>(
        `SELECT ${identityColumns()}, member.role,
                inviter.name AS inviter
           FROM ${memberTable()} member
           JOIN ${workspaceTable()} workspace ON workspace.id = member.workspace_id
           LEFT JOIN ${databaseTable("user")} inviter ON inviter.id = member.invited_by
          WHERE member.user_id = ? AND member.state = 'invited'
          ORDER BY member.created_at`,
        [viewer.id]
      ),
      selfServePlan(read),
    ],
    { concurrency: "unbounded" }
  )
  return {
    canCreate:
      plan !== null && !rows.some(({ home_of }) => home_of === viewer.id),
    invitations: invited.map((row) => ({
      inviter: row.inviter,
      role: row.role,
      workspace: workspaceIdentity(row),
    })),
    workspaces: yield* loadViews(read, rows, viewer),
  } satisfies MyWorkspaces
})

/**
 * What changes with someone's name: how those in a workspace with them see
 * them, and the workspaces they own, which may show it, for whoever sees
 * their Relays.
 */
export const workspacesOfOwnerEffect = Effect.fn("workspaces.ofOwner")(
  function* (userId: string) {
    const read = yield* reading("workspaces.ofOwner")
    const [members, relays] = yield* Effect.all(
      [
        read<RowDataPacket & { user_id: string }>(
          `SELECT DISTINCT other.user_id FROM ${memberTable()} place
             JOIN ${memberTable()} other
               ON other.workspace_id = place.workspace_id
            WHERE place.user_id = ?`,
          [userId]
        ),
        read<RowDataPacket & { id: string }>(
          `SELECT relay.id FROM ${databaseTable("relay")} relay
             JOIN ${memberTable()} owner
               ON owner.workspace_id = relay.workspace_id
            WHERE owner.user_id = ? AND owner.role = 'owner'
              AND owner.state = 'active'`,
          [userId]
        ),
      ],
      { concurrency: 2 }
    )
    return {
      members: members.map(({ user_id }) => user_id),
      people: [],
      relayIds: [],
      renamed: relays.map(({ id }) => id),
    } satisfies WorkspaceChange
  }
)

const readPlans = (read: Read) =>
  read<
    RowDataPacket & {
      backup_storage_bytes: number | string | null
      given: number | string
      id: string
      in_use: number | string
      name: string
      plan_key: string
      relays: number | null
      self_serve: number
    }
  >(
    `SELECT plan.*, COUNT(allowance.id) AS in_use,
            COALESCE(SUM(allowance.automatic = 0), 0) AS given
       FROM ${planTable()} plan
       LEFT JOIN ${allowanceTable()} allowance
         ON allowance.plan_id = plan.id AND allowance.status = 'active'
      GROUP BY plan.id ORDER BY plan.created_at, plan.id`
  ).pipe(
    Effect.map((plans) =>
      plans.map((plan): WorkspacePlanView => ({
        backupStorageBytes: number(plan.backup_storage_bytes),
        given: Number(plan.given),
        id: plan.id,
        inUse: Number(plan.in_use),
        key: plan.plan_key,
        name: plan.name,
        relays: plan.relays,
        selfServe: Boolean(plan.self_serve),
      }))
    )
  )

/**
 * One workspace, for whoever is in it or runs Kiln, who also gets the plans to
 * choose from. Null when it's gone, and to anyone else, who isn't told it's
 * there.
 */
export const workspaceDetailEffect = Effect.fn("workspaces.detail")(function* (
  viewer: AuthenticatedUser,
  id: string
) {
  const read = yield* reading("workspaces.detail")
  const admin = isPlatformAdmin(viewer)
  const [rows, plans] = yield* Effect.all(
    [
      read<WorkspaceRow>(
        `SELECT ${workspaceColumns()} FROM ${workspaceTable()} workspace
          WHERE workspace.id = ?
            AND (? OR EXISTS (SELECT 1 FROM ${memberTable()} member
                               WHERE member.workspace_id = workspace.id
                                 AND member.user_id = ?
                                 AND member.state = 'active'))`,
        [id, admin, viewer.id]
      ),
      admin ? readPlans(read) : Effect.succeed([]),
    ],
    { concurrency: 2 }
  )
  const [workspace] = yield* loadViews(read, rows, viewer)
  return workspace ? ({ plans, workspace } satisfies WorkspaceDetail) : null
})

/** Every workspace, plan and provisioning token, for those who run Kiln. */
export const listWorkspaceDirectoryEffect = Effect.fn("workspaces.directory")(
  function* (viewer: AuthenticatedUser) {
    const read = yield* reading("workspaces.directory")
    const [rows, plans, tokens] = yield* Effect.all(
      [
        read<WorkspaceRow>(
          // An account nobody has set up yet has an empty one, which is
          // nothing to anyone until they do.
          `SELECT ${workspaceColumns()} FROM ${workspaceTable()} workspace
             LEFT JOIN ${databaseTable("user")} person
               ON person.id = workspace.home_of
            WHERE person.id IS NULL OR ${hasSignInSql("person")}
               OR ${workspaceHoldsSql("workspace")}
            ORDER BY workspace.created_at DESC, workspace.id`
        ),
        readPlans(read),
        read<
          RowDataPacket & {
            created_at: number | string
            id: string
            last_used_at: number | string | null
            name: string
          }
        >(
          `SELECT id, name, created_at, last_used_at
             FROM ${databaseTable("provisioning_token")} ORDER BY created_at, id`
        ),
      ],
      { concurrency: "unbounded" }
    )
    return {
      plans,
      tokens: tokens.map((token) => ({
        createdAt: Number(token.created_at),
        id: token.id,
        lastUsedAt: number(token.last_used_at),
        name: token.name,
      })),
      workspaces: yield* loadViews(read, rows, viewer),
    } satisfies WorkspaceDirectory
  }
)

/** The plans a connector may name, by the key it names them with. */
export const provisionablePlansEffect = Effect.fn("workspaces.plans")(
  function* () {
    const read = yield* reading("workspaces.plans")
    const plans = yield* read<
      RowDataPacket & {
        backup_storage_bytes: number | string | null
        name: string
        plan_key: string
        relays: number | null
      }
    >(
      `SELECT plan_key, name, relays, backup_storage_bytes FROM ${planTable()}
        ORDER BY created_at, id`
    )
    return plans.map((plan) => ({
      backupStorageBytes: number(plan.backup_storage_bytes),
      key: plan.plan_key,
      name: plan.name,
      relays: plan.relays,
    }))
  }
)

/**
 * The workspace a connector calls `ref`, or would: the own workspace of
 * whoever is at `email`, when no connector has that yet.
 */
export const workspaceIdByRefEffect = Effect.fn("workspaces.byRef")(function* (
  ref: string,
  email?: string
) {
  const read = yield* reading("workspaces.byRef")
  const [row] = yield* read<RowDataPacket & { id: string }>(
    `SELECT workspace.id FROM ${workspaceTable()} workspace
       LEFT JOIN ${databaseTable("user")} person ON person.id = workspace.home_of
      WHERE workspace.external_ref = ?
         OR (workspace.external_ref IS NULL AND person.email = ?)
      ORDER BY workspace.external_ref IS NULL LIMIT 1`,
    [ref, email ?? ""]
  )
  return row?.id ?? null
})

// The own workspace of whoever is at an address, with nothing in it yet. An
// administrator's or a Relay Creator's is never just waiting for limits, and
// a locked one was locked for a reason.
const readEmptyOwn = (read: Read, email: string) =>
  read<RowDataPacket & { id: string }>(
    `SELECT workspace.id FROM ${workspaceTable()} workspace
       JOIN ${databaseTable("user")} person ON person.id = workspace.home_of
      WHERE person.email = ? AND workspace.status <> 'locked'
        AND NOT ${workspaceHoldsSql("workspace")}
        AND COALESCE(person.role, 'user') NOT IN ('admin', 'relay_creator')`,
    [email]
  ).pipe(Effect.map(([row]) => row?.id ?? null))

/**
 * The workspace that's set up when someone is given one: their own while it's
 * empty, rather than another beside it, or null for a new one.
 */
export const workspaceToSetUp = (tx: DatabaseTransaction, email: string) =>
  readEmptyOwn(tx.queryRows, email)
export const workspaceToSetUpEffect = Effect.fn("workspaces.toSetUp")(
  function* (email: string) {
    return yield* readEmptyOwn(yield* reading("workspaces.toSetUp"), email)
  }
)

/**
 * A workspace as connectors see it: what it may use and does, and nothing of
 * who is in it or what runs there.
 */
export const provisionedWorkspaceEffect = Effect.fn("workspaces.provisioned")(
  function* (id: string) {
    const read = yield* reading("workspaces.provisioned")
    const [row] = yield* read<WorkspaceRow>(
      `SELECT ${workspaceColumns()} FROM ${workspaceTable()} workspace
        WHERE workspace.id = ?`,
      [id]
    )
    if (!row)
      return yield* new ResourceNotFoundError({
        message: "Workspace not found",
        resource: "workspace",
      })
    const [allowances, relays, stored] = yield* Effect.all(
      [
        readAllowances(read, [id]),
        readRelayCounts(read, [id]),
        readStoredBytes(read, [id]),
      ],
      { concurrency: "unbounded" }
    )
    return {
      id: row.id,
      limits: limitsOf(allowances),
      name: workspaceIdentity(row).name,
      ref: row.external_ref,
      status: row.status,
      usage: {
        backupStorageBytes: Number(stored[0]?.amount ?? 0),
        relays: Number(relays[0]?.amount ?? 0),
      },
    }
  }
)

/** An allowance as the connector that keeps it last said it was. */
export const provisionedAllowanceEffect = Effect.fn(
  "workspaces.provisionedAllowance"
)(function* (ref: string) {
  const read = yield* reading("workspaces.provisionedAllowance")
  const [row] = yield* read<
    RowDataPacket & {
      manage_url: string | null
      plan_key: string
      quantity: number
      status: "active" | "ended"
      workspace_id: string
    }
  >(
    `SELECT allowance.workspace_id, allowance.quantity, allowance.status,
            allowance.manage_url, plan.plan_key
       FROM ${allowanceTable()} allowance
       JOIN ${planTable()} plan ON plan.id = allowance.plan_id
      WHERE allowance.external_ref = ?`,
    [ref]
  )
  if (!row)
    return yield* new ResourceNotFoundError({
      message: "Allowance not found",
      resource: "workspace-allowance",
    })
  return {
    manageUrl: row.manage_url,
    plan: row.plan_key,
    quantity: Number(row.quantity),
    ref,
    status: row.status,
    workspaceId: row.workspace_id,
  }
})
