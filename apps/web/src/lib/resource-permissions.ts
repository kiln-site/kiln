import { Effect } from "effect"
import type { RowDataPacket } from "mysql2/promise"
import {
  accessPermissionSupported,
  builtinPresetSelections,
  databaseEngineSupportsBrowsing,
  databaseEngineSupportsLogicalBackups,
  expandPermissionSelections,
  type AccessGrantScopeType,
  type AccessPermission,
  type DatabaseEngine,
  type PermissionScopeType,
  type PermissionSelection,
  type ResourceType,
} from "@workspace/contracts"

import { Database, type DatabaseTransaction } from "@/effect/database"
import { selectRelayIds, type RelaySelection } from "@/lib/relay-selection"
import { databaseTable } from "@/lib/database-config"
import {
  permissionsUnderStatus,
  type WorkspaceRole,
  type WorkspaceStatus,
} from "@/lib/workspaces"

export interface ResourceScope {
  relayId: string
  resourceType: PermissionScopeType
  resourceId: string
}

/** A scope people can be invited to and managed on: not a single app. */
export interface AccessGrantScope extends ResourceScope {
  resourceType: AccessGrantScopeType
}

export interface ResolvedAccessGrant extends ResourceScope {
  id: string
  permissions: Array<AccessPermission>
  source: "access" | "owner" | "workspace"
}

interface GrantRow extends RowDataPacket {
  id: string
  relay_id: string
  resource_type: PermissionScopeType
  resource_id: string
  engine: string | null
  workspace_status: WorkspaceStatus | null
}

interface HeldRow extends GrantRow {
  /** Their role in the Relay's workspace; null for what they own. */
  role: WorkspaceRole | null
}

// What each workspace role holds on the workspace's Relays, and so on all
// that runs there.
export const workspaceRolePresets: Record<WorkspaceRole, string> = {
  administrator: "kiln.administrator",
  observer: "kiln.observer",
  operator: "kiln.operator",
  owner: "kiln.administrator",
}

interface SelectionRow extends RowDataPacket {
  access_id: string
  selection_kind: "permission" | "collection" | "builtin"
  selection_key: string
}

// What an app's owner holds on it. Configuring and deploying an app, its
// shell, and its files can reach the Relay's node (a Compose file, its
// environment and the files it includes, other apps' volumes), so those
// still take app permissions on the Relay until apps are confined to
// themselves.
const appOwnerSelections: ReadonlyArray<PermissionSelection> = [
  { kind: "permission", key: "app.read" },
  { kind: "permission", key: "instance.logs.read" },
  { kind: "permission", key: "app.delete" },
]

/** Load live selections in batches; never turn an empty selection into a role. */
export const loadResourceGrantsEffect = Effect.fn("access.resolveGrants")(
  function* (
    userId: string,
    relayId?: string | RelaySelection,
    transaction?: DatabaseTransaction,
    scope?: ResourceScope
  ) {
    const database = yield* Database
    const query =
      transaction?.queryRows ??
      (<T extends RowDataPacket>(sql: string, values?: Array<string>) =>
        database.queryRows<T>("access.resolveGrants", sql, values))
    const selection =
      typeof relayId === "string" ? selectRelayIds([relayId]) : relayId
    const ids = selection?.values ?? []
    const values = [
      userId,
      ...ids,
      ...(scope && scope.resourceType !== "relay"
        ? [scope.resourceType, scope.resourceId]
        : []),
    ]
    const filter = `g.user_id = ? AND g.state = 'active'${selection ? ` AND ${selection.where("g.relay_id")}` : ""}${scope ? (scope.resourceType === "relay" ? " AND g.resource_type = 'relay'" : " AND (g.resource_type = 'relay' OR (g.resource_type = ? AND g.resource_id = ?))") : ""}`
    const rows = yield* query<GrantRow>(
      `SELECT g.id, g.relay_id, g.resource_type, g.resource_id, d.engine,
              w.status AS workspace_status
         FROM ${databaseTable("access_grant")} g
         LEFT JOIN ${databaseTable("relay")} r ON r.id = g.relay_id
         LEFT JOIN ${databaseTable("workspace")} w ON w.id = r.workspace_id
         LEFT JOIN ${databaseTable("database")} d ON g.resource_type = 'database' AND d.relay_id = g.relay_id AND d.database_id = g.resource_id
         WHERE ${filter}`,
      values
    )
    const selections =
      rows.length === 0
        ? []
        : yield* query<SelectionRow>(
            `SELECT s.access_id, s.selection_kind, s.selection_key
         FROM ${databaseTable("access_grant")} g
         JOIN ${databaseTable("access_selection")} s ON s.access_id = g.id
        WHERE ${filter}
       UNION ALL
       SELECT a.access_id, s.selection_kind, s.selection_key
         FROM ${databaseTable("access_grant")} g
         JOIN ${databaseTable("access_preset")} a ON a.access_id = g.id
         JOIN ${databaseTable("permission_preset")} p ON p.id = a.preset_id
          AND p.relay_id = g.relay_id AND p.resource_type = g.resource_type AND p.resource_id = g.resource_id
         JOIN ${databaseTable("preset_selection")} s ON s.preset_id = p.id
        WHERE ${filter}
       UNION ALL
       SELECT a.access_id, 'builtin', a.builtin_key
         FROM ${databaseTable("access_grant")} g
         JOIN ${databaseTable("access_preset")} a ON a.access_id = g.id
        WHERE ${filter} AND a.builtin_key IS NOT NULL`,
            [...values, ...values, ...values]
          )
    const grantsById = new Map(rows.map((row) => [row.id, row]))
    const byAccess = new Map<string, Array<PermissionSelection>>()
    for (const row of selections) {
      const selected = byAccess.get(row.access_id) ?? []
      if (row.selection_kind === "builtin") {
        const grant = grantsById.get(row.access_id)
        if (grant)
          selected.push(
            ...builtinPresetSelections(row.selection_key, grant.resource_type)
          )
      } else {
        selected.push({ kind: row.selection_kind, key: row.selection_key })
      }
      byAccess.set(row.access_id, selected)
    }
    // A locked workspace leaves nothing, not even that its Relays are there.
    const reached = (row: GrantRow) => row.workspace_status !== "locked"
    const grants: Array<ResolvedAccessGrant> = rows
      .filter(reached)
      .map((row) => ({
        id: row.id,
        relayId: row.relay_id,
        resourceId: row.resource_id,
        resourceType: row.resource_type,
        permissions: permissionsUnderStatus(
          expandResourceGrantPermissions(row, byAccess.get(row.id) ?? []),
          row.workspace_status
        ),
        source: "access",
      }))
    // Ownership is authority in its own right, independent of invitations and
    // presets. Relays are owned by their creator; game servers, databases and
    // apps by owner_id. So is a role in the workspace a Relay belongs to,
    // which is read with them.
    const relayFilter = selection ? ` AND ${selection.where("relay_id")}` : ""
    const owned = (resourceType: PermissionScopeType) => [
      userId,
      ...ids,
      ...(scope
        ? [scope.resourceType === resourceType ? scope.resourceId : ""]
        : []),
    ]
    const heldRows = yield* query<HeldRow>(
      `SELECT held.*, w.status AS workspace_status FROM (
       SELECT id, id AS relay_id, 'relay' AS resource_type, id AS resource_id, NULL AS engine, NULL AS role
         FROM ${databaseTable("relay")} WHERE created_by = ?${selection ? ` AND ${selection.where("id")}` : ""}
       UNION ALL
       SELECT instance_id AS id, relay_id, 'instance', instance_id, NULL, NULL
         FROM ${databaseTable("instance")} WHERE owner_id = ?${relayFilter}${scope ? " AND instance_id = ?" : ""}
       UNION ALL
       SELECT database_id AS id, relay_id, 'database', database_id, engine, NULL
         FROM ${databaseTable("database")} WHERE owner_id = ?${relayFilter}${scope ? " AND database_id = ?" : ""}
       UNION ALL
       SELECT app_id AS id, relay_id, 'app', app_id, NULL, NULL
         FROM ${databaseTable("app")} WHERE owner_id = ?${relayFilter}${scope ? " AND app_id = ?" : ""}
       UNION ALL
       SELECT relay.id, relay.id, 'relay', relay.id, NULL, member.role
         FROM ${databaseTable("workspace_member")} member
         JOIN ${databaseTable("relay")} relay ON relay.workspace_id = member.workspace_id
        WHERE member.user_id = ? AND member.state = 'active'${selection ? ` AND ${selection.where("relay.id")}` : ""}
       ) held
       LEFT JOIN ${databaseTable("relay")} r ON r.id = held.relay_id
       LEFT JOIN ${databaseTable("workspace")} w ON w.id = r.workspace_id`,
      [
        userId,
        ...ids,
        ...owned("instance"),
        ...owned("database"),
        ...owned("app"),
        userId,
        ...ids,
      ]
    )
    for (const row of heldRows.filter(reached)) {
      const source = row.role ? "workspace" : "owner"
      grants.push({
        id: `${source}:${row.resource_type}:${row.resource_id}`,
        relayId: row.relay_id,
        resourceId: row.resource_id,
        resourceType: row.resource_type,
        permissions: permissionsUnderStatus(
          row.role
            ? expandResourceGrantPermissions(
                row,
                builtinPresetSelections(workspaceRolePresets[row.role], "relay")
              )
            : ownerPermissions(row),
          row.workspace_status
        ),
        source,
      })
    }
    return grants
  }
)

/** What whoever owns a game server, database or App holds on it. */
export function ownerGrant(resource: {
  /** A database's, which decides what can be held on it. */
  readonly engine: string | null
  readonly relayId: string
  readonly resourceId: string
  readonly resourceType: ResourceType
}): ResolvedAccessGrant {
  const { engine, relayId, resourceId, resourceType } = resource
  return {
    id: `owner:${resourceType}:${resourceId}`,
    permissions: ownerPermissions({ engine, resource_type: resourceType }),
    relayId,
    resourceId,
    resourceType,
    source: "owner",
  }
}

// What an owner holds on what they own: everything on a Relay or a database,
// the list above on an App, and everything but its terminal on a game
// server. Whoever may create game servers gets no shell in the ones they
// create unless it's granted on its own, until ownership comes from a grant
// made with the game server.
function ownerPermissions(
  row: Pick<GrantRow, "resource_type" | "engine">
): Array<AccessPermission> {
  if (row.resource_type === "app") {
    return expandResourceGrantPermissions(row, appOwnerSelections)
  }
  const all = expandResourceGrantPermissions(row, [
    { kind: "collection", key: "all" },
  ])
  return row.resource_type === "instance"
    ? all.filter((permission) => permission !== "instance.terminal")
    : all
}

function expandResourceGrantPermissions(
  row: Pick<GrantRow, "resource_type" | "engine">,
  selections: ReadonlyArray<PermissionSelection>
): Array<AccessPermission> {
  const capabilities =
    row.resource_type === "database"
      ? databaseScopeCapabilities(row.engine)
      : undefined
  return expandStoredSelections(selections, row.resource_type, capabilities)
}

/**
 * Persisted selections can outlive an engine change or carry migrated legacy
 * keys. Unsupported explicit entries are inactive rather than a load error;
 * only fresh user input should reject unsupported keys.
 */
export function expandStoredSelections(
  selections: ReadonlyArray<PermissionSelection>,
  scopeType: PermissionScopeType,
  capabilities?: ReadonlyArray<string>
): Array<AccessPermission> {
  const supported = deduplicatePermissionSelections(selections).filter(
    (selection) =>
      selection.kind === "collection" ||
      accessPermissionSupported(selection.key, scopeType, capabilities)
  )
  return expandPermissionSelections(supported, scopeType, capabilities)
}

export function effectiveScopePermissions(
  grants: ReadonlyArray<
    Pick<
      ResolvedAccessGrant,
      "relayId" | "resourceType" | "resourceId" | "permissions"
    >
  >,
  scope: ResourceScope
): Set<AccessPermission> {
  const permissions = new Set<AccessPermission>()
  for (const grant of grants) {
    if (
      grant.relayId === scope.relayId &&
      (grant.resourceType === "relay" ||
        (grant.resourceType === scope.resourceType &&
          grant.resourceId === scope.resourceId))
    ) {
      for (const permission of grant.permissions) permissions.add(permission)
    }
  }
  return permissions
}

export function deduplicatePermissionSelections(
  selections: ReadonlyArray<PermissionSelection>
): Array<PermissionSelection> {
  return [
    ...new Map(
      selections.map((selection) => [
        `${selection.kind}:${selection.key}`,
        selection,
      ])
    ).values(),
  ]
}

/** Capability tags an engine supports; server-side support checks stay authoritative. */
export function databaseScopeCapabilities(
  engine: string | null | undefined
): Array<string> {
  const capabilities: Array<string> = []
  if (databaseEngineSupportsLogicalBackups(engine as DatabaseEngine)) {
    capabilities.push("database.logical-backups")
  }
  if (databaseEngineSupportsBrowsing(engine as DatabaseEngine)) {
    capabilities.push("database.sql")
  }
  return capabilities
}
