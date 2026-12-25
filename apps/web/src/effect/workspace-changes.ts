import { randomBytes, randomUUID } from "node:crypto"

import type { RowDataPacket } from "mysql2/promise"
import { Clock, Effect } from "effect"

import { Database, type DatabaseTransaction } from "@/effect/database"
import { retryDeadlocks } from "@/effect/database-deadlocks"
import {
  InvalidRequestError,
  PermissionDeniedError,
  ResourceNotFoundError,
  StateConflictError,
} from "@/effect/errors"
import {
  disown,
  ensureWorkspaces,
  insertAllowance,
  insertWorkspace,
} from "@/effect/own-workspaces"
import {
  advancePeople,
  allowanceTable,
  latest,
  lockWorkspaceRow,
  memberIds,
  memberTable,
  merged,
  planTable,
  selfServePlan,
  settleWorkspace,
  workspaceIdentity,
  workspaceRelayIds,
  workspaceToSetUp,
  workspaceTable,
  type AccessTouched,
  type WorkspaceChange,
  type WorkspaceRow,
} from "@/effect/workspaces"
import { isPlatformAdmin } from "@/lib/access-control"
import type { AuthenticatedUser } from "@/lib/auth-session"
import {
  hasCredentials,
  insertSetupToken,
  setupTokenHash as tokenHash,
  type SetupProof,
} from "@/lib/account-setup-links"
import { databaseTable } from "@/lib/database-config"
import { displayNameFromEmail } from "@/lib/display-name"
import {
  managesWorkspace,
  type AddAllowance,
  type CreateWorkspace,
  type SavePlan,
  type WorkspaceRole,
} from "@/lib/workspaces"

// What changes workspaces (docs/workspaces.md). Each runs in one transaction
// that holds the workspace, and answers whose access it touched, so that open
// pages and Relays are told once it's saved.

const untouched: AccessTouched = { people: [], relayIds: [] }

const inTransaction = <A, E, R>(
  name: string,
  run: (tx: DatabaseTransaction) => Effect.Effect<A, E, R>
) =>
  Effect.flatMap(Effect.service(Database), (database) =>
    database.transaction(name, run).pipe(retryDeadlocks)
  )

interface MemberRow extends RowDataPacket {
  invited_by: string | null
  role: WorkspaceRole
  state: "active" | "invited"
  user_id: string
}

const memberRow = Effect.fnUntraced(function* (
  tx: DatabaseTransaction,
  id: string,
  userId: string
) {
  const [row] = yield* tx.queryRows<MemberRow>(
    `SELECT user_id, role, state, invited_by FROM ${memberTable()}
      WHERE workspace_id = ? AND user_id = ? FOR UPDATE`,
    [id, userId]
  )
  return row ?? null
})

/** Someone in a workspace, by their ID there (`WorkspaceMemberView`). */
const memberNamed = Effect.fnUntraced(function* (
  tx: DatabaseTransaction,
  id: string,
  named: string
) {
  if (!named.includes("@")) return yield* memberRow(tx, id, named)
  const [account] = yield* tx.queryRows<RowDataPacket & { id: string }>(
    `SELECT id FROM ${databaseTable("user")} WHERE email = ?`,
    [named]
  )
  return account ? yield* memberRow(tx, id, account.id) : null
})

const noSuchMember = () =>
  new ResourceNotFoundError({
    message: "They aren't in this workspace.",
    resource: "workspace-member",
  })

const canChangeOwners = (
  actor: AuthenticatedUser,
  role: WorkspaceRole | null
) => isPlatformAdmin(actor) || role === "owner"

/** Holds a workspace for someone who may change its people and name. */
const manage = Effect.fnUntraced(function* (
  tx: DatabaseTransaction,
  id: string,
  actor: AuthenticatedUser
) {
  const workspace = yield* lockWorkspaceRow(tx, id)
  const member = yield* memberRow(tx, id, actor.id)
  const role = member?.state === "active" ? member.role : null
  if (!isPlatformAdmin(actor)) {
    // Someone outside it isn't told it's there.
    if (!role)
      return yield* new ResourceNotFoundError({
        message: "Workspace not found",
        resource: "workspace",
      })
    if (!managesWorkspace(role))
      return yield* new PermissionDeniedError({
        message: "Only a workspace's owners and administrators can do this.",
      })
    if (workspace.status === "locked")
      return yield* new PermissionDeniedError({
        message: "This workspace is locked.",
      })
  }
  return { role, workspace }
})

/** Refuses anyone who may not change a workspace's people, name and icon. */
export const requireWorkspaceManagerEffect = Effect.fn(
  "workspaces.requireManager"
)((actor: AuthenticatedUser, id: string) =>
  inTransaction("workspaces.requireManager", (tx) =>
    manage(tx, id, actor).pipe(Effect.asVoid)
  )
)

/** Refuses to leave a workspace with nobody who owns it and can sign in. */
const keepAnOwner = Effect.fnUntraced(function* (
  tx: DatabaseTransaction,
  workspace: WorkspaceRow,
  leaving: string
) {
  const others = yield* tx.queryRows(
    `SELECT 1 FROM ${memberTable()} member
       JOIN ${databaseTable("user")} person ON person.id = member.user_id
      WHERE member.workspace_id = ? AND member.role = 'owner'
        AND member.state = 'active' AND member.user_id <> ?
        AND (person.status <> 'disabled' OR person.statusExpiresAt <= ?)
      LIMIT 1`,
    [workspace.id, leaving, new Date(yield* Clock.currentTimeMillis)]
  )
  if (!others.length)
    return yield* new StateConflictError({
      message: "A workspace needs an owner. Make someone else one first.",
    })
})

/**
 * The account at an address, made to be claimed when there's none. Whoever
 * asks gives it a place in a workspace.
 */
const accountAt = Effect.fnUntraced(function* (
  tx: DatabaseTransaction,
  email: string
) {
  const now = new Date(yield* Clock.currentTimeMillis)
  yield* tx.execute(
    `INSERT INTO ${databaseTable("user")}
       (id, email, name, emailVerified, role, status, statusChangedAt, createdAt, updatedAt)
     VALUES (?, ?, ?, FALSE, 'user', 'enabled', ?, ?, ?)
     ON DUPLICATE KEY UPDATE id = id`,
    [randomUUID(), email, displayNameFromEmail(email), now, now, now]
  )
  const [row] = yield* tx.queryRows<
    RowDataPacket & { id: string; name: string }
  >(
    `SELECT id, name FROM ${databaseTable("user")} WHERE email = ?
      LOCK IN SHARE MODE`,
    [email]
  )
  if (!row) return yield* Effect.die("The account wasn't made")
  return row
})

const setupLifetimeMs = 7 * 24 * 60 * 60 * 1_000

/** A token that sets up a new person's account, or null when it's set up. */
const setupTokenFor = Effect.fnUntraced(function* (
  tx: DatabaseTransaction,
  userId: string,
  actor: AuthenticatedUser,
  method: SetupProof
) {
  if (yield* hasCredentials(tx, userId)) return null
  const { token } = yield* insertSetupToken(tx, {
    actorId: actor.id,
    lifetimeMs: setupLifetimeMs,
    method,
    userId,
  })
  return token
})

/**
 * Makes a workspace: for whoever an administrator names, on a plan or
 * without limits, or the caller's own, for someone who only has a place in
 * other people's. Someone's own that's still empty is set up for them rather
 * than another made beside it.
 */
export const createWorkspaceEffect = Effect.fn("workspaces.create")(
  (
    id: string,
    actor: AuthenticatedUser,
    input: CreateWorkspace,
    method: SetupProof
  ) =>
    inTransaction("workspaces.create", (tx) =>
      Effect.gen(function* () {
        const { provision } = input
        if (provision) {
          if (!isPlatformAdmin(actor))
            return yield* new PermissionDeniedError({
              message: "Platform administrator required",
            })
          if (provision.planId) yield* planExists(tx, provision.planId)
          const owner = yield* accountAt(tx, provision.ownerEmail)
          const own = yield* workspaceToSetUp(tx, provision.ownerEmail)
          if (own) {
            yield* lockWorkspaceRow(tx, own)
            if (input.name)
              yield* tx.execute(
                `UPDATE ${workspaceTable()} SET name = ? WHERE id = ?`,
                [input.name, own]
              )
            // As in one made for them, which keeps the link they get here when
            // another invitation of the same person's is taken back.
            yield* tx.execute(
              `UPDATE ${memberTable()} SET invited_by = ?
                WHERE workspace_id = ? AND user_id = ?`,
              [actor.id, own, owner.id]
            )
            // In place of the plan they started on, and of room kept for
            // Relays it no longer has.
            yield* tx.execute(
              `DELETE FROM ${allowanceTable()}
                WHERE workspace_id = ? AND automatic = 1`,
              [own]
            )
            yield* insertAllowance(tx, own, {
              automatic: false,
              planId: provision.planId,
            })
          } else
            yield* insertWorkspace(tx, {
              allowance: { planId: provision.planId },
              id,
              invitedBy: actor.id,
              name: input.name,
              ownerId: owner.id,
            })
          return {
            ...untouched,
            id: own ?? id,
            members: [owner.id],
            setupToken: yield* setupTokenFor(tx, owner.id, actor, method),
          }
        }
        // Held, so two asked for at once don't both start one.
        yield* tx.queryRows(
          `SELECT id FROM ${databaseTable("user")} WHERE id = ? FOR UPDATE`,
          [actor.id]
        )
        if (!(yield* selfServePlan(tx.queryRows)))
          return yield* new PermissionDeniedError({
            message: "Workspaces are set up by whoever runs this Kiln.",
          })
        const [own] = yield* tx.queryRows(
          `SELECT 1 FROM ${workspaceTable()} WHERE home_of = ?`,
          [actor.id]
        )
        if (own)
          return yield* new StateConflictError({
            message: "You already have a workspace of your own.",
          })
        yield* insertWorkspace(tx, {
          id,
          invitedBy: null,
          name: input.name,
          ownerId: actor.id,
        })
        return { ...untouched, id, members: [actor.id], setupToken: null }
      })
    )
)

/** Names a workspace, or with null, calls it after its owner again. */
export const renameWorkspaceEffect = Effect.fn("workspaces.rename")(
  (id: string, actor: AuthenticatedUser, name: string | null) =>
    inTransaction("workspaces.rename", (tx) =>
      Effect.gen(function* () {
        yield* manage(tx, id, actor)
        yield* tx.execute(
          `UPDATE ${workspaceTable()} SET name = ? WHERE id = ?`,
          [name, id]
        )
        return {
          ...untouched,
          members: yield* memberIds(tx, id),
          renamed: yield* workspaceRelayIds(tx, id),
        }
      })
    )
)

/**
 * Deletes an empty workspace. Its Relays are removed or moved first. Whoever
 * it leaves without one gets a new one of their own.
 */
export const deleteWorkspaceEffect = Effect.fn("workspaces.delete")(
  (id: string, actor: AuthenticatedUser) =>
    inTransaction("workspaces.delete", (tx) =>
      Effect.gen(function* () {
        const { role } = yield* manage(tx, id, actor)
        if (!canChangeOwners(actor, role))
          return yield* new PermissionDeniedError({
            message: "Only an owner can delete a workspace.",
          })
        // A connector's would come back, or leave someone paying for nothing.
        const [managed] = yield* tx.queryRows(
          `SELECT 1 FROM ${allowanceTable()}
            WHERE workspace_id = ? AND status = 'active'
              AND external_ref IS NOT NULL LIMIT 1`,
          [id]
        )
        if (managed)
          return yield* new StateConflictError({
            message: "Cancel this workspace's plan before deleting it.",
          })
        if ((yield* workspaceRelayIds(tx, id)).length)
          return yield* new StateConflictError({
            message: "Remove this workspace's Relays before deleting it.",
          })
        const members = yield* memberIds(tx, id)
        yield* tx.execute(`DELETE FROM ${workspaceTable()} WHERE id = ?`, [id])
        yield* tx.execute(
          `DELETE FROM ${databaseTable("icon")}
            WHERE subject_kind = 'workspace' AND relay_id = '' AND subject_id = ?`,
          [id]
        )
        yield* ensureWorkspaces(tx, members)
        return { ...untouched, members }
      })
    )
)

/** Invites someone, who is in it once they accept. */
export const inviteMemberEffect = Effect.fn("workspaces.invite")(
  (
    id: string,
    actor: AuthenticatedUser,
    input: { readonly email: string; readonly role: WorkspaceRole },
    method: SetupProof
  ) =>
    inTransaction("workspaces.invite", (tx) =>
      Effect.gen(function* () {
        const { role, workspace } = yield* manage(tx, id, actor)
        if (input.role === "owner" && !canChangeOwners(actor, role))
          return yield* new PermissionDeniedError({
            message: "Only an owner can make someone an owner.",
          })
        const person = yield* accountAt(tx, input.email)
        if (yield* memberRow(tx, id, person.id))
          return yield* new StateConflictError({
            message: "They're already in this workspace, or invited to it.",
          })
        yield* tx.execute(
          `INSERT INTO ${memberTable()}
             (workspace_id, user_id, role, state, invited_by, created_at)
           VALUES (?, ?, ?, 'invited', ?, ?)`,
          [id, person.id, input.role, actor.id, yield* Clock.currentTimeMillis]
        )
        return {
          ...untouched,
          members: yield* memberIds(tx, id),
          setupToken: yield* setupTokenFor(tx, person.id, actor, method),
          workspaceName: workspaceIdentity(workspace).name,
        }
      })
    )
)

/** Accepts or declines the caller's own invitation. */
export const answerInvitationEffect = Effect.fn("workspaces.answer")(
  (id: string, actor: AuthenticatedUser, accept: boolean) =>
    inTransaction("workspaces.answer", (tx) =>
      Effect.gen(function* () {
        yield* lockWorkspaceRow(tx, id)
        const member = yield* memberRow(tx, id, actor.id)
        if (member?.state !== "invited")
          return yield* new ResourceNotFoundError({
            message: "This invitation is no longer open.",
            resource: "workspace-invitation",
          })
        const members = yield* memberIds(tx, id)
        if (!accept) {
          yield* dropMember(tx, id, actor.id)
          yield* ensureWorkspaces(tx, [actor.id])
          return { ...untouched, members }
        }
        yield* tx.execute(
          `UPDATE ${memberTable()} SET state = 'active'
            WHERE workspace_id = ? AND user_id = ?`,
          [id, actor.id]
        )
        const relayIds = yield* workspaceRelayIds(tx, id)
        yield* advancePeople(tx, [actor.id], relayIds)
        return {
          members,
          people: [actor.id],
          relayIds,
          renamed: member.role === "owner" ? relayIds : [],
        }
      })
    )
)

const dropMember = (tx: DatabaseTransaction, id: string, userId: string) =>
  tx.execute(
    `DELETE FROM ${memberTable()} WHERE workspace_id = ? AND user_id = ?`,
    [id, userId]
  )

// Takes back an invitation. The links its sender made to set up that person's
// account go with the last place they gave them. They have a workspace of
// their own once it was the only one they had.
const dropInvitation = Effect.fnUntraced(function* (
  tx: DatabaseTransaction,
  id: string,
  userId: string,
  invitedBy: string | null
) {
  yield* dropMember(tx, id, userId)
  yield* tx.execute(
    `UPDATE ${databaseTable("account_claim")} SET consumed_at = ?
      WHERE user_id = ? AND created_by = ? AND consumed_at IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM ${memberTable()}
           WHERE user_id = ? AND invited_by = ?
        )`,
    [
      yield* Clock.currentTimeMillis,
      userId,
      invitedBy ?? "",
      userId,
      invitedBy ?? "",
    ]
  )
  yield* ensureWorkspaces(tx, [userId])
})

// Someone who may no longer invite people, or make them owners, doesn't leave
// such invitations behind, which could let them back in under another
// address. Someone who leaves by themselves does, as they may have invited
// whoever takes over from them.
const dropInvitationsFrom = Effect.fnUntraced(function* (
  tx: DatabaseTransaction,
  id: string,
  inviter: string,
  which: "all" | "owners"
) {
  const invited = yield* tx.queryRows<RowDataPacket & { user_id: string }>(
    `SELECT user_id FROM ${memberTable()}
      WHERE workspace_id = ? AND invited_by = ? AND state = 'invited'
        ${which === "owners" ? "AND role = 'owner'" : ""} FOR UPDATE`,
    [id, inviter]
  )
  for (const { user_id } of invited)
    yield* dropInvitation(tx, id, user_id, inviter)
})

/**
 * Takes back the invitations someone sent as an administrator of the
 * platform, which they no longer are, except where they may still send them.
 * Answers everyone in those workspaces, who see it go.
 */
export const dropAdministratorInvitations = Effect.fnUntraced(function* (
  tx: DatabaseTransaction,
  inviter: string
) {
  const sent = yield* tx.queryRows<
    RowDataPacket & { user_id: string; workspace_id: string }
  >(
    `SELECT sent.workspace_id, sent.user_id FROM ${memberTable()} sent
       LEFT JOIN ${memberTable()} own
         ON own.workspace_id = sent.workspace_id AND own.user_id = ?
        AND own.state = 'active'
        AND (own.role = 'owner'
             OR (own.role = 'administrator' AND sent.role <> 'owner'))
      WHERE sent.invited_by = ? AND sent.state = 'invited'
        AND own.user_id IS NULL
      ORDER BY sent.workspace_id, sent.user_id`,
    [inviter, inviter]
  )
  const members: Array<string> = []
  for (const { user_id, workspace_id } of sent) {
    yield* lockWorkspaceRow(tx, workspace_id)
    // They may have accepted it meanwhile.
    if ((yield* memberRow(tx, workspace_id, user_id))?.state !== "invited")
      continue
    members.push(...(yield* memberIds(tx, workspace_id)))
    yield* dropInvitation(tx, workspace_id, user_id, inviter)
  }
  return members
})

/**
 * Who takes over what someone leaving a workspace had there: its
 * longest-standing other owner, or an administrator of the platform when
 * none can sign in.
 */
const heirOf = Effect.fnUntraced(function* (
  tx: DatabaseTransaction,
  id: string,
  leaving: string
) {
  const [heir] = yield* tx.queryRows<RowDataPacket & { id: string }>(
    `SELECT person.id FROM ${databaseTable("user")} person
       LEFT JOIN ${memberTable()} member
         ON member.user_id = person.id AND member.workspace_id = ?
        AND member.role = 'owner' AND member.state = 'active'
      WHERE person.id <> ? AND person.status = 'enabled'
        AND (member.user_id IS NOT NULL OR person.role = 'admin')
      ORDER BY member.user_id IS NULL, member.created_at, person.createdAt,
               person.id
      LIMIT 1`,
    [id, leaving]
  )
  if (!heir)
    return yield* new StateConflictError({
      message: "Nobody is left to take over what they're in charge of here.",
    })
  return heir.id
})

// Owning a Relay, or something on one, is authority of its own, so it can't
// stay with someone who no longer has the workspace's. Never left empty: a
// game server without an owner is claimed again by whoever its Relay says
// made it.
const handOver = Effect.fnUntraced(function* (
  tx: DatabaseTransaction,
  input: {
    readonly everything: boolean
    readonly from: string
    readonly relayIds: ReadonlyArray<string>
    readonly workspaceId: string
  }
) {
  const { from, relayIds } = input
  if (!relayIds.length) return []
  const on = `IN (${relayIds.map(() => "?").join(", ")})`
  const owned = [
    ["relay", "created_by", "id", ""],
    ...(input.everything
      ? [
          ["instance", "owner_id", "relay_id", ", owner_provisional = 0"],
          ["database", "owner_id", "relay_id", ""],
          ["app", "owner_id", "relay_id", ""],
        ]
      : []),
  ] as Array<[string, string, string, string]>
  const holding = yield* Effect.forEach(owned, ([table, owner, relay]) =>
    tx.queryRows(
      `SELECT 1 FROM ${databaseTable(table)} WHERE ${owner} = ? AND ${relay} ${on} LIMIT 1`,
      [from, ...relayIds]
    )
  )
  if (!holding.some((rows) => rows.length)) return []
  const heir = yield* heirOf(tx, input.workspaceId, from)
  if (input.everything) yield* detachApps(tx, from, relayIds)
  yield* Effect.forEach(
    owned,
    ([table, owner, relay, also]) =>
      tx.execute(
        `UPDATE ${databaseTable(table)} SET ${owner} = ?${also}
          WHERE ${owner} = ? AND ${relay} ${on}`,
        [heir, from, ...relayIds]
      ),
    { discard: true }
  )
  return [heir]
})

// Apps passed on stop following their Kiln file, which its writers would
// otherwise apply as the new owner, who turns it on again if they trust it.
// They also stop reading the leaver's Personal variables, which nobody else
// may.
const detachApps = Effect.fnUntraced(function* (
  tx: DatabaseTransaction,
  from: string,
  relayIds: ReadonlyArray<string>
) {
  const on = `IN (${relayIds.map(() => "?").join(", ")})`
  yield* tx.execute(
    `DELETE link FROM ${databaseTable("value_link")} link
       JOIN ${databaseTable("app")} app ON app.app_id = link.app_id
       JOIN ${databaseTable("shared_variable")} source
         ON source.id = link.source_id
      WHERE app.owner_id = ? AND app.relay_id ${on}
        AND source.scope_kind = 'personal' AND source.scope_id = ?`,
    [from, ...relayIds, from]
  )
  yield* tx.execute(
    `UPDATE ${databaseTable("app")} SET kiln_file = NULL
      WHERE owner_id = ? AND relay_id ${on}`,
    [from, ...relayIds]
  )
})

/**
 * Changes what someone does in a workspace. Someone who no longer manages it
 * hands over the Relays they added, which they'd otherwise still hold whole,
 * and takes back the invitations they sent.
 */
export const changeMemberEffect = Effect.fn("workspaces.member.change")(
  (
    id: string,
    actor: AuthenticatedUser,
    input: { readonly member: string; readonly role: WorkspaceRole }
  ) =>
    inTransaction("workspaces.member.change", (tx) =>
      Effect.gen(function* () {
        const { role, workspace } = yield* manage(tx, id, actor)
        const member = yield* memberNamed(tx, id, input.member)
        if (!member) return yield* noSuchMember()
        const userId = member.user_id
        if (
          (member.role === "owner" || input.role === "owner") &&
          !canChangeOwners(actor, role)
        )
          return yield* new PermissionDeniedError({
            message: "Only an owner can change who owns a workspace.",
          })
        const active = member.state === "active"
        if (active && member.role === "owner" && input.role !== "owner")
          yield* keepAnOwner(tx, workspace, userId)
        // An owner's invitation is an owner's to send: whoever sent this one
        // mustn't set up an account that owns this, with the link they hold.
        if (
          !active &&
          input.role === "owner" &&
          member.role !== "owner" &&
          member.invited_by !== actor.id
        ) {
          if (!(yield* hasCredentials(tx, userId)))
            return yield* new StateConflictError({
              message:
                "They haven't set up their account yet. Cancel this invitation and invite them as an owner instead.",
            })
          yield* tx.execute(
            `UPDATE ${memberTable()} SET invited_by = ?
              WHERE workspace_id = ? AND user_id = ?`,
            [actor.id, id, userId]
          )
        }
        yield* tx.execute(
          `UPDATE ${memberTable()} SET role = ?
            WHERE workspace_id = ? AND user_id = ?`,
          [input.role, id, userId]
        )
        const members = yield* memberIds(tx, id)
        if (!active) return { ...untouched, members }
        if (input.role !== "owner")
          yield* dropInvitationsFrom(
            tx,
            id,
            userId,
            managesWorkspace(input.role) ? "owners" : "all"
          )
        const limits =
          input.role === "owner"
            ? untouched
            : yield* disown(tx, workspace, userId)
        yield* ensureWorkspaces(tx, [userId])
        const relayIds = yield* workspaceRelayIds(tx, id)
        const heirs =
          managesWorkspace(member.role) && !managesWorkspace(input.role)
            ? yield* handOver(tx, {
                everything: false,
                from: userId,
                relayIds,
                workspaceId: id,
              })
            : []
        const people = [userId, ...heirs]
        yield* advancePeople(tx, people, relayIds)
        return {
          ...merged({ people, relayIds }, limits),
          members,
          renamed:
            (member.role === "owner") === (input.role === "owner")
              ? []
              : relayIds,
        }
      })
    )
)

/**
 * Takes someone out of a workspace, or lets them leave. They keep nothing
 * there: access they were given on its Relays goes too, and what they own
 * on them passes to an owner. They have a workspace of their own after it.
 */
export const removeMemberEffect = Effect.fn("workspaces.member.remove")(
  (id: string, actor: AuthenticatedUser, named: string) =>
    inTransaction("workspaces.member.remove", (tx) =>
      Effect.gen(function* () {
        const leaving = actor.id === named
        // Anyone may leave, whatever they may do here.
        const { role, workspace } = leaving
          ? { role: null, workspace: yield* lockWorkspaceRow(tx, id) }
          : yield* manage(tx, id, actor)
        const member = yield* memberNamed(tx, id, named)
        if (!member) return yield* noSuchMember()
        const userId = member.user_id
        if (
          member.role === "owner" &&
          !leaving &&
          !canChangeOwners(actor, role)
        )
          return yield* new PermissionDeniedError({
            message: "Only an owner can remove an owner.",
          })
        const members = yield* memberIds(tx, id)
        if (member.state === "invited") {
          yield* dropInvitation(tx, id, userId, member.invited_by)
          return { ...untouched, members }
        }
        if (member.role === "owner") yield* keepAnOwner(tx, workspace, userId)
        // Or they'd have another of their own, which isn't locked.
        if (
          leaving &&
          workspace.home_of === userId &&
          workspace.status === "locked"
        )
          return yield* new PermissionDeniedError({
            message: "This workspace is locked.",
          })
        yield* dropMember(tx, id, userId)
        const limits = yield* disown(tx, workspace, userId)
        yield* ensureWorkspaces(tx, [userId])
        if (!leaving) yield* dropInvitationsFrom(tx, id, userId, "all")
        const relayIds = yield* workspaceRelayIds(tx, id)
        if (!relayIds.length) return { ...limits, members }
        const on = `relay_id IN (${relayIds.map(() => "?").join(", ")})`
        const now = yield* Clock.currentTimeMillis
        yield* tx.execute(
          `UPDATE ${databaseTable("invitation")}
              SET revoked_at = ?, cancelled_at = ?, cancelled_by = ?
            WHERE user_id = ? AND ${on} AND accepted_at IS NULL
              AND declined_at IS NULL AND revoked_at IS NULL`,
          [now, now, actor.id, userId, ...relayIds]
        )
        yield* tx.execute(
          `UPDATE ${databaseTable("access_grant")}
              SET state = 'revoked', revision = revision + 1, updated_at = ?
            WHERE user_id = ? AND ${on} AND state <> 'revoked'`,
          [now, userId, ...relayIds]
        )
        // Their tunnels stay theirs, since those reach other Relays too, but
        // no longer the gateways here (`requireGatewayPermission`).
        yield* tx.execute(
          `UPDATE ${databaseTable("tunnel_gateway")} SET owner_id = NULL
            WHERE owner_id = ? AND ${on}`,
          [userId, ...relayIds]
        )
        const heirs = yield* handOver(tx, {
          everything: true,
          from: userId,
          relayIds,
          workspaceId: id,
        })
        const people = [userId, ...heirs]
        yield* advancePeople(tx, people, relayIds)
        return {
          ...merged({ people, relayIds }, limits),
          members,
          renamed: member.role === "owner" ? relayIds : [],
        }
      })
    )
)

export const lockWorkspaceEffect = Effect.fn("workspaces.lock")(
  (id: string, locked: boolean) =>
    inTransaction("workspaces.lock", (tx) =>
      Effect.gen(function* () {
        const workspace = yield* lockWorkspaceRow(tx, id)
        if (locked) yield* refuseAdministrator(tx, workspace)
        const touched = yield* settleWorkspace(tx, id, locked)
        return { ...touched, members: yield* memberIds(tx, id) }
      })
    )
)

// One can lock out the people of another's workspace by taking the role
// from them first.
const refuseAdministrator = Effect.fnUntraced(function* (
  tx: DatabaseTransaction,
  { home_of }: WorkspaceRow
) {
  const [administrator] = yield* tx.queryRows(
    `SELECT 1 FROM ${databaseTable("user")} WHERE id = ? AND role = 'admin'`,
    [home_of ?? ""]
  )
  if (administrator)
    return yield* new StateConflictError({
      message: "A platform administrator's own workspace can't be locked.",
    })
})

const planExists = Effect.fnUntraced(function* (
  tx: DatabaseTransaction,
  planId: string
) {
  // Held, so it isn't deleted before what's on it is saved.
  const [plan] = yield* tx.queryRows(
    `SELECT id FROM ${planTable()} WHERE id = ? LOCK IN SHARE MODE`,
    [planId]
  )
  if (!plan)
    return yield* new ResourceNotFoundError({
      message: "Plan not found",
      resource: "workspace-plan",
    })
})

export const addAllowanceEffect = Effect.fn("workspaces.allowance.add")(
  ({ grant, workspaceId }: AddAllowance) =>
    inTransaction("workspaces.allowance.add", (tx) =>
      Effect.gen(function* () {
        yield* lockWorkspaceRow(tx, workspaceId)
        if (grant.kind === "plan") yield* planExists(tx, grant.planId)
        yield* tx.execute(
          `INSERT INTO ${allowanceTable()}
             (id, workspace_id, plan_id, quantity, relays,
              backup_storage_bytes, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [
            randomUUID(),
            workspaceId,
            ...(grant.kind === "plan"
              ? [grant.planId, grant.quantity, null, null]
              : [null, 1, grant.relays, grant.backupStorageBytes]),
            yield* Clock.currentTimeMillis,
          ]
        )
        const touched = yield* settleWorkspace(tx, workspaceId)
        return { ...touched, members: yield* memberIds(tx, workspaceId) }
      })
    )
)

/** Takes back an allowance. A connector's stays until the connector ends it. */
export const removeAllowanceEffect = Effect.fn("workspaces.allowance.remove")(
  (input: { readonly allowanceId: string; readonly workspaceId: string }) =>
    inTransaction("workspaces.allowance.remove", (tx) =>
      Effect.gen(function* () {
        const workspace = yield* lockWorkspaceRow(tx, input.workspaceId)
        const [allowance] = yield* tx.queryRows<
          RowDataPacket & { external_ref: string | null; of_role: number }
        >(
          `SELECT external_ref,
                  automatic = 1 AND plan_id IS NULL AND relays IS NULL AS of_role
             FROM ${allowanceTable()}
            WHERE id = ? AND workspace_id = ? FOR UPDATE`,
          [input.allowanceId, input.workspaceId]
        )
        if (!allowance)
          return yield* new ResourceNotFoundError({
            message: "It's already gone.",
            resource: "workspace-allowance",
          })
        if (allowance.external_ref)
          return yield* new StateConflictError({
            message: "This is kept by a connector. End it where it's paid for.",
          })
        if (allowance.of_role && workspace.home_of)
          return yield* new StateConflictError({
            message: "This comes with their role. Change that instead.",
          })
        yield* tx.execute(`DELETE FROM ${allowanceTable()} WHERE id = ?`, [
          input.allowanceId,
        ])
        const touched = yield* settleWorkspace(tx, input.workspaceId)
        return {
          ...touched,
          members: yield* memberIds(tx, input.workspaceId),
        }
      })
    )
)

// Those with Relays that a plan gives room to. No other's status depends on
// it, however many are on it.
const withRelaysOn = (tx: DatabaseTransaction, planId: string) =>
  tx.queryRows<RowDataPacket & { workspace_id: string }>(
    `SELECT DISTINCT allowance.workspace_id FROM ${allowanceTable()} allowance
       JOIN ${databaseTable("relay")} relay
         ON relay.workspace_id = allowance.workspace_id
      WHERE allowance.plan_id = ? AND allowance.status = 'active'
      ORDER BY allowance.workspace_id LOCK IN SHARE MODE`,
    [planId]
  )

// Plans change rarely and by hand, so a change to one brings its workspaces in
// line there and then.
const settleAll = Effect.fnUntraced(function* (
  tx: DatabaseTransaction,
  rows: ReadonlyArray<{ readonly workspace_id: string }>
) {
  const touched = yield* Effect.forEach(rows, (row) =>
    settleWorkspace(tx, row.workspace_id)
  )
  const members = yield* Effect.forEach(rows, (row) =>
    memberIds(tx, row.workspace_id)
  )
  return {
    ...merged(...touched),
    members: [...new Set(members.flat())],
  } satisfies WorkspaceChange
})

// Puts everyone's own workspace on the plan they start on from now, but for
// whoever has started on one.
const startOnPlan = Effect.fnUntraced(function* (
  tx: DatabaseTransaction,
  planId: string
) {
  const own = yield* tx.queryRows<
    RowDataPacket & { home_of: string; id: string }
  >(
    `SELECT workspace.id, workspace.home_of FROM ${workspaceTable()} workspace
       JOIN ${databaseTable("user")} person ON person.id = workspace.home_of
      WHERE person.startedOnPlan = 0`
  )
  const now = yield* Clock.currentTimeMillis
  for (let from = 0; from < own.length; from += 500) {
    const some = own.slice(from, from + 500)
    yield* tx.execute(
      `INSERT INTO ${allowanceTable()}
         (id, workspace_id, plan_id, automatic, created_at)
       VALUES ${some.map(() => "(?, ?, ?, 1, ?)").join(", ")}`,
      some.flatMap(({ id }) => [randomUUID(), id, planId, now])
    )
    yield* tx.execute(
      `UPDATE ${databaseTable("user")} SET startedOnPlan = 1
        WHERE id IN (${some.map(() => "?").join(", ")})`,
      some.map(({ home_of }) => home_of)
    )
  }
})

/** Saves a plan. One of them may be what everyone's own workspace starts on. */
export const savePlanEffect = Effect.fn("workspacePlans.save")(
  (id: string, input: SavePlan) =>
    inTransaction("workspacePlans.save", (tx) =>
      Effect.gen(function* () {
        // Held, as a plain read would have the rest see whoever there was at
        // this point, and miss anyone who signed up before the plan changed.
        const [taken] = yield* tx.queryRows(
          `SELECT 1 FROM ${planTable()} WHERE plan_key = ? AND id <> ? LIMIT 1
            LOCK IN SHARE MODE`,
          [input.key, id]
        )
        if (taken)
          return yield* new StateConflictError({
            message: "Another plan already has that key.",
          })
        if (input.selfServe)
          yield* tx.execute(
            `UPDATE ${planTable()} SET self_serve = 0 WHERE id <> ?`,
            [id]
          )
        let starts = false
        const limits = [
          input.name,
          input.relays,
          input.backupStorageBytes,
          input.selfServe,
        ]
        if (input.id) {
          const [current] = yield* tx.queryRows<
            RowDataPacket & { plan_key: string; self_serve: number }
          >(
            `SELECT plan_key, self_serve FROM ${planTable()}
              WHERE id = ? FOR UPDATE`,
            [id]
          )
          if (!current)
            return yield* new ResourceNotFoundError({
              message: "Plan not found",
              resource: "workspace-plan",
            })
          // Connectors name plans by their key.
          if (current.plan_key !== input.key)
            return yield* new InvalidRequestError({
              message: "A plan's key can't change.",
            })
          starts = Boolean(current.self_serve)
          yield* tx.execute(
            `UPDATE ${planTable()}
                SET name = ?, relays = ?, backup_storage_bytes = ?, self_serve = ?
              WHERE id = ?`,
            [...limits, id]
          )
        } else {
          yield* tx.execute(
            `INSERT INTO ${planTable()}
               (id, plan_key, name, relays, backup_storage_bytes, self_serve,
                created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
            [id, input.key, ...limits, yield* Clock.currentTimeMillis]
          )
        }
        if (input.selfServe && !starts) yield* startOnPlan(tx, id)
        return yield* settleAll(tx, yield* withRelaysOn(tx, id))
      })
    )
)

/**
 * Deletes a plan nobody was given. Those who only started on it move to the
 * one everyone starts on now, or lose it and start on the next.
 */
export const deletePlanEffect = Effect.fn("workspacePlans.delete")(
  (id: string) =>
    inTransaction("workspacePlans.delete", (tx) =>
      Effect.gen(function* () {
        yield* tx.queryRows(
          `SELECT id FROM ${planTable()} WHERE id = ? FOR UPDATE`,
          [id]
        )
        const [used] = yield* tx.queryRows(
          `SELECT 1 FROM ${allowanceTable()}
            WHERE plan_id = ? AND status = 'active' AND automatic = 0 LIMIT 1`,
          [id]
        )
        if (used)
          return yield* new StateConflictError({
            message: "Workspaces were given this plan. Move them off it first.",
          })
        const losing = yield* withRelaysOn(tx, id)
        const next = yield* selfServePlan(tx.queryRows, latest)
        if (next && next !== id)
          yield* tx.execute(
            `UPDATE ${allowanceTable()} SET plan_id = ?
              WHERE plan_id = ? AND automatic = 1`,
            [next, id]
          )
        yield* tx.execute(
          `UPDATE ${databaseTable("user")} person
             JOIN ${workspaceTable()} workspace ON workspace.home_of = person.id
             JOIN ${allowanceTable()} allowance
               ON allowance.workspace_id = workspace.id
              SET person.startedOnPlan = 0
            WHERE allowance.plan_id = ? AND allowance.automatic = 1`,
          [id]
        )
        // Those that ended are history without it.
        yield* tx.execute(`DELETE FROM ${allowanceTable()} WHERE plan_id = ?`, [
          id,
        ])
        yield* tx.execute(`DELETE FROM ${planTable()} WHERE id = ?`, [id])
        return yield* settleAll(tx, losing)
      })
    )
)

/** Makes a token for a connector, which is shown this once. */
export const createProvisioningTokenEffect = Effect.fn(
  "provisioningTokens.create"
)(function* (id: string, actorId: string, name: string) {
  const database = yield* Database
  const token = `kiln_prov_${randomBytes(32).toString("base64url")}`
  yield* database.execute(
    "provisioningTokens.create",
    `INSERT INTO ${databaseTable("provisioning_token")}
       (id, name, token_hash, created_by, created_at) VALUES (?, ?, ?, ?, ?)`,
    [id, name, tokenHash(token), actorId, yield* Clock.currentTimeMillis]
  )
  return { id, token }
})

export const deleteProvisioningTokenEffect = Effect.fn(
  "provisioningTokens.delete"
)(function* (id: string) {
  const database = yield* Database
  yield* database.execute(
    "provisioningTokens.delete",
    `DELETE FROM ${databaseTable("provisioning_token")} WHERE id = ?`,
    [id]
  )
})

// Often enough to see whether a token is used, without a write for each use.
const usedEveryMs = 60_000

/** The token a connector sent, or null when Hearth has no such token. */
export const findProvisioningTokenEffect = Effect.fn("provisioningTokens.find")(
  function* (token: string) {
    const database = yield* Database
    const [row] = yield* database.queryRows<
      RowDataPacket & { id: string; last_used_at: number | string | null }
    >(
      "provisioningTokens.find",
      `SELECT id, last_used_at FROM ${databaseTable("provisioning_token")}
        WHERE token_hash = ?`,
      [tokenHash(token)]
    )
    if (!row) return null
    const now = yield* Clock.currentTimeMillis
    if (now - Number(row.last_used_at ?? 0) > usedEveryMs)
      yield* database.execute(
        "provisioningTokens.used",
        `UPDATE ${databaseTable("provisioning_token")} SET last_used_at = ? WHERE id = ?`,
        [now, row.id]
      )
    return { id: row.id }
  }
)

/**
 * A workspace as a connector names it: its owner's own the first time, unless
 * a connector has that already, and then another made for them.
 */
export const provisionWorkspaceEffect = Effect.fn("workspaces.provision")(
  (
    id: string,
    input: {
      readonly email: string
      readonly name?: string
      readonly ref: string
    }
  ) =>
    inTransaction("workspaces.provision", (tx) =>
      Effect.gen(function* () {
        // Not held: a lock on what isn't there yet blocks others being made.
        const [known] = yield* tx.queryRows<RowDataPacket & { id: string }>(
          `SELECT id FROM ${workspaceTable()} WHERE external_ref = ?`,
          [input.ref]
        )
        // Its people and name are its owner's to change from then on.
        if (known)
          return {
            ...untouched,
            created: false,
            id: known.id,
            members: yield* memberIds(tx, known.id),
          }
        const owner = yield* accountAt(tx, input.email)
        const [own] = yield* tx.queryRows<RowDataPacket & { id: string }>(
          `SELECT id FROM ${workspaceTable()}
            WHERE home_of = ? AND external_ref IS NULL`,
          [owner.id]
        )
        if (own) {
          yield* lockWorkspaceRow(tx, own.id)
          // A name they gave it stays.
          yield* tx.execute(
            `UPDATE ${workspaceTable()}
                SET external_ref = ?, name = COALESCE(name, ?) WHERE id = ?`,
            [input.ref, input.name ?? null, own.id]
          )
          return {
            ...untouched,
            created: true,
            id: own.id,
            members: yield* memberIds(tx, own.id),
            renamed: yield* workspaceRelayIds(tx, own.id),
          }
        }
        yield* insertWorkspace(tx, {
          externalRef: input.ref,
          id,
          invitedBy: null,
          name: input.name ?? null,
          ownerId: owner.id,
        })
        return { ...untouched, created: true, id, members: [owner.id] }
      })
    )
)

export interface ProvisionedAllowance {
  readonly manageUrl: string | null
  readonly plan: string
  readonly quantity: number
  readonly ref: string
  readonly status: "active" | "ended"
  readonly workspaceId: string
}

/**
 * Makes an allowance what the connector says it is now: its plan, how many,
 * whether it still stands, and whose it is. Saying it again changes nothing,
 * so a connector may repeat itself, even that one ended after its workspace
 * or plan was deleted. A plan someone passes on moves to their workspace.
 */
export const provisionAllowanceEffect = Effect.fn(
  "workspaces.allowance.provision"
)((input: ProvisionedAllowance) =>
  inTransaction("workspaces.allowance.provision", (tx) =>
    Effect.gen(function* () {
      const [known] = yield* tx.queryRows<
        RowDataPacket & { workspace_id: string }
      >(`SELECT workspace_id FROM ${allowanceTable()} WHERE external_ref = ?`, [
        input.ref,
      ])
      if (!known && input.status === "ended")
        return { ...untouched, members: [] } satisfies WorkspaceChange
      const [plan] = yield* tx.queryRows<RowDataPacket & { id: string }>(
        `SELECT id FROM ${planTable()} WHERE plan_key = ? LOCK IN SHARE MODE`,
        [input.plan]
      )
      if (!plan)
        return yield* new ResourceNotFoundError({
          message: `There is no plan "${input.plan}".`,
          resource: "workspace-plan",
        })
      const workspaceIds = [
        ...new Set([input.workspaceId, ...(known ? [known.workspace_id] : [])]),
      ].sort()
      for (const id of workspaceIds) yield* lockWorkspaceRow(tx, id)
      yield* tx.execute(
        `INSERT INTO ${allowanceTable()}
           (id, workspace_id, external_ref, plan_id, quantity, status,
            manage_url, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE workspace_id = VALUES(workspace_id),
           plan_id = VALUES(plan_id), quantity = VALUES(quantity),
           status = VALUES(status), manage_url = VALUES(manage_url)`,
        [
          randomUUID(),
          input.workspaceId,
          input.ref,
          plan.id,
          input.quantity,
          input.status,
          input.manageUrl,
          yield* Clock.currentTimeMillis,
        ]
      )
      const touched = yield* Effect.forEach(workspaceIds, (id) =>
        settleWorkspace(tx, id)
      )
      const members = yield* Effect.forEach(workspaceIds, (id) =>
        memberIds(tx, id)
      )
      return {
        ...merged(...touched),
        members: [...new Set(members.flat())],
      } satisfies WorkspaceChange
    })
  )
)
