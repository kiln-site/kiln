import type { RelayInstance } from "@workspace/contracts"
import { Effect, Option, Schema } from "effect"
import type { RowDataPacket } from "mysql2/promise"

import { documentRead } from "@/effect/document-reads"
import { Database } from "@/effect/database"
import { databaseTable } from "@/lib/database-config"

const Metadata = Schema.Struct({
  brickId: Schema.NullOr(Schema.String),
  game: Schema.String,
  implementation: Schema.String,
  version: Schema.String,
  connectAddress: Schema.String,
  publicHost: Schema.optionalKey(Schema.String),
  publicPort: Schema.optionalKey(Schema.Number),
  // Where it listens in its container, as a tunnel name reaches it.
  brickPrimaryPort: Schema.optionalKey(Schema.Number),
})
const MetadataJson = Schema.fromJsonString(Metadata)

export type DirectoryInstance = Pick<
  RelayInstance,
  | "id"
  | "name"
  | "brickId"
  | "game"
  | "implementation"
  | "version"
  | "connectAddress"
  | "publicHost"
  | "publicPort"
  | "brickPrimaryPort"
>

export function instanceDirectoryMetadata(instance: DirectoryInstance) {
  return Schema.encodeSync(MetadataJson)({
    brickId: instance.brickId ?? null,
    game: instance.game,
    implementation: instance.implementation,
    version: instance.version,
    connectAddress: instance.connectAddress,
    ...(instance.publicHost === undefined
      ? {}
      : { publicHost: instance.publicHost }),
    ...(instance.publicPort === undefined
      ? {}
      : { publicPort: instance.publicPort }),
    ...(instance.brickPrimaryPort === undefined
      ? {}
      : { brickPrimaryPort: instance.brickPrimaryPort }),
  })
}

interface DirectoryRow extends RowDataPacket {
  relay_id: string
  instance_id: string
  name: string | null
  metadata: string | null
}

const decodeMetadata = Schema.decodeUnknownOption(MetadataJson)

/**
 * Game servers whose metadata a Relay has reported. Reserved placeholders and
 * records from before the directory existed stay hidden until a snapshot
 * fills them in, since nothing identifies their kind yet.
 */
const loadDirectory = Effect.fn("instances.directory.list")(function* (
  ids?: readonly string[]
) {
  if (ids?.length === 0) return []
  const database = yield* Database
  const rows = yield* database.queryRows<DirectoryRow>(
    "instances.directory.list",
    `SELECT relay_id, instance_id, COALESCE(display_name, source_name) AS name,
            CAST(directory_metadata AS CHAR) AS metadata
       FROM ${databaseTable("instance")}
      WHERE directory_metadata IS NOT NULL
        ${ids ? `AND instance_id IN (${ids.map(() => "?").join(", ")})` : ""}
      ORDER BY created_at, instance_id`,
    ids ? [...ids] : []
  )
  return rows.flatMap((row) => {
    // One unreadable record must not hide every other game server.
    const metadata = Option.getOrUndefined(decodeMetadata(row.metadata))
    if (!metadata) return []
    return [
      {
        id: row.instance_id,
        relayId: row.relay_id,
        name: row.name ?? row.instance_id,
        ...metadata,
        brickId: metadata.brickId ?? undefined,
      },
    ]
  })
})

const fullDirectory = documentRead(loadDirectory())

export const listInstanceDirectoryEffect = (ids?: readonly string[]) =>
  ids ? loadDirectory(ids) : fullDirectory

// Current records for selecting instances in a transaction. Reservations
// outlive deleted instances. A tunnel has no single host.
export const resourceDirectorySql = () => `
  SELECT instance_id id, COALESCE(display_name,source_name,instance_id) name, 'instance' kind, relay_id relayId, owner_id ownerId FROM ${databaseTable("instance")}
  UNION ALL SELECT app_id,name,'app',relay_id,owner_id FROM ${databaseTable("app")}
  UNION ALL SELECT database_id,name,'database',relay_id,owner_id FROM ${databaseTable("database")}`

export const instanceDirectorySql = () => `${resourceDirectorySql()}
  UNION ALL SELECT id,name,'relay',id,created_by FROM ${databaseTable("relay")}
  UNION ALL SELECT id,name,'tunnel',NULL,owner_id FROM ${databaseTable("tunnel")}`
