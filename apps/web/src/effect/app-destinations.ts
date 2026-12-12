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
import { advanceStorage, checkStoragePath, storagePath } from "./storage-paths"
import { databaseTable } from "@/lib/database-config"
import { betterAuthSecrets } from "@/lib/environment"
import {
  normalizeS3Endpoint,
  verifyS3BackupCredential,
} from "@/backups/destinations/s3"
import { appDestinationSchema, type Destination } from "@/lib/app-destination"

interface Row extends RowDataPacket {
  id: string
  owner_id: string
  name: string
  kind: string
  configuration: string
  relay_id: string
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
function open(row: Row) {
  return Effect.try({
    try: () =>
      appDestinationSchema.parse(
        JSON.parse(
          decryptWithKeyring(
            row.configuration,
            betterAuthSecrets(),
            purpose(row.owner_id, row.id)
          ).plaintext
        )
      ),
    catch: () =>
      CredentialError.make({
        cause: new Error("Storage credentials unavailable"),
        operation: "decrypt_storage",
      }),
  })
}
export const listAppDestinations = Effect.fn("AppDestinations.list")(function* (
  owner: string
) {
  const db = yield* Database
  const rows = yield* db.queryRows<Row & { pending: number }>(
    "app_destinations",
    `SELECT d.id,d.name,d.kind,d.relay_id,d.resource_root,d.enabled,r.revision>r.acknowledged AS pending FROM ${table()} d LEFT JOIN ${revisions()} r ON d.relay_id=r.relay_id WHERE owner_id=? ORDER BY name,id`,
    [owner]
  )
  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    kind: row.kind,
    relayId: row.relay_id,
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
          `INSERT INTO ${table()} (id,owner_id,name,kind,configuration,relay_id,resource_root) VALUES (?,?,?,?,?,?,?)`,
          [id, owner, input.name, input.kind, ciphertext, input.relayId, root]
        )
      )
    )
  )
  return { id }
})

export const forgetAppDestination = Effect.fn("AppDestinations.forget")(
  function* (owner: string, id: string) {
    const db = yield* Database
    yield* db.transaction("app_destination_forget", (tx) =>
      Effect.gen(function* () {
        const [mine] = yield* tx.queryRows<Row>(
          `SELECT id FROM ${table()} WHERE owner_id=? AND id=? FOR UPDATE`,
          [owner, id]
        )
        if (!mine) return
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
          owner,
          id,
        ])
      })
    )
  }
)

// Resolve the Relay from the owner's record. A client cannot substitute a
// Relay it can manage in place of the one that holds the credential.
export const destinationAccess = Effect.fn("AppDestinations.access")(function* (
  owner: string,
  id: string
) {
  const row = yield* owned(owner, id)
  return {
    relayId: row.relay_id,
    allowPrivateNetwork: (yield* open(row)).allowPrivateNetwork,
  }
})

const owned = Effect.fn("AppDestinations.load")(function* (
  owner: string,
  id: string
) {
  const db = yield* Database
  const [row] = yield* db.queryRows<Row>(
    "app_destination_load",
    `SELECT * FROM ${table()} WHERE owner_id=? AND id=? AND resource_root IS NOT NULL`,
    [owner, id]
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
    prefix: string
  ) {
    const db = yield* Database
    const row = yield* owned(owner, id)
    const path = row.resource_root.slice(65) + "/" + prefix
    if (
      !row.enabled ||
      row.kind !== kind ||
      row.relay_id !== relayId ||
      !storagePathSchema.safeParse(path).success
    )
      return yield* new InvalidRequestError({
        message:
          "Choose an active destination on this Relay and a valid storage path.",
      })
    const resource = row.resource_root + "/" + prefix
    yield* db.transaction("app_destination_preflight", (tx) =>
      checkStoragePath(tx, resource, "preflight")
    )
    const secret = randomBytes(32).toString("hex")
    return {
      resource,
      grant: {
        storageId: id,
        secret: yield* seal(secret, grantPurpose(appId)),
      },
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
    change:
      | { enabled: boolean }
      | { accessKeyId: string; secretAccessKey: string }
  ) {
    const db = yield* Database
    const row = yield* owned(owner, id)
    let ciphertext = row.configuration
    if (!("enabled" in change)) {
      const config = {
        ...(yield* open(row)),
        accessKeyId: change.accessKeyId,
        secretAccessKey: change.secretAccessKey,
      }
      yield* verifyS3BackupCredential(config)
      ciphertext = yield* seal(JSON.stringify(config), purpose(owner, id))
    }
    yield* db.transaction("app_destination_change", (tx) =>
      Effect.gen(function* () {
        yield* tx.execute(
          `UPDATE ${table()} SET configuration=?,enabled=? WHERE owner_id=? AND id=?`,
          [
            ciphertext,
            "enabled" in change ? Number(change.enabled) : row.enabled,
            owner,
            id,
          ]
        )
        yield* advanceStorage(tx, row.relay_id)
      })
    )
    const synced = yield* syncRelayStorage(row.relay_id).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false)
    )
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
    }
  >(
    "app_storage_snapshot",
    `SELECT CAST(r.revision AS CHAR) AS revision,a.app_id,a.gateway_secret,a.destination_resource,d.id,d.configuration,d.owner_id,d.enabled,d.relay_id,d.resource_root
 FROM ${revisions()} r LEFT JOIN ${databaseTable("app")} a ON a.relay_id=r.relay_id AND a.gateway_storage_id IS NOT NULL
 LEFT JOIN ${table()} d ON d.id=a.gateway_storage_id
 WHERE r.relay_id=? ORDER BY a.app_id`,
    [relayId]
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
        relayId: bound,
        objectPrefix,
        bucket,
        endpoint,
        ...config
      } = yield* open(row)
      if (
        bound !== relayId ||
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
      readOnly: false,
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
