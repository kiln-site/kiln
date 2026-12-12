import { createHash } from "node:crypto"
import type { RowDataPacket } from "mysql2/promise"
import { Effect } from "effect"

import { encryptWithKeyring, decryptWithKeyring } from "../../keyring.mjs"
import { Database } from "@/effect/database"
import {
  CredentialError,
  InvalidRequestError,
  StateConflictError,
} from "@/effect/errors"
import { databaseTable } from "@/lib/database-config"
import { betterAuthSecrets } from "@/lib/environment"
import {
  normalizeS3Endpoint,
  verifyS3BackupCredential,
} from "@/backups/destinations/s3"

import {
  appDestinationSchema,
  destinationInUseMessage,
  type Destination,
} from "@/lib/app-destination"

interface Row extends RowDataPacket {
  id: string
  name: string
  kind: string
  configuration: string
}
const table = () => databaseTable("app_destination")
const purpose = (owner: string, id: string) =>
  `kiln-app-destination:${owner}:${id}`

export const listAppDestinations = Effect.fn("AppDestinations.list")(function* (
  owner: string
) {
  const db = yield* Database
  const rows = yield* db.queryRows<Row>(
    "app_destinations",
    `SELECT id,name,kind FROM ${table()} WHERE owner_id = ? ORDER BY name, id`,
    [owner]
  )
  return rows.map(({ id, name, kind }) => ({ id, name, kind }))
})

export const addAppDestination = Effect.fn("AppDestinations.create")(function* (
  owner: string,
  id: string,
  input: Destination
) {
  const db = yield* Database
  const [existing] = yield* db.queryRows<Row>(
    "app_destination_name",
    `SELECT id FROM ${table()} WHERE owner_id = ? AND name = ?`,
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
  yield* verifyS3BackupCredential({ ...config, objectPrefix: "" })
  const ciphertext = yield* Effect.try({
    try: () =>
      encryptWithKeyring(
        JSON.stringify(config),
        betterAuthSecrets(),
        purpose(owner, id)
      ),
    catch: (cause) =>
      CredentialError.make({ operation: "encrypt_app_destination", cause }),
  })
  yield* db.execute(
    "app_destination_add",
    `INSERT INTO ${table()} (id,owner_id,name,kind,configuration) VALUES (?,?,?,?,?)`,
    [id, owner, input.name, input.kind, ciphertext]
  )
  return { id }
})

export const forgetAppDestination = Effect.fn("AppDestinations.forget")(
  function* (owner: string, id: string) {
    const db = yield* Database
    yield* db.execute(
      "app_destination_forget",
      `DELETE FROM ${table()} WHERE owner_id=? AND id=?`,
      [owner, id]
    )
  }
)

// Copy the selected credentials once, beside the App's other encrypted
// variables. A later Brick revision must never resolve a new credential.
export const appDestinationConnection = Effect.fn("AppDestinations.connect")(
  function* (owner: string, id: string, kind: string) {
    const db = yield* Database
    const [row] = yield* db.queryRows<Row>(
      "app_destination_load",
      `SELECT configuration FROM ${table()} WHERE owner_id=? AND id=? AND kind=?`,
      [owner, id, kind]
    )
    if (!row)
      return yield* new InvalidRequestError({
        message: "Choose one of your App destinations.",
      })
    const config = yield* Effect.try({
      try: () =>
        appDestinationSchema.parse(
          JSON.parse(
            decryptWithKeyring(
              row.configuration,
              betterAuthSecrets(),
              purpose(owner, id)
            ).plaintext
          )
        ),
      catch: (cause) =>
        CredentialError.make({ operation: "decrypt_app_destination", cause }),
    })
    if (config.kind !== kind)
      return yield* new InvalidRequestError({
        message: "Incompatible App destination.",
      })
    // Keep driver-specific resource identity and variable names here.
    // Two saved keys can grant access to the very same resource.
    const endpoint = new URL(config.endpoint)
    endpoint.hostname = endpoint.hostname.replace(/\.$/u, "")
    const resource = createHash("sha256")
      .update(JSON.stringify([config.kind, endpoint.origin, config.bucket]))
      .digest("hex")
    const [inUse] = yield* db.queryRows<Row>(
      "app_destination_in_use",
      `SELECT 1 FROM ${databaseTable("app")} WHERE destination_resource = ?`,
      [resource]
    )
    if (inUse)
      return yield* new StateConflictError({
        message: destinationInUseMessage,
      })
    return {
      resource,
      environment: {
        AWS_ACCESS_KEY_ID: config.accessKeyId,
        AWS_SECRET_ACCESS_KEY: config.secretAccessKey,
        AWS_REGION: config.region,
        AWS_ENDPOINT_URL: config.endpoint,
        S3_ENDPOINT: new URL(config.endpoint).host,
        S3_BUCKET: config.bucket,
        S3_FORCE_PATH_STYLE: String(config.forcePathStyle),
      },
    }
  }
)
