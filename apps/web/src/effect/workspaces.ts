import { randomUUID } from "node:crypto"

import { newInstanceId } from "@workspace/contracts"
import type { RowDataPacket } from "mysql2/promise"
import { Clock, Effect } from "effect"

import { Database, type DatabaseTransaction } from "@/effect/database"
import {
  BackupStorageError,
  ResourceNotFoundError,
  StateConflictError,
} from "@/effect/errors"
import { isPlatformAdmin, isRelayCreator } from "@/lib/access-control"
import type { AuthenticatedUser } from "@/lib/auth-session"
import { advanceAuthorizationRevisionEffect } from "@/lib/authorization-revision"
import { databaseTable } from "@/lib/database-config"
import {
  managesWorkspace,
  totalLimits,
  type MyWorkspaces,
  type RelayWorkspaceOption,
  type WorkspaceDirectory,
  type WorkspaceLimits,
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

export interface WorkspaceRow extends RowDataPacket {
  created_at: number | string
  external_ref: string | null
  id: string
  installation: number
  name: string
  status: WorkspaceStatus
  status_changed_at: number | string
}

interface AllowanceRow extends RowDataPacket {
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
  role: WorkspaceRole
  state: "active" | "invited"
  user_id: string
  workspace_id: string
}

// Reads what's committed now. A transaction's plain reads see what was there
// at its first one, which may be before it held the workspace.
const latest = "LOCK IN SHARE MODE"

// Active allowances, each with its plan's limits, or its own without one.
const readAllowances = (
  read: Read,
  ids: ReadonlyArray<string>,
  locking: typeof latest | "" = ""
) =>
  read<AllowanceRow>(
    `SELECT allowance.id, allowance.workspace_id, allowance.external_ref,
            allowance.quantity, allowance.manage_url, plan.name AS plan_name,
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

// What's kept on destinations the platform provides. Kiln's own backups are
// nobody's, and what's on someone's own destination costs the platform
// nothing.
const readStoredBytes = (read: Read, ids: ReadonlyArray<string>) =>
  read<RowDataPacket & { amount: number | string; workspace_id: string }>(
    `SELECT relay.workspace_id, SUM(artifact.bytes) AS amount
       FROM ${databaseTable("relay")} relay
       JOIN ${databaseTable("backup")} backup
         ON backup.relay_id = relay.id AND backup.target_kind <> 'platform'
       JOIN ${databaseTable("backup_artifact")} artifact
         ON artifact.backup_id = backup.id AND artifact.status = 'available'
       JOIN ${databaseTable("backup_storage")} storage
         ON storage.id = artifact.storage_id AND storage.owner_user_id IS NULL
      WHERE relay.workspace_id IN (${marks(ids)})
      GROUP BY relay.workspace_id`,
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
    `SELECT * FROM ${workspaceTable()} WHERE id = ? FOR UPDATE`,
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
const relayRoom = Effect.fnUntraced(function* (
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
  if (limit === 0) return "This workspace has no plan for Relays."
  return limit === 1
    ? "This workspace already has its one Relay."
    : `This workspace already has its ${limit} Relays.`
}

/**
 * Refuses a workspace another Relay when it has no room for one. Holds the
 * workspace, so two added at once can't both take the last place.
 */
export const requireRelayRoom = Effect.fnUntraced(function* (
  tx: DatabaseTransaction,
  id: string
) {
  const row = yield* lockWorkspaceRow(tx, id)
  const { limit, used } = yield* relayRoom(tx, id)
  const refusal = refusalFor(row.status, { relays: limit }, used)
  if (refusal) return yield* new StateConflictError({ message: refusal })
})

/**
 * A workspace, with its owner and what it may use. Its ID is reserved with
 * it, for good, as an instance's is (docs/instance-ids.md): one that's taken
 * fails the change, which picks another when it's asked for again.
 */
export const insertWorkspace = Effect.fnUntraced(function* (
  tx: DatabaseTransaction,
  input: {
    readonly createdBy: string | null
    readonly externalRef?: string
    readonly id: string
    readonly name: string
    readonly ownerId: string
    /** What it may use; left out, nothing until it's given an allowance. */
    readonly allowance?: { readonly planId: string | null }
  }
) {
  const now = yield* Clock.currentTimeMillis
  yield* tx.execute(
    `INSERT INTO ${databaseTable("instance_id")} (id, kind, created_at)
     VALUES (?, 'workspace', ?)`,
    [input.id, now]
  )
  yield* tx.execute(
    `INSERT INTO ${workspaceTable()}
       (id, name, status_changed_at, external_ref, created_by, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [input.id, input.name, now, input.externalRef ?? null, input.createdBy, now]
  )
  yield* tx.execute(
    `INSERT INTO ${memberTable()}
       (workspace_id, user_id, role, state, invited_by, created_at)
     VALUES (?, ?, 'owner', 'active', ?, ?)`,
    [input.id, input.ownerId, input.createdBy, now]
  )
  if (input.allowance)
    yield* tx.execute(
      `INSERT INTO ${allowanceTable()}
         (id, workspace_id, plan_id, created_at) VALUES (?, ?, ?, ?)`,
      [randomUUID(), input.id, input.allowance.planId, now]
    )
})

export const workspaceNameFor = (person: { readonly name?: string | null }) =>
  person.name?.trim()
    ? `${person.name.trim().slice(0, 60)}'s workspace`
    : "My workspace"

interface ManagedRow extends RowDataPacket {
  id: string
  name: string
  role: WorkspaceRole | null
  status: WorkspaceStatus
}

// The workspaces someone may add a Relay to, those they own first. Anyone
// who administers the platform also adds to the installation's.
const readManaged = (
  read: Read,
  user: Pick<AuthenticatedUser, "id">,
  admin: boolean
) =>
  read<ManagedRow>(
    `SELECT workspace.id, workspace.name, workspace.status, member.role
       FROM ${workspaceTable()} workspace
       LEFT JOIN ${memberTable()} member
         ON member.workspace_id = workspace.id AND member.user_id = ?
        AND member.state = 'active'
        AND member.role IN ('owner', 'administrator')
      WHERE member.user_id IS NOT NULL${admin ? " OR workspace.installation = 1" : ""}
      ORDER BY workspace.installation DESC, member.role = 'owner' DESC,
               workspace.created_at, workspace.id`,
    [user.id]
  )

/** The workspaces someone may add a Relay to, and why one can't take any. */
export const relayWorkspaceOptionsEffect = Effect.fn("workspaces.relayOptions")(
  function* (user: AuthenticatedUser) {
    const read = yield* reading("workspaces.relayOptions")
    const rows = yield* readManaged(read, user, isPlatformAdmin(user))
    if (!rows.length) return [] as Array<RelayWorkspaceOption>
    const ids = rows.map(({ id }) => id)
    const [allowances, counts] = yield* Effect.all(
      [readAllowances(read, ids), readRelayCounts(read, ids)],
      { concurrency: 2 }
    )
    const allowed = byWorkspace(allowances)
    const used = byWorkspace(counts)
    return rows.map((row): RelayWorkspaceOption => ({
      id: row.id,
      name: row.name,
      refusal: refusalFor(
        row.status,
        limitsOf(allowed.get(row.id) ?? []),
        Number(used.get(row.id)?.[0]?.amount ?? 0)
      ),
    }))
  }
)

/**
 * Refuses to start adding a Relay that would have nowhere to go. Which
 * workspace takes it, and whether it still has room, is settled as it's saved.
 */
export const requireWorkspaceForRelay = Effect.fn("workspaces.relayRoom")(
  function* (user: AuthenticatedUser, chosen: string | undefined) {
    const options = yield* relayWorkspaceOptionsEffect(user)
    const candidates = chosen
      ? options.filter(({ id }) => id === chosen)
      : options
    if (candidates.some(({ refusal }) => refusal === null)) return
    // One is made for a Relay Creator who has none.
    if (!chosen && isRelayCreator(user)) return
    return yield* new StateConflictError({
      message:
        candidates[0]?.refusal ?? "You need a workspace with room for a Relay.",
    })
  }
)

/** Whether someone manages any workspace, and so may add Relays. */
export const managesAnyWorkspaceEffect = Effect.fn("workspaces.managesAny")(
  function* (userId: string) {
    const read = yield* reading("workspaces.managesAny")
    const rows = yield* read(
      `SELECT 1 FROM ${memberTable()} member
         JOIN ${workspaceTable()} workspace ON workspace.id = member.workspace_id
        WHERE member.user_id = ? AND member.state = 'active'
          AND member.role IN ('owner', 'administrator')
          AND workspace.status <> 'locked' LIMIT 1`,
      [userId]
    )
    return rows.length > 0
  }
)

/**
 * Whether this Kiln has workspaces to speak of: any besides its own, or a
 * plan people may start one on. Until then its pages don't mention them.
 */
export const usesWorkspacesEffect = Effect.fn("workspaces.used")(function* () {
  const read = yield* reading("workspaces.used")
  const [row] = yield* read<RowDataPacket & { used: number }>(
    `SELECT EXISTS (SELECT 1 FROM ${workspaceTable()} WHERE installation = 0)
         OR EXISTS (SELECT 1 FROM ${planTable()} WHERE self_serve = 1) AS used`
  )
  return Boolean(row?.used)
})

/** Who is adding a Relay, as pairing one keeps it. */
export type RelayAdder = Pick<AuthenticatedUser, "id" | "name"> & {
  /** Administers the platform, so may use the installation's workspace. */
  readonly admin: boolean
  /** May add Relays without a workspace: one is made for them. */
  readonly creator: boolean
}

export const relayAdderOf = (user: AuthenticatedUser): RelayAdder => ({
  admin: isPlatformAdmin(user),
  creator: isRelayCreator(user),
  id: user.id,
  name: user.name,
})

/**
 * The workspace a Relay someone adds goes to, with room held for it: the one
 * they chose, or the first of theirs that has any. A Relay Creator without
 * one of their own gets one, without limits, as their role has none.
 */
export const workspaceForNewRelay = Effect.fnUntraced(function* (
  tx: DatabaseTransaction,
  person: RelayAdder,
  chosen: string | null
) {
  const managed = yield* readManaged(tx.queryRows, person, person.admin)
  if (chosen) {
    if (!managed.some(({ id }) => id === chosen))
      return yield* new ResourceNotFoundError({
        message: "You can't add Relays to that workspace.",
        resource: "workspace",
      })
    yield* requireRelayRoom(tx, chosen)
    return chosen
  }
  if (person.creator && !managed.some(({ role }) => role === "owner")) {
    const id = newInstanceId()
    yield* insertWorkspace(tx, {
      allowance: { planId: null },
      createdBy: person.id,
      id,
      name: workspaceNameFor(person),
      ownerId: person.id,
    })
    return id
  }
  let refusal = "You need a workspace with room for a Relay."
  for (const { id } of managed) {
    const { status } = yield* lockWorkspaceRow(tx, id)
    const { limit, used } = yield* relayRoom(tx, id)
    const problem = refusalFor(status, { relays: limit }, used)
    if (!problem) return id
    refusal = problem
  }
  return yield* new StateConflictError({ message: refusal })
})

export const installationWorkspaceId = Effect.fnUntraced(function* (
  read: Read
) {
  const [row] = yield* read<RowDataPacket & { id: string }>(
    `SELECT id FROM ${workspaceTable()} WHERE installation = 1 LIMIT 1`
  )
  if (!row) return yield* Effect.die("The installation has no workspace")
  return row.id
})

export const workspaceRelayIds = Effect.fnUntraced(function* (
  tx: DatabaseTransaction,
  id: string
) {
  const rows = yield* tx.queryRows<RowDataPacket & { id: string }>(
    `SELECT id FROM ${databaseTable("relay")} WHERE workspace_id = ? ORDER BY id`,
    [id]
  )
  return rows.map((row) => row.id)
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
     UNION SELECT owner_id FROM ${databaseTable("app")} WHERE relay_id ${on}`,
    [
      workspaceId,
      ...relayIds,
      ...relayIds,
      ...relayIds,
      ...relayIds,
      ...relayIds,
    ]
  )
  return rows.flatMap((row) => (row.user_id ? [row.user_id] : []))
})

/** Whose access a change touched, and where, for open pages and Relays. */
export interface AccessTouched {
  readonly people: ReadonlyArray<string>
  readonly relayIds: ReadonlyArray<string>
}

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

/**
 * The workspace a Relay goes to with its new owner. It stays where it is
 * when they are in that workspace; otherwise it would leave its old owner,
 * and everyone else there, holding it. Room is held for it.
 */
export const workspaceForNewOwner = Effect.fnUntraced(function* (
  tx: DatabaseTransaction,
  input: {
    readonly byAdmin: boolean
    readonly owner: RelayAdder
    readonly relayId: string
  }
) {
  const [current] = yield* tx.queryRows<
    RowDataPacket & { member: string | null; workspace_id: string | null }
  >(
    `SELECT relay.workspace_id, member.user_id AS member
       FROM ${databaseTable("relay")} relay
       LEFT JOIN ${memberTable()} member
         ON member.workspace_id = relay.workspace_id AND member.user_id = ?
        AND member.state = 'active'
      WHERE relay.id = ?`,
    [input.owner.id, input.relayId]
  )
  if (current?.member && current.workspace_id) return current.workspace_id
  if (input.owner.admin && current?.workspace_id) {
    // The installation's already, which administrators run.
    const installation = yield* installationWorkspaceId(tx.queryRows)
    if (current.workspace_id === installation) return installation
  }
  return yield* workspaceForNewRelay(
    tx,
    // An administrator handing someone a Relay gives them a place for it.
    { ...input.owner, creator: input.owner.creator || input.byAdmin },
    null
  ).pipe(
    Effect.catchTag("StateConflictError", () =>
      Effect.fail(
        new StateConflictError({
          message:
            "The new owner needs a workspace with room for this Relay, or a place in the one it's in.",
        })
      )
    )
  )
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
  const [relay] = yield* tx.queryRows<
    RowDataPacket & { workspace_id: string | null }
  >(`SELECT workspace_id FROM ${databaseTable("relay")} WHERE id = ?`, [
    relayId,
  ])
  const from = relay?.workspace_id ?? null
  if (from === to) return { people: [], relayIds: [] } satisfies AccessTouched
  yield* tx.execute(
    `UPDATE ${databaseTable("relay")} SET workspace_id = ? WHERE id = ?`,
    [to, relayId]
  )
  // Whoever holds anything on it, in case either workspace limits it.
  const people = [
    ...(yield* holdersOn(tx, to, [relayId])),
    ...(from ? yield* holdersOn(tx, from, [relayId]) : []),
  ]
  yield* advancePeople(tx, people, [relayId])
  const settled = from ? yield* settleWorkspace(tx, from) : null
  return {
    people: [...new Set([...people, ...(settled?.people ?? [])])],
    relayIds: [relayId, ...(settled?.relayIds ?? [])],
  } satisfies AccessTouched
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
  const [relay] = yield* tx.queryRows<
    RowDataPacket & { workspace_id: string | null }
  >(`SELECT workspace_id FROM ${databaseTable("relay")} WHERE id = ?`, [
    relayId,
  ])
  const id = relay?.workspace_id
  if (!id) return
  const { backupStorageBytes: limit } = limitsOf(
    yield* readAllowances(tx.queryRows, [id])
  )
  if (limit === null) return
  const [stored] = yield* readStoredBytes(tx.queryRows, [id])
  if (Number(stored?.amount ?? 0) < limit) return
  return yield* BackupStorageError.make({
    code: "workspace_storage_full",
    operation,
    reason:
      limit === 0
        ? "This workspace's plan includes no backup storage. Back up to a destination of your own."
        : "This workspace's backup storage is full. Delete a backup, add storage, or back up to a destination of your own.",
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
                person.name, person.email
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
    return {
      allowances: granted.map((allowance) => ({
        backupStorageBytes: number(allowance.backup_storage_bytes),
        id: allowance.id,
        managed: allowance.external_ref !== null,
        // Where it's paid for, which is for whoever runs the workspace.
        manageUrl: canManage ? allowance.manage_url : null,
        plan: allowance.plan_name,
        quantity: Number(allowance.quantity),
        relays: allowance.relays,
      })),
      canManage,
      canOwn: admin || (role === "owner" && row.status !== "locked"),
      id: row.id,
      installation: Boolean(row.installation),
      limits: limitsOf(granted),
      members: people
        .filter(({ state }) => canManage || state === "active")
        .map((person) => ({
          email: canManage ? person.email : null,
          // Whether an address has an account, and whose, isn't said until
          // its owner accepts.
          name: person.state === "invited" ? person.email : person.name,
          role: person.role,
          state: person.state,
          userId: person.user_id,
        })),
      name: row.name,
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

interface InvitedRow extends RowDataPacket {
  inviter: string | null
  name: string
  role: WorkspaceRole
  workspace_id: string
}

/** The plan anyone may start a workspace on, if there is one. */
export const selfServePlan = Effect.fnUntraced(function* (read: Read) {
  const [plan] = yield* read<RowDataPacket & { id: string }>(
    `SELECT id FROM ${planTable()} WHERE self_serve = 1
      ORDER BY created_at, id LIMIT 1`
  )
  return plan?.id ?? null
})

/** Whether someone already has the one workspace they may start themselves. */
export const startedOwnWorkspace = Effect.fnUntraced(function* (
  read: Read,
  userId: string
) {
  const rows = yield* read(
    `SELECT 1 FROM ${workspaceTable()} workspace
       JOIN ${allowanceTable()} allowance
         ON allowance.workspace_id = workspace.id AND allowance.status = 'active'
       JOIN ${planTable()} plan ON plan.id = allowance.plan_id AND plan.self_serve = 1
      WHERE workspace.created_by = ? LIMIT 1`,
    [userId]
  )
  return rows.length > 0
})

/** Someone's workspaces, and those they're invited to. */
export const listMyWorkspacesEffect = Effect.fn("workspaces.mine")(function* (
  viewer: AuthenticatedUser
) {
  const read = yield* reading("workspaces.mine")
  const [rows, invited, plan, started] = yield* Effect.all(
    [
      read<WorkspaceRow>(
        `SELECT workspace.* FROM ${workspaceTable()} workspace
           JOIN ${memberTable()} member ON member.workspace_id = workspace.id
          WHERE member.user_id = ? AND member.state = 'active'
          ORDER BY workspace.name, workspace.id`,
        [viewer.id]
      ),
      read<InvitedRow>(
        `SELECT member.workspace_id, member.role, workspace.name,
                inviter.name AS inviter
           FROM ${memberTable()} member
           JOIN ${workspaceTable()} workspace ON workspace.id = member.workspace_id
           LEFT JOIN ${databaseTable("user")} inviter ON inviter.id = member.invited_by
          WHERE member.user_id = ? AND member.state = 'invited'
          ORDER BY member.created_at`,
        [viewer.id]
      ),
      selfServePlan(read),
      startedOwnWorkspace(read, viewer.id),
    ],
    { concurrency: "unbounded" }
  )
  return {
    canCreate: plan !== null && !started,
    invitations: invited.map((row) => ({
      inviter: row.inviter,
      name: row.name,
      role: row.role,
      workspaceId: row.workspace_id,
    })),
    workspaces: yield* loadViews(read, rows, viewer),
  } satisfies MyWorkspaces
})

/** Every workspace, plan and provisioning token, for those who run Kiln. */
export const listWorkspaceDirectoryEffect = Effect.fn("workspaces.directory")(
  function* (viewer: AuthenticatedUser) {
    const read = yield* reading("workspaces.directory")
    const [rows, plans, tokens] = yield* Effect.all(
      [
        read<WorkspaceRow>(
          `SELECT * FROM ${workspaceTable()}
            ORDER BY installation DESC, created_at DESC, id`
        ),
        read<
          RowDataPacket & {
            backup_storage_bytes: number | string | null
            id: string
            in_use: number | string
            name: string
            plan_key: string
            relays: number | null
            self_serve: number
          }
        >(
          `SELECT plan.*, (SELECT COUNT(*) FROM ${allowanceTable()} allowance
                            WHERE allowance.plan_id = plan.id
                              AND allowance.status = 'active') AS in_use
             FROM ${planTable()} plan ORDER BY plan.created_at, plan.id`
        ),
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
      plans: plans.map((plan) => ({
        backupStorageBytes: number(plan.backup_storage_bytes),
        id: plan.id,
        inUse: Number(plan.in_use),
        key: plan.plan_key,
        name: plan.name,
        relays: plan.relays,
        selfServe: Boolean(plan.self_serve),
      })),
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

/** The workspace a connector calls `ref`, if it made one. */
export const workspaceIdByRefEffect = Effect.fn("workspaces.byRef")(function* (
  ref: string
) {
  const read = yield* reading("workspaces.byRef")
  const [row] = yield* read<RowDataPacket & { id: string }>(
    `SELECT id FROM ${workspaceTable()} WHERE external_ref = ?`,
    [ref]
  )
  return row?.id ?? null
})

/**
 * A workspace as connectors see it: what it may use and does, and nothing of
 * who is in it or what runs there.
 */
export const provisionedWorkspaceEffect = Effect.fn("workspaces.provisioned")(
  function* (id: string) {
    const read = yield* reading("workspaces.provisioned")
    const [row] = yield* read<WorkspaceRow>(
      `SELECT * FROM ${workspaceTable()} WHERE id = ?`,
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
      name: row.name,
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
