import { randomUUID } from "node:crypto"

import { newInstanceId } from "@workspace/contracts"
import type { RowDataPacket } from "mysql2/promise"
import { Clock, Effect } from "effect"

import { Database, type DatabaseTransaction } from "@/effect/database"
import { retryDeadlocks } from "@/effect/database-deadlocks"
import { ResourceNotFoundError, StateConflictError } from "@/effect/errors"
import {
  activeRole,
  allowanceTable,
  latest,
  lockWorkspaceRow,
  memberIds,
  memberTable,
  merged,
  moveRelay,
  relayRoom,
  relayWorkspaceId,
  selfServePlan,
  settleWorkspace,
  workspaceTable,
  type WorkspaceChange,
  type WorkspaceRow,
} from "@/effect/workspaces"
import { databaseTable } from "@/lib/database-config"
import { roleWithoutLimits } from "@/lib/workspaces"

// Everyone's own workspace (docs/workspaces.md). Nobody is ever in none: they
// have their own, or are in or invited to someone else's. Administrators and
// Relay Creators always have their own, without limits for as long as they
// have the role.

interface PersonRow extends RowDataPacket {
  id: string
  name: string | null
  role: string | null
  startedOnPlan: number
}

// Held until the transaction ends, so nobody is given two at once.
const lockPerson = Effect.fnUntraced(function* (
  tx: DatabaseTransaction,
  userId: string
) {
  const [person] = yield* tx.queryRows<PersonRow>(
    `SELECT id, name, role, startedOnPlan FROM ${databaseTable("user")}
      WHERE id = ? FOR UPDATE`,
    [userId]
  )
  return person ?? null
})

export const insertAllowance = Effect.fnUntraced(function* (
  tx: DatabaseTransaction,
  workspaceId: string,
  allowance: {
    /** Hearth's own doing, not anyone's. */
    readonly automatic: boolean
    readonly backupStorageBytes?: number | null
    readonly planId?: string | null
    readonly relays?: number | null
  }
) {
  yield* tx.execute(
    `INSERT INTO ${allowanceTable()}
       (id, workspace_id, plan_id, relays, backup_storage_bytes, automatic,
        created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [
      randomUUID(),
      workspaceId,
      allowance.planId ?? null,
      allowance.relays ?? null,
      allowance.backupStorageBytes ?? null,
      allowance.automatic,
      yield* Clock.currentTimeMillis,
    ]
  )
})

const addOwner = Effect.fnUntraced(function* (
  tx: DatabaseTransaction,
  workspaceId: string,
  ownerId: string,
  invitedBy: string | null
) {
  yield* tx.execute(
    `INSERT INTO ${memberTable()}
       (workspace_id, user_id, role, state, invited_by, created_at)
     VALUES (?, ?, 'owner', 'active', ?, ?)`,
    [workspaceId, ownerId, invitedBy, yield* Clock.currentTimeMillis]
  )
})

// Its ID is reserved with it, for good, as an instance's is
// (docs/instance-ids.md): one that's taken fails the change, which picks
// another when it's asked for again.
const insertRow = Effect.fnUntraced(function* (
  tx: DatabaseTransaction,
  row: {
    readonly externalRef?: string | undefined
    readonly homeOf: string | null
    readonly id: string
    readonly name: string | null
  }
) {
  const now = yield* Clock.currentTimeMillis
  yield* tx.execute(
    `INSERT INTO ${databaseTable("instance_id")} (id, kind, created_at)
     VALUES (?, 'workspace', ?)`,
    [row.id, now]
  )
  yield* tx.execute(
    `INSERT INTO ${workspaceTable()}
       (id, name, home_of, status_changed_at, external_ref, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [row.id, row.name, row.homeOf, now, row.externalRef ?? null, now]
  )
})

const ownWorkspaceId = Effect.fnUntraced(function* (
  { queryRows }: DatabaseTransaction,
  userId: string
) {
  const [own] = yield* queryRows<RowDataPacket & { id: string }>(
    `SELECT id FROM ${workspaceTable()} WHERE home_of = ?`,
    [userId]
  )
  return own?.id ?? null
})

// Puts someone's own workspace on the plan everyone starts on. They do once,
// whatever became of the workspace they started it with.
const startOnPlan = Effect.fnUntraced(function* (
  tx: DatabaseTransaction,
  id: string,
  person: PersonRow
) {
  if (person.startedOnPlan) return
  // Held, so someone new isn't missed while a plan is made that one.
  const planId = yield* selfServePlan(tx.queryRows, latest)
  if (!planId) return
  yield* insertAllowance(tx, id, { automatic: true, planId })
  yield* tx.execute(
    `UPDATE ${databaseTable("user")} SET startedOnPlan = 1 WHERE id = ?`,
    [person.id]
  )
})

/**
 * A workspace for someone. The first they get is their own, which starts on
 * the plan everyone's does, unless it's given an allowance here.
 */
export const insertWorkspace = Effect.fnUntraced(function* (
  tx: DatabaseTransaction,
  input: {
    /** What someone gives it: a plan, or no limits. */
    readonly allowance?: { readonly planId: string | null }
    readonly externalRef?: string
    readonly id: string
    /** Who set it up for them, if anyone did. */
    readonly invitedBy: string | null
    /** Left out, it's called after them. */
    readonly name: string | null
    readonly ownerId: string
  }
) {
  const { allowance, id, ownerId } = input
  const person = yield* lockPerson(tx, ownerId)
  if (!person)
    return yield* new ResourceNotFoundError({
      message: "Their account is gone",
      resource: "user",
    })
  const first = (yield* ownWorkspaceId(tx, ownerId)) === null
  yield* insertRow(tx, {
    externalRef: input.externalRef,
    homeOf: first ? ownerId : null,
    id,
    name:
      input.name ??
      (first || !person.name?.trim()
        ? null
        : `${person.name.trim()}'s workspace`),
  })
  yield* addOwner(tx, id, ownerId, input.invitedBy)
  if (allowance)
    yield* insertAllowance(tx, id, { ...allowance, automatic: false })
  if (!first) return
  if (!allowance) yield* startOnPlan(tx, id, person)
  if (roleWithoutLimits(person.role))
    yield* insertAllowance(tx, id, { automatic: true })
})

// One that's nobody's yet, which Kiln's first Relays wait in for its first
// administrator.
const waitingWorkspaceId = Effect.fnUntraced(function* ({
  queryRows,
}: DatabaseTransaction) {
  const [waiting] = yield* queryRows<RowDataPacket & { id: string }>(
    `SELECT workspace.id FROM ${workspaceTable()} workspace
      WHERE workspace.home_of IS NULL AND workspace.external_ref IS NULL
        AND NOT EXISTS (SELECT 1 FROM ${memberTable()} member
                         WHERE member.workspace_id = workspace.id)
      ORDER BY workspace.created_at, workspace.id LIMIT 1 FOR UPDATE`
  )
  return waiting?.id ?? null
})

// Gives someone's own workspace what their role does: no limits, and for an
// administrator, no lock.
const liftLimits = Effect.fnUntraced(function* (
  tx: DatabaseTransaction,
  id: string,
  role: PersonRow["role"]
) {
  yield* tx.execute(
    `DELETE FROM ${allowanceTable()}
      WHERE workspace_id = ? AND automatic = 1 AND plan_id IS NULL`,
    [id]
  )
  yield* insertAllowance(tx, id, { automatic: true })
  return yield* settleWorkspace(tx, id, role === "admin" ? false : undefined)
})

// Someone's own workspace, made when they have none. For a transaction that
// holds their account.
const ownWorkspace = Effect.fnUntraced(function* (
  tx: DatabaseTransaction,
  person: Pick<PersonRow, "id" | "role">
) {
  const own = yield* ownWorkspaceId(tx, person.id)
  if (own) return own
  const waiting = person.role === "admin" ? yield* waitingWorkspaceId(tx) : null
  if (waiting) {
    yield* tx.execute(
      `UPDATE ${workspaceTable()} SET home_of = ? WHERE id = ?`,
      [person.id, waiting]
    )
    yield* addOwner(tx, waiting, person.id, null)
    // Administrators may have changed its limits, or locked it.
    yield* liftLimits(tx, waiting, person.role)
    return waiting
  }
  const id = newInstanceId()
  yield* insertWorkspace(tx, {
    id,
    invitedBy: null,
    name: null,
    ownerId: person.id,
  })
  return id
})

/**
 * Gives a workspace of their own to each of these people who's in none, nor
 * invited to one, and to whoever's role comes with one. Run after anything
 * that makes an account or takes someone out of a workspace.
 */
export const ensureWorkspaces = Effect.fnUntraced(function* (
  tx: DatabaseTransaction,
  userIds: ReadonlyArray<string>
) {
  // In one order, so two such changes queue rather than deadlock.
  for (const userId of [...new Set(userIds)].sort()) {
    const person = yield* lockPerson(tx, userId)
    if (!person) continue
    if (!roleWithoutLimits(person.role)) {
      // What's committed now, as someone else may be taking them out of the
      // other one they were in.
      const [held] = yield* tx.queryRows(
        `SELECT 1 FROM ${memberTable()} WHERE user_id = ? LIMIT 1
          LOCK IN SHARE MODE`,
        [userId]
      )
      if (held) continue
    }
    yield* ownWorkspace(tx, person)
  }
})

/**
 * `ensureWorkspaces` for an account Better Auth keeps, which it makes in a
 * transaction of its own. Signing in asks again, in case it failed then.
 * Answers whether it had to.
 */
export const ensureWorkspaceEffect = Effect.fn("workspaces.ensure")(function* (
  userId: string
) {
  const database = yield* Database
  const [held] = yield* database.queryRows(
    "workspaces.ensure.read",
    `SELECT 1 FROM ${memberTable()} WHERE user_id = ? LIMIT 1`,
    [userId]
  )
  if (held) return false
  yield* database
    .transaction("workspaces.ensure", (tx) => ensureWorkspaces(tx, [userId]))
    .pipe(retryDeadlocks)
  return true
})

// Room for more Relays, on limits Hearth keeps for the workspace itself. Those
// anyone gave it stay as they are, and with none its backups aren't limited
// either.
const giveRoom = Effect.fnUntraced(function* (
  tx: DatabaseTransaction,
  id: string,
  relays: number
) {
  const raised = yield* tx.execute(
    `UPDATE ${allowanceTable()} SET relays = relays + ?
      WHERE workspace_id = ? AND automatic = 1 AND plan_id IS NULL
        AND relays IS NOT NULL
      ORDER BY created_at, id LIMIT 1`,
    [relays, id]
  )
  if (raised.affectedRows) return
  const [other] = yield* tx.queryRows(
    `SELECT 1 FROM ${allowanceTable()}
      WHERE workspace_id = ? AND status = 'active' LIMIT 1`,
    [id]
  )
  yield* insertAllowance(tx, id, {
    automatic: true,
    backupStorageBytes: other ? 0 : null,
    relays,
  })
})

// Takes away the limits' absence a role gave a workspace. It keeps room for
// what it has, so nothing in it becomes read-only, but can't take more.
const endRoleLimits = Effect.fnUntraced(function* (
  tx: DatabaseTransaction,
  id: string
) {
  const ended = yield* tx.execute(
    `DELETE FROM ${allowanceTable()}
      WHERE workspace_id = ? AND automatic = 1 AND plan_id IS NULL
        AND relays IS NULL`,
    [id]
  )
  const { limit, used } = yield* relayRoom(tx, id)
  if (ended.affectedRows && limit !== null && used > limit)
    yield* giveRoom(tx, id, used - limit)
  return yield* settleWorkspace(tx, id)
})

const nothing: WorkspaceChange = { members: [], people: [], relayIds: [] }

// Relays nobody added, such as the one on Kiln's own host, are for
// administrators to have. They move on to one's workspace from a workspace
// that no longer is.
const releasePlatformRelays = Effect.fnUntraced(function* (
  tx: DatabaseTransaction,
  id: string
) {
  const relays = yield* tx.queryRows<RowDataPacket & { id: string }>(
    `SELECT id FROM ${databaseTable("relay")}
      WHERE workspace_id = ? AND created_by IS NULL ORDER BY id
        LOCK IN SHARE MODE`,
    [id]
  )
  if (!relays.length) return nothing
  const to = yield* workspaceForNobody(tx)
  const moved = yield* Effect.forEach(relays, (relay) =>
    moveRelay(tx, relay.id, to)
  )
  return {
    ...merged(...moved),
    members: yield* memberIds(tx, to),
  } satisfies WorkspaceChange
})

/**
 * Has someone's own workspace follow the platform role they have now. One
 * that comes without limits lifts those on it, or gives them one. Without it,
 * the limits they had come back.
 */
export const followRole = Effect.fnUntraced(function* (
  tx: DatabaseTransaction,
  userId: string
) {
  const person = yield* lockPerson(tx, userId)
  if (!person) return nothing
  const lifted = roleWithoutLimits(person.role) !== null
  const id = lifted
    ? yield* ownWorkspace(tx, person)
    : yield* ownWorkspaceId(tx, userId)
  if (!id) return nothing
  yield* lockWorkspaceRow(tx, id)
  const released =
    person.role === "admin" ? nothing : yield* releasePlatformRelays(tx, id)
  const touched = yield* lifted
    ? liftLimits(tx, id, person.role)
    : endRoleLimits(tx, id)
  return {
    ...merged(released, touched),
    members: [...released.members, ...(yield* memberIds(tx, id))],
  } satisfies WorkspaceChange
})

/**
 * Has a workspace stop being someone's own once they no longer own it. It
 * keeps its name, and whoever's it is now has what it has, but not what their
 * role gave it.
 */
export const disown = Effect.fnUntraced(function* (
  tx: DatabaseTransaction,
  workspace: WorkspaceRow,
  userId: string
) {
  if (workspace.home_of !== userId) return nothing
  yield* tx.execute(
    `UPDATE ${workspaceTable()} SET home_of = NULL, name = ? WHERE id = ?`,
    [workspace.name, workspace.id]
  )
  const released = yield* releasePlatformRelays(tx, workspace.id)
  return merged(released, yield* endRoleLimits(tx, workspace.id))
})

/**
 * Where a Relay goes that nobody added, such as the one Kiln was installed
 * with: to the first administrator's workspace that only administrators are
 * in, as anyone else there would have it too. Without one, it goes to a
 * workspace that waits for the next administrator.
 */
export const workspaceForNobody = Effect.fnUntraced(function* (
  tx: DatabaseTransaction
) {
  // Held even while there are none, so one being made now waits, and then
  // finds the workspace this leaves for them.
  const administrators = yield* tx.queryRows<PersonRow>(
    `SELECT id, name, role, startedOnPlan FROM ${databaseTable("user")}
      WHERE role = 'admin'
      ORDER BY status = 'disabled', createdAt, id FOR UPDATE`
  )
  for (const administrator of administrators) {
    const own = yield* ownWorkspace(tx, administrator)
    // Held, so nobody is invited there meanwhile.
    yield* lockWorkspaceRow(tx, own)
    const [outsider] = yield* tx.queryRows(
      `SELECT 1 FROM ${memberTable()} member
         JOIN ${databaseTable("user")} person ON person.id = member.user_id
        WHERE member.workspace_id = ? AND NOT (person.role <=> 'admin')
        LIMIT 1 LOCK IN SHARE MODE`,
      [own]
    )
    if (!outsider) return own
  }
  const waiting = yield* waitingWorkspaceId(tx)
  if (waiting) return waiting
  const id = newInstanceId()
  yield* insertRow(tx, { homeOf: null, id, name: null })
  yield* insertAllowance(tx, id, { automatic: true })
  return id
})

const outOfRoom = () =>
  new StateConflictError({
    message:
      "They need a workspace of their own with room for this Relay, or a place in the one it's in.",
  })

/**
 * The workspace a Relay goes to with whoever it's given to. It stays where it
 * is when they are in that workspace; otherwise it goes to their own, or it
 * would leave its old owner, and everyone else there, holding it. That needs
 * room for it, which is made when an administrator gives it to them. It takes
 * one of the workspace's owners to move it out, whoever added it.
 */
export const workspaceForNewOwner = Effect.fnUntraced(function* (
  tx: DatabaseTransaction,
  input: {
    readonly actor: { readonly admin: boolean; readonly id: string }
    readonly ownerId: string
    readonly relayId: string
  }
) {
  const { actor, ownerId } = input
  const current = yield* relayWorkspaceId(
    tx.queryRows,
    input.relayId,
    "LOCK IN SHARE MODE"
  )
  if (current) {
    yield* lockWorkspaceRow(tx, current)
    if (yield* activeRole(tx, current, ownerId)) return current
    if (!actor.admin && (yield* activeRole(tx, current, actor.id)) !== "owner")
      return yield* new StateConflictError({
        message:
          "Only an owner of this Relay's workspace can give it to someone outside it.",
      })
  }
  const person = yield* lockPerson(tx, ownerId)
  if (!person) return yield* outOfRoom()
  const own = yield* ownWorkspace(tx, person)
  const { status } = yield* lockWorkspaceRow(tx, own)
  if (status !== "active") return yield* outOfRoom()
  const { limit, used } = yield* relayRoom(tx, own)
  if (limit !== null && used >= limit) {
    if (!actor.admin) return yield* outOfRoom()
    yield* giveRoom(tx, own, used + 1 - limit)
  }
  return own
})
