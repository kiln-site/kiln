import { Clock, Effect } from "effect"
import type { RowDataPacket } from "mysql2/promise"

import { Database, type DatabaseTransaction } from "@/effect/database"
import { starKilnForAdministratorEffect } from "@/effect/instance-favorites"
import { retryDeadlocks } from "@/effect/database-deadlocks"
import { dropAdministratorInvitations } from "@/effect/workspace-changes"
import {
  followRelayCreator,
  memberTable,
  moveRelay,
  relayWorkspaceStatus,
  workspaceForNewOwner,
  type AccessTouched,
} from "@/effect/workspaces"
import { isPlatformAdmin } from "@/lib/access-control"
import {
  lockAccessActorEffect,
  lockAccessScopeEffect,
} from "@/lib/access-policy-mutations"
import {
  isAccountEnabled,
  isAccountVerified,
  type AccountPolicy,
} from "@/lib/account-policy"
import type { AuthenticatedUser } from "@/lib/auth-session"
import {
  advanceAuthorizationRevisionEffect,
  advanceSubjectAcrossEnabledRelaysEffect,
} from "@/lib/authorization-revision"
import { databaseTable } from "@/lib/database-config"
import type { ResourceScope } from "@/lib/resource-permissions"

interface PlatformRoleUserRow extends RowDataPacket, AccountPolicy {
  id: string
  email: string
  name: string
  role: string | null
}
interface OwnerGrantRow extends RowDataPacket {
  user_id: string
}

/** Gives someone a platform role, and answers what it did to workspaces. */
export function assignPlatformAccessEffect(input: {
  accessType: "platform_admin" | "relay_creator"
  actingUserId: string
  developmentBypass: boolean
  userId: string
}) {
  return Effect.gen(function* () {
    const database = yield* Database
    return yield* database.transaction(
      "access.platform.assign",
      (transaction) =>
        Effect.gen(function* () {
          const admins = yield* transaction.queryRows<PlatformRoleUserRow>(
            `SELECT *
               FROM ${databaseTable("user")}
              WHERE role = 'admin'
              ORDER BY id
              FOR UPDATE`
          )
          if (
            !input.developmentBypass &&
            !admins.some(
              (admin) =>
                admin.id === input.actingUserId &&
                isAccountEnabled(admin) &&
                isAccountVerified(admin)
            )
          ) {
            return yield* Effect.fail(
              new Error(
                "Only a platform administrator can assign platform access"
              )
            )
          }

          const users = yield* transaction.queryRows<PlatformRoleUserRow>(
            `SELECT *
               FROM ${databaseTable("user")}
              WHERE id = ? LIMIT 1 FOR UPDATE`,
            [input.userId]
          )
          const target = users.at(0)
          if (!target) return yield* Effect.fail(new Error("User not found"))
          if (
            input.accessType === "relay_creator" &&
            target.role === "admin" &&
            !admins.some(
              (admin) =>
                admin.id !== target.id &&
                isAccountEnabled(admin) &&
                isAccountVerified(admin)
            )
          ) {
            return yield* Effect.fail(
              new Error(
                "Keep at least one enabled, verified platform administrator"
              )
            )
          }

          const platformRole =
            input.accessType === "platform_admin" ? "admin" : "relay_creator"
          const now = yield* Clock.currentTimeMillis
          yield* transaction.execute(
            `UPDATE ${databaseTable("user")} SET role = ?, updatedAt = ? WHERE id = ?`,
            [platformRole, new Date(now), input.userId]
          )
          if (target.role !== platformRole) {
            yield* advancePlatformAuthorization(
              transaction,
              input.userId,
              input.actingUserId,
              target.role,
              platformRole
            )
            if (platformRole === "relay_creator")
              return yield* followRole(transaction, target, true)
            yield* starKilnForAdministratorEffect(transaction, input.userId)
          }
          return null
        })
    )
  }).pipe(retryDeadlocks)
}

export function removePlatformAccessEffect(input: {
  actingUserId: string
  developmentBypass: boolean
  targetUserId: string
}) {
  return Effect.gen(function* () {
    const database = yield* Database
    return yield* database.transaction(
      "access.platform.remove",
      (transaction) =>
        Effect.gen(function* () {
          const admins = yield* transaction.queryRows<PlatformRoleUserRow>(
            `SELECT *
               FROM ${databaseTable("user")}
              WHERE role = 'admin'
              ORDER BY id
              FOR UPDATE`
          )
          if (
            !input.developmentBypass &&
            !admins.some(
              (admin) =>
                admin.id === input.actingUserId &&
                isAccountEnabled(admin) &&
                isAccountVerified(admin)
            )
          ) {
            return yield* Effect.fail(
              new Error(
                "Only a platform administrator can remove platform access"
              )
            )
          }

          const users = yield* transaction.queryRows<PlatformRoleUserRow>(
            `SELECT *
               FROM ${databaseTable("user")}
              WHERE id = ? LIMIT 1 FOR UPDATE`,
            [input.targetUserId]
          )
          const target = users.at(0)
          if (
            !target ||
            (target.role !== "admin" && target.role !== "relay_creator")
          ) {
            return null
          }
          if (
            target.role === "admin" &&
            !admins.some(
              (admin) =>
                admin.id !== target.id &&
                isAccountEnabled(admin) &&
                isAccountVerified(admin)
            )
          ) {
            return yield* Effect.fail(
              new Error("At least one Platform Admin is required")
            )
          }

          const now = yield* Clock.currentTimeMillis
          yield* transaction.execute(
            `UPDATE ${databaseTable("user")} SET role = 'user', updatedAt = ? WHERE id = ?`,
            [new Date(now), target.id]
          )
          yield* transaction.execute(
            `UPDATE ${databaseTable("invitation")}
                SET revoked_at = ?, cancelled_at = ?, cancelled_by = ?
              WHERE user_id = ?
                AND access_type <> 'scoped'
                AND accepted_at IS NULL
                AND revoked_at IS NULL`,
            [now, now, input.actingUserId, target.id]
          )
          yield* advancePlatformAuthorization(
            transaction,
            target.id,
            input.actingUserId,
            target.role,
            "user"
          )
          return yield* followRole(transaction, target, false)
        })
    )
  }).pipe(retryDeadlocks)
}

// What someone's new part in running Kiln does to workspaces.
const followRole = Effect.fnUntraced(function* (
  transaction: DatabaseTransaction,
  before: { readonly id: string; readonly role: string | null },
  creator: boolean
) {
  const told =
    before.role === "admin"
      ? yield* dropAdministratorInvitations(transaction, before.id)
      : []
  const change = yield* followRelayCreator(transaction, before.id, creator)
  return { ...change, members: [...new Set([...told, ...change.members])] }
})

function advancePlatformAuthorization(
  transaction: DatabaseTransaction,
  userId: string,
  actorId: string,
  oldRole: string | null,
  role: string
) {
  return Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis
    yield* transaction.execute(
      `INSERT INTO ${databaseTable("auth_audit")} (user_id, event, metadata, created_at) VALUES (?, 'platform.role.changed', ?, ?)`,
      [userId, JSON.stringify({ actorId, oldRole, role }), now]
    )
    yield* advanceSubjectAcrossEnabledRelaysEffect(transaction, userId, [
      { kind: "subject_relay" },
    ])
  })
}

// What each kind of resource is called in errors, and where its owner is
// written.
const ownedResources = {
  app: {
    label: "app",
    write: `UPDATE ${databaseTable("app")} SET owner_id = ? WHERE relay_id = ? AND app_id = ?`,
  },
  database: {
    label: "database",
    write: `UPDATE ${databaseTable("database")} SET owner_id = ? WHERE relay_id = ? AND database_id = ?`,
  },
  instance: { label: "game server", write: null },
  relay: {
    label: "Relay",
    write: `UPDATE ${databaseTable("relay")} SET created_by = ? WHERE id = ? AND id = ?`,
  },
} as const

/**
 * Refuses all but the owner or an administrator a resource's transfer, as
 * the transfer does again while it holds the resource: checked before the
 * transfer takes its lanes.
 */
export function requireTransferableEffect(
  user: AuthenticatedUser,
  scope: ResourceScope
) {
  const resource = ownedResources[scope.resourceType]
  return Effect.gen(function* () {
    const database = yield* Database
    const ownerId = yield* database.transaction(
      "access.resource.transferable",
      (transaction) =>
        lockAccessScopeEffect(transaction, scope).pipe(
          Effect.map((target) => target.owner_id)
        )
    )
    if (!isPlatformAdmin(user) && ownerId !== user.id) {
      return yield* Effect.fail(
        new Error(`Only the ${resource.label} owner can transfer ownership`)
      )
    }
  })
}

/**
 * Makes `userId` the owner of a Relay, game server, database or app. Only an
 * administrator or the current owner may, and the new owner needs an active
 * account and access there already: to own the Relay, be in its workspace or
 * hold a grant on it or on the resource. Apps have no grants of their own, so
 * their new owner needs Relay access.
 */
export function transferResourceOwnershipEffect(
  user: AuthenticatedUser,
  data: ResourceScope & { userId: string }
) {
  const resource = ownedResources[data.resourceType]
  return Effect.gen(function* () {
    const database = yield* Database
    return yield* database.transaction(
      "access.resource.transferOwnership",
      (transaction) =>
        Effect.gen(function* () {
          const actor = yield* lockAccessActorEffect(transaction, user)
          const scope: ResourceScope = {
            relayId: data.relayId,
            resourceType: data.resourceType,
            resourceId: data.resourceId,
          }
          const ownerId = (yield* lockAccessScopeEffect(transaction, scope))
            .owner_id
          if (!isPlatformAdmin(actor) && ownerId !== actor.id) {
            return yield* Effect.fail(
              new Error(
                `Only the ${resource.label} owner can transfer ownership`
              )
            )
          }
          if (
            !isPlatformAdmin(actor) &&
            (yield* relayWorkspaceStatus(
              transaction.queryRows,
              data.relayId
            )) !== "active"
          ) {
            return yield* Effect.fail(
              new Error(
                `This Relay's workspace is locked or read-only, so this ${resource.label} keeps its owner for now`
              )
            )
          }
          if (ownerId === data.userId) {
            return yield* Effect.fail(
              new Error(`This user already owns the ${resource.label}`)
            )
          }

          const targets = yield* transaction.queryRows<PlatformRoleUserRow>(
            `SELECT * FROM ${databaseTable("user")} WHERE id = ? FOR UPDATE`,
            [data.userId]
          )
          const target = targets[0]
          if (
            !target ||
            !isAccountEnabled(target) ||
            !isAccountVerified(target)
          ) {
            return yield* Effect.fail(
              new Error("The new owner must have an enabled, verified account")
            )
          }
          const resourceGrant =
            data.resourceType === "relay" || data.resourceType === "app"
              ? ""
              : " OR (resource_type = ? AND resource_id = ?)"
          const targetGrants = yield* transaction.queryRows<OwnerGrantRow>(
            `SELECT user_id FROM ${databaseTable("access_grant")} WHERE user_id = ? AND relay_id = ?
                AND state = 'active' AND (resource_type = 'relay'${resourceGrant}) LIMIT 1 FOR UPDATE`,
            [
              data.userId,
              data.relayId,
              ...(resourceGrant ? [data.resourceType, data.resourceId] : []),
            ]
          )
          const belongs = yield* transaction.queryRows(
            `SELECT relay.id FROM ${databaseTable("relay")} relay
               LEFT JOIN ${memberTable()} member
                 ON member.workspace_id = relay.workspace_id
                AND member.user_id = ? AND member.state = 'active'
              WHERE relay.id = ?
                AND (relay.created_by = ? OR member.user_id IS NOT NULL)`,
            [data.userId, data.relayId, data.userId]
          )
          if (target.role !== "admin" && !targetGrants[0] && !belongs[0])
            return yield* Effect.fail(
              new Error(
                data.resourceType === "relay" || data.resourceType === "app"
                  ? "Give this user access to the Relay before transferring ownership"
                  : `Give this user access to the ${resource.label} before transferring ownership`
              )
            )

          if (data.resourceType === "app") {
            const personal = yield* transaction.queryRows<
              RowDataPacket & { name: string }
            >(
              `SELECT l.name FROM ${databaseTable("value_link")} l
               JOIN ${databaseTable("shared_variable")} v ON v.id=l.source_id
               WHERE l.app_id=? AND v.scope_kind='personal' ORDER BY l.name`,
              [data.resourceId]
            )
            if (personal.length)
              return yield* Effect.fail(
                new Error(
                  "Remove Personal grants for " +
                    personal.map((row) => row.name).join(", ") +
                    " in Environment, then redeploy to clear them from the running container. " +
                    "For managed inputs, stop following the Kiln file or detach the Brick first."
                )
              )
          }
          const now = yield* Clock.currentTimeMillis
          let moved: AccessTouched | null = null
          if (data.resourceType === "relay") {
            const workspaceId = yield* workspaceForNewOwner(transaction, {
              actor: { admin: isPlatformAdmin(actor), id: actor.id },
              owner: {
                admin: target.role === "admin",
                creator: target.role === "relay_creator",
                id: target.id,
                name: target.name,
              },
              relayId: data.relayId,
            })
            moved = yield* moveRelay(transaction, data.relayId, workspaceId)
          }
          if (resource.write) {
            yield* transaction.execute(resource.write, [
              data.userId,
              data.relayId,
              data.resourceId,
            ])
          } else {
            yield* transaction.execute(
              `INSERT INTO ${databaseTable("instance")}
                     (relay_id, instance_id, display_name, owner_id, created_at, updated_at)
                   VALUES (?, ?, NULL, ?, ?, ?)
                   ON DUPLICATE KEY UPDATE owner_id = VALUES(owner_id), owner_provisional = 0,
                     updated_at = VALUES(updated_at)`,
              [data.relayId, data.resourceId, data.userId, now, now]
            )
          }
          yield* transaction.execute(
            `INSERT INTO ${databaseTable("auth_audit")} (user_id, event, metadata, created_at) VALUES (?, ?, ?, ?)`,
            [
              data.userId,
              `${data.resourceType}.ownership.transferred`,
              JSON.stringify({
                actorId: actor.id,
                oldOwnerId: ownerId,
                relayId: data.relayId,
                resourceId: data.resourceId,
                ...(data.resourceType === "instance"
                  ? { instanceId: data.resourceId }
                  : {}),
              }),
              now,
            ]
          )
          for (const changedUserId of [ownerId, data.userId]) {
            if (!changedUserId) continue
            yield* advanceAuthorizationRevisionEffect(transaction, {
              targets: [
                {
                  relayId: data.relayId,
                  scope:
                    data.resourceType === "instance"
                      ? { instanceId: data.resourceId, kind: "instance" }
                      : { kind: "subject_relay" },
                },
              ],
              userId: changedUserId,
            })
          }
          return { moved, transferred: true, previousOwnerId: ownerId }
        })
    )
  }).pipe(retryDeadlocks)
}

interface PlatformInvitationRow extends RowDataPacket {
  id: string
  user_id: string | null
  access_type: "scoped" | "platform_admin" | "relay_creator"
  accepted_at: number | null
  revoked_at: number | null
  declined_at: number | null
  cancelled_at: number | null
  expires_at: number
}
function isPlatformInvitationPending(
  invitation: PlatformInvitationRow,
  now: number
): boolean {
  return (
    !invitation.accepted_at &&
    !invitation.revoked_at &&
    !invitation.declined_at &&
    !invitation.cancelled_at &&
    invitation.expires_at > now
  )
}
export function acceptPlatformInvitationEffect(
  user: AuthenticatedUser,
  tokenHash: string
) {
  return Effect.gen(function* () {
    const database = yield* Database
    return yield* database.transaction("access.platform.accept", (tx) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis
        yield* tx.queryRows<PlatformRoleUserRow>(
          `SELECT * FROM ${databaseTable("user")} WHERE role = 'admin' ORDER BY id FOR UPDATE`
        )
        const subjects = yield* tx.queryRows<PlatformRoleUserRow>(
          `SELECT * FROM ${databaseTable("user")} WHERE id = ? FOR UPDATE`,
          [user.id]
        )
        const subject = subjects[0]
        if (
          !subject ||
          !isAccountEnabled(subject) ||
          !isAccountVerified(subject)
        )
          return yield* Effect.fail(
            new Error("An enabled, verified account is required")
          )
        const rows = yield* tx.queryRows<PlatformInvitationRow>(
          `SELECT * FROM ${databaseTable("invitation")} WHERE token_hash = ? FOR UPDATE`,
          [tokenHash]
        )
        const current = rows[0]
        if (
          !current ||
          !isPlatformInvitationPending(current, now) ||
          current.access_type === "scoped"
        )
          return yield* Effect.fail(
            new Error("This invitation is invalid or has expired")
          )
        if (current.user_id !== subject.id)
          return yield* Effect.fail(
            new Error("Sign in with the invited account")
          )
        const role =
          current.access_type === "platform_admin"
            ? "admin"
            : subject.role === "admin"
              ? "admin"
              : "relay_creator"
        yield* tx.execute(
          `UPDATE ${databaseTable("user")} SET role = ?, updatedAt = ? WHERE id = ?`,
          [role, new Date(now), user.id]
        )
        yield* tx.execute(
          `UPDATE ${databaseTable("invitation")} SET accepted_at = ?, accepted_by = ?, acceptance_method = 'self' WHERE id = ?`,
          [now, user.id, current.id]
        )
        yield* tx.execute(
          `INSERT INTO ${databaseTable("auth_audit")} (user_id, event, metadata, created_at) VALUES (?, 'platform.invitation.accepted', ?, ?)`,
          [
            user.id,
            JSON.stringify({
              actorId: user.id,
              invitationId: current.id,
              oldRole: subject.role,
              role,
            }),
            now,
          ]
        )
        yield* advanceSubjectAcrossEnabledRelaysEffect(tx, user.id, [
          { kind: "subject_relay" },
        ])
        if (role === "relay_creator")
          return yield* followRelayCreator(tx, user.id, true)
        if (subject.role !== "admin")
          yield* starKilnForAdministratorEffect(tx, user.id)
        return null
      })
    )
  }).pipe(retryDeadlocks)
}
export function cancelPlatformInvitationEffect(
  user: AuthenticatedUser,
  invitationId: string
) {
  return Effect.gen(function* () {
    const database = yield* Database
    return yield* database.transaction("access.platform.cancel", (tx) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis
        const admins = yield* tx.queryRows<PlatformRoleUserRow>(
          `SELECT * FROM ${databaseTable("user")} WHERE role = 'admin' ORDER BY id FOR UPDATE`
        )
        if (
          !user.isDevelopmentBypass &&
          !admins.some(
            (admin) =>
              admin.id === user.id &&
              isAccountEnabled(admin) &&
              isAccountVerified(admin)
          )
        )
          return yield* Effect.fail(
            new Error("Platform administrator required")
          )
        const invitations = yield* tx.queryRows<PlatformInvitationRow>(
          `SELECT * FROM ${databaseTable("invitation")} WHERE id = ? AND relay_id IS NULL AND access_type <> 'scoped' FOR UPDATE`,
          [invitationId]
        )
        if (
          !invitations[0] ||
          !isPlatformInvitationPending(invitations[0], now)
        )
          return yield* Effect.fail(
            new Error("This invitation is no longer pending")
          )
        yield* tx.execute(
          `UPDATE ${databaseTable("invitation")} SET revoked_at = ?, cancelled_at = ?, cancelled_by = ? WHERE id = ?`,
          [now, now, user.id, invitationId]
        )
        yield* tx.execute(
          `INSERT INTO ${databaseTable("auth_audit")} (user_id, event, metadata, created_at) VALUES (?, 'platform.invitation.cancelled', ?, ?)`,
          [
            invitations[0].user_id,
            JSON.stringify({ actorId: user.id, invitationId: invitationId }),
            now,
          ]
        )
      })
    )
  })
}
