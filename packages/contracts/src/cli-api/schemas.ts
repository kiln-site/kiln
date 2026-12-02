import { Schema } from "effect"

import { cliAccessModes } from "../cli.js"
import { InstanceId } from "../instance-id.js"

// What the CLI API answers. Each is defined for the CLI: small, stable, and
// safe to show, so a field that isn't here can't leak through it. No
// environment values, secrets, passwords, connection strings, container IDs
// or host paths are here, and none can be added without changing this file.

const Name = Schema.String
const Timestamp = Schema.String
const Bytes = Schema.NullOr(Schema.Number)

export const CliWhoami = Schema.Struct({
  credential: Schema.Struct({
    id: Schema.String,
    mode: Schema.Literals(cliAccessModes),
  }),
  user: Schema.Struct({
    email: Schema.String,
    id: Schema.String,
    name: Name,
  }),
})
export type CliWhoami = typeof CliWhoami.Type

/** A Relay and what Hearth holds of it, without a round trip to it. */
export const CliRelay = Schema.Struct({
  id: InstanceId,
  name: Name,
  status: Schema.Literals(["connected", "unreachable", "paused"]),
  version: Schema.NullOr(Schema.String),
  platform: Schema.NullOr(Schema.String),
  arch: Schema.NullOr(Schema.String),
})
export type CliRelay = typeof CliRelay.Type

export const CliRelays = Schema.Struct({ relays: Schema.Array(CliRelay) })

const CliUsage = Schema.Struct({
  totalBytes: Schema.Number,
  usedBytes: Bytes,
})

/** A Relay and its node, as its connection last reported it. */
export const CliRelayInfo = Schema.Struct({
  relay: CliRelay,
  // Null while Hearth has no live connection to it.
  node: Schema.NullOr(
    Schema.Struct({
      name: Name,
      canProvisionServers: Schema.Boolean,
      cpuCores: Schema.Number,
      cpuLoadPercent: Schema.Number,
      memory: CliUsage,
      storage: CliUsage,
      startedAt: Schema.NullOr(Timestamp),
      uptimeSeconds: Schema.NullOr(Schema.Number),
    })
  ),
})
export type CliRelayInfo = typeof CliRelayInfo.Type

/** The kinds `GET /instances` lists; a tunnel lists its gateways with it. */
export const CliListKind = Schema.Literals([
  "server",
  "app",
  "database",
  "tunnel",
])
export type CliListKind = typeof CliListKind.Type

// What its workload is doing, as Hearth last heard; null when its Relay is
// away or hasn't said.
const State = Schema.NullOr(Schema.String)

const RelayRef = Schema.Struct({ id: InstanceId, name: Name })

const located = {
  id: InstanceId,
  name: Name,
  relayId: InstanceId,
  relayName: Name,
  state: State,
}

export const CliGatewayRow = Schema.Struct(located)

export const CliInstanceRow = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("server"), ...located }),
  Schema.Struct({ kind: Schema.Literal("app"), ...located }),
  Schema.Struct({
    kind: Schema.Literal("database"),
    ...located,
    engine: Schema.String,
  }),
  Schema.Struct({
    kind: Schema.Literal("tunnel"),
    id: InstanceId,
    name: Name,
    gateways: Schema.Array(CliGatewayRow),
  }),
])
export type CliInstanceRow = typeof CliInstanceRow.Type

export const CliInstances = Schema.Struct({
  instances: Schema.Array(CliInstanceRow),
})

const CliLimits = Schema.Struct({
  memoryBytes: Bytes,
  cpuMillis: Schema.NullOr(Schema.Number),
  diskBytes: Bytes,
})

/** One instance, by its kind. */
export const CliInstanceInfo = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("server"),
    id: InstanceId,
    name: Name,
    relay: RelayRef,
    state: State,
    desiredState: Schema.String,
    stateReason: Schema.NullOr(Schema.String),
    game: Schema.String,
    implementation: Schema.String,
    version: Schema.String,
    javaVersion: Schema.String,
    brickId: Schema.NullOr(Schema.String),
    // Only an HTTPS URL, without the credentials, query or fragment it can
    // carry; null for a Brick read from the Relay's own disk.
    brickSource: Schema.NullOr(Schema.String),
    connectAddress: Schema.String,
    publicAddress: Schema.NullOr(Schema.String),
    limits: CliLimits,
    resources: Schema.NullOr(
      Schema.Struct({
        cpuPercent: Schema.Number,
        memoryUsedBytes: Schema.Number,
        storageUsedBytes: Bytes,
        sampledAt: Timestamp,
      })
    ),
  }),
  Schema.Struct({
    kind: Schema.Literal("app"),
    id: InstanceId,
    name: Name,
    relay: RelayRef,
    state: State,
    createdAt: Timestamp,
    deployment: Schema.NullOr(
      Schema.Struct({
        state: Schema.String,
        startedAt: Timestamp,
        finishedAt: Schema.NullOr(Timestamp),
      })
    ),
    containers: Schema.NullOr(
      Schema.Struct({ total: Schema.Number, running: Schema.Number })
    ),
  }),
  Schema.Struct({
    kind: Schema.Literal("database"),
    id: InstanceId,
    name: Name,
    relay: RelayRef,
    state: State,
    createdAt: Timestamp,
    engine: Schema.String,
    image: Schema.String,
    databaseName: Schema.String,
    limits: Schema.NullOr(CliLimits),
  }),
  Schema.Struct({
    kind: Schema.Literal("tunnel"),
    id: InstanceId,
    name: Name,
    domains: Schema.Array(Schema.String),
    gateways: Schema.Array(CliGatewayRow),
  }),
  Schema.Struct({
    kind: Schema.Literal("gateway"),
    id: InstanceId,
    name: Name,
    relay: RelayRef,
    state: State,
    tunnel: Schema.Struct({ id: InstanceId, name: Name }),
  }),
])
export type CliInstanceInfo = typeof CliInstanceInfo.Type

export const CliLogLine = Schema.Struct({
  timestamp: Schema.NullOr(Timestamp),
  level: Schema.String,
  text: Schema.String,
})

export const CliLogs = Schema.Struct({
  lines: Schema.Array(CliLogLine),
  // Older lines were dropped before these.
  truncated: Schema.Boolean,
})

/**
 * One line of a followed log: what it had so far (`history`), all of it
 * again after the log was replaced (`reset`), or a new line.
 */
export const CliLogEvent = Schema.Union([
  Schema.Struct({
    type: Schema.Literals(["history", "reset"]),
    lines: Schema.Array(CliLogLine),
    truncated: Schema.Boolean,
  }),
  Schema.Struct({ type: Schema.Literal("line"), line: CliLogLine }),
])
export type CliLogEvent = typeof CliLogEvent.Type

/**
 * A path inside an instance's files, relative to its root: never absolute,
 * and never stepping out of it.
 */
export const CliFilePath = Schema.String.check(
  Schema.isMaxLength(2_048),
  Schema.makeFilter(
    (path) =>
      !path.includes("\0") &&
      !path.startsWith("/") &&
      !path.startsWith("\\") &&
      !path.split(/[\\/]/u).includes(".."),
    { expected: "a path relative to the instance's files" }
  )
)

export const CliFileEntry = Schema.Struct({
  path: Schema.String,
  kind: Schema.Literals(["directory", "file"]),
  size: Bytes,
  modifiedAt: Schema.Number,
})

export const CliDirectory = Schema.Struct({
  path: Schema.String,
  entries: Schema.Array(CliFileEntry),
  // Pass it back for the next page; null on the last one.
  cursor: Schema.NullOr(Schema.String),
})

export const CliFile = Schema.Struct({
  path: Schema.String,
  content: Schema.String,
  encoding: Schema.String,
  size: Schema.Number,
  modifiedAt: Timestamp,
  readOnly: Schema.Boolean,
})

export const CliSftp = Schema.Struct({
  host: Schema.String,
  port: Schema.Number,
  hostKeyFingerprint: Schema.String,
  username: Schema.String,
  root: Schema.String,
})

export const CliBackup = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  status: Schema.String,
  targetKind: Schema.String,
  targetId: Schema.String,
  relayId: InstanceId,
  artifactKind: Schema.String,
  backupMode: Schema.String,
  bytes: Bytes,
  createdAt: Timestamp,
  completedAt: Schema.NullOr(Timestamp),
  reason: Schema.String,
  destinations: Schema.Array(Schema.Literals(["local", "s3"])),
  taskKind: Schema.String,
  taskStatus: Schema.String,
  taskError: Schema.NullOr(Schema.String),
})

export const CliBackups = Schema.Struct({ backups: Schema.Array(CliBackup) })

/** What the caller may back up, as `POST /backups` names it. */
export const CliBackupTarget = Schema.Struct({
  kind: Schema.Literals(["server", "database", "platform"]),
  id: InstanceId,
  name: Name,
  relayId: InstanceId,
  relayName: Name,
})

export const CliBackupTargets = Schema.Struct({
  targets: Schema.Array(CliBackupTarget),
})

export const CliActivityEntry = Schema.Struct({
  id: Schema.String,
  occurredAt: Schema.Number,
  label: Schema.String,
  type: Schema.String,
  source: Schema.String,
  permission: Schema.NullOr(Schema.String),
  actor: Schema.Struct({
    id: Schema.String,
    name: Name,
    email: Schema.NullOr(Schema.String),
  }),
  relay: Schema.Struct({ id: Schema.String, name: Name }),
  target: Schema.NullOr(
    Schema.Struct({ id: Schema.String, kind: Schema.String, name: Name })
  ),
})

export const CliActivity = Schema.Struct({
  entries: Schema.Array(CliActivityEntry),
})
