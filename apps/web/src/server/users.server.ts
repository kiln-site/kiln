import type { RowDataPacket } from "mysql2/promise"
import type { PermissionSelection } from "@workspace/contracts"

import {
  memberTable,
  workspaceHoldsSql,
  workspaceNameSql,
  workspaceTable,
} from "@/effect/workspaces"
import { isPlatformAdmin } from "@/lib/access-control"
import { isAccountEnabled, isAccountVerified } from "@/lib/account-policy"
import { hasSignInSql } from "@/lib/account-sign-in.server"
import type { AuthenticatedUser } from "@/lib/auth-session"
import { databaseTable } from "@/lib/database-config"
import { databasePool } from "@/lib/database"
import {
  type AccessGrantScope,
  type ResourceScope,
} from "@/lib/resource-permissions"
import type { WorkspaceRole } from "@/lib/workspaces"

// The platform Users table and its Manage dialog. The server functions in
// ./users authenticate, then hand the user here.

export type ManagedUserState = "active" | "pending" | "disabled"

export interface ManagedUser {
  id: string
  name: string
  email: string
  role: string
  /** Pending until they first sign in; invited people already have a row. */
  state: ManagedUserState
  status: "enabled" | "disabled"
  statusChangedAt: string | null
  statusChangedBy: string | null
  statusReason: string | null
  statusExpiresAt: string | null
  emailVerified: boolean
  emailVerifiedAt: string | null
  manuallyVerifiedAt: string | null
  manuallyVerifiedBy: string | null
  legacyVerificationRecordedAt: string | null
  createdAt: string
  updatedAt: string
  hasCredential: boolean
  /** Their sessions' latest refresh, which Better Auth moves once a day. */
  lastActiveAt: string | null
  /** The platform role an unanswered invitation offers. */
  invitedRole: "platform_admin" | "relay_creator" | null
  /** Resources they own or were granted, and invitations they haven't answered. */
  /** Platform administrators reach everything, so theirs count every resource. */
  access: {
    relays: number
    instances: number
    /** Apps have no grants of their own, so only those they own. */
    apps: number
    databases: number
    /** Of those, how many they own; ownership must be transferred first. */
    owned: number
    pending: number
    /** Those they're in, less their own while nothing is in it. */
    workspaces: number
  }
}

interface UserRow extends RowDataPacket {
  id: string
  name: string
  email: string
  role: string | null
  status: "enabled" | "disabled"
  statusChangedAt: Date | null
  statusChangedBy: string | null
  statusReason: string | null
  statusExpiresAt: Date | null
  emailVerified: number
  emailVerifiedAt: Date | null
  manuallyVerifiedAt: Date | null
  manuallyVerifiedBy: string | null
  legacyVerificationRecordedAt: Date | null
  createdAt: Date
  updatedAt: Date
  hasCredential: number
  lastActiveAt: Date | null
  invitedRole: "platform_admin" | "relay_creator" | null
  workspaceCount: number
}

interface HoldingRow extends RowDataPacket {
  user_id: string
  resource_type: ResourceScope["resourceType"]
  relay_id: string
  resource_id: string
  state: "pending" | "active" | "owner"
  relay_enabled: number
}

function requirePlatformAdmin(actor: AuthenticatedUser) {
  if (!isPlatformAdmin(actor))
    throw new Error("Platform administrator required")
}

const openInvitation = (alias: string) =>
  `${alias}.accepted_at IS NULL AND ${alias}.revoked_at IS NULL AND ${alias}.declined_at IS NULL AND ${alias}.cancelled_at IS NULL AND ${alias}.expires_at > ?`
const hasCredential = hasSignInSql("u")
const lastActiveAt = `(SELECT MAX(se.updatedAt) FROM ${databaseTable("session")} se WHERE se.userId = u.id)`
// Someone's own workspace, with nothing in it: everyone has one, so it isn't
// something they hold. `m` is their place in it, which is `w`.
const bareOwn = `(w.home_of <=> m.user_id AND NOT ${workspaceHoldsSql("w")})`
const memberships = `${memberTable()} m JOIN ${workspaceTable()} w ON w.id = m.workspace_id`
const workspaceCount = `(SELECT COUNT(*) FROM ${memberships} WHERE m.user_id = u.id AND m.state = 'active' AND NOT ${bareOwn})`
// A row someone was invited with and has nothing left: no sign-in, no role,
// no open invitation, no access, and nothing they own. Removing a pending
// person leaves only this, so it isn't listed.
const holdsSomething = `(${hasCredential}
  OR COALESCE(u.role, 'user') IN ('admin', 'relay_creator')
  OR EXISTS (SELECT 1 FROM ${databaseTable("invitation")} i WHERE i.user_id = u.id AND ${openInvitation("i")})
  OR EXISTS (SELECT 1 FROM ${databaseTable("access_grant")} g WHERE g.user_id = u.id AND g.state <> 'revoked')
  OR EXISTS (SELECT 1 FROM ${memberships} WHERE m.user_id = u.id AND NOT ${bareOwn})
  OR EXISTS (SELECT 1 FROM ${databaseTable("instance")} s WHERE s.owner_id = u.id)
  OR EXISTS (SELECT 1 FROM ${databaseTable("database")} d WHERE d.owner_id = u.id)
  OR EXISTS (SELECT 1 FROM ${databaseTable("app")} a WHERE a.owner_id = u.id)
  OR EXISTS (SELECT 1 FROM ${databaseTable("relay")} r WHERE r.created_by = u.id))`

export async function listManagedUsersHandler(
  actor: AuthenticatedUser,
  data: { search?: string; offset: number; limit: number }
): Promise<{ items: Array<ManagedUser>; nextCursor: number | null }> {
  requirePlatformAdmin(actor)
  const now = Date.now()
  const clauses = [holdsSomething]
  const values: Array<string | number> = [now]
  if (data.search) {
    clauses.push("(u.email LIKE ? OR u.name LIKE ?)")
    const search = `%${data.search.replace(/[\\%_]/gu, "\\$&")}%`
    values.push(search, search)
  }
  const [rows] = await databasePool.query<Array<UserRow>>(
    `SELECT u.*, ${hasCredential} AS hasCredential, ${lastActiveAt} AS lastActiveAt, ${workspaceCount} AS workspaceCount,
       (SELECT i.access_type FROM ${databaseTable("invitation")} i
         WHERE i.user_id = u.id AND i.access_type <> 'scoped' AND ${openInvitation("i")}
         ORDER BY i.created_at DESC LIMIT 1) AS invitedRole
       FROM ${databaseTable("user")} u
      WHERE ${clauses.join(" AND ")}
      -- Kiln Admins, then Relay Creators, then everyone else, newest first:
      -- the order the Users table sorts by default, so pages arrive in it.
      ORDER BY FIELD(COALESCE(u.role, 'user'), 'admin', 'relay_creator') = 0,
               FIELD(COALESCE(u.role, 'user'), 'admin', 'relay_creator'),
               u.createdAt DESC, u.id LIMIT ? OFFSET ?`,
    [now, ...values, data.limit + 1, data.offset]
  )
  const page = rows.slice(0, data.limit)
  const [holdings, totals] = await Promise.all([
    userHoldings(page.map((row) => row.id)),
    page.some((row) => row.role === "admin") ? platformTotals() : undefined,
  ])
  return {
    items: page.map((row) => serializeUser(row, holdings.get(row.id), totals)),
    nextCursor: rows.length > data.limit ? data.offset + data.limit : null,
  }
}

/**
 * What each user holds on enabled Relays: grants not revoked, their
 * workspaces' Relays and resources they own, one entry per resource with the
 * strongest hold.
 */
async function userHoldings(userIds: ReadonlyArray<string>) {
  const result = new Map<string, Array<HoldingRow>>()
  if (!userIds.length) return result
  // Ownership follows authority: a Relay's creator and the owner of a game
  // server, database or app. Disabled Relays are kept so ownership there
  // still blocks removal.
  const [rows] = await databasePool.query<Array<HoldingRow>>(
    `SELECT g.user_id, g.resource_type, g.relay_id, g.resource_id, g.state, r.enabled AS relay_enabled
       FROM ${databaseTable("access_grant")} g
       JOIN ${databaseTable("relay")} r ON r.id = g.relay_id
      WHERE g.user_id IN (?) AND (g.state = 'active' OR (g.state = 'pending'
        -- An expired or declined invitation leaves nothing to accept.
        AND EXISTS (SELECT 1 FROM ${databaseTable("invitation")} i WHERE i.access_id = g.id AND ${openInvitation("i")})))
     UNION ALL
     SELECT m.user_id, 'relay', r.id, r.id, 'active', r.enabled
       FROM ${databaseTable("workspace_member")} m
       JOIN ${databaseTable("relay")} r ON r.workspace_id = m.workspace_id
      WHERE m.user_id IN (?) AND m.state = 'active'
     UNION ALL
     SELECT s.owner_id, 'instance', s.relay_id, s.instance_id, 'owner', r.enabled
       FROM ${databaseTable("instance")} s
       JOIN ${databaseTable("relay")} r ON r.id = s.relay_id
      WHERE s.owner_id IN (?)
     UNION ALL
     SELECT d.owner_id, 'database', d.relay_id, d.database_id, 'owner', r.enabled
       FROM ${databaseTable("database")} d
       JOIN ${databaseTable("relay")} r ON r.id = d.relay_id
      WHERE d.owner_id IN (?)
     UNION ALL
     SELECT a.owner_id, 'app', a.relay_id, a.app_id, 'owner', r.enabled
       FROM ${databaseTable("app")} a
       JOIN ${databaseTable("relay")} r ON r.id = a.relay_id
      WHERE a.owner_id IN (?)
     UNION ALL
     SELECT r.created_by, 'relay', r.id, r.id, 'owner', r.enabled
       FROM ${databaseTable("relay")} r
      WHERE r.created_by IN (?)`,
    [userIds, Date.now(), userIds, userIds, userIds, userIds, userIds]
  )
  const strength = { pending: 0, active: 1, owner: 2 } as const
  const strongest = new Map<string, HoldingRow>()
  for (const row of rows) {
    const key = `${row.user_id}|${row.resource_type}|${row.relay_id}|${row.resource_id}`
    const current = strongest.get(key)
    if (!current || strength[row.state] > strength[current.state])
      strongest.set(key, row)
  }
  for (const row of strongest.values())
    result.set(row.user_id, [...(result.get(row.user_id) ?? []), row])
  return result
}

type PlatformTotals = Record<
  "relays" | "instances" | "apps" | "databases",
  number
>

// Every resource on enabled Relays, which platform administrators can reach.
async function platformTotals(): Promise<PlatformTotals> {
  const [rows] = await databasePool.query<
    Array<RowDataPacket & PlatformTotals>
  >(
    `SELECT
       (SELECT COUNT(*) FROM ${databaseTable("relay")} WHERE enabled = TRUE) AS relays,
       (SELECT COUNT(*) FROM ${databaseTable("instance")} s JOIN ${databaseTable("relay")} r ON r.id = s.relay_id AND r.enabled = TRUE) AS instances,
       (SELECT COUNT(*) FROM ${databaseTable("app")} a JOIN ${databaseTable("relay")} r ON r.id = a.relay_id AND r.enabled = TRUE) AS apps,
       (SELECT COUNT(*) FROM ${databaseTable("database")} d JOIN ${databaseTable("relay")} r ON r.id = d.relay_id AND r.enabled = TRUE) AS \`databases\``
  )
  return {
    relays: Number(rows[0]?.relays ?? 0),
    instances: Number(rows[0]?.instances ?? 0),
    apps: Number(rows[0]?.apps ?? 0),
    databases: Number(rows[0]?.databases ?? 0),
  }
}

function serializeUser(
  row: UserRow,
  holdings: ReadonlyArray<HoldingRow> = [],
  totals?: PlatformTotals
): ManagedUser {
  const enabled = isAccountEnabled(row)
  // The counts show what's usable now, on enabled Relays.
  const live = holdings.filter((holding) => holding.relay_enabled)
  const held = live.filter((holding) => holding.state !== "pending")
  const count = (kind: HoldingRow["resource_type"]) =>
    held.filter((holding) => holding.resource_type === kind).length
  return {
    id: row.id,
    email: row.email,
    name: row.name,
    role: row.role ?? "user",
    state: !enabled ? "disabled" : row.hasCredential ? "active" : "pending",
    status: enabled ? "enabled" : "disabled",
    statusChangedAt: iso(row.statusChangedAt),
    statusChangedBy: row.statusChangedBy,
    statusReason: row.statusReason,
    statusExpiresAt: iso(row.statusExpiresAt),
    emailVerified: Boolean(row.emailVerified),
    emailVerifiedAt: iso(row.emailVerifiedAt),
    manuallyVerifiedAt: iso(row.manuallyVerifiedAt),
    manuallyVerifiedBy: row.manuallyVerifiedBy,
    legacyVerificationRecordedAt: iso(row.legacyVerificationRecordedAt),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    hasCredential: Boolean(row.hasCredential),
    lastActiveAt: row.lastActiveAt
      ? new Date(row.lastActiveAt).toISOString()
      : null,
    invitedRole: row.invitedRole,
    access: {
      ...(row.role === "admin" && totals
        ? totals
        : {
            relays: count("relay"),
            instances: count("instance"),
            apps: count("app"),
            databases: count("database"),
          }),
      // Anywhere, disabled Relays included: removing someone leaves what
      // they own, which a re-enabled Relay would hand back.
      owned: holdings.filter((holding) => holding.state === "owner").length,
      pending: live.length - held.length,
      workspaces: Number(row.workspaceCount),
    },
  }
}

function iso(value: Date | null): string | null {
  return value?.toISOString() ?? null
}

interface GrantRow extends RowDataPacket {
  id: string
  revision: number
  state: "pending" | "active"
  relay_id: string
  resource_type: AccessGrantScope["resourceType"]
  resource_id: string
  resource_name: string | null
  relay_name: string
  relay_enabled: number
}

export interface UserAccessGrant {
  id: string
  revision: number
  state: "pending" | "active"
  scope: AccessGrantScope
  resourceName: string
  relayName: string
  selections: Array<PermissionSelection>
  presetIds: Array<string>
  builtinKeys: Array<string>
  invitationId: string | null
  /**
   * Grants on disabled Relays come back so removal can revoke them; editors
   * show only enabled ones.
   */
  relayEnabled: boolean
}

export interface UserAccess {
  user: ManagedUser
  grants: Array<UserAccessGrant>
  /** Resources they own; owners hold every permission on them. */
  owned: Array<{
    scope: ResourceScope
    resourceName: string
    relayName: string
  }>
  /** The workspaces they're in or invited to, which removing them leaves. */
  workspaces: Array<UserWorkspace>
  /** Unanswered platform invitations, which removing them cancels. */
  platformInvitationIds: Array<string>
}

/** A workspace someone is in, or invited to. */
export interface UserWorkspace {
  id: string
  name: string
  role: WorkspaceRole
  state: "active" | "invited"
  /**
   * What removing them from Kiln does here: they keep it, as it's their own
   * and nothing is in it; they leave it; it goes with them, since only they
   * are in it and nothing is kept there; or it's refused, since nobody else
   * owns it.
   */
  removal: "keep" | "leave" | "delete" | "refuse"
}

interface UserWorkspaceRow extends RowDataPacket {
  id: string
  name: string
  role: WorkspaceRole
  state: "active" | "invited"
  only_owner: number
  in_use: number
  bare: number
}

// Decided as leaving and deleting one decide it (`keepAnOwner` and
// `deleteWorkspaceEffect`): an owner whose account is disabled doesn't count,
// and a connector's allowance keeps a workspace. An administrator's own may
// have Relays nobody added, which move on with their role.
async function userWorkspaces(userId: string): Promise<Array<UserWorkspace>> {
  const others = `SELECT 1 FROM ${memberTable()} o WHERE o.workspace_id = w.id AND o.user_id <> m.user_id`
  const [rows] = await databasePool.query<Array<UserWorkspaceRow>>(
    `SELECT w.id, ${workspaceNameSql("w")} AS name, m.role, m.state,
            ${bareOwn} AS bare,
            (m.role = 'owner' AND m.state = 'active'
              AND NOT EXISTS (${others} AND o.role = 'owner' AND o.state = 'active'
                AND EXISTS (SELECT 1 FROM ${databaseTable("user")} u WHERE u.id = o.user_id
                  AND (u.status <> 'disabled' OR u.statusExpiresAt <= ?)))) AS only_owner,
            (EXISTS (${others})
              OR EXISTS (SELECT 1 FROM ${databaseTable("relay")} r WHERE r.workspace_id = w.id
                AND NOT (r.created_by IS NULL AND w.home_of <=> m.user_id))
              OR EXISTS (SELECT 1 FROM ${databaseTable("workspace_allowance")} a
                WHERE a.workspace_id = w.id AND a.status = 'active' AND a.external_ref IS NOT NULL)) AS in_use
       FROM ${memberships}
      WHERE m.user_id = ? ORDER BY name, w.id`,
    [new Date(), userId]
  )
  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    role: row.role,
    state: row.state,
    removal: row.bare
      ? "keep"
      : !row.only_owner
        ? "leave"
        : row.in_use
          ? "refuse"
          : "delete",
  }))
}

/** Everything a user holds, for the Manage dialog and removal. */
export async function getUserAccessHandler(
  actor: AuthenticatedUser,
  userId: string
): Promise<UserAccess> {
  requirePlatformAdmin(actor)
  const now = Date.now()
  const [users] = await databasePool.query<Array<UserRow>>(
    `SELECT u.*, ${hasCredential} AS hasCredential, ${lastActiveAt} AS lastActiveAt, ${workspaceCount} AS workspaceCount,
       (SELECT i.access_type FROM ${databaseTable("invitation")} i
         WHERE i.user_id = u.id AND i.access_type <> 'scoped' AND ${openInvitation("i")}
         ORDER BY i.created_at DESC LIMIT 1) AS invitedRole
       FROM ${databaseTable("user")} u WHERE u.id = ?`,
    [now, userId]
  )
  const row = users[0]
  if (!row) throw new Error("User not found")
  const resourceName = `COALESCE(
    CASE g.resource_type
      WHEN 'relay' THEN r.name
      WHEN 'instance' THEN (SELECT COALESCE(s.display_name, s.source_name, s.instance_id) FROM ${databaseTable("instance")} s WHERE s.relay_id = g.relay_id AND s.instance_id = g.resource_id)
      ELSE (SELECT d.name FROM ${databaseTable("database")} d WHERE d.relay_id = g.relay_id AND d.database_id = g.resource_id)
    END, g.resource_id)`
  const [grants] = await databasePool.query<Array<GrantRow>>(
    `SELECT g.id, g.revision, g.state, g.relay_id, g.resource_type, g.resource_id,
            ${resourceName} AS resource_name, r.name AS relay_name, r.enabled AS relay_enabled
       FROM ${databaseTable("access_grant")} g
       JOIN ${databaseTable("relay")} r ON r.id = g.relay_id
      WHERE g.user_id = ? AND g.state <> 'revoked'
      ORDER BY r.name, g.relay_id, FIELD(g.resource_type, 'relay', 'instance', 'database'), resource_name, g.id`,
    [userId]
  )
  const ids = grants.map((grant) => grant.id)
  const [selections] = ids.length
    ? await databasePool.query<
        Array<
          RowDataPacket & {
            access_id: string
            selection_kind: PermissionSelection["kind"]
            selection_key: string
          }
        >
      >(
        `SELECT access_id, selection_kind, selection_key FROM ${databaseTable("access_selection")} WHERE access_id IN (?) ORDER BY selection_key`,
        [ids]
      )
    : [[]]
  const [presets] = ids.length
    ? await databasePool.query<
        Array<
          RowDataPacket & {
            access_id: string
            preset_id: string | null
            builtin_key: string | null
          }
        >
      >(
        `SELECT access_id, preset_id, builtin_key FROM ${databaseTable("access_preset")} WHERE access_id IN (?)`,
        [ids]
      )
    : [[]]
  const [invitations] = await databasePool.query<
    Array<
      RowDataPacket & {
        id: string
        access_id: string | null
        access_type: string
      }
    >
  >(
    `SELECT i.id, i.access_id, i.access_type FROM ${databaseTable("invitation")} i
      WHERE i.user_id = ? AND ${openInvitation("i")} ORDER BY i.created_at DESC`,
    [userId, now]
  )
  const [owned] = await databasePool.query<
    Array<
      RowDataPacket & {
        relay_id: string
        resource_type: ResourceScope["resourceType"]
        resource_id: string
        name: string
        relay_name: string
      }
    >
  >(
    `SELECT r.id AS relay_id, 'relay' AS resource_type, r.id AS resource_id, r.name, r.name AS relay_name
       FROM ${databaseTable("relay")} r WHERE r.enabled = TRUE AND r.created_by = ?
     UNION ALL
     SELECT s.relay_id, 'instance', s.instance_id, COALESCE(s.display_name, s.source_name, s.instance_id), r.name
       FROM ${databaseTable("instance")} s JOIN ${databaseTable("relay")} r ON r.id = s.relay_id AND r.enabled = TRUE
      WHERE s.owner_id = ?
     UNION ALL
     SELECT d.relay_id, 'database', d.database_id, d.name, r.name
       FROM ${databaseTable("database")} d JOIN ${databaseTable("relay")} r ON r.id = d.relay_id AND r.enabled = TRUE
      WHERE d.owner_id = ?
     UNION ALL
     SELECT a.relay_id, 'app', a.app_id, a.name, r.name
       FROM ${databaseTable("app")} a JOIN ${databaseTable("relay")} r ON r.id = a.relay_id AND r.enabled = TRUE
      WHERE a.owner_id = ?`,
    [userId, userId, userId, userId]
  )
  const workspaces = await userWorkspaces(userId)
  const holdings = await userHoldings([userId])
  return {
    user: serializeUser(row, holdings.get(userId)),
    grants: grants.map((grant) => ({
      id: grant.id,
      revision: Number(grant.revision),
      state: grant.state,
      scope: {
        relayId: grant.relay_id,
        resourceType: grant.resource_type,
        resourceId: grant.resource_id,
      },
      resourceName: grant.resource_name ?? grant.resource_id,
      relayName: grant.relay_name,
      selections: selections.flatMap((selection) =>
        selection.access_id === grant.id
          ? [{ kind: selection.selection_kind, key: selection.selection_key }]
          : []
      ),
      presetIds: presets.flatMap((preset) =>
        preset.access_id === grant.id && preset.preset_id
          ? [preset.preset_id]
          : []
      ),
      builtinKeys: presets.flatMap((preset) =>
        preset.access_id === grant.id && preset.builtin_key
          ? [preset.builtin_key]
          : []
      ),
      invitationId:
        invitations.find((invitation) => invitation.access_id === grant.id)
          ?.id ?? null,
      relayEnabled: Boolean(grant.relay_enabled),
    })),
    owned: owned.map((resource) => ({
      scope: {
        relayId: resource.relay_id,
        resourceType: resource.resource_type,
        resourceId: resource.resource_id,
      },
      resourceName: resource.name,
      relayName: resource.relay_name,
    })),
    workspaces,
    platformInvitationIds: invitations.flatMap((invitation) =>
      invitation.access_type === "scoped" ? [] : [invitation.id]
    ),
  }
}

/**
 * What the viewer may do to a person from their dialog: `true` when they
 * may, why not when they can't. An action that doesn't apply is left out.
 */
export type UserActionAllowance = true | string

export interface UserProfileResource {
  scope: ResourceScope
  name: string
  relayName: string
  /**
   * Their strongest hold: owning it, a grant, a role in its Relay's
   * workspace, or an unanswered invitation.
   */
  hold: "owner" | "access" | "workspace" | "invited"
  /** The grant behind access or an invitation, to revoke it by. */
  grant: { id: string; revision: number } | null
}

export interface UserProfile {
  user: ManagedUser
  /** Whoever last changed their status. */
  statusChangedByName: string | null
  /**
   * What they reach on enabled Relays, owned first. A Kiln Admin reaches
   * everything, so theirs lists only what they own.
   */
  resources: Array<UserProfileResource>
  workspaces: Array<UserWorkspace>
  actions: {
    manageAccess?: UserActionAllowance
    changeStatus?: UserActionAllowance
    verify?: UserActionAllowance
    issueClaim?: UserActionAllowance
    acceptInvitations?: UserActionAllowance
    /** Signing them out of every session, while they have one. */
    signOut?: UserActionAllowance
    remove?: UserActionAllowance
  }
}

interface ProfileRow extends UserRow {
  statusChangedByName: string | null
  activeSessions: number
  otherEligibleAdmins: number
}

interface ProfileResourceRow extends RowDataPacket {
  relay_id: string
  resource_type: ResourceScope["resourceType"]
  resource_id: string
  name: string
  relay_name: string
  hold: UserProfileResource["hold"]
  grant_id: string | null
  grant_revision: number | null
}

/** One person as their dialog shows them, with what the viewer may do. */
export async function getUserProfileHandler(
  actor: AuthenticatedUser,
  userId: string
): Promise<UserProfile> {
  requirePlatformAdmin(actor)
  const now = Date.now()
  const userTable = databaseTable("user")
  const [[users], [resourceRows], holdings, workspaces] = await Promise.all([
    databasePool.query<Array<ProfileRow>>(
      `SELECT u.*, ${hasCredential} AS hasCredential, ${lastActiveAt} AS lastActiveAt, ${workspaceCount} AS workspaceCount,
         (SELECT i.access_type FROM ${databaseTable("invitation")} i
           WHERE i.user_id = u.id AND i.access_type <> 'scoped' AND ${openInvitation("i")}
           ORDER BY i.created_at DESC LIMIT 1) AS invitedRole,
         (SELECT c.name FROM ${userTable} c WHERE c.id = u.statusChangedBy) AS statusChangedByName,
         (SELECT COUNT(*) FROM ${databaseTable("session")} s WHERE s.userId = u.id AND s.expiresAt > ?) AS activeSessions,
         -- Kiln keeps one enabled, verified administrator, so the last one
         -- can't be disabled.
         (SELECT COUNT(*) FROM ${userTable} o WHERE o.role = 'admin' AND o.id <> u.id
           AND (o.status <> 'disabled' OR o.statusExpiresAt <= ?)
           AND (o.emailVerifiedAt IS NOT NULL OR o.manuallyVerifiedAt IS NOT NULL OR o.legacyVerificationRecordedAt IS NOT NULL)) AS otherEligibleAdmins
         FROM ${userTable} u WHERE u.id = ?`,
      [now, new Date(now), new Date(now), userId]
    ),
    // What they own, what they were granted and their workspaces' Relays, on
    // enabled Relays. A pending grant counts only while its invitation can
    // still be accepted.
    databasePool.query<Array<ProfileResourceRow>>(
      `SELECT r.id AS relay_id, 'relay' AS resource_type, r.id AS resource_id, r.name, r.name AS relay_name, 'owner' AS hold, NULL AS grant_id, NULL AS grant_revision
         FROM ${databaseTable("relay")} r WHERE r.enabled = TRUE AND r.created_by = ?
       UNION ALL
       SELECT s.relay_id, 'instance', s.instance_id, COALESCE(s.display_name, s.source_name, s.instance_id), r.name, 'owner', NULL, NULL
         FROM ${databaseTable("instance")} s JOIN ${databaseTable("relay")} r ON r.id = s.relay_id AND r.enabled = TRUE
        WHERE s.owner_id = ?
       UNION ALL
       SELECT d.relay_id, 'database', d.database_id, d.name, r.name, 'owner', NULL, NULL
         FROM ${databaseTable("database")} d JOIN ${databaseTable("relay")} r ON r.id = d.relay_id AND r.enabled = TRUE
        WHERE d.owner_id = ?
       UNION ALL
       SELECT a.relay_id, 'app', a.app_id, a.name, r.name, 'owner', NULL, NULL
         FROM ${databaseTable("app")} a JOIN ${databaseTable("relay")} r ON r.id = a.relay_id AND r.enabled = TRUE
        WHERE a.owner_id = ?
       UNION ALL
       SELECT r.id, 'relay', r.id, r.name, r.name, 'workspace', NULL, NULL
         FROM ${databaseTable("workspace_member")} m JOIN ${databaseTable("relay")} r ON r.workspace_id = m.workspace_id AND r.enabled = TRUE
        WHERE m.user_id = ? AND m.state = 'active'
       UNION ALL
       SELECT g.relay_id, g.resource_type, g.resource_id, COALESCE(
           CASE g.resource_type
             WHEN 'relay' THEN r.name
             WHEN 'instance' THEN (SELECT COALESCE(s.display_name, s.source_name, s.instance_id) FROM ${databaseTable("instance")} s WHERE s.relay_id = g.relay_id AND s.instance_id = g.resource_id)
             ELSE (SELECT d.name FROM ${databaseTable("database")} d WHERE d.relay_id = g.relay_id AND d.database_id = g.resource_id)
           END, g.resource_id),
         r.name, IF(g.state = 'active', 'access', 'invited'), g.id, g.revision
         FROM ${databaseTable("access_grant")} g
         JOIN ${databaseTable("relay")} r ON r.id = g.relay_id AND r.enabled = TRUE
        WHERE g.user_id = ? AND (g.state = 'active' OR (g.state = 'pending'
          AND EXISTS (SELECT 1 FROM ${databaseTable("invitation")} i WHERE i.access_id = g.id AND ${openInvitation("i")})))`,
      [userId, userId, userId, userId, userId, userId, now]
    ),
    userHoldings([userId]),
    userWorkspaces(userId),
  ])
  const row = users[0]
  if (!row) throw new Error("User not found")
  const totals = row.role === "admin" ? await platformTotals() : undefined
  const user = serializeUser(row, holdings.get(userId), totals)
  const self = actor.id === user.id
  const invitations = user.access.pending + (user.invitedRole ? 1 : 0)
  const kept = workspaces.find(({ removal }) => removal === "refuse")
  return {
    user,
    statusChangedByName: row.statusChangedByName,
    resources: profileResources(resourceRows),
    workspaces,
    actions: {
      manageAccess: true,
      changeStatus: self
        ? "You can't disable your own account"
        : user.status === "enabled" &&
            user.role === "admin" &&
            !Number(row.otherEligibleAdmins)
          ? "Kiln needs at least one enabled, verified Kiln Admin"
          : true,
      ...(isAccountVerified(row) ? {} : { verify: true as const }),
      ...(user.hasCredential ? {} : { issueClaim: true as const }),
      ...(invitations ? { acceptInvitations: true as const } : {}),
      ...(Number(row.activeSessions)
        ? {
            signOut: self
              ? "Use Log out everywhere in your account settings"
              : (true as const),
          }
        : {}),
      remove: self
        ? "You can't remove yourself"
        : user.access.owned
          ? "Hand over what they're in charge of first"
          : kept
            ? `Give the workspace ${kept.name} another owner, or empty it, first`
            : true,
    },
  }
}

const holdStrength = { invited: 0, workspace: 1, access: 2, owner: 3 } as const
const kindOrder = { relay: 0, instance: 1, app: 2, database: 3 } as const

// One entry per resource, its strongest hold; owned first, then by Relay
// and kind.
function profileResources(
  rows: ReadonlyArray<ProfileResourceRow>
): Array<UserProfileResource> {
  const strongest = new Map<string, ProfileResourceRow>()
  for (const row of rows) {
    const key = `${row.resource_type}|${row.relay_id}|${row.resource_id}`
    const current = strongest.get(key)
    if (!current || holdStrength[row.hold] > holdStrength[current.hold])
      strongest.set(key, row)
  }
  return [...strongest.values()]
    .sort(
      (a, b) =>
        holdStrength[b.hold] - holdStrength[a.hold] ||
        a.relay_name.localeCompare(b.relay_name) ||
        kindOrder[a.resource_type] - kindOrder[b.resource_type] ||
        a.name.localeCompare(b.name)
    )
    .map((row) => ({
      scope: {
        relayId: row.relay_id,
        resourceType: row.resource_type,
        resourceId: row.resource_id,
      },
      name: row.name,
      relayName: row.relay_name,
      hold: row.hold,
      grant:
        row.grant_id && row.grant_revision !== null
          ? { id: row.grant_id, revision: Number(row.grant_revision) }
          : null,
    }))
}
