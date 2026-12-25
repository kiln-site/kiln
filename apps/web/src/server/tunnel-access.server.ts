import type { RowDataPacket } from "mysql2/promise"
import { Effect } from "effect"

import { Database } from "@/effect/database"
import { PermissionDeniedError, ResourceNotFoundError } from "@/effect/errors"
import { promiseEffect, recoverPromise } from "@/effect/promise"
import { runAppEffect } from "@/effect/runtime"
import { isPlatformAdmin, requireRelayPermission } from "@/lib/access-control"
import type { AuthenticatedUser } from "@/lib/auth-session"
import { databaseTable } from "@/lib/database-config"
import type { AccessPermission } from "@/lib/permissions"
import { permissionsUnderStatus, type WorkspaceStatus } from "@/lib/workspaces"

// Who may do what to a tunnel and its gateways. A tunnel is one instance:
// its owner and platform administrators change it and connect to it. A
// gateway is its tunnel's part on one Relay, which is no instance anyone
// opens: what every kind of instance has (power, deploying, logs, terminal)
// it takes as its tunnel's owner may, as far as that Relay's workspace
// allows, or as a grant on its Relay reaches everything there. A tunnel
// can't be shared on its own yet (step 14 of docs/instances.md).

/** A tunnel as Hearth keeps it, for deciding who may change it. */
export interface TunnelRecord {
  id: string
  name: string
  ownerId: string | null
}

/** A gateway as Hearth keeps it: its tunnel, where it runs, and its owner. */
export interface GatewayRecord {
  id: string
  /**
   * Its tunnel's owner, while they may reach it there: null once they were
   * removed from its Relay's workspace, and while that workspace is locked.
   */
  ownerId: string | null
  relayId: string
  tunnelId: string
  /** The state of its Relay's workspace. */
  workspaceStatus: WorkspaceStatus
}

interface GatewayRow extends RowDataPacket {
  id: string
  owner_id: string | null
  relay_id: string
  tunnel_id: string
  workspace_status: WorkspaceStatus
}

// A gateway keeps its tunnel's owner as its own, since a tunnel can reach
// Relays of several workspaces: someone removed from one keeps the tunnel,
// and its gateways elsewhere.
const gatewaySelect = `SELECT gateway.id, gateway.relay_id, gateway.tunnel_id,
       gateway.owner_id, workspace.status AS workspace_status
  FROM ${databaseTable("tunnel_gateway")} gateway
  JOIN ${databaseTable("relay")} relay ON relay.id = gateway.relay_id
  JOIN ${databaseTable("workspace")} workspace
    ON workspace.id = relay.workspace_id`

const gatewayRecord = (row: GatewayRow): GatewayRecord => ({
  id: row.id,
  ownerId: row.workspace_status === "locked" ? null : row.owner_id,
  relayId: row.relay_id,
  tunnelId: row.tunnel_id,
  workspaceStatus: row.workspace_status,
})

// What owning its tunnel allows on a gateway: everything, less what a
// read-only workspace takes from everyone.
const ownerMay = (
  user: AuthenticatedUser,
  gateway: GatewayRecord,
  permission: AccessPermission
) =>
  gateway.ownerId === user.id &&
  permissionsUnderStatus([permission], gateway.workspaceStatus).length > 0

export const loadGatewayEffect = Effect.fn("gateways.load")(function* (
  id: string
) {
  const database = yield* Database
  const [row] = yield* database.queryRows<GatewayRow>(
    "gateways.load",
    `${gatewaySelect} WHERE gateway.id = ?`,
    [id]
  )
  return row ? gatewayRecord(row) : null
})

/** A tunnel's gateways, or every gateway Hearth keeps. */
export const listGatewayRecordsEffect = Effect.fn("gateways.list")(function* (
  tunnelId?: string
) {
  const database = yield* Database
  const rows = yield* database.queryRows<GatewayRow>(
    "gateways.list",
    tunnelId === undefined
      ? gatewaySelect
      : `${gatewaySelect} WHERE gateway.tunnel_id = ?`,
    tunnelId === undefined ? [] : [tunnelId]
  )
  return rows.map(gatewayRecord)
})

export const loadTunnelRecordEffect = Effect.fn("tunnels.loadRecord")(
  function* (id: string) {
    const database = yield* Database
    const [row] = yield* database.queryRows<
      RowDataPacket & { id: string; name: string; owner_id: string | null }
    >(
      "tunnels.loadRecord",
      `SELECT id, name, owner_id FROM ${databaseTable("tunnel")} WHERE id = ?`,
      [id]
    )
    return row
      ? ({
          id: row.id,
          name: row.name,
          ownerId: row.owner_id,
        } satisfies TunnelRecord)
      : null
  }
)

const notFound = (resource: "gateway" | "tunnel") =>
  new ResourceNotFoundError({
    message: resource === "tunnel" ? "Tunnel not found" : "Gateway not found",
    resource,
  })

/**
 * Whoever may change a tunnel and connect things to it: a platform
 * administrator or its owner. Returns the tunnel.
 */
export async function requireTunnelManager(
  user: AuthenticatedUser,
  tunnelId: string
): Promise<TunnelRecord> {
  const tunnel = await runAppEffect(
    "tunnels.loadRecord",
    loadTunnelRecordEffect(tunnelId)
  )
  if (!tunnel) throw notFound("tunnel")
  if (isPlatformAdmin(user) || tunnel.ownerId === user.id) return tunnel
  throw new Error("Only the tunnel's owner can change it")
}

/**
 * Whoever may do `permission` to a gateway: a platform administrator, its
 * tunnel's owner (`ownerMay`), or whoever holds it on the gateway's Relay.
 * Returns the gateway.
 */
export async function requireGatewayPermission(
  user: AuthenticatedUser,
  gatewayId: string,
  permission: AccessPermission
): Promise<GatewayRecord> {
  const gateway = await runAppEffect(
    "gateways.load",
    loadGatewayEffect(gatewayId)
  )
  if (!gateway) throw notFound("gateway")
  if (isPlatformAdmin(user) || ownerMay(user, gateway, permission)) {
    return gateway
  }
  await requireRelayPermission({ permission, relayId: gateway.relayId, user })
  return gateway
}

/**
 * The tunnel's gateways `permission` may be done to, each as
 * `requireGatewayPermission` decides. A tunnel the viewer reaches no
 * gateway of is refused, as one it can't see.
 */
export async function requireTunnelGateways(
  user: AuthenticatedUser,
  tunnelId: string,
  permission: AccessPermission
): Promise<Array<GatewayRecord>> {
  const gateways = await runAppEffect(
    "gateways.list",
    listGatewayRecordsEffect(tunnelId)
  )
  const allowed: Array<GatewayRecord> = []
  for (const gateway of gateways) {
    if (isPlatformAdmin(user) || ownerMay(user, gateway, permission)) {
      allowed.push(gateway)
      continue
    }
    const held = await recoverPromise(
      async () => {
        await requireRelayPermission({
          permission,
          relayId: gateway.relayId,
          user,
        })
        return true
      },
      () => false
    )
    if (held) allowed.push(gateway)
  }
  if (allowed.length === 0) {
    // One with no gateway they reach, or none yet, is still its owner's, and
    // no one else's to see.
    const tunnel = await runAppEffect(
      "tunnels.loadRecord",
      loadTunnelRecordEffect(tunnelId)
    )
    if (!tunnel || !(isPlatformAdmin(user) || tunnel.ownerId === user.id)) {
      throw notFound("tunnel")
    }
    // Changing none of them would otherwise pass for having changed them.
    if (gateways.length > 0 && !permission.endsWith(".read")) {
      throw new PermissionDeniedError({
        message: "You do not have permission to perform this action",
      })
    }
  }
  return allowed
}

/**
 * Who may see a tunnel or a gateway, as the Tunnels page shows them: a
 * platform administrator, the tunnel's owner, or someone a grant on a
 * gateway's Relay lets read what runs there. One they may not see is
 * refused as not found, just as one that doesn't exist.
 */
export async function requireTunnelVisible(
  user: AuthenticatedUser,
  target: { readonly kind: "gateway" | "tunnel"; readonly id: string }
): Promise<void> {
  if (target.kind === "tunnel") {
    await requireTunnelGateways(user, target.id, "instance.read")
    return
  }
  await Effect.runPromise(
    promiseEffect(() =>
      requireGatewayPermission(user, target.id, "instance.read")
    ).pipe(
      Effect.mapError((cause) =>
        cause instanceof PermissionDeniedError ? notFound("gateway") : cause
      )
    )
  )
}
