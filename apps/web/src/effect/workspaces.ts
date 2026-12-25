import { randomUUID } from "node:crypto"

import { newInstanceId } from "@workspace/contracts"
import type { RowDataPacket } from "mysql2/promise"
import { Clock, Effect } from "effect"

import { Database, type DatabaseTransaction } from "@/effect/database"
import {
  BackupStorageError,
  PermissionDeniedError,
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
 * Why a workspace can't take another Relay from someone, or null when it can.
 * Holds the workspace, so two added at once can't both take the last place,
 * and nobody adds one to a workspace they're being taken out of.
 */
const refusalToAdd = Effect.fnUntraced(function* (
  tx: DatabaseTransaction,
  id: string,
  person: Pick<RelayAdder, "admin" | "id">
) {
  const row = yield* lockWorkspaceRow(tx, id)
  const role = yield* activeRole(tx, id, person.id)
  if (!managesWorkspace(role) && !(person.admin && row.installation))
    return "You can't add Relays to that workspace."
  const { limit, used } = yield* relayRoom(tx, id)
  return refusalFor(row.status, { relays: limit }, used)
})

// Someone's role in a workspace the transaction holds.
const activeRole = Effect.fnUntraced(function* (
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
    /**
     * How it came about: its creator started it on the plan anyone may, or
     * needed one for their Relays, or it was set up for someone.
     */
    readonly origin: "provisioned" | "relay" | "started"
    readonly ownerId: string
    /** What it may use; left out, nothing until it's given an allowance. */
    readonly allowance?: {
      readonly planId: string | null
      /** Without a plan: how many Relays, or no limit when left out. */
      readonly relays?: number
    }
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
       (id, name, status_changed_at, external_ref, origin, created_by,
        created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [
      input.id,
      input.name,
      now,
      input.externalRef ?? null,
      input.origin,
      input.createdBy,
      now,
    ]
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
         (id, workspace_id, plan_id, relays, automatic, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [
        randomUUID(),
        input.id,
        input.allowance.planId,
        input.allowance.relays ?? null,
        input.origin === "relay",
        now,
      ]
    )
})

export const workspaceNameFor = (person: { readonly name?: string | null }) => {
  // By character, so an emoji isn't cut in half.
  const name = [...(person.name?.trim() ?? "")].slice(0, 60).join("")
  return name ? `${name}'s workspace` : "My workspace"
}

interface ManagedRow extends RowDataPacket {
  id: string
  installation: number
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
    `SELECT workspace.id, workspace.name, workspace.installation,
            workspace.status, member.role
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

// A Relay Creator gets a workspace of their own once each they own is full,
// but not to get round one that's locked.
const mayMakeOwn = (owned: ReadonlyArray<Pick<ManagedRow, "status">>) =>
  !owned.some(({ status }) => status === "locked")

/** The workspaces someone may add a Relay to, and why one can't take any. */
export const relayWorkspaceOptionsEffect = Effect.fn("workspaces.relayOptions")(
  function* (user: AuthenticatedUser) {
    const read = yield* reading("workspaces.relayOptions")
    const rows = yield* readManaged(read, user, isPlatformAdmin(user))
    const ids = rows.map(({ id }) => id)
    const [allowances, counts] = ids.length
      ? yield* Effect.all(
          [readAllowances(read, ids), readRelayCounts(read, ids)],
          { concurrency: 2 }
        )
      : [[], []]
    const allowed = byWorkspace(allowances)
    const used = byWorkspace(counts)
    const options = rows.map((row) => ({
      id: row.id,
      name: row.name,
      refusal: refusalFor(
        row.status,
        limitsOf(allowed.get(row.id) ?? []),
        Number(used.get(row.id)?.[0]?.amount ?? 0)
      ),
      role: row.role,
      status: row.status,
    }))
    const owned = options.filter(({ role }) => role === "owner")
    const makesOwn =
      isRelayCreator(user) &&
      owned.every(({ refusal }) => refusal !== null) &&
      mayMakeOwn(owned)
    const own: RelayWorkspaceOption = {
      id: null,
      name: "A new workspace of your own",
      refusal: null,
      status: "active",
    }
    return [
      ...(makesOwn ? [own] : []),
      ...options.map(({ id, name, refusal, status }) => ({
        id,
        name,
        refusal,
        status,
      })),
    ] satisfies Array<RelayWorkspaceOption>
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
 * Whether workspaces mean anything to someone: they're in one or invited to
 * it, or a plan lets people start their own. Kiln's Workspaces page is only
 * in the sidebar once they do, or for whoever runs Kiln.
 */
export const usesWorkspacesEffect = Effect.fn("workspaces.used")(function* (
  userId: string
) {
  const read = yield* reading("workspaces.used")
  const [row] = yield* read<RowDataPacket & { used: number }>(
    `SELECT EXISTS (SELECT 1 FROM ${memberTable()} WHERE user_id = ?)
         OR EXISTS (SELECT 1 FROM ${planTable()} WHERE self_serve = 1) AS used`,
    [userId]
  )
  return Boolean(row?.used)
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

/** Who is adding a Relay, as pairing one keeps it. */
type RelayAdder = Pick<AuthenticatedUser, "id" | "name"> & {
  /** Administers the platform, so may use the installation's workspace. */
  readonly admin: boolean
  /** May add Relays without a workspace: one is made for them. */
  readonly creator: boolean
}

/**
 * The workspace a Relay someone adds goes to, with room held for it: the one
 * they chose, or the first of theirs that has any. A Relay Creator with no
 * room in one of their own gets one without limits, as their role has none.
 */
export const workspaceForNewRelay = Effect.fnUntraced(function* (
  tx: DatabaseTransaction,
  person: RelayAdder,
  chosen: string | null,
  // Someone else's, which they're given: only a workspace of their own takes
  // it. One an administrator hands them has a place made for it there, and
  // for no more than it.
  how: "added" | "given" | "handed" = "added"
) {
  if (chosen) {
    const refusal = yield* refusalToAdd(tx, chosen, person)
    if (refusal) return yield* new StateConflictError({ message: refusal })
    return chosen
  }
  const managed = yield* readManaged(tx.queryRows, person, person.admin)
  const owned = managed.filter(({ role }) => role === "owner")
  const shared = managed.filter(
    ({ installation, role }) =>
      role === "administrator" && !(person.admin && installation)
  )
  let refusal = "You need a workspace with room for a Relay."
  const withRoom = Effect.fnUntraced(function* (
    rows: ReadonlyArray<ManagedRow>
  ) {
    for (const { id } of rows) {
      const problem = yield* refusalToAdd(tx, id, person)
      if (!problem) return id
      refusal = problem
    }
    return null
  })
  const theirs = yield* withRoom(managed.filter((row) => !shared.includes(row)))
  if (theirs) return theirs
  if (person.creator ? mayMakeOwn(owned) : how === "handed" && !owned.length) {
    const id = newInstanceId()
    yield* insertWorkspace(tx, {
      allowance: { planId: null, ...(person.creator ? {} : { relays: 1 }) },
      createdBy: person.id,
      id,
      name: workspaceNameFor(person),
      origin: "relay",
      ownerId: person.id,
    })
    return id
  }
  const full =
    how === "handed" && owned.find(({ status }) => status === "active")
  if (full) {
    yield* giveRoom(tx, full.id, 1)
    return full.id
  }
  const others = how === "added" ? yield* withRoom(shared) : null
  if (others) return others
  return yield* new StateConflictError({ message: refusal })
})

// More Relays than a workspace may have, on the limits Hearth keeps for it
// itself. Those an administrator gave it stay as they are.
const giveRoom = Effect.fnUntraced(function* (
  tx: DatabaseTransaction,
  id: string,
  relays: number
) {
  const raised = yield* tx.execute(
    `UPDATE ${allowanceTable()} SET relays = relays + ?
      WHERE workspace_id = ? AND automatic = 1 AND relays IS NOT NULL
      ORDER BY created_at, id LIMIT 1`,
    [relays, id]
  )
  if (raised.affectedRows) return
  yield* tx.execute(
    `INSERT INTO ${allowanceTable()}
       (id, workspace_id, relays, backup_storage_bytes, automatic, created_at)
     VALUES (?, ?, ?, 0, 1, ?)`,
    [randomUUID(), id, relays, yield* Clock.currentTimeMillis]
  )
})

/**
 * Has the workspace made for someone's Relays follow whether they're a Relay
 * Creator: without a limit while they are, and with room for only what it
 * has once they aren't, so that taking the role away stops them adding more.
 * Limits an administrator gave it stay as they are.
 */
export const followRelayCreator = Effect.fnUntraced(function* (
  tx: DatabaseTransaction,
  userId: string,
  creator: boolean
) {
  const made = yield* tx.queryRows<RowDataPacket & { id: string }>(
    `SELECT id FROM ${workspaceTable()}
      WHERE created_by = ? AND origin = 'relay' ORDER BY id`,
    [userId]
  )
  const members: Array<string> = []
  const touched: Array<AccessTouched> = []
  for (const { id } of made) {
    yield* lockWorkspaceRow(tx, id)
    // One they passed on isn't given more for what they are now.
    if (creator && (yield* activeRole(tx, id, userId)) !== "owner") continue
    if (creator)
      yield* tx.execute(
        `UPDATE ${allowanceTable()} SET relays = NULL
          WHERE workspace_id = ? AND automatic = 1`,
        [id]
      )
    else {
      const ended = yield* tx.execute(
        `UPDATE ${allowanceTable()} SET relays = 0
          WHERE workspace_id = ? AND automatic = 1 AND relays IS NULL`,
        [id]
      )
      const { limit, used } = yield* relayRoom(tx, id)
      if (ended.affectedRows && limit !== null && used > limit)
        yield* giveRoom(tx, id, used - limit)
    }
    touched.push(yield* settleWorkspace(tx, id))
    members.push(...(yield* memberIds(tx, id)))
  }
  return { ...merged(...touched), members } satisfies WorkspaceChange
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
  person: RelayAdder,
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
      person.creator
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

const relayWorkspaceId = Effect.fnUntraced(function* (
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
 * The workspace a Relay goes to with its new owner. It stays where it is
 * when they are in that workspace; otherwise it would leave its old owner,
 * and everyone else there, holding it. Room is held for it. It takes one of
 * the workspace's owners to move it out, whoever added it.
 */
export const workspaceForNewOwner = Effect.fnUntraced(function* (
  tx: DatabaseTransaction,
  input: {
    readonly actor: Pick<RelayAdder, "admin" | "id">
    readonly owner: RelayAdder
    readonly relayId: string
  }
) {
  const { actor, owner } = input
  const current = yield* relayWorkspaceId(tx.queryRows, input.relayId, latest)
  if (current) {
    const { installation } = yield* lockWorkspaceRow(tx, current)
    // The installation's is also run by those who administer the platform.
    if (
      (owner.admin && installation) ||
      (yield* activeRole(tx, current, owner.id))
    )
      return current
    if (!actor.admin && (yield* activeRole(tx, current, actor.id)) !== "owner")
      return yield* new StateConflictError({
        message:
          "Only an owner of this Relay's workspace can give it to someone outside it.",
      })
  }
  return yield* workspaceForNewRelay(
    tx,
    owner,
    null,
    actor.admin && !owner.admin ? "handed" : "given"
  ).pipe(
    Effect.catchTag("StateConflictError", () =>
      Effect.fail(
        new StateConflictError({
          message:
            "The new owner needs a workspace of their own with room for this Relay, or a place in the one it's in.",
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
          ...(person.state === "invited"
            ? { id: person.email, name: person.email }
            : { id: person.user_id, name: person.name }),
          role: person.role,
          state: person.state,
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

/**
 * Whether someone already has the one workspace they may start themselves,
 * whichever plan it's on now. One made for their Relays, or set up for them,
 * isn't it.
 */
export const startedOwnWorkspace = Effect.fnUntraced(function* (
  read: Read,
  userId: string
) {
  const rows = yield* read(
    `SELECT 1 FROM ${workspaceTable()}
      WHERE created_by = ? AND origin = 'started' LIMIT 1`,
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
