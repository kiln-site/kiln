import { randomBytes } from "node:crypto"
import { Effect } from "effect"
import type { RowDataPacket } from "mysql2/promise"
import {
  storagePathSchema,
  relayStorageReplySchema,
  type RelayStorageSync,
} from "@workspace/contracts"
import { encryptWithKeyring, decryptWithKeyring } from "../../keyring.mjs"
import { Database } from "@/effect/database"
import {
  CredentialError,
  InvalidRequestError,
  StateConflictError,
} from "@/effect/errors"
import { promiseEffect } from "@/effect/promise"
import {
  advanceStorage,
  platformScope,
  readRelayScope,
  checkStoragePath,
  storagePath,
  storageUnavailable,
  type GatewayGrant,
} from "./storage-paths"
import { databaseTable } from "@/lib/database-config"
import { betterAuthSecrets } from "@/lib/environment"
import {
  normalizeS3Endpoint,
  verifyS3BackupCredential,
} from "@/backups/destinations/s3"
import {
  appDestinationSchema,
  includesRelay,
  type Destination,
  type RelayScope,
} from "@/lib/app-destination"

interface Row extends RowDataPacket {
  id: string
  owner_id: string
  name: string
  kind: Destination["kind"]
  configuration: string
  relay_scope: string | null
  resource_root: string
  enabled: number
}
const table = () => databaseTable("app_destination")
const revisions = () => databaseTable("storage_revision")
const purpose = (owner: string, id: string) =>
  `kiln-app-destination:${owner}:${id}`
const grantPurpose = (appId: string) => `kiln-storage-grant:${appId}`
function seal(value: string, context: string) {
  return Effect.try({
    try: () => encryptWithKeyring(value, betterAuthSecrets(), context),
    catch: () =>
      CredentialError.make({
        cause: new Error("Storage credentials unavailable"),
        operation: "encrypt_storage",
      }),
  })
}
// The first gateway build sealed a single ID. It can only upgrade to
// an explicit one-Relay selection, never to an expanding scope.
function open(row: Row) {
  return Effect.try({
    try: () => {
      const config = JSON.parse(
        decryptWithKeyring(
          row.configuration,
          betterAuthSecrets(),
          purpose(row.owner_id, row.id)
        ).plaintext
      )
      if ("relayId" in config && !("relayScope" in config)) {
        config.relayScope = [config.relayId]
        delete config.relayId
      }
      const destination = appDestinationSchema.parse(config)
      if (JSON.stringify(destination.relayScope) !== row.relay_scope)
        throw new Error("Storage scope changed")
      return destination
    },
    catch: () =>
      CredentialError.make({
        cause: new Error("Storage credentials unavailable"),
        operation: "decrypt_storage",
      }),
  })
}

// Keep the sealed selection intact. A Relay paired again with its original
// identity returns to the scope and needs a new permission check. Paused
// and offline Relays still count.
const existingRelayScopes = Effect.fnUntraced(function* (scopes: RelayScope[]) {
  const ids = [
    ...new Set(scopes.flatMap((scope) => (Array.isArray(scope) ? scope : []))),
  ]
  if (!ids.length) return scopes
  const db = yield* Database
  const relays = yield* db.queryRows<RowDataPacket & { id: string }>(
    "app_destination_relays",
    `SELECT id FROM ${databaseTable("relay")} WHERE id IN (${ids.map(() => "?").join(", ")})`,
    ids
  )
  const existing = new Set(relays.map((relay) => relay.id))
  return scopes.map((scope) =>
    Array.isArray(scope) ? scope.filter((id) => existing.has(id)) : scope
  )
})

export const listAppDestinations = Effect.fn("AppDestinations.list")(function* (
  owner: string,
  admin = false
) {
  const db = yield* Database
  const rows = yield* db.queryRows<Row & { pending: number }>(
    "app_destinations",
    `SELECT d.id,d.name,d.kind,d.relay_scope,d.resource_root,d.enabled,
      EXISTS(SELECT 1 FROM ${databaseTable("app")} a JOIN ${revisions()} r ON r.relay_id=a.relay_id
      JOIN ${databaseTable("app_storage")} s ON s.id=a.gateway_allocation_id
      WHERE a.gateway_storage_id=d.id AND r.revision>r.acknowledged AND (? OR s.owner_id=?)) AS pending
      FROM ${table()} d WHERE d.owner_id=? OR d.relay_scope=? ORDER BY d.name,d.id`,
    [admin, owner, owner, platformScope]
  )
  const allocations = yield* db.queryRows<
    RowDataPacket & {
      id: string
      resource_root: string
      name: string
      writer_id: string | null
      writer_name: string | null
      pending: number
      readers: number
    }
  >(
    "app_storage_list",
    `SELECT s.id,s.resource_root,s.name,s.writer_id,w.name AS writer_name,
    (t.resource IS NOT NULL) AS pending,
    (SELECT COUNT(*) FROM ${databaseTable("app")} a WHERE a.gateway_allocation_id=s.id AND a.gateway_read_only=1 AND a.gateway_active=1) AS readers
    FROM ${databaseTable("app_storage")} s LEFT JOIN ${databaseTable("storage_retired")} t ON t.resource=s.resource
    LEFT JOIN ${databaseTable("app")} w ON w.app_id=s.writer_id
    WHERE s.owner_id=? ORDER BY s.name,s.id`,
    [owner]
  )
  const scopes = yield* existingRelayScopes(
    rows.map((row) => readRelayScope(row.relay_scope))
  )
  return rows.map((row, index) => ({
    allocations: allocations
      .filter((s) => s.resource_root === row.resource_root)
      .map((s) => ({
        id: s.id,
        name: s.name,
        writer: s.writer_id,
        writerName: s.writer_name,
        pending: !!s.pending,
        readers: Number(s.readers),
      })),
    id: row.id,
    name: row.name,
    kind: row.kind,
    relayScope: scopes[index]!,
    objectPrefix: row.resource_root?.slice(65) ?? "",
    legacy: !row.resource_root,
    enabled: !!row.resource_root && !!row.enabled,
    pending: !!row.pending,
  }))
})

export const addAppDestination = Effect.fn("AppDestinations.create")(function* (
  owner: string,
  id: string,
  input: Destination
) {
  const db = yield* Database
  const [existing] = yield* db.queryRows<Row>(
    "app_destination_name",
    `SELECT id FROM ${table()} WHERE owner_id=? AND name=?`,
    [owner, input.name]
  )
  if (existing)
    return yield* new StateConflictError({
      message: "You already have an App destination with this name.",
    })
  const endpoint = yield* Effect.try({
    try: () => normalizeS3Endpoint(input.endpoint),
    catch: () =>
      new InvalidRequestError({
        message: "Use the HTTPS endpoint without a path.",
      }),
  })
  const config = { ...input, endpoint }
  const root = storagePath(endpoint, config.bucket, config.objectPrefix)
  yield* verifyS3BackupCredential(config)
  const ciphertext = yield* seal(JSON.stringify(config), purpose(owner, id))
  yield* db.transaction("app_destination_add", (tx) =>
    checkStoragePath(tx, root, "destination").pipe(
      Effect.andThen(
        tx.execute(
          `INSERT INTO ${table()} (id,owner_id,name,kind,configuration,relay_scope,resource_root) VALUES (?,?,?,?,?,?,?)`,
          [
            id,
            owner,
            input.name,
            input.kind,
            ciphertext,
            JSON.stringify(input.relayScope),
            root,
          ]
        )
      )
    )
  )
  return { id }
})

export const forgetAppDestination = Effect.fn("AppDestinations.forget")(
  function* (owner: string, id: string, admin = false) {
    const db = yield* Database
    yield* db.transaction("app_destination_forget", (tx) =>
      Effect.gen(function* () {
        const [mine] = yield* tx.queryRows<Row>(
          `SELECT id,owner_id,relay_scope FROM ${table()} WHERE (owner_id=? OR relay_scope=?) AND id=? FOR UPDATE`,
          [owner, platformScope, id]
        )
        if (!mine) return
        if (mine.relay_scope === platformScope && !admin)
          return yield* new InvalidRequestError({
            message: "Only administrators can manage platform destinations.",
          })
        const [used] = yield* tx.queryRows<RowDataPacket>(
          `SELECT 1 FROM ${databaseTable("app")} WHERE gateway_storage_id=? LIMIT 1 FOR UPDATE`,
          [id]
        )
        if (used)
          return yield* new StateConflictError({
            message:
              "Remove the connected Apps first, or pause this destination to revoke access.",
          })
        yield* tx.execute(`DELETE FROM ${table()} WHERE owner_id=? AND id=?`, [
          mine.owner_id,
          id,
        ])
      })
    )
  }
)

// Serialize with claimAppStorage. Forgetting releases only the record and
// path reservation. It never contacts the object store.
export const forgetAppStorage = Effect.fn("AppDestinations.forgetStorage")(
  function* (owner: string, id: string) {
    const db = yield* Database
    const storage = databaseTable("app_storage")
    yield* db.transaction("app_storage_forget", (tx) =>
      Effect.gen(function* () {
        const [row] = yield* tx.queryRows<
          RowDataPacket & { resource: string; writer_id: string | null }
        >(
          `SELECT resource,writer_id FROM ${storage} WHERE owner_id=? AND id=? FOR UPDATE`,
          [owner, id]
        )
        if (!row) return
        const [inUse] = yield* tx.queryRows<RowDataPacket>(
          `SELECT 1 FROM ${databaseTable("app")} WHERE gateway_allocation_id=? AND gateway_active=1 LIMIT 1 FOR UPDATE`,
          [id]
        )
        const [pending] = yield* tx.queryRows<RowDataPacket>(
          `SELECT 1 FROM ${databaseTable("storage_retired")} WHERE resource=? FOR UPDATE`,
          [row.resource]
        )
        if (row.writer_id || inUse || pending)
          return yield* new StateConflictError({
            message:
              "Remove connected Apps and wait for the Relay to release this storage first.",
          })
        yield* tx.execute(`DELETE FROM ${storage} WHERE owner_id=? AND id=?`, [
          owner,
          id,
        ])
      })
    )
  }
)

type DestinationChange =
  | { enabled: boolean }
  | { accessKeyId: string; secretAccessKey: string }

// A private owner can always withdraw a key, even after losing Relay or
// private network permissions. Resume and rotation can distribute a key.
export const destinationAccess = Effect.fn("AppDestinations.access")(function* (
  owner: string,
  id: string,
  change: DestinationChange
) {
  const row = yield* accessible(owner, id)
  if (
    "enabled" in change &&
    !change.enabled &&
    row.relay_scope !== platformScope
  )
    return null
  const { relayScope, allowPrivateNetwork } = yield* open(row)
  const [current] = yield* existingRelayScopes([relayScope])
  if (!current?.length)
    return yield* new InvalidRequestError({
      message:
        "All selected Relays have been removed. Create a new destination.",
    })
  return { relayScope: current, allowPrivateNetwork }
})

const accessible = Effect.fn("AppDestinations.load")(function* (
  owner: string,
  id: string
) {
  const db = yield* Database
  const [row] = yield* db.queryRows<Row>(
    "app_destination_load",
    `SELECT * FROM ${table()} WHERE (owner_id=? OR relay_scope=?) AND id=? AND resource_root IS NOT NULL`,
    [owner, platformScope, id]
  )
  if (!row)
    return yield* new InvalidRequestError({
      message: "Choose one of your App destinations.",
    })
  return row
})

// The App gets a local identity. Keep the verifier independent of edits to
// its environment so an App cannot rebind or replace a grant.
export const appDestinationConnection = Effect.fn("AppDestinations.connect")(
  function* (
    owner: string,
    id: string,
    kind: string,
    relayId: string,
    appId: string,
    selection: { allocationId: string | null; readOnly: boolean },
    replaces?: string
  ) {
    const db = yield* Database
    const row = yield* accessible(owner, id)
    if (
      !row.enabled ||
      row.kind !== kind ||
      !includesRelay(readRelayScope(row.relay_scope), relayId)
    )
      return yield* new InvalidRequestError({
        message: "Choose an active destination on this Relay.",
      })
    const root = row.resource_root
    const allocationId =
      selection.allocationId ?? randomBytes(16).toString("hex")
    let resource = root + "/" + allocationId
    if (selection.allocationId !== null) {
      const [existing] = yield* db.queryRows<
        RowDataPacket & {
          resource: string
          writer_id: string | null
          busy: number
        }
      >(
        "app_storage_attach",
        `SELECT s.resource,s.writer_id,(t.resource IS NOT NULL) AS busy
        FROM ${databaseTable("app_storage")} s LEFT JOIN ${databaseTable("storage_retired")} t ON t.resource=s.resource
        WHERE s.id=? AND s.owner_id=? AND s.resource_root=?`,
        [allocationId, owner, root]
      )
      if (
        !existing ||
        (!selection.readOnly &&
          (existing.busy || existing.writer_id !== (replaces ?? null)))
      )
        return yield* storageUnavailable()
      resource = existing.resource
    } else {
      if (selection.readOnly || replaces) return yield* storageUnavailable()
      yield* db.transaction("app_destination_preflight", (tx) =>
        checkStoragePath(tx, resource, "preflight")
      )
    }
    if (
      !resource.startsWith(root + "/") ||
      !storagePathSchema.safeParse(resource.slice(65)).success
    )
      return yield* storageUnavailable()
    const secret = randomBytes(32).toString("hex")
    return {
      resource,
      grant: {
        storageId: id,
        root,
        resource,
        allocationId,
        existing: selection.allocationId !== null,
        readOnly: selection.readOnly,
        ...(replaces ? { replaces } : {}),
        secret: yield* seal(secret, grantPurpose(appId)),
      } satisfies GatewayGrant,
      environment: {
        AWS_ACCESS_KEY_ID: appId,
        AWS_SECRET_ACCESS_KEY: secret,
        AWS_REGION: "us-east-1",
        AWS_ENDPOINT_URL: "http://kilnstorage:9000",
        S3_ENDPOINT: "kilnstorage:9000",
        S3_BUCKET: "kiln-data",
        S3_FORCE_PATH_STYLE: "true",
      },
    }
  }
)

export const changeAppDestination = Effect.fn("AppDestinations.change")(
  function* (
    owner: string,
    id: string,
    change: DestinationChange,
    admin = false
  ) {
    const db = yield* Database
    const row = yield* accessible(owner, id)
    if (row.relay_scope === platformScope && !admin)
      return yield* new InvalidRequestError({
        message: "Only administrators can manage platform destinations.",
      })
    let ciphertext = row.configuration
    if (!("enabled" in change)) {
      const config = {
        ...(yield* open(row)),
        accessKeyId: change.accessKeyId,
        secretAccessKey: change.secretAccessKey,
      }
      yield* verifyS3BackupCredential(config)
      ciphertext = yield* seal(
        JSON.stringify(config),
        purpose(row.owner_id, id)
      )
    }
    const targets = yield* db.transaction("app_destination_change", (tx) =>
      Effect.gen(function* () {
        yield* tx.execute(
          `UPDATE ${table()} SET configuration=?,enabled=? WHERE owner_id=? AND id=?`,
          [
            ciphertext,
            "enabled" in change ? Number(change.enabled) : row.enabled,
            row.owner_id,
            id,
          ]
        )
        // Synchronize only consumers. New installations lock this same
        // destination and advance their own revision after claiming storage.
        const apps = yield* tx.queryRows<RowDataPacket & { relay_id: string }>(
          `SELECT relay_id FROM ${databaseTable("app")} WHERE gateway_storage_id=? ORDER BY relay_id FOR UPDATE`,
          [id]
        )
        const ids = [...new Set(apps.map((a) => a.relay_id))]
        for (const relay of ids) yield* advanceStorage(tx, relay)
        return ids
      })
    )
    const results = yield* Effect.forEach(
      targets,
      (relay) =>
        syncRelayStorage(relay).pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false)
        ),
      { concurrency: 4 }
    )
    const synced = results.every(Boolean)
    return { synced }
  }
)

// A single statement reads the revision and its complete grant set in the
// same snapshot. No earlier response can acknowledge a newer revision.
export const storageSnapshot = Effect.fn("AppDestinations.snapshot")(function* (
  relayId: string
) {
  const db = yield* Database
  const rows = yield* db.queryRows<
    Row & {
      revision: string
      app_id: string
      gateway_secret: string
      destination_resource: string
      gateway_read_only: number
    }
  >(
    "app_storage_snapshot",
    `SELECT CAST(r.revision AS CHAR) AS revision,a.app_id,a.gateway_secret,s.resource AS destination_resource,a.gateway_read_only,d.id,d.configuration,d.owner_id,d.enabled,d.relay_scope,d.resource_root
 FROM ${revisions()} r LEFT JOIN ${databaseTable("app")} a ON a.relay_id=r.relay_id AND a.gateway_storage_id IS NOT NULL
 LEFT JOIN ${databaseTable("app_storage")} s ON s.id=a.gateway_allocation_id
 LEFT JOIN ${databaseTable("storage_retired")} t ON t.resource=s.resource
 LEFT JOIN ${table()} d ON d.id=a.gateway_storage_id AND a.gateway_active=1 AND (d.owner_id=s.owner_id OR d.relay_scope=?) AND d.resource_root=s.resource_root
 AND (a.gateway_read_only=1 OR (s.writer_id=a.app_id AND t.resource IS NULL))
 WHERE r.relay_id=? ORDER BY a.app_id`,
    [platformScope, relayId]
  )
  if (!rows[0]) return null
  const snapshot: RelayStorageSync = {
    revision: rows[0].revision,
    grants: [],
    destinations: [],
  }
  const seen = new Set<string>()
  for (const row of rows) {
    if (!row.app_id || !row.enabled) continue
    if (!seen.has(row.id)) {
      const {
        relayScope: bound,
        objectPrefix,
        bucket,
        endpoint,
        ...config
      } = yield* open(row)
      if (
        !includesRelay(bound, relayId) ||
        storagePath(endpoint, bucket, objectPrefix) !== row.resource_root
      )
        return yield* new StateConflictError({
          message: "Storage destination changed.",
        })
      const {
        kind,
        accessKeyId,
        secretAccessKey,
        region,
        forcePathStyle,
        allowPrivateNetwork,
      } = config
      snapshot.destinations.push({
        id: row.id,
        kind,
        bucket,
        endpoint,
        region,
        accessKeyId,
        secretAccessKey,
        forcePathStyle,
        allowPrivateNetwork,
      })
      seen.add(row.id)
    }
    if (!row.destination_resource.startsWith(row.resource_root + "/"))
      return yield* new StateConflictError({ message: "Storage path changed." })
    const secret = yield* Effect.try({
      try: () =>
        decryptWithKeyring(
          row.gateway_secret,
          betterAuthSecrets(),
          grantPurpose(row.app_id)
        ).plaintext,
      catch: () =>
        CredentialError.make({
          cause: new Error("Storage credentials unavailable"),
          operation: "decrypt_grant",
        }),
    })
    snapshot.grants.push({
      appId: row.app_id,
      destinationId: row.id,
      secret,
      path: row.destination_resource.slice(65),
      readOnly: !!row.gateway_read_only,
    })
  }
  return snapshot
})

// A new link has no grants, even if the old one acknowledged everything.
// Give the replacement a fresh revision so a late reply for the old link
// cannot hide a pending retry. Relays without storage need no extra RPC.
export const rebindRelayStorage = Effect.fn("AppDestinations.rebind")(
  function* (relayId: string) {
    const db = yield* Database
    const changed = yield* db.execute(
      "app_storage_rebind",
      `UPDATE ${revisions()} SET revision=revision+1 WHERE relay_id=?`,
      [relayId]
    )
    if (!changed.affectedRows) return
    yield* syncRelayStorage(relayId).pipe(
      Effect.catch(() =>
        Effect.logWarning(
          "App storage is pending on the replacement Hearth link. Retrying.",
          { relayId }
        )
      )
    )
  }
)

// Don't create a sync span or decrypt credentials on idle timer ticks.
export const reconcileRelayStorage = Effect.fnUntraced(function* (
  relayId: string,
  dirtyOnly: boolean
) {
  if (dirtyOnly) {
    const db = yield* Database
    const [pending] = yield* db.queryRows<RowDataPacket>(
      "app_storage_pending",
      `SELECT 1 FROM ${revisions()} WHERE relay_id=? AND revision>acknowledged`,
      [relayId]
    )
    if (!pending) return
  }
  yield* syncRelayStorage(relayId)
})

export const syncRelayStorage = Effect.fn("AppDestinations.sync")(function* (
  relayId: string
) {
  const db = yield* Database
  // A concurrent sync can overtake a deployment. After a database restore
  // even the latest counter can be behind, or absent. Only send a freshly
  // read snapshot after observing a higher revision, never relabel stale data.
  for (let attempt = 0; attempt < 4; attempt++) {
    const snapshot: RelayStorageSync = (yield* storageSnapshot(relayId)) ?? {
      revision: "0",
      grants: [],
      destinations: [],
    }
    const reply = yield* promiseEffect(async () => {
      const [{ activeRelay }, { relayRpc }] = await Promise.all([
        import("@/lib/relay-registry"),
        import("@/lib/relay-connection"),
      ])
      const relay = await activeRelay(relayId)
      if (
        snapshot.revision === "0" &&
        relay.role !== "full_access" &&
        !relay.actions.includes("relay.configure")
      )
        return null
      return relayStorageReplySchema.parse(
        await relayRpc(relay, "relay.storage.sync", snapshot, 30000)
      )
    })
    if (!reply) return
    if (reply.status === "superseded") {
      const observed = BigInt(reply.revision)
      if (
        observed < BigInt(snapshot.revision) ||
        observed === 18446744073709551615n
      )
        break
      // Don't bump the counter for a normal race. When the two sides disagree
      // at the same revision, the database is authoritative.
      yield* db.execute(
        "app_storage_recover",
        `INSERT INTO ${revisions()} (relay_id,revision) VALUES (?,?)
      ON DUPLICATE KEY UPDATE revision=IF(revision<? OR revision=?, ?,revision)`,
        [
          relayId,
          String(observed + 1n),
          reply.revision,
          snapshot.revision,
          String(observed + 1n),
        ]
      )
      continue
    }
    if (reply.revision !== snapshot.revision) break
    if (reply.revision === "0") return
    yield* db.transaction("app_storage_ack", (tx) =>
      Effect.gen(function* () {
        yield* tx.execute(
          `UPDATE ${revisions()} SET acknowledged=GREATEST(acknowledged,?) WHERE relay_id=?`,
          [snapshot.revision, relayId]
        )
        // A transfer publishes the replacement writer only after this
        // exact revocation was applied. Wake its Relay even after a crash.
        const released = yield* tx.queryRows<
          RowDataPacket & { relay_id: string }
        >(
          `
          SELECT DISTINCT a.relay_id FROM ${databaseTable("storage_retired")} t
          JOIN ${databaseTable("app_storage")} s ON s.resource=t.resource
          JOIN ${databaseTable("app")} a ON a.app_id=s.writer_id
          WHERE t.relay_id=? AND t.revision<=? FOR UPDATE`,
          [relayId, snapshot.revision]
        )
        for (const writer of released)
          yield* advanceStorage(tx, writer.relay_id)
        yield* tx.execute(
          `DELETE FROM ${databaseTable("storage_retired")} WHERE relay_id=? AND revision<=?`,
          [relayId, snapshot.revision]
        )
      })
    )
    return
  }
  return yield* new StateConflictError({
    message:
      "Could not synchronize storage grants. Retry after the Relay reconnects.",
  })
})

// A move needs a credential the owner has explicitly trusted on the new
// Relay. Never copy a provider key to another host on the owner's behalf.
type AppSide = { id: string; relayId: string }
export const storageCopyTargets = Effect.fn("AppDestinations.copyTargets")(
  function* (owner: string, source: AppSide) {
    const db = yield* Database
    const rows = yield* db.queryRows<
      RowDataPacket & {
        id: string
        relay_id: string
        original: number
        allocation: string
        reader: number
      }
    >(
      "app_storage_copy",
      `SELECT d.id,r.id AS relay_id,(d.id=a.gateway_storage_id) AS original,s.id AS allocation,a.gateway_read_only AS reader
    FROM ${databaseTable("app")} a JOIN ${databaseTable("app_storage")} s ON s.id=a.gateway_allocation_id
    JOIN ${table()} d ON d.resource_root=s.resource_root AND (d.owner_id=s.owner_id OR d.relay_scope=?)
    JOIN ${databaseTable("relay")} r ON (JSON_TYPE(d.relay_scope)='STRING' OR JSON_CONTAINS(d.relay_scope,JSON_QUOTE(r.id)))
    WHERE a.app_id=? AND a.relay_id=? AND a.gateway_active=1 AND s.owner_id=? AND d.enabled=1
    ORDER BY (d.id=a.gateway_storage_id) DESC,d.id`,
      [platformScope, source.id, source.relayId, owner]
    )
    // Keep the original connection wherever its scope allows it. Only
    // switch credentials when exactly one alternative matches.
    const targets = new Map<string, (typeof rows)[number] | null>()
    for (const row of rows) {
      if (!targets.has(row.relay_id)) targets.set(row.relay_id, row)
      else if (!targets.get(row.relay_id)?.original)
        targets.set(row.relay_id, null)
    }
    return targets
  }
)

export const storageTargetProblem = {
  message: "Storage needs one matching App destination on this Relay",
  remedy:
    "Enable exactly one destination with the same endpoint, bucket and root folder",
}

export const storageForCopy = Effect.fn("AppDestinations.copy")(function* (
  owner: string,
  source: AppSide,
  target: AppSide,
  move: boolean
) {
  const row = (yield* storageCopyTargets(owner, source)).get(target.relayId)
  if (!row)
    return yield* new InvalidRequestError({
      message:
        storageTargetProblem.message + ". " + storageTargetProblem.remedy + ".",
    })
  return yield* appDestinationConnection(
    owner,
    row.id,
    "s3",
    target.relayId,
    target.id,
    {
      allocationId: move || row.reader ? row.allocation : null,
      readOnly: !!row.reader,
    },
    move ? source.id : undefined
  )
})

// A stopped copy starts with a fresh local secret and no grant. On a move
// the old writer's revocation is a durable barrier, including during undo.
// No provider objects are copied. Replaying this step is safe.
export const transferAppStorage = Effect.fn("AppDestinations.transfer")(
  function* (from: AppSide, to: AppSide) {
    const db = yield* Database
    const storage = databaseTable("app_storage"),
      apps = databaseTable("app"),
      retired = databaseTable("storage_retired")
    const result = yield* db.transaction("app_storage_transfer", (tx) =>
      Effect.gen(function* () {
        const [pair] = yield* tx.queryRows<
          RowDataPacket & {
            resource: string
            writer_id: string | null
            reader: number
            active: number
            pending: string | null
          }
        >(
          `SELECT s.resource,s.writer_id,a.gateway_read_only AS reader,a.gateway_active AS active,t.relay_id AS pending
      FROM ${apps} a JOIN ${apps} b ON b.gateway_allocation_id=a.gateway_allocation_id AND b.gateway_read_only=a.gateway_read_only
      JOIN ${storage} s ON s.id=a.gateway_allocation_id
      LEFT JOIN ${retired} t ON t.resource=s.resource
      WHERE a.app_id=? AND a.relay_id=? AND b.app_id=? AND b.relay_id=? FOR UPDATE`,
          [from.id, from.relayId, to.id, to.relayId]
        )
        if (!pair) return false
        // Undo before handoff must not depend on an unreachable target.
        // A replay after commit still has to finish a pending revocation.
        if (!pair.active) return !pair.reader && pair.pending === from.relayId
        if (!pair.reader && pair.writer_id !== from.id)
          return yield* storageUnavailable()
        yield* advanceStorage(tx, from.relayId)
        if (!pair.reader) {
          if (pair.pending) {
            // Undo before the original revocation was acknowledged. The
            // staged writer has never received a grant, so nothing to revoke.
            if (pair.pending !== to.relayId) return yield* storageUnavailable()
            yield* tx.execute(`DELETE FROM ${retired} WHERE resource=?`, [
              pair.resource,
            ])
          } else {
            yield* tx.execute(
              `INSERT INTO ${retired} (resource,relay_id,revision)
          SELECT ?,relay_id,revision FROM ${revisions()} WHERE relay_id=?`,
              [pair.resource, from.relayId]
            )
          }
          yield* tx.execute(
            `UPDATE ${storage} SET writer_id=? WHERE resource=?`,
            [to.id, pair.resource]
          )
        }
        yield* tx.execute(
          `UPDATE ${apps} SET gateway_active=(app_id=?) WHERE app_id IN (?,?)`,
          [to.id, from.id, to.id]
        )
        yield* advanceStorage(tx, to.relayId)
        return true
      })
    )
    if (!result) return false
    yield* syncRelayStorage(from.relayId)
    yield* syncRelayStorage(to.relayId)
    return true
  }
)
