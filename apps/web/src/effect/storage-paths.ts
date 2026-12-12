import { createHash } from "node:crypto"
import { Effect } from "effect"
import type { RowDataPacket } from "mysql2/promise"
import type { DatabaseTransaction } from "@/effect/database"
import { StateConflictError } from "@/effect/errors"
import {
  destinationInUseMessage,
  includesRelay,
  relayScopeSchema,
} from "@/lib/app-destination"
import { databaseTable } from "@/lib/database-config"

// The SQL projection supports listings without opening the provider key.
// The authenticated copy of the scope is checked again before sending a key.
export const platformScope = JSON.stringify("platform")
export function readRelayScope(text: string | null) {
  return text === null ? [] : relayScopeSchema.parse(JSON.parse(text))
}

export function storagePath(endpoint: string, bucket: string, prefix = "") {
  // Preserve the bucket identity used before prefixes were supported.
  const origin = new URL(endpoint)
  origin.hostname = origin.hostname.replace(/\.$/u, "")
  const root = createHash("sha256")
    .update(JSON.stringify(["s3", origin.origin, bucket]))
    .digest("hex")
  return prefix ? root + "/" + prefix : root
}

export function pathsOverlap(a: string, b: string) {
  return a === b || a.startsWith(b + "/") || b.startsWith(a + "/")
}

// Lock one row per bucket before checking its paths. This also serializes
// first use of an empty bucket, where there are no Apps to lock yet.
// Backup destinations can share storage with one another as before.
export const checkStoragePath = Effect.fn("storage.checkPath")(function* (
  transaction: DatabaseTransaction,
  path: string,
  use: "destination" | "backup" | "app" | "preflight" | "attach",
  grant?: { storageId: string; owner: string; relayId: string; root: string }
) {
  const root = path.slice(0, 64)
  if (use !== "preflight") {
    yield* transaction.execute(
      `INSERT INTO ${databaseTable("storage_bucket")} (id) VALUES (?) ON DUPLICATE KEY UPDATE id = id`,
      [root]
    )
  }
  if (grant) {
    const [source] = yield* transaction.queryRows<
      RowDataPacket & { resource_root: string; relay_scope: string }
    >(
      `SELECT resource_root,relay_scope FROM ${databaseTable("app_destination")} WHERE id=? AND (owner_id=? OR relay_scope=?) AND enabled=1 FOR UPDATE`,
      [grant.storageId, grant.owner, platformScope]
    )
    if (
      !source ||
      !includesRelay(readRelayScope(source.relay_scope), grant.relayId) ||
      source.resource_root !== grant.root ||
      !path.startsWith(source.resource_root + "/")
    )
      return yield* new StateConflictError({
        message: "Storage changed while installing this App.",
      })
  }
  if (use === "attach") return
  if (use !== "destination") {
    const apps = yield* transaction.queryRows<
      RowDataPacket & { destination_resource: string }
    >(
      `SELECT destination_resource FROM ${databaseTable("app")} WHERE destination_resource LIKE ?
      UNION ALL SELECT resource FROM ${databaseTable("app_storage")} WHERE resource LIKE ?
      UNION ALL SELECT resource FROM ${databaseTable("storage_retired")} WHERE resource LIKE ?`,
      [root + "%", root + "%", root + "%"]
    )
    if (apps.some((row) => pathsOverlap(path, row.destination_resource)))
      return yield* new StateConflictError({ message: destinationInUseMessage })
    if (use === "backup") {
      const roots = yield* transaction.queryRows<
        RowDataPacket & { resource_root: string }
      >(
        `SELECT resource_root FROM ${databaseTable("app_destination")} WHERE resource_root LIKE ?`,
        [root + "%"]
      )
      if (roots.some((row) => pathsOverlap(path, row.resource_root)))
        return yield* new StateConflictError({
          message: destinationInUseMessage,
        })
      return
    }
  }
  const backups = yield* transaction.queryRows<
    RowDataPacket & { endpoint: string; bucket: string; object_prefix: string }
  >(
    `SELECT endpoint,bucket,object_prefix FROM ${databaseTable("backup_storage")} WHERE kind='s3'`
  )
  if (
    backups.some((row) =>
      pathsOverlap(
        path,
        storagePath(row.endpoint, row.bucket, row.object_prefix)
      )
    )
  )
    return yield* new StateConflictError({ message: destinationInUseMessage })
})

export function advanceStorage(tx: DatabaseTransaction, relayId: string) {
  return tx.execute(
    `INSERT INTO ${databaseTable("storage_revision")} (relay_id,revision) VALUES (?,1) ON DUPLICATE KEY UPDATE revision=revision+1`,
    [relayId]
  )
}

export interface GatewayGrant {
  storageId: string
  allocationId: string
  root: string
  resource: string
  secret: string
  readOnly: boolean
  existing: boolean
  // Only the migration workflow can stage a replacement writer.
  replaces?: string
}

export const storageUnavailable = () =>
  new StateConflictError({
    message:
      "Storage is unavailable or still has a writer. Check the destination and wait for the previous Relay to release it.",
  })

export const claimAppStorage = Effect.fn("storage.claim")(function* (
  tx: DatabaseTransaction,
  grant: GatewayGrant,
  appId: string,
  name: string,
  owner: string,
  relayId: string
) {
  yield* checkStoragePath(
    tx,
    grant.resource,
    grant.existing ? "attach" : "app",
    { storageId: grant.storageId, owner, relayId, root: grant.root }
  )
  const table = databaseTable("app_storage")
  if (!grant.existing) {
    yield* tx.execute(
      `INSERT INTO ${table} (id,owner_id,name,resource_root,resource,writer_id) VALUES (?,?,?,?,?,?)`,
      [grant.allocationId, owner, name, grant.root, grant.resource, appId]
    )
    return
  }
  const [row] = yield* tx.queryRows<
    RowDataPacket & { writer_id: string | null }
  >(
    `SELECT writer_id FROM ${table} WHERE id=? AND owner_id=? AND resource_root=? AND resource=? FOR UPDATE`,
    [grant.allocationId, owner, grant.root, grant.resource]
  )
  if (!row) return yield* storageUnavailable()
  if (grant.readOnly) return
  const [pending] = yield* tx.queryRows<RowDataPacket>(
    `SELECT 1 FROM ${databaseTable("storage_retired")} WHERE resource=? FOR UPDATE`,
    [grant.resource]
  )
  if (pending || row.writer_id !== (grant.replaces ?? null))
    return yield* storageUnavailable()
  if (!grant.replaces)
    yield* tx.execute(`UPDATE ${table} SET writer_id=? WHERE id=?`, [
      appId,
      grant.allocationId,
    ])
})
