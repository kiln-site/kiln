import { accessActor } from "@/server/policy-verification.server"
import { instanceDirectorySql } from "@/lib/instance-directory"
import { taggedIdsSql } from "@/server/tag-membership.server"
import { createHash, randomBytes, randomUUID } from "node:crypto"
import { createServerFn } from "@tanstack/react-start"
import type { AccessPermission } from "@workspace/contracts"
import { Clock, Effect } from "effect"
import type { RowDataPacket } from "mysql2/promise"
import { z } from "zod"
import {
  builtinPermissionPresets,
  builtinPresetSelections,
  databaseEngineSchema,
  expandPermissionSelections,
  permissionSelectionsSchema,
  accessGrantScopeTypeSchema,
  relayIdSchema,
  type PermissionSelection,
} from "@workspace/contracts"
import {
  notifyUsersEffect,
  publishNotificationChange,
  resolveInvitationNotificationsEffect,
} from "@/effect/notifications"
import type { DatabaseTransaction } from "@/effect/database"
import { retryDeadlocks } from "@/effect/database-deadlocks"
import { ensureWorkspaces } from "@/effect/own-workspaces"
import { relayWorkspacesEffect } from "@/effect/workspaces"
import { promiseEffect } from "@/effect/promise"
import { runAppEffect } from "@/effect/runtime"
import type { AuthenticatedUser } from "@/lib/auth-session"
import { isPlatformAdmin } from "@/lib/permissions"
import type { ResourceScope } from "@/lib/resource-permissions"
import { accessKey, emailKey, exclusive } from "@/operations/lanes"
import {
  operation,
  runOperationPromise,
  signedIn,
} from "@/operations/operation"
import type { InvitationOutcome } from "@/lib/notifications"
import { databaseTable } from "@/lib/database-config"
import { databasePool } from "@/lib/database"
import { resourceOwnerQuery } from "@/lib/resource-owners"
import { kilnPublicUrl } from "@/lib/environment"
import { invitationLinkKey } from "@/lib/invitation-link-key"
import { requireEligibleResourceUser, requireVerifiedUser } from "@/server/auth"
import {
  loadResourceGrantsEffect,
  deduplicatePermissionSelections,
  effectiveScopePermissions,
  expandStoredSelections,
  workspaceRolePresets,
  type ResolvedAccessGrant,
  type AccessGrantScope,
} from "@/lib/resource-permissions"
import type { WorkspaceRole } from "@/lib/workspaces"
import { displayNameFromEmail } from "@/lib/display-name"
import {
  getResourceOwnerHandler,
  getResourceUserCountHandler,
  peopleFilter,
  supportedScopePermissions,
} from "@/server/resource-access.server"
import { listInvitedRelaysEffect } from "@/server/invited-relays.server"
import {
  accessPolicyTransaction,
  lockAccessActorEffect,
  compareAccessScopes,
  lockAccessScopeEffect,
  scopeAuthorityEffect,
  scopeCapabilitiesEffect,
  resolveAssignmentEffect,
  assertDelegation,
  writeAccessAssignmentEffect,
  advanceScopeAccessEffect,
  auditAccessEffect,
  publishResourceAccessChange,
} from "@/lib/access-policy-mutations"

const resourceScopeSchema = z.object({
  relayId: relayIdSchema,
  resourceType: accessGrantScopeTypeSchema,
  resourceId: z.string().min(1).max(64),
})
const assignmentSchema = z.object({
  selections: permissionSelectionsSchema,
  presetIds: z.array(z.uuid()).max(32).default([]),
  builtinKeys: z.array(z.string().max(120)).max(8).default([]),
})
const inviteSchema = z.object({
  email: z.email().transform((v) => v.trim().toLowerCase()),
  targets: z
    .array(resourceScopeSchema.extend(assignmentSchema.shape))
    .min(1)
    .max(25),
})
/** SQL predicate for an invitation attempt that can still be accepted; binds now. */
const invitationOutcomes = {
  accept: "accepted",
  cancel: "cancelled",
  decline: "declined",
} satisfies Record<"accept" | "cancel" | "decline", InvitationOutcome>

// Cancels the access grant's unanswered invitations and marks them cancelled
// in the user's inbox.
const cancelPendingInvitationsEffect = Effect.fnUntraced(function* (
  tx: DatabaseTransaction,
  userId: string,
  accessId: string,
  actorId: string,
  now: number
) {
  const pending = yield* tx.queryRows<RowDataPacket & { id: string }>(
    `SELECT id FROM ${databaseTable("invitation")} WHERE access_id = ? AND accepted_at IS NULL AND declined_at IS NULL AND revoked_at IS NULL FOR UPDATE`,
    [accessId]
  )
  if (!pending.length) return
  const ids = pending.map((row) => row.id)
  yield* tx.execute(
    `UPDATE ${databaseTable("invitation")} SET revoked_at = ?, cancelled_at = ?, cancelled_by = ? WHERE id IN (${ids.map(() => "?").join(", ")})`,
    [now, now, actorId, ...ids]
  )
  yield* resolveInvitationNotificationsEffect(userId, ids, "cancelled")
})

const currentAttemptFor = (alias = "") =>
  [
    "accepted_at IS NULL",
    "declined_at IS NULL",
    "revoked_at IS NULL",
    "cancelled_at IS NULL",
  ]
    .map((column) => `${alias}${column}`)
    .join(" AND ") + ` AND ${alias}expires_at > ?`
const currentAttempt = currentAttemptFor()
const scopeValues = (scope: AccessGrantScope) => [
  scope.relayId,
  scope.resourceType,
  scope.resourceId,
]
const scopeFromRow = (row: {
  relay_id: string
  resource_type: AccessGrantScope["resourceType"]
  resource_id: string
}): AccessGrantScope => ({
  relayId: row.relay_id,
  resourceType: row.resource_type,
  resourceId: row.resource_id,
})
interface UserRow extends RowDataPacket {
  id: string
  email: string
  name: string
}
interface GrantRow extends RowDataPacket {
  id: string
  user_id: string
  state: "pending" | "active" | "revoked"
  revision: number
  relay_id: string
  resource_type: AccessGrantScope["resourceType"]
  resource_id: string
  email: string
  name: string
  created_at: number
  updated_at: number
}
interface SelectionRow extends RowDataPacket {
  selection_kind: "permission" | "collection"
  selection_key: string
}
interface PresetRow extends RowDataPacket {
  id: string
  name: string
  revision: number
  relay_id: string
  resource_type: AccessGrantScope["resourceType"]
  resource_id: string
  created_at: number
  updated_at: number
  assignment_count: number
}
interface AssignmentRow extends RowDataPacket {
  preset_id: string | null
  builtin_key: string | null
}
interface InvitationRow extends RowDataPacket {
  id: string
  access_id: string
  user_id: string
  email: string
  relay_id: string
  resource_type: AccessGrantScope["resourceType"]
  resource_id: string
  invited_by: string
  accepted_at: number | null
  accepted_by: string | null
  acceptance_method: string | null
  declined_at: number | null
  revoked_at: number | null
  cancelled_at: number | null
  expires_at: number
  created_at: number
  resource_name: string | null
  inviter_name: string | null
  relay_name: string | null
  database_engine: string | null
  access_type: string
  delivery_status: string
}

// Whether the person may make a change on each resource, checked before it
// holds them, so one who may not learns nothing of what else runs there,
// and checked again inside the change's own transaction.
const mayChange = (
  user: AuthenticatedUser | null,
  scopes: ReadonlyArray<ResourceScope>,
  permission: AccessPermission
) =>
  signedIn(user).pipe(
    Effect.tap((person) =>
      Effect.forEach(
        scopes,
        (scope) => scopeAuthorityEffect(undefined, person, scope, permission),
        { discard: true }
      )
    )
  )

const inviteAccessSchema = inviteSchema

const inviteAccess = operation<z.infer<typeof inviteAccessSchema>>()({
  name: "access.invite",
  doing: "Changing who may use this",
  authorize: ({ input, user }) =>
    mayChange(user, input.targets, "access.invite").pipe(
      Effect.map((person) => ({
        // Who was invited, noted once their invitations are committed, so
        // the audit names them even if starting delivery then fails.
        invited: { userId: null as string | null },
        person,
      }))
    ),
  locks: ({ input }) => [
    exclusive(emailKey(input.email)),
    ...input.targets.map((target) =>
      exclusive(
        accessKey(target.resourceType, target.relayId, target.resourceId)
      )
    ),
  ],
  run: ({ context: { invited, person }, input }) =>
    promiseEffect(() =>
      inviteResourceAccessHandler(person, input, (userId) => {
        invited.userId = userId
      })
    ),
  // The person invited, once they have an account to name: an address stays
  // out of the audit. Its Relay when every resource shares one.
  audit: ({ context: { invited }, input }) => {
    if (!invited.userId) return null
    const relayIds = new Set(input.targets.map((target) => target.relayId))
    return {
      id: invited.userId,
      kind: "user",
      relayId: relayIds.size === 1 ? [...relayIds][0]! : null,
    }
  },
})

export const inviteResourceAccess = createServerFn({ method: "POST" })
  .validator(inviteAccessSchema)
  .handler(async ({ data }) =>
    runOperationPromise(inviteAccess, data, {
      user: await accessActor(data.targets),
    })
  )

async function inviteResourceAccessHandler(
  user: AuthenticatedUser,
  data: z.infer<typeof inviteAccessSchema>,
  committed: (userId: string) => void
) {
  const targets = [...data.targets].sort(compareAccessScopes)
  if (
    new Set(targets.map((scope) => JSON.stringify(scopeValues(scope)))).size !==
    targets.length
  )
    throw new Error("Choose each resource only once")
  const result = await runAppEffect(
    "access.invite",
    accessPolicyTransaction("access.invite", (tx) =>
      Effect.gen(function* () {
        const actor = yield* lockAccessActorEffect(tx, user)
        const now = yield* Clock.currentTimeMillis
        // Reserve the same identity for concurrent invitations; never replace credentials or trust.
        yield* tx.execute(
          `INSERT INTO ${databaseTable("user")} (id, name, email, emailVerified, status, role, statusChangedAt, createdAt, updatedAt)
    VALUES (?, ?, ?, FALSE, 'enabled', 'user', ?, ?, ?) ON DUPLICATE KEY UPDATE id = id`,
          [
            randomUUID(),
            displayNameFromEmail(data.email),
            data.email,
            new Date(now),
            new Date(now),
            new Date(now),
          ]
        )
        const users = yield* tx.queryRows<UserRow>(
          `SELECT id, email, name FROM ${databaseTable("user")} WHERE email = ? FOR UPDATE`,
          [data.email]
        )
        const recipient = users[0]!
        yield* ensureWorkspaces(tx, [recipient.id])
        const invitations: Array<{
          id: string
          accessId: string
          scope: AccessGrantScope
          inviteUrl: string
          expiresAt: string
          resourceName: string
          existing: boolean
        }> = []
        // One grant load per Relay for the whole submission, not per target.
        const actorGrants = new Map<string, ResolvedAccessGrant[]>()
        for (const target of targets) {
          const resource = yield* lockAccessScopeEffect(tx, target)
          let actorRelayGrants = actorGrants.get(target.relayId)
          if (!actorRelayGrants) {
            actorRelayGrants = yield* loadResourceGrantsEffect(
              actor.id,
              target.relayId,
              tx
            )
            actorGrants.set(target.relayId, actorRelayGrants)
          }
          const authority = yield* scopeAuthorityEffect(
            tx,
            actor,
            target,
            "access.invite",
            actorRelayGrants
          )
          const proposed = yield* resolveAssignmentEffect(tx, target, target)
          yield* Effect.try({
            try: () => assertDelegation(authority, proposed),
            catch: (cause) =>
              cause instanceof Error
                ? cause
                : new Error("You cannot grant the selected permissions"),
          })
          if (!proposed.length)
            return yield* Effect.fail(
              new Error("Select at least one permission or preset")
            )
          const grants = yield* tx.queryRows<GrantRow>(
            `SELECT id, state FROM ${databaseTable("access_grant")} WHERE user_id = ? AND relay_id = ? AND resource_type = ? AND resource_id = ? FOR UPDATE`,
            [recipient.id, ...scopeValues(target)]
          )
          const existing = grants[0]
          if (
            existing?.state === "active" ||
            resource.owner_id === recipient.id
          ) {
            invitations.push({
              id: existing?.id ?? "",
              accessId: existing?.id ?? "",
              scope: target,
              inviteUrl: "",
              expiresAt: "",
              resourceName: resource.name ?? target.resourceId,
              existing: true,
            })
            continue
          }
          const accessId = existing?.id ?? randomUUID()
          yield* tx.execute(
            `INSERT INTO ${databaseTable("access_grant")} (id, user_id, relay_id, resource_type, resource_id, state, granted_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?)
      ON DUPLICATE KEY UPDATE state = 'pending', revision = revision + 1, granted_by = VALUES(granted_by), updated_at = VALUES(updated_at)`,
            [accessId, recipient.id, ...scopeValues(target), actor.id, now, now]
          )
          yield* writeAccessAssignmentEffect(tx, accessId, target, actor.id)
          yield* cancelPendingInvitationsEffect(
            tx,
            recipient.id,
            accessId,
            actor.id,
            now
          )
          const id = randomUUID(),
            token = randomBytes(32).toString("base64url"),
            expiresAt = now + 7 * 86400000
          yield* tx.execute(
            `INSERT INTO ${databaseTable("invitation")} (id, token_hash, email, access_id, user_id, access_type, relay_id, instance_id, database_id, invited_by, expires_at, delivery_status, created_at)
      VALUES (?, ?, ?, ?, ?, 'scoped', ?, ?, ?, ?, ?, 'pending', ?)`,
            [
              id,
              createHash("sha256").update(token).digest("hex"),
              recipient.email,
              accessId,
              recipient.id,
              target.relayId,
              target.resourceType === "instance" ? target.resourceId : null,
              target.resourceType === "database" ? target.resourceId : null,
              actor.id,
              expiresAt,
              now,
            ]
          )
          yield* auditAccessEffect(tx, actor.id, "access.invited", {
            userId: recipient.id,
            invitationId: id,
            accessId,
            scope: target,
          })
          yield* notifyUsersEffect([recipient.id], `access.invited:${id}`, {
            actorName: user.name,
            invitationId: id,
            kind: "access.invited",
            resource: {
              id: target.resourceId,
              name: resource.name ?? target.resourceId,
              relayId: target.relayId,
              type: target.resourceType,
            },
          })
          const url = new URL("/invite", kilnPublicUrl())
          url.searchParams.set("token", token)
          invitations.push({
            id,
            accessId,
            scope: target,
            inviteUrl: url.toString(),
            expiresAt: new Date(expiresAt).toISOString(),
            resourceName: resource.name ?? target.resourceId,
            existing: false,
          })
        }
        return { userId: recipient.id, invitations }
      })
    ).pipe(retryDeadlocks)
  )
  committed(result.userId)
  await publishResourceAccessChange(
    [result.userId],
    targets.map((target) => target.relayId)
  )
  if (result.invitations.some((item) => !item.existing))
    publishNotificationChange([result.userId])
  const { startInvitationDelivery } =
    await import("@/lib/access-invitation-delivery")
  await runAppEffect(
    "access.invitation.deliver",
    startInvitationDelivery(
      result.invitations.flatMap((item) => (item.existing ? [] : [item.id])),
      user.id
    )
  )
  return result
}

const iso = (value: number | null) =>
  value === null ? null : new Date(value).toISOString()
const invitationSelect = `SELECT i.*, g.resource_type, g.resource_id, COALESCE(s.display_name, s.source_name, d.name, r.name) AS resource_name, u.name AS inviter_name, r.name AS relay_name, d.engine AS database_engine
  FROM ${databaseTable("invitation")} i
  LEFT JOIN ${databaseTable("user")} u ON u.id = i.invited_by
  LEFT JOIN ${databaseTable("access_grant")} g ON g.id = i.access_id
  LEFT JOIN ${databaseTable("relay")} r ON r.id = i.relay_id
  LEFT JOIN ${databaseTable("instance")} s ON s.relay_id = i.relay_id AND s.instance_id = i.instance_id
  LEFT JOIN ${databaseTable("database")} d ON d.database_id = i.database_id`
function invitationView(row: InvitationRow) {
  return {
    id: row.id,
    accessId: row.access_id,
    userId: row.user_id,
    email: row.email,
    scope: scopeFromRow(row),
    resourceName: row.resource_name ?? row.resource_id,
    inviterName: row.inviter_name ?? "Kiln",
    relayName: row.relay_name ?? "Relay",
    databaseEngine:
      databaseEngineSchema.safeParse(row.database_engine).data ?? null,
    createdAt: new Date(row.created_at).toISOString(),
    expiresAt: new Date(row.expires_at).toISOString(),
    acceptedAt: iso(row.accepted_at),
    acceptedBy: row.accepted_by,
    acceptanceMethod: row.acceptance_method,
    declinedAt: iso(row.declined_at),
    revokedAt: iso(row.revoked_at),
    deliveryStatus: row.delivery_status,
    pending:
      !row.accepted_at &&
      !row.declined_at &&
      !row.revoked_at &&
      !row.cancelled_at &&
      row.expires_at > Date.now(),
  }
}

export const getMyInvitations = createServerFn({ method: "GET" }).handler(
  async () => {
    const user = await requireEligibleResourceUser()
    const [rows] = await databasePool.query<Array<InvitationRow>>(
      `${invitationSelect} WHERE i.user_id = ? AND i.access_type = 'scoped' AND ${currentAttemptFor("i.")} AND g.state = 'pending' AND r.enabled = TRUE AND r.workspace_id IN (SELECT id FROM ${databaseTable("workspace")} WHERE status <> 'locked') ORDER BY i.created_at DESC LIMIT 500`,
      [user.id, Date.now()]
    )
    const invitations = rows.map(invitationView)
    const invitedRelays = invitations.some(
      (invitation) => invitation.scope.resourceType === "relay"
    )
      ? new Map(
          (
            await runAppEffect(
              "resourceInvitations.invitedRelays",
              listInvitedRelaysEffect(user.id)
            )
          ).map((relay) => [relay.id, relay])
        )
      : null
    return invitations.map((invitation) => ({
      ...invitation,
      // What the Relay's own table row shows, for a Relay invitation.
      relay:
        invitation.scope.resourceType === "relay"
          ? (invitedRelays?.get(invitation.scope.relayId) ?? null)
          : null,
    }))
  }
)

export const getResourceInvitation = createServerFn({ method: "GET" })
  .validator(
    z
      .object({
        id: z.uuid().optional(),
        token: z.string().min(32).max(256).optional(),
      })
      .refine((v) => Boolean(v.id) !== Boolean(v.token))
  )
  .handler(async ({ data }) => {
    const user = await requireVerifiedUser()
    const [rows] = await databasePool.query<Array<InvitationRow>>(
      `${invitationSelect} WHERE ${data.id ? "i.id" : "i.token_hash"} = ? LIMIT 1`,
      [data.id ?? createHash("sha256").update(data.token!).digest("hex")]
    )
    const row = rows[0]
    if (!row || (row.user_id !== user.id && !isPlatformAdmin(user)))
      throw new Error("Invitation not found")
    const [direct] = await databasePool.query<Array<SelectionRow>>(
      `SELECT selection_kind, selection_key FROM ${databaseTable("access_selection")} WHERE access_id = ?`,
      [row.access_id]
    )
    const [assigned] = await databasePool.query<
      Array<AssignmentRow & { name: string | null }>
    >(
      `SELECT a.preset_id, a.builtin_key, p.name FROM ${databaseTable("access_preset")} a LEFT JOIN ${databaseTable("permission_preset")} p ON p.id = a.preset_id WHERE a.access_id = ?`,
      [row.access_id]
    )
    const ids = assigned.flatMap((item) =>
      item.preset_id ? [item.preset_id] : []
    )
    const [presets] = ids.length
      ? await databasePool.query<Array<SelectionRow>>(
          `SELECT selection_kind, selection_key FROM ${databaseTable("preset_selection")} WHERE preset_id IN (?)`,
          [ids]
        )
      : [[]]
    const selections = [...direct, ...presets].map((item) => ({
      kind: item.selection_kind,
      key: item.selection_key,
    }))
    for (const item of assigned)
      if (item.builtin_key)
        selections.push(
          ...builtinPresetSelections(item.builtin_key, row.resource_type)
        )
    return {
      ...invitationView(row),
      permissions: expandPermissionSelections(
        deduplicatePermissionSelections(selections),
        row.resource_type
      ),
      presetNames: assigned.map(
        (item) =>
          item.name ??
          builtinPermissionPresets.find(
            (preset) => preset.key === item.builtin_key
          )?.label ??
          "Preset"
      ),
    }
  })

const decideInvitationSchema = z.object({
  id: z.uuid(),
  decision: z.enum(["accept", "decline", "cancel"]),
  force: z.boolean().default(false),
})

// Deciding an invitation changes who may use its resource, read from the
// invitation itself.
const decideInvitation = operation<z.infer<typeof decideInvitationSchema>>()({
  name: "access.invitation.decide",
  doing: "Changing who may use this",
  authorize: ({ input: data, user }) =>
    Effect.gen(function* () {
      const person = yield* signedIn(user)
      return yield* promiseEffect(async () => {
        const [snapshots] = await databasePool.query<Array<InvitationRow>>(
          `${invitationSelect} WHERE i.id = ?`,
          [data.id]
        )
        const snapshot = snapshots[0]
        if (!snapshot?.access_id) throw new Error("Invitation not found")
        const scope = scopeFromRow(snapshot)
        return { person, scope, snapshot }
      }).pipe(
        // Only its invitee may accept or decline it, or an administrator
        // accept it for them; only who manages its resource may cancel it.
        Effect.tap(({ person, scope, snapshot }) => {
          const admin = isPlatformAdmin(person)
          if (data.force && (!admin || data.decision !== "accept"))
            return Effect.fail(
              new Error(
                "Only platform administrators can accept for another user"
              )
            )
          if (data.decision === "cancel")
            return scopeAuthorityEffect(
              undefined,
              person,
              scope,
              "access.manage"
            )
          return !data.force && snapshot.user_id !== person.id
            ? Effect.fail(new Error("Invitation not found"))
            : Effect.void
        })
      )
    }),
  locks: ({ context: { scope } }) => [
    exclusive(accessKey(scope.resourceType, scope.relayId, scope.resourceId)),
  ],
  run: ({ context: { person, scope }, input }) =>
    promiseEffect(() => decideResourceInvitationHandler(person, input, scope)),
  audit: ({ context: { scope } }) => ({
    id: scope.resourceId,
    kind: scope.resourceType,
    relayId: scope.relayId,
  }),
})

export const decideResourceInvitation = createServerFn({ method: "POST" })
  .validator(decideInvitationSchema)
  .handler(async ({ data }) =>
    runOperationPromise(decideInvitation, data, {
      user: await requireEligibleResourceUser(),
    })
  )

async function decideResourceInvitationHandler(
  user: AuthenticatedUser,
  data: z.infer<typeof decideInvitationSchema>,
  scope: ReturnType<typeof scopeFromRow>
) {
  const result = await runAppEffect(
    "access.invitation.decide",
    accessPolicyTransaction("access.invitation.decide", (tx) =>
      Effect.gen(function* () {
        const actor = yield* lockAccessActorEffect(tx, user)
        yield* lockAccessScopeEffect(tx, scope)
        const now = yield* Clock.currentTimeMillis
        const rows = yield* tx.queryRows<InvitationRow>(
          `SELECT i.*, g.resource_type, g.resource_id FROM ${databaseTable("invitation")} i JOIN ${databaseTable("access_grant")} g ON g.id = i.access_id WHERE i.id = ? FOR UPDATE`,
          [data.id]
        )
        const invitation = rows[0]
        if (!invitation)
          return yield* Effect.fail(new Error("Invitation not found"))
        const admin = isPlatformAdmin(actor)
        if (data.force && (!admin || data.decision !== "accept"))
          return yield* Effect.fail(
            new Error(
              "Only platform administrators can accept for another user"
            )
          )
        if (data.decision === "cancel")
          yield* scopeAuthorityEffect(tx, actor, scope, "access.manage")
        else if (!data.force && invitation.user_id !== actor.id)
          return yield* Effect.fail(new Error("Invitation not found"))
        if (invitation.accepted_at && data.decision === "accept")
          return { userId: invitation.user_id, scope, accepted: true }
        if (invitation.declined_at && data.decision === "decline")
          return { userId: invitation.user_id, scope, accepted: false }
        if (
          invitation.accepted_at ||
          invitation.declined_at ||
          invitation.revoked_at ||
          invitation.cancelled_at ||
          invitation.expires_at <= now
        )
          return yield* Effect.fail(
            new Error("This invitation is no longer pending")
          )
        if (data.decision === "accept") {
          yield* tx.execute(
            `UPDATE ${databaseTable("invitation")} SET accepted_at = ?, accepted_by = ?, acceptance_method = ? WHERE id = ?`,
            [now, actor.id, data.force ? "admin" : "self", data.id]
          )
          yield* tx.execute(
            `UPDATE ${databaseTable("access_grant")} SET state = 'active', revision = revision + 1, updated_at = ? WHERE id = ? AND state = 'pending'`,
            [now, invitation.access_id]
          )
          yield* advanceScopeAccessEffect(tx, invitation.user_id, scope)
        } else {
          yield* tx.execute(
            data.decision === "decline"
              ? `UPDATE ${databaseTable("invitation")} SET declined_at = ? WHERE id = ?`
              : `UPDATE ${databaseTable("invitation")} SET revoked_at = ?, cancelled_at = ?, cancelled_by = ? WHERE id = ?`,
            data.decision === "decline"
              ? [now, data.id]
              : [now, now, actor.id, data.id]
          )
        }
        yield* resolveInvitationNotificationsEffect(
          invitation.user_id,
          [data.id],
          invitationOutcomes[data.decision]
        )
        yield* auditAccessEffect(
          tx,
          actor.id,
          `access.invitation.${data.decision}`,
          {
            invitationId: data.id,
            userId: invitation.user_id,
            scope,
            force: data.force,
          }
        )
        return {
          userId: invitation.user_id,
          scope,
          accepted: data.decision === "accept",
        }
      })
    )
  )
  await publishResourceAccessChange([result.userId], [result.scope.relayId])
  publishNotificationChange([result.userId])
  return result
}

const savePresetSchema = resourceScopeSchema.extend({
  id: z.uuid().optional(),
  revision: z.number().int().positive().optional(),
  name: z.string().trim().min(1).max(120),
  selections: permissionSelectionsSchema,
})

const savePreset = operation<z.infer<typeof savePresetSchema>>()({
  name: "access.preset.save",
  doing: "Changing who may use this",
  authorize: ({ input, user }) =>
    mayChange(user, [input], input.id ? "preset.manage" : "preset.create"),
  locks: ({ input }) => [
    exclusive(accessKey(input.resourceType, input.relayId, input.resourceId)),
  ],
  run: ({ context: user, input }) =>
    promiseEffect(() => savePermissionPresetHandler(user, input)),
  audit: ({ input }) => ({
    id: input.resourceId,
    kind: input.resourceType,
    relayId: input.relayId,
  }),
})

export const savePermissionPreset = createServerFn({ method: "POST" })
  .validator(savePresetSchema)
  .handler(async ({ data }) =>
    runOperationPromise(savePreset, data, {
      user: await accessActor([data]),
    })
  )

async function savePermissionPresetHandler(
  user: AuthenticatedUser,
  data: z.infer<typeof savePresetSchema>
) {
  const result = await runAppEffect(
    "access.preset.save",
    accessPolicyTransaction("access.preset.save", (tx) =>
      Effect.gen(function* () {
        const actor = yield* lockAccessActorEffect(tx, user)
        yield* lockAccessScopeEffect(tx, data)
        const authority = yield* scopeAuthorityEffect(
          tx,
          actor,
          data,
          data.id ? "preset.manage" : "preset.create"
        )
        const capabilities = yield* scopeCapabilitiesEffect(tx, data)
        const proposed = yield* Effect.try({
          try: () =>
            expandPermissionSelections(
              data.selections,
              data.resourceType,
              capabilities
            ),
          catch: (cause) =>
            cause instanceof Error
              ? cause
              : new Error("Invalid permission selection"),
        })
        let previous: Array<PermissionSelection> = []
        if (data.id) {
          const rows = yield* tx.queryRows<PresetRow>(
            `SELECT id, revision FROM ${databaseTable("permission_preset")} WHERE id = ? AND relay_id = ? AND resource_type = ? AND resource_id = ? FOR UPDATE`,
            [data.id, ...scopeValues(data)]
          )
          if (!rows[0]) return yield* Effect.fail(new Error("Preset not found"))
          if (Number(rows[0].revision) !== data.revision)
            return yield* Effect.fail(
              new Error("This preset changed; refresh before saving")
            )
          const selections = yield* tx.queryRows<SelectionRow>(
            `SELECT selection_kind, selection_key FROM ${databaseTable("preset_selection")} WHERE preset_id = ?`,
            [data.id]
          )
          previous = selections.map((row) => ({
            kind: row.selection_kind,
            key: row.selection_key,
          }))
        }
        yield* Effect.try({
          try: () =>
            assertDelegation(
              authority,
              proposed,
              expandStoredSelections(previous, data.resourceType, capabilities)
            ),
          catch: (cause) =>
            cause instanceof Error
              ? cause
              : new Error("You cannot grant the selected permissions"),
        })
        const id = data.id ?? randomUUID()
        const now = yield* Clock.currentTimeMillis
        if (data.id)
          yield* tx.execute(
            `UPDATE ${databaseTable("permission_preset")} SET name = ?, revision = revision + 1, updated_by = ?, updated_at = ? WHERE id = ?`,
            [data.name, actor.id, now, id]
          )
        else
          yield* tx.execute(
            `INSERT INTO ${databaseTable("permission_preset")} (id, relay_id, resource_type, resource_id, name, created_by, updated_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [id, ...scopeValues(data), data.name, actor.id, actor.id, now, now]
          )
        yield* tx.execute(
          `DELETE FROM ${databaseTable("preset_selection")} WHERE preset_id = ?`,
          [id]
        )
        for (const selection of new Map(
          data.selections.map((item) => [`${item.kind}:${item.key}`, item])
        ).values())
          yield* tx.execute(
            `INSERT INTO ${databaseTable("preset_selection")} (preset_id, selection_kind, selection_key) VALUES (?, ?, ?)`,
            [id, selection.kind, selection.key]
          )
        const affected = yield* tx.queryRows<GrantRow>(
          `SELECT DISTINCT g.user_id FROM ${databaseTable("access_preset")} a JOIN ${databaseTable("access_grant")} g ON g.id = a.access_id WHERE a.preset_id = ? AND g.state = 'active' ORDER BY g.user_id`,
          [id]
        )
        for (const row of affected)
          yield* advanceScopeAccessEffect(tx, row.user_id, data)
        yield* auditAccessEffect(
          tx,
          actor.id,
          data.id ? "access.preset.updated" : "access.preset.created",
          { presetId: id, scope: data, affected: affected.length }
        )
        return { id, userIds: affected.map((row) => row.user_id) }
      })
    )
  )
  await publishResourceAccessChange(result.userIds, [data.relayId])
  return { id: result.id }
}

const deletePresetSchema = resourceScopeSchema.extend({
  id: z.uuid(),
  revision: z.number().int().positive(),
})

const deletePreset = operation<z.infer<typeof deletePresetSchema>>()({
  name: "access.preset.delete",
  doing: "Changing who may use this",
  authorize: ({ input, user }) => mayChange(user, [input], "preset.manage"),
  locks: ({ input }) => [
    exclusive(accessKey(input.resourceType, input.relayId, input.resourceId)),
  ],
  run: ({ context: user, input }) =>
    promiseEffect(() => deletePermissionPresetHandler(user, input)),
  audit: ({ input }) => ({
    id: input.resourceId,
    kind: input.resourceType,
    relayId: input.relayId,
  }),
})

export const deletePermissionPreset = createServerFn({ method: "POST" })
  .validator(deletePresetSchema)
  .handler(async ({ data }) =>
    runOperationPromise(deletePreset, data, {
      user: await accessActor([data]),
    })
  )

async function deletePermissionPresetHandler(
  user: AuthenticatedUser,
  data: z.infer<typeof deletePresetSchema>
) {
  await runAppEffect(
    "access.preset.delete",
    accessPolicyTransaction("access.preset.delete", (tx) =>
      Effect.gen(function* () {
        const actor = yield* lockAccessActorEffect(tx, user)
        yield* lockAccessScopeEffect(tx, data)
        yield* scopeAuthorityEffect(tx, actor, data, "preset.manage")
        const used = yield* tx.queryRows<RowDataPacket>(
          `SELECT a.id FROM ${databaseTable("access_preset")} a JOIN ${databaseTable("access_grant")} g ON g.id = a.access_id WHERE a.preset_id = ? AND g.state <> 'revoked' LIMIT 1`,
          [data.id]
        )
        if (used.length)
          return yield* Effect.fail(
            new Error(
              "Remove this preset from its assignments before deleting it"
            )
          )
        yield* tx.execute(
          `DELETE a FROM ${databaseTable("access_preset")} a JOIN ${databaseTable("access_grant")} g ON g.id = a.access_id WHERE a.preset_id = ? AND g.state = 'revoked'`,
          [data.id]
        )
        const result = yield* tx.execute(
          `DELETE FROM ${databaseTable("permission_preset")} WHERE id = ? AND relay_id = ? AND resource_type = ? AND resource_id = ? AND revision = ?`,
          [data.id, ...scopeValues(data), data.revision]
        )
        if (!result.affectedRows)
          return yield* Effect.fail(
            new Error("Preset changed or no longer exists")
          )
        yield* auditAccessEffect(tx, actor.id, "access.preset.deleted", {
          presetId: data.id,
          scope: data,
        })
      })
    )
  )
  await publishResourceAccessChange([], [data.relayId])
  return { deleted: true }
}

const updateAccessSchema = resourceScopeSchema
  .extend(assignmentSchema.shape)
  .extend({
    id: z.uuid(),
    revision: z.number().int().positive(),
    revoke: z.boolean().default(false),
  })

const updateAccess = operation<z.infer<typeof updateAccessSchema>>()({
  name: "access.update",
  doing: "Changing who may use this",
  authorize: ({ input, user }) => mayChange(user, [input], "access.manage"),
  locks: ({ input }) => [
    exclusive(accessKey(input.resourceType, input.relayId, input.resourceId)),
  ],
  run: ({ context: user, input }) =>
    promiseEffect(() => updateResourceAccessHandler(user, input)),
  audit: ({ input }) => ({
    id: input.resourceId,
    kind: input.resourceType,
    relayId: input.relayId,
  }),
})

export const updateResourceAccess = createServerFn({ method: "POST" })
  .validator(updateAccessSchema)
  .handler(async ({ data }) =>
    runOperationPromise(updateAccess, data, {
      user: await accessActor([data]),
    })
  )

async function updateResourceAccessHandler(
  user: AuthenticatedUser,
  data: z.infer<typeof updateAccessSchema>
) {
  const result = await runAppEffect(
    "access.update",
    accessPolicyTransaction("access.update", (tx) =>
      Effect.gen(function* () {
        const actor = yield* lockAccessActorEffect(tx, user),
          resource = yield* lockAccessScopeEffect(tx, data)
        const now = yield* Clock.currentTimeMillis
        const authority = yield* scopeAuthorityEffect(
          tx,
          actor,
          data,
          "access.manage"
        )
        const rows = yield* tx.queryRows<GrantRow>(
          `SELECT * FROM ${databaseTable("access_grant")} WHERE id = ? AND relay_id = ? AND resource_type = ? AND resource_id = ? FOR UPDATE`,
          [data.id, ...scopeValues(data)]
        )
        const grant = rows[0]
        if (!grant) return yield* Effect.fail(new Error("Access not found"))
        if (resource.owner_id === grant.user_id)
          return yield* Effect.fail(
            new Error("Put someone else in charge before changing their access")
          )
        if (Number(grant.revision) !== data.revision)
          return yield* Effect.fail(
            new Error("This access changed; refresh before saving")
          )
        if (!data.revoke) {
          const oldSelections = yield* tx.queryRows<SelectionRow>(
            `SELECT selection_kind, selection_key FROM ${databaseTable("access_selection")} WHERE access_id = ?`,
            [grant.id]
          )
          const oldPresets = yield* tx.queryRows<AssignmentRow>(
            `SELECT preset_id, builtin_key FROM ${databaseTable("access_preset")} WHERE access_id = ?`,
            [grant.id]
          )
          const previous = yield* resolveAssignmentEffect(
            tx,
            data,
            {
              selections: oldSelections.map((s) => ({
                kind: s.selection_kind,
                key: s.selection_key,
              })),
              presetIds: oldPresets.flatMap((p) =>
                p.preset_id ? [p.preset_id] : []
              ),
              builtinKeys: oldPresets.flatMap((p) =>
                p.builtin_key ? [p.builtin_key] : []
              ),
            },
            { stored: true }
          )
          const proposed = yield* resolveAssignmentEffect(tx, data, data)
          yield* Effect.try({
            try: () => assertDelegation(authority, proposed, previous),
            catch: (cause) =>
              cause instanceof Error
                ? cause
                : new Error("You cannot grant the selected permissions"),
          })
          yield* writeAccessAssignmentEffect(tx, grant.id, data, actor.id)
        } else {
          yield* cancelPendingInvitationsEffect(
            tx,
            grant.user_id,
            grant.id,
            actor.id,
            now
          )
        }
        yield* tx.execute(
          `UPDATE ${databaseTable("access_grant")} SET state = ?, revision = revision + 1, updated_at = ? WHERE id = ?`,
          [data.revoke ? "revoked" : grant.state, now, grant.id]
        )
        yield* advanceScopeAccessEffect(tx, grant.user_id, data)
        yield* auditAccessEffect(
          tx,
          actor.id,
          data.revoke ? "access.revoked" : "access.updated",
          { userId: grant.user_id, accessId: grant.id, scope: data }
        )
        const remaining = data.revoke
          ? effectiveScopePermissions(
              yield* loadResourceGrantsEffect(
                grant.user_id,
                data.relayId,
                tx,
                data
              ),
              data
            ).size > 0
          : false
        // Cancelling a pending invitation or trimming a grant that broader
        // access still covers takes nothing away from the user.
        const removed = data.revoke && grant.state === "active" && !remaining
        if (removed)
          yield* notifyUsersEffect(
            [grant.user_id],
            `access.removed:${grant.id}:${Number(grant.revision) + 1}`,
            {
              actorName: user.name,
              kind: "access.removed",
              resource: {
                id: data.resourceId,
                name: resource.name ?? data.resourceId,
                relayId: data.relayId,
                type: data.resourceType,
              },
            },
            // Removing your own access tells you nothing new.
            { actorUserId: user.id }
          )
        return {
          userId: grant.user_id,
          inheritedAccessRemains: remaining,
          removed,
        }
      })
    )
  )
  await publishResourceAccessChange([result.userId], [data.relayId])
  // Revoking removes access or cancels a pending invitation.
  if (data.revoke) publishNotificationChange([result.userId])
  return result
}

// Inheritance must be filtered before pagination. Cache the catalog's transitive
// read selectors once per child kind; preset contents remain live SQL lookups.
// How many people the Access page lists for a scope, with its owner, or
// null for those who can't read its people.
export const getResourceUserCount = createServerFn({ method: "GET" })
  .validator(resourceScopeSchema)
  .handler(async ({ data }) =>
    getResourceUserCountHandler(await requireEligibleResourceUser(), data)
  )

// Who owns a resource, for its Info rail, or null when the platform does.
export const getResourceOwner = createServerFn({ method: "GET" })
  .validator(resourceScopeSchema)
  .handler(async ({ data }) =>
    getResourceOwnerHandler(await requireEligibleResourceUser(), data)
  )

// Someone in the workspace a Relay belongs to, as its people are listed. What
// they hold follows their role there, so it's changed there.
function memberPerson(
  member: UserRow & { created_at: number; role: WorkspaceRole },
  relayId: string,
  ownerId: string | undefined
) {
  const preset = workspaceRolePresets[member.role]
  const joinedAt = new Date(Number(member.created_at)).toISOString()
  return {
    id: `workspace:${member.id}`,
    userId: member.id,
    isOwner: member.id === ownerId,
    email: member.email,
    name: member.name,
    state: "active" as GrantRow["state"],
    revision: 0,
    scope: {
      relayId,
      resourceId: relayId,
      resourceType: "relay",
    } as AccessGrantScope,
    fromWorkspace: true,
    inherited: true,
    selections: [] as Array<PermissionSelection>,
    presetIds: [] as Array<string>,
    builtinKeys: [preset],
    permissions: expandPermissionSelections(
      builtinPresetSelections(preset, "relay"),
      "relay"
    ),
    invitationId: null as string | null,
    invitationUrl: null as string | null,
    invitationExpiresAt: null as string | null,
    createdAt: joinedAt,
    updatedAt: joinedAt,
  }
}

// Whoever's in charge of a resource, as its people are listed, when that's
// all that gives them access. It ends by putting someone else in charge.
function inChargePerson(
  owner: Pick<UserRow, "email" | "id" | "name">,
  scope: AccessGrantScope,
  grants: Parameters<typeof effectiveScopePermissions>[0]
) {
  const permissions = [...effectiveScopePermissions(grants, scope)]
  return {
    ...owner,
    id: `owner:${owner.id}`,
    userId: owner.id,
    isOwner: true,
    state: "active" as GrantRow["state"],
    revision: 0,
    scope,
    fromWorkspace: false,
    inherited: false,
    selections: permissions.map((key): PermissionSelection => ({
      kind: "permission",
      key,
    })),
    presetIds: [],
    builtinKeys: [],
    permissions,
    invitationId: null,
    invitationUrl: null,
    invitationExpiresAt: null,
    createdAt: "",
    updatedAt: "",
  }
}

export const getResourceAccess = createServerFn({ method: "GET" })
  .validator(
    resourceScopeSchema.extend({
      offset: z.number().int().min(0).default(0),
      search: z.string().trim().max(256).default(""),
      // Editors only need what can be granted here, not who has it.
      includePeople: z.boolean().default(true),
    })
  )
  .handler(async ({ data }) => {
    if (data.resourceType === "relay" && data.resourceId !== data.relayId)
      throw new Error("Resource not found")
    const user = await requireEligibleResourceUser()
    const admin = isPlatformAdmin(user)
    const grants = admin
      ? []
      : await runAppEffect(
          "access.scope",
          loadResourceGrantsEffect(user.id, data.relayId, undefined, data)
        )
    const permissions = admin
      ? expandPermissionSelections(
          [{ kind: "collection", key: "all" }],
          data.resourceType
        )
      : [...effectiveScopePermissions(grants, data)]
    const { permissions: supportedPermissions, supportedCapabilities } =
      await supportedScopePermissions(data, permissions)
    if (!supportedPermissions.length) throw new Error("Resource not found")
    const ownerQuery = resourceOwnerQuery(data)
    const [[owners], workspaces] = await Promise.all([
      databasePool.query<Array<Partial<UserRow> & RowDataPacket>>(
        `SELECT u.id, u.email, u.name FROM (${ownerQuery.sql}) r LEFT JOIN ${databaseTable("user")} u ON u.id = r.user_id`,
        ownerQuery.values
      ),
      runAppEffect("access.workspace", relayWorkspacesEffect()),
    ])
    if (!owners.length) throw new Error("Resource not found")
    const canReadPeople = permissions.includes("access.read")
    const canInvite = permissions.includes("access.invite")
    const peopleSearch = data.search
      ? `%${data.search.replace(/[\\%_]/gu, "\\$&")}%`
      : null
    const scopePeople = peopleFilter(data)
    const [people] =
      canReadPeople && data.includePeople
        ? await databasePool.query<Array<GrantRow>>(
            `SELECT g.*, u.email, u.name FROM ${databaseTable("access_grant")} g JOIN ${databaseTable("user")} u ON u.id = g.user_id WHERE ${scopePeople.sql}${peopleSearch ? " AND (u.email LIKE ? OR u.name LIKE ?)" : ""} ORDER BY g.created_at, g.id LIMIT 101 OFFSET ?`,
            [
              ...scopePeople.values,
              ...(peopleSearch ? [peopleSearch, peopleSearch] : []),
              data.offset,
            ]
          )
        : [[]]
    // Whoever holds it through the workspace its Relay belongs to, ahead of
    // everyone given access of their own.
    const [members] =
      canReadPeople && data.includePeople && data.offset === 0
        ? await databasePool.query<
            Array<UserRow & { created_at: number; role: WorkspaceRole }>
          >(
            `SELECT u.id, u.email, u.name, m.role, m.created_at
               FROM ${databaseTable("workspace_member")} m
               JOIN ${databaseTable("relay")} r ON r.workspace_id = m.workspace_id
               JOIN ${databaseTable("user")} u ON u.id = m.user_id
              WHERE r.id = ? AND m.state = 'active'${peopleSearch ? " AND (u.email LIKE ? OR u.name LIKE ?)" : ""}
              ORDER BY m.role, u.name, u.id`,
            [
              data.relayId,
              ...(peopleSearch ? [peopleSearch, peopleSearch] : []),
            ]
          )
        : [[]]
    // Whoever's in charge has it all without being in the workspace or given
    // access, so nothing above lists them.
    const { id: ownerId, email = "", name = "" } = owners[0] ?? {}
    const inCharge =
      canReadPeople &&
      data.includePeople &&
      data.offset === 0 &&
      ownerId &&
      `${email}\n${name}`.toLowerCase().includes(data.search.toLowerCase()) &&
      !members.some((member) => member.id === ownerId) &&
      !people.some((person) => person.user_id === ownerId)
        ? [
            inChargePerson(
              { id: ownerId, email, name },
              data,
              await runAppEffect(
                "access.inCharge",
                loadResourceGrantsEffect(ownerId, data.relayId, undefined, data)
              )
            ),
          ]
        : []
    const ownAccess = grants.flatMap((grant) =>
      grant.source === "access" &&
      grant.resourceType === data.resourceType &&
      grant.resourceId === data.resourceId
        ? [grant.id]
        : []
    )
    const canReadPresets = permissions.includes("preset.read")
    const [presets] = await databasePool.query<Array<PresetRow>>(
      `SELECT p.*, (SELECT COUNT(*) FROM ${databaseTable("access_preset")} a JOIN ${databaseTable("access_grant")} used ON used.id = a.access_id WHERE a.preset_id = p.id AND used.state <> 'revoked') AS assignment_count FROM ${databaseTable("permission_preset")} p WHERE p.relay_id = ? AND p.resource_type = ? AND p.resource_id = ?${canReadPresets ? "" : ` AND EXISTS (SELECT 1 FROM ${databaseTable("access_preset")} a WHERE a.preset_id = p.id AND a.access_id IN (${ownAccess.length ? ownAccess.map(() => "?").join(",") : "NULL"}))`} ORDER BY p.name, p.id LIMIT 200`,
      [...scopeValues(data), ...(canReadPresets ? [] : ownAccess)]
    )
    const ids = people.slice(0, 100).map((person) => person.id)
    const [selected] = ids.length
      ? await databasePool.query<Array<SelectionRow & { access_id: string }>>(
          `SELECT access_id, selection_kind, selection_key FROM ${databaseTable("access_selection")} WHERE access_id IN (?)`,
          [ids]
        )
      : [[]]
    const [assigned] = ids.length
      ? await databasePool.query<Array<AssignmentRow & { access_id: string }>>(
          `SELECT access_id, preset_id, builtin_key FROM ${databaseTable("access_preset")} WHERE access_id IN (?)`,
          [ids]
        )
      : [[]]
    const presetIds = [
      ...new Set([
        ...presets.map((preset) => preset.id),
        ...assigned.flatMap((assignment) =>
          assignment.preset_id ? [assignment.preset_id] : []
        ),
      ]),
    ]
    const [presetSelections] = presetIds.length
      ? await databasePool.query<Array<SelectionRow & { preset_id: string }>>(
          `SELECT preset_id, selection_kind, selection_key FROM ${databaseTable("preset_selection")} WHERE preset_id IN (?)`,
          [presetIds]
        )
      : [[]]
    const [attempts] = ids.length
      ? await databasePool.query<Array<InvitationRow>>(
          `SELECT * FROM ${databaseTable("invitation")} WHERE access_id IN (?) AND ${currentAttempt} ORDER BY created_at DESC`,
          [ids, Date.now()]
        )
      : [[]]
    return {
      scope: {
        relayId: data.relayId,
        resourceType: data.resourceType,
        resourceId: data.resourceId,
      },
      permissions: supportedPermissions,
      supportedCapabilities,
      // Except in a read-only workspace, where it can't change hands for now.
      canTransferOwnership:
        admin ||
        (owners[0]?.id === user.id && permissions.includes("access.manage")),
      /** The one that owns it. */
      workspace: workspaces.get(data.relayId) ?? null,
      authorizationSource: admin
        ? "platform-admin"
        : grants.some((g) => g.source === "owner")
          ? "owner"
          : grants.some((g) => g.source === "workspace")
            ? "workspace"
            : "access",
      canInvite: permissions.includes("access.invite"),
      canManage: permissions.includes("access.manage"),
      canCreatePreset: permissions.includes("preset.create"),
      canManagePresets: permissions.includes("preset.manage"),
      isPlatformAdmin: admin,
      hasMore: people.length > 100,
      people: members
        .map((member) => memberPerson(member, data.relayId, ownerId))
        .concat(
          inCharge,
          people.slice(0, 100).map((person) => {
            const selections: Array<PermissionSelection> = selected.flatMap(
              (s) =>
                s.access_id === person.id
                  ? [{ kind: s.selection_kind, key: s.selection_key }]
                  : []
            )
            const assignments = assigned.filter(
              (a) => a.access_id === person.id
            )
            const presetIds = assignments.flatMap((a) =>
              a.preset_id ? [a.preset_id] : []
            )
            const builtinKeys = assignments.flatMap((a) =>
              a.builtin_key ? [a.builtin_key] : []
            )
            const assignedPresetIds = new Set(presetIds)
            const expanded = [
              ...selections,
              ...presetSelections.flatMap((s) =>
                assignedPresetIds.has(s.preset_id)
                  ? [{ kind: s.selection_kind, key: s.selection_key }]
                  : []
              ),
              ...builtinKeys.flatMap((key) =>
                builtinPresetSelections(key, person.resource_type)
              ),
            ]
            const invitation = attempts.find(
              (attempt) => attempt.access_id === person.id
            )
            const inherited =
              person.resource_type === "relay" && data.resourceType !== "relay"
            return {
              id: person.id,
              userId: person.user_id,
              isOwner: person.user_id === owners[0]?.id,
              email: person.email,
              name: person.name,
              state: person.state,
              revision: Number(person.revision),
              scope: scopeFromRow(person),
              fromWorkspace: false,
              inherited,
              selections,
              presetIds,
              builtinKeys,
              permissions: expandPermissionSelections(
                deduplicatePermissionSelections(expanded),
                person.resource_type
              ),
              invitationId: invitation?.id ?? null,
              // A link that lets the invited person set up their account, for
              // someone who could have invited them here. A bare ID link only
              // works once they can sign in.
              invitationUrl:
                invitation && canInvite && !inherited
                  ? invitationShareUrl(invitation.id)
                  : null,
              invitationExpiresAt: iso(invitation?.expires_at ?? null),
              createdAt: new Date(person.created_at).toISOString(),
              updatedAt: new Date(person.updated_at).toISOString(),
            }
          })
        ),
      presets: presets.map((preset) => ({
        id: preset.id,
        name: preset.name,
        revision: Number(preset.revision),
        assignmentCount: Number(preset.assignment_count),
        createdAt: new Date(preset.created_at).toISOString(),
        updatedAt: new Date(preset.updated_at).toISOString(),
        selections: presetSelections.flatMap((s) =>
          s.preset_id === preset.id
            ? [{ kind: s.selection_kind, key: s.selection_key }]
            : []
        ),
      })),
      defaults: builtinPermissionPresets.map((preset) => ({
        key: preset.key,
        name: preset.label,
        description: preset.description,
        selections: builtinPresetSelections(preset.key, data.resourceType),
      })),
    }
  })

export const getAccessResources = createServerFn({ method: "GET" })
  .validator(
    z.object({
      tagId: z.uuid().optional(),
      search: z.string().max(256).default(""),
      offset: z.number().int().min(0).default(0),
      limit: z.number().int().min(1).max(100).default(50),
    })
  )
  .handler(async ({ data }) => {
    const user = await requireEligibleResourceUser(),
      admin = isPlatformAdmin(user)
    if (data.tagId && !admin)
      throw new Error(
        "Only platform administrators can select a tag for access."
      )
    interface ResourceRow extends RowDataPacket {
      relay_id: string
      resource_type: AccessGrantScope["resourceType"]
      resource_id: string
      name: string
      relay_name: string
    }
    const allowedValues: Array<string | Array<string>> = []
    const clauses: Array<string> = []
    if (!admin) {
      const grants = await runAppEffect(
        "access.resourceDirectory",
        loadResourceGrantsEffect(user.id)
      )
      const byRelay = new Map<
        string,
        {
          relay: boolean
          instances: Set<string>
          databases: Set<string>
          allInstances: boolean
          allDatabases: boolean
        }
      >()
      for (const grant of grants) {
        const entry = byRelay.get(grant.relayId) ?? {
          relay: false,
          instances: new Set<string>(),
          databases: new Set<string>(),
          allInstances: false,
          allDatabases: false,
        }
        if (grant.resourceType === "relay") {
          entry.relay ||= grant.permissions.includes("relay.read")
          entry.allInstances ||= grant.permissions.includes("instance.read")
          entry.allDatabases ||= grant.permissions.includes("database.read")
        } else if (
          grant.resourceType === "instance" &&
          grant.permissions.includes("instance.read")
        )
          entry.instances.add(grant.resourceId)
        else if (
          grant.resourceType === "database" &&
          grant.permissions.includes("database.read")
        )
          entry.databases.add(grant.resourceId)
        byRelay.set(grant.relayId, entry)
      }
      for (const [relayId, entry] of byRelay) {
        if (entry.relay) {
          clauses.push("(relay_id = ? AND resource_type = 'relay')")
          allowedValues.push(relayId)
        }
        for (const [kind, all, ids] of [
          ["instance", entry.allInstances, entry.instances],
          ["database", entry.allDatabases, entry.databases],
        ] as const) {
          if (all) {
            clauses.push(`(relay_id = ? AND resource_type = '${kind}')`)
            allowedValues.push(relayId)
          } else if (ids.size) {
            clauses.push(
              `(relay_id = ? AND resource_type = '${kind}' AND resource_id IN (?))`
            )
            allowedValues.push(relayId, [...ids])
          }
        }
      }
    }
    const accessFilter = admin
      ? ""
      : ` AND (${clauses.join(" OR ") || "FALSE"})`
    const [resources] = await databasePool.query<Array<ResourceRow>>(
      `SELECT relay_id, resource_type, resource_id, name, relay_name FROM (
    SELECT i.relayId AS relay_id,i.kind AS resource_type,i.id AS resource_id,i.name,r.name AS relay_name
    FROM (${instanceDirectorySql()}) i JOIN ${databaseTable("relay")} r ON r.id=i.relayId AND r.enabled=TRUE
    WHERE i.kind IN ('relay','instance','database')
    ) resources WHERE (name LIKE ? OR resource_id LIKE ? OR relay_id LIKE ?)${accessFilter}${data.tagId ? ` AND resource_id IN (${taggedIdsSql([data.tagId])})` : ""} ORDER BY name, resource_id LIMIT ? OFFSET ?`,
      [
        ...Array<string>(3).fill(
          `%${data.search.replace(/[\\%_]/gu, "\\$&")}%`
        ),
        ...allowedValues,
        ...(data.tagId ? [data.tagId] : []),
        data.limit + 1,
        data.offset,
      ]
    )
    return {
      resources: resources.slice(0, data.limit).map((row) => ({
        ...scopeFromRow(row),
        name: row.name,
        relayName: row.relay_name,
      })),
      hasMore: resources.length > data.limit,
    }
  })

function invitationShareUrl(invitationId: string): string {
  const url = new URL("/invite", kilnPublicUrl())
  url.searchParams.set("id", invitationId)
  url.searchParams.set("key", invitationLinkKey(invitationId, "share"))
  return url.toString()
}
