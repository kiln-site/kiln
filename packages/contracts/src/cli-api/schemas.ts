import { Effect, Schema } from "effect"

import { APP_ENVIRONMENT_NAME_PATTERN } from "../app-environment.js"
import { brickInputKeyPattern, brickNamePattern } from "../brick-recipe.js"
import { cliAccessModes } from "../cli.js"
import { DATABASE_BROWSER_MAX_QUERY_LENGTH } from "../database-browser.js"
import { GITHUB_REPOSITORY_NAME_PATTERN } from "../git-repository.js"
import { InstanceId } from "../instance-id.js"
import { ResourceKind } from "../instance-kind.js"
import {
  relayFingerprintPattern,
  relayJoinIdPattern,
  relayJoinStates,
} from "../relay-join.js"
import { RELAY_VOLUME_NAME_MAX_LENGTH } from "../relay-volumes.js"
import { MAXIMUM_APP_REGISTRY_LOGINS } from "../registry-logins.js"
import {
  MAXIMUM_INSTANCE_NAME_LENGTH,
  MAXIMUM_PORT_NAME_LENGTH,
  MINIMUM_INSTANCE_DISK_LIMIT_BYTES,
} from "../instance-limits.js"
import {
  MINIMUM_CPU_LIMIT_MILLIS,
  MINIMUM_MEMORY_LIMIT_BYTES,
} from "../resource-limits.js"
import {
  WEB_ROUTE_NAME_MAX_LENGTH,
  WEB_ROUTE_REDIRECT_MAX_LENGTH,
  WEB_ROUTE_WWW_MODES,
} from "../web-routes.js"

// What the CLI API answers. Each is defined for the CLI: small, stable, and
// safe to show, so a field that isn't here can't leak through it. No
// environment values, secrets, passwords, connection strings, container IDs
// or host paths are here, and none can be added without changing this file;
// the one exception is a path on the node an App's own settings or Compose
// file mount, which its page shows everyone who may read it.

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

const CliReservedCapacity = Schema.Struct({
  poolBytes: Schema.Number,
  allocatedBytes: Schema.Number,
  assignableBytes: Schema.Number,
})

// Null is no limit, which counts nothing against the pool.
const CliCapacityLimits = Schema.Struct({
  memoryBytes: Bytes,
  cpuMillis: Schema.NullOr(Schema.Number),
  diskBytes: Bytes,
})

/** What a Relay's node can still assign, from the Relay's own count. */
export const CliRelayCapacity = Schema.Struct({
  memory: CliReservedCapacity,
  disk: CliReservedCapacity,
  cpu: Schema.Struct({
    cores: Schema.Number,
    limitMillis: Schema.Number,
    allocatedMillis: Schema.Number,
  }),
  // Only the instances the caller may read.
  instances: Schema.Array(
    Schema.Struct({
      kind: ResourceKind,
      id: InstanceId,
      name: Name,
      limits: CliCapacityLimits,
    })
  ),
})
export type CliRelayCapacity = typeof CliRelayCapacity.Type

/** Where Hearth reaches a Relay, as its Edit connection dialog sets it. */
const CliRelayAddress = Schema.Struct({
  hostname: Schema.String,
  port: Schema.Number,
})

/** A Relay and its node, as its connection last reported it. */
export const CliRelayInfo = Schema.Struct({
  relay: CliRelay,
  address: CliRelayAddress,
  // The Relay's own advertised host, when it has reported one.
  advertisedHost: Schema.NullOr(Schema.String),
  // Where managed web records should point, not a lookup of existing records.
  webDnsTarget: Schema.NullOr(
    Schema.Struct({
      host: Schema.String,
      source: Schema.Literals(["relay", "instance", "connection"]),
    })
  ),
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
  // Null while the Relay is away, or for a caller who may not read it.
  capacity: Schema.NullOr(CliRelayCapacity),
})
export type CliRelayInfo = typeof CliRelayInfo.Type

/**
 * What mounting a Relay's host files did: `mounting` while the Relay
 * restarts with its host's filesystem, `ready` when it already had it.
 */
export const CliRelayHostFiles = Schema.Struct({
  status: Schema.Literals(["mounting", "ready"]),
})
export type CliRelayHostFiles = typeof CliRelayHostFiles.Type

/**
 * What `PATCH /relays/:relayId` changes, as Edit connection does: its
 * name, and the hostname and port Hearth reaches it at. Anything left out
 * stays as it is.
 */
export const CliRelayUpdateRequest = Schema.Struct({
  name: Schema.optionalKey(
    Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120))
  ),
  hostname: Schema.optionalKey(
    Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(253))
  ),
  port: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65_535 }))
  ),
})
export type CliRelayUpdateRequest = typeof CliRelayUpdateRequest.Type

/** A Relay after a change, and how it stood before. */
export const CliRelayUpdated = Schema.Struct({
  relay: CliRelay,
  address: CliRelayAddress,
  before: Schema.Struct({ name: Name, address: CliRelayAddress }),
})
export type CliRelayUpdated = typeof CliRelayUpdated.Type

/** A join's ID, as the installer's confirm link carries it. */
export const CliRelayJoinId = Schema.String.check(
  Schema.isPattern(relayJoinIdPattern)
)

/**
 * A join the caller opened in Hearth's Add Relay dialog, and the Relay that
 * answered it, for them to check against what its installer printed.
 */
export const CliRelayJoin = Schema.Struct({
  id: CliRelayJoinId,
  state: Schema.Literals(relayJoinStates),
  // Milliseconds since the epoch.
  expiresAt: Schema.Number,
  // Null until a Relay answers it.
  relay: Schema.NullOr(
    Schema.Struct({
      fingerprint: Schema.String,
      // What it is called once added: its own name, or the one Hearth
      // already has for it.
      name: Name,
      // The host and port it gives for Hearth to reach it.
      address: Schema.String,
      build: Schema.String,
      // The Relay Hearth already has under this fingerprint, which
      // confirming reconnects.
      existing: Schema.NullOr(Schema.Struct({ id: InstanceId, name: Name })),
      // Another Relay at its address, which has to go first.
      addressTakenBy: Schema.NullOr(
        Schema.Struct({ id: InstanceId, name: Name })
      ),
    })
  ),
  // The Relay it added, once it has.
  pairedRelayId: Schema.NullOr(InstanceId),
  // Why adding it stopped, in Hearth's words.
  error: Schema.NullOr(Schema.String),
})
export type CliRelayJoin = typeof CliRelayJoin.Type

/**
 * Confirms the Relay that answered a join, as Hearth's Add Relay button
 * does. `fingerprint` is the one its installer printed, and must be the
 * answering Relay's.
 */
export const CliRelayJoinConfirmRequest = Schema.Struct({
  fingerprint: Schema.String.check(Schema.isPattern(relayFingerprintPattern)),
  name: Schema.optionalKey(
    Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120))
  ),
})
export type CliRelayJoinConfirmRequest = typeof CliRelayJoinConfirmRequest.Type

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

/**
 * The repository an App deploys from, the file in it that it builds, and
 * whether each push to its branch deploys.
 */
export const CliAppSource = Schema.Struct({
  repository: Schema.String,
  branch: Schema.String,
  build: Schema.Literals(["dockerfile", "compose"]),
  path: Schema.String,
  autoDeploy: Schema.Boolean,
})

/** What of an App's source to change: whether each push deploys. */
export const CliAppSourceRequest = Schema.Struct({
  autoDeploy: Schema.Boolean,
})

const CliLimits = Schema.Struct({
  memoryBytes: Bytes,
  cpuMillis: Schema.NullOr(Schema.Number),
  diskBytes: Bytes,
})

// Each service's limits by its name; a service without an entry has none.
const CliServiceLimits = Schema.Record(
  Schema.String,
  Schema.Struct({
    memoryBytes: Bytes,
    cpuMillis: Schema.NullOr(Schema.Number),
  })
)

// An instance's domains, as `domains list` and `info` answer them.

/** Whether a web route's hostname's www counterpart redirects or serves. */
export const CliDomainWww = Schema.Literals(WEB_ROUTE_WWW_MODES)

export const CliDomainRedirect = Schema.Struct({
  to: Schema.String,
  // 301 rather than 302.
  permanent: Schema.Boolean,
  // The request's path and query follow the destination's.
  preservePath: Schema.Boolean,
})

// A web route's fields are named as a Kiln file's `routes` name them, so
// one listed copies into the file under the same names.
const CliCertificate = Schema.Struct({
  accountRefused: Schema.Boolean,
  checkedAt: Schema.NullOr(Schema.Number),
  deferred: Schema.Boolean,
  dns: Schema.NullOr(
    Schema.Literals(["ready", "missing", "elsewhere", "propagating", "unknown"])
  ),
  retryAt: Schema.NullOr(Schema.Number),
  waitingFor: Schema.Literals(["certificate", "dns"]),
  failed: Schema.Boolean,
  error: Schema.NullOr(Schema.String),
})
export const CliCertificateCheck = Schema.Struct({
  asked: Schema.Boolean,
  certificate: Schema.NullOr(CliCertificate),
  restarted: Schema.Boolean,
})

export const CliDomain = Schema.Struct({
  hostname: Schema.String,
  // A game server's join address, a web route, a database's public name,
  // or an App's own generated address that no web route answers on yet.
  use: Schema.Literals(["join", "web", "database", "unrouted"]),
  // Its instance's primary address; a database has none.
  primary: Schema.Boolean,
  // How its DNS stands; null where Hearth has no DNS record for its name,
  // as for one under no domain connected to Kiln.
  status: Schema.NullOr(Schema.String),
  // The port a web route reaches; null for a redirect.
  targetPort: Schema.NullOr(Schema.Number),
  // The port a database's public names are reached at.
  port: Schema.NullOr(Schema.Number),
  // The service an App's web route reaches; null for a redirect.
  service: Schema.NullOr(Schema.String),
  // The path a web route answers on; null for every path.
  path: Schema.NullOr(Schema.String),
  // Why its DNS last failed.
  error: Schema.NullOr(Schema.String),
  // What a web route's or a public name's certificate still waits for, as
  // its Relay's Traefik gets it; null once it has one, and for anything else.
  certificate: Schema.NullOr(CliCertificate),
  // Whether its record goes through Cloudflare's proxy (false: DNS only);
  // null where Kiln keeps no record of its own for it.
  proxied: Schema.NullOr(Schema.Boolean),
  // A web route's label, empty when it has none. This and the rest are
  // null for anything but a web route.
  name: Schema.NullOr(Schema.String),
  www: Schema.NullOr(CliDomainWww),
  // Whether plain HTTP redirects to HTTPS, rather than being served too.
  httpsRedirect: Schema.NullOr(Schema.Boolean),
  // Whether its Relay's Traefik compresses what it serves.
  compress: Schema.NullOr(Schema.Boolean),
  // Whether its path is taken off before the request reaches the port.
  stripPrefix: Schema.NullOr(Schema.Boolean),
  // Where it sends its visitors instead of a port.
  redirect: Schema.NullOr(CliDomainRedirect),
})
export type CliDomain = typeof CliDomain.Type

// The Brick an instance was made from, as it was then: its ID, and where
// it was read from, which names the commit its catalog was read at.
const BrickFields = {
  brickId: Schema.NullOr(Schema.String),
  // Only an HTTPS URL, without the credentials, query or fragment it can
  // carry; null for a Brick read from the Relay's own disk, or for an
  // instance made before Bricks.
  brickSource: Schema.NullOr(Schema.String),
}

// The group it is in, or null for none.
const GroupRef = Schema.NullOr(Schema.Struct({ id: InstanceId, name: Name }))

// The successful deployment still present on the Relay, even while its
// replacement is being built. A local Docker image ID isn't a registry digest.
const DeployedApp = Schema.NullOr(
  Schema.Struct({
    commitSha: Schema.NullOr(Schema.String),
    images: Schema.Array(
      Schema.Struct({
        service: Schema.String,
        running: Schema.Boolean,
        image: Schema.NullOr(Schema.String),
        imageId: Schema.NullOr(Schema.String),
        imageDigest: Schema.NullOr(Schema.String),
      })
    ),
  })
)

/** One instance, by its kind. */
export const CliInstanceInfo = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("server"),
    id: InstanceId,
    name: Name,
    relay: RelayRef,
    state: State,
    group: GroupRef,
    desiredState: Schema.String,
    stateReason: Schema.NullOr(Schema.String),
    game: Schema.String,
    implementation: Schema.String,
    version: Schema.String,
    javaVersion: Schema.String,
    ...BrickFields,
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
    // Null when skipped or not readable.
    domains: Schema.NullOr(Schema.Array(CliDomain)),
  }),
  Schema.Struct({
    kind: Schema.Literal("app"),
    id: InstanceId,
    name: Name,
    relay: RelayRef,
    state: State,
    group: GroupRef,
    createdAt: Timestamp,
    deployed: DeployedApp,
    deployment: Schema.NullOr(
      Schema.Struct({
        commitSha: Schema.NullOr(Schema.String),
        state: Schema.String,
        startedAt: Timestamp,
        finishedAt: Schema.NullOr(Timestamp),
      })
    ),
    containers: Schema.NullOr(
      Schema.Struct({ total: Schema.Number, running: Schema.Number })
    ),
    // The repository it deploys from now; null when it runs an image or a
    // file of its own.
    source: Schema.NullOr(CliAppSource),
    // The volumes it uses, as its page lists them; null while its Relay
    // can't say, or doesn't know yet which volumes its Apps name. A Docker
    // volume Kiln doesn't keep has no ID.
    volumes: Schema.NullOr(
      Schema.Array(
        Schema.Struct({
          id: Schema.NullOr(Schema.String),
          name: Schema.String,
          sizeBytes: Bytes,
        })
      )
    ),
    // Each service's memory and CPU limits, as Hearth saved them.
    serviceLimits: CliServiceLimits,
    // Deployments Hearth started or queued that its Relay may not report yet.
    pendingDeployment: Schema.NullOr(
      Schema.Struct({ started: Schema.Boolean, queued: Schema.Boolean })
    ),
    // Null when skipped or not readable.
    domains: Schema.NullOr(Schema.Array(CliDomain)),
  }),
  Schema.Struct({
    kind: Schema.Literal("database"),
    id: InstanceId,
    name: Name,
    relay: RelayRef,
    state: State,
    group: GroupRef,
    createdAt: Timestamp,
    ...BrickFields,
    engine: Schema.String,
    image: Schema.String,
    databaseName: Schema.String,
    limits: Schema.NullOr(CliLimits),
    // Its data volume's size when its Relay last measured it.
    diskUsedBytes: Bytes,
    // Null when skipped or not readable.
    domains: Schema.NullOr(Schema.Array(CliDomain)),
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

// The log session and the last line read (empty for an empty log).
// Only these digests travel back in the URL, never log content or Relay IDs.
export const CliLogCursor = Schema.String.check(
  Schema.isPattern(/^[a-f0-9]{32}\.(?:[a-f0-9]{32})?$/u)
)

/**
 * What a followed log sends: its latest lines when following starts
 * (`history`), then each new line. A `reset` is a new log that replaced it,
 * such as a new deployment's or a container's that started again, with its
 * latest lines. On resume, a second `history` is empty at the same
 * cursor or truncated when the position is no longer available.
 */
export const CliLogEvent = Schema.Union([
  Schema.Struct({
    type: Schema.Literals(["history", "reset"]),
    cursor: CliLogCursor,
    lines: Schema.Array(CliLogLine),
    truncated: Schema.Boolean,
  }),
  Schema.Struct({
    type: Schema.Literal("line"),
    cursor: CliLogCursor,
    line: CliLogLine,
  }),
])
export type CliLogEvent = typeof CliLogEvent.Type

// The most one followed log's event takes, encoded: Hearth keeps a batch's
// newest lines that fit, and the CLI reads no more.
export const cliLogEventMaxBytes = 1024 * 1024

// Which of an instance's logs to read (only an App has several), and which lines.
export const CliLogSelection = Schema.Struct({
  service: Schema.optionalKey(
    Schema.String.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/u))
  ),
  source: Schema.optionalKey(Schema.Literal("deployment")),
  since: Schema.optionalKey(Schema.DateTimeUtcFromString),
  grep: Schema.optionalKey(
    Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256))
  ),
})
export type CliLogSelection = typeof CliLogSelection.Type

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
  // The schedule that took it, or the person who asked for it, when known.
  startedBy: Schema.optionalKey(Schema.String),
  destinations: Schema.Array(Schema.Literals(["local", "s3"])),
  taskKind: Schema.String,
  taskStatus: Schema.String,
  taskError: Schema.NullOr(Schema.String),
})

export const CliBackups = Schema.Struct({ backups: Schema.Array(CliBackup) })

/** What `GET /backups` narrows to, each as the Backups page filters. */
export const CliBackupKind = Schema.Literals([
  "server",
  "database",
  "platform",
  "volume",
])
export const CliBackupStatus = Schema.Literals([
  "active",
  "available",
  "failed",
])
// What Hearth's Backups page searches: names, IDs and Relay names.
export const CliBackupSearch = Schema.Trim.check(Schema.isMaxLength(200))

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

/** A Kiln volume's ID. */
export const CliVolumeId = Schema.String.check(
  Schema.isPattern(/^[a-f0-9]{40}$/u)
)

/**
 * A volume on a Relay, by its 40-character ID or by its name where only one
 * of the volumes asked among has it.
 */
export const CliVolumeName = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(RELAY_VOLUME_NAME_MAX_LENGTH)
)

/** A Docker named volume on a Relay, and what uses it now. */
export const CliVolume = Schema.Struct({
  // Null for the Relay's own data volume, which isn't named by an ID.
  id: Schema.NullOr(Schema.String),
  name: Name,
  // A Kiln volume, or the Relay's own data volume.
  kind: Schema.Literals(["kiln", "relay"]),
  dockerName: Schema.String,
  // Null until Docker has measured it.
  sizeBytes: Bytes,
  createdAt: Schema.NullOr(Timestamp),
  // The Apps whose settings name it, deployed or not, or that mount it now.
  apps: Schema.Array(
    Schema.Struct({
      id: InstanceId,
      configured: Schema.Boolean,
      mounted: Schema.Boolean,
    })
  ),
  // The containers that mount it now, by what they belong to and where.
  mounts: Schema.Array(
    Schema.Struct({
      kind: Schema.Literals(["app", "database", "instance", "relay", "other"]),
      resourceId: Schema.NullOr(Schema.String),
      destination: Schema.String,
      readOnly: Schema.Boolean,
      running: Schema.Boolean,
    })
  ),
})
export type CliVolume = typeof CliVolume.Type

export const CliVolumes = Schema.Struct({
  relayId: InstanceId,
  volumes: Schema.Array(CliVolume),
  // Whether Docker is measuring them, so sizes are on their way.
  measuring: Schema.Boolean,
  // Whether its Relay knows yet which volumes Apps' settings name. Until
  // it does, an App's list may lack one it names and doesn't mount, and a
  // volume's Apps may be too few.
  referencesKnown: Schema.Boolean,
})

const CliVolumeBackup = Schema.Struct({
  id: Schema.String,
  status: Schema.String,
  bytes: Bytes,
  createdAt: Timestamp,
  completedAt: Schema.NullOr(Timestamp),
})

/** A volume, and its backups for someone who may read them. */
export const CliVolumeInfo = Schema.Struct({
  relayId: InstanceId,
  volume: CliVolume,
  // As in a list: whether its Apps may be too few.
  referencesKnown: Schema.Boolean,
  // Null for someone who may not read its backups, and for the Relay's own.
  backups: Schema.NullOr(
    Schema.Struct({
      latest: Schema.NullOr(CliVolumeBackup),
      // The newest that finished and can be restored.
      available: Schema.NullOr(CliVolumeBackup),
    })
  ),
})
export type CliVolumeInfo = typeof CliVolumeInfo.Type

/** A new name for a volume, or a new volume's. */
export const CliVolumeRequest = Schema.Struct({
  name: Schema.Trim.check(
    Schema.isMinLength(1),
    Schema.isMaxLength(RELAY_VOLUME_NAME_MAX_LENGTH)
  ),
})

export const CliVolumeSaved = Schema.Struct({
  relayId: InstanceId,
  id: Schema.String,
  name: Name,
})

/**
 * What a mount mounts, as an App's page shows it: a volume, Kiln's or one a
 * Compose file names (`missing` when its settings name a Kiln volume its
 * Relay no longer has); a volume Docker makes anew on every deploy; a path
 * on the node, as its settings or Compose file name it; a path beside its
 * Compose file, under its folder; a file its settings keep, without its
 * contents; or a config or secret its Compose file mounts.
 */
export const CliMountSource = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("volume"),
    volumeId: Schema.NullOr(Schema.String),
    name: Schema.NullOr(Name),
    dockerName: Schema.NullOr(Schema.String),
    sizeBytes: Bytes,
    missing: Schema.Boolean,
  }),
  Schema.Struct({ type: Schema.Literal("anonymous") }),
  Schema.Struct({ type: Schema.Literal("host"), path: Schema.String }),
  Schema.Struct({ type: Schema.Literal("app-folder"), path: Schema.String }),
  Schema.Struct({ type: Schema.Literal("file") }),
  Schema.Struct({ type: Schema.Literal("compose-file"), name: Schema.String }),
])
export type CliMountSource = typeof CliMountSource.Type

/** One thing an App mounts: from its settings, or its Compose file's own. */
export const CliMount = Schema.Struct({
  // Its settings' mount ID, or its Compose file's key for it.
  id: Schema.String,
  origin: Schema.Literals(["settings", "compose"]),
  // Null for every service, and for an image's or Dockerfile's container.
  service: Schema.NullOr(Schema.String),
  target: Schema.String,
  readOnly: Schema.Boolean,
  source: CliMountSource,
  // Why what's written there may be lost or isn't backed up; null while
  // Kiln keeps and backs it up.
  notKept: Schema.NullOr(
    Schema.Literals([
      "anonymous",
      "checkout",
      "beside",
      "node",
      "unmanaged",
      "writableFile",
    ])
  ),
  // The Kiln file that set it, which holds it: it's changed there.
  heldBy: Schema.NullOr(Schema.String),
  // Whether a container that should mount it doesn't, as it's set, yet.
  awaitsDeploy: Schema.Boolean,
})
export type CliMount = typeof CliMount.Type

export const CliMounts = Schema.Struct({
  mounts: Schema.Array(CliMount),
  // Where its image keeps data that nothing is mounted at: Docker makes a
  // new, empty volume there on every deploy.
  unkept: Schema.Array(Schema.Struct({ service: Name, path: Schema.String })),
  // Whether a deploy has changes to what it mounts to apply.
  pending: Schema.Boolean,
  // False while its repository's Compose file can't be read, or doesn't
  // read as Compose: what it mounts itself is unknown then.
  composeKnown: Schema.Boolean,
  // False while its Relay is away: its volumes' names and sizes are unknown.
  volumesKnown: Schema.Boolean,
  measuring: Schema.Boolean,
})
export type CliMounts = typeof CliMounts.Type

/**
 * What a mount in an App's settings mounts, as a change asks: a volume on
 * its Relay, by its ID or its name; a new volume of this name, made once
 * for `key` however often the change is asked; a path on the node; or a
 * file kept in its settings, with this content.
 */
export const CliMountSourceRequest = Schema.Union([
  Schema.Struct({ type: Schema.Literal("volume"), volume: CliVolumeName }),
  Schema.Struct({
    type: Schema.Literal("new-volume"),
    name: CliVolumeRequest.fields.name,
    key: Schema.String.check(Schema.isPattern(/^[a-z0-9]{8,32}$/u)),
  }),
  Schema.Struct({ type: Schema.Literal("host"), path: Schema.String }),
  Schema.Struct({ type: Schema.Literal("file"), content: Schema.String }),
])

// Each is checked as the App page's save checks it.
const MountPath = Schema.String.check(
  Schema.isMaxLength(512),
  Schema.isPattern(/^\/[^\0:]*$/u)
)
const MountService = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/u)
)

/** A mount to add to an App's settings: in every service when none is named. */
export const CliMountRequest = Schema.Struct({
  target: MountPath,
  service: Schema.optionalKey(MountService),
  readOnly: Schema.Boolean.pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(false))
  ),
  source: CliMountSourceRequest,
})

/** One of its settings' mounts' ID, as its list shows it. */
export const CliMountId = Schema.String.check(
  Schema.isPattern(/^[a-z0-9]{8,32}$/u)
)

/**
 * One of its settings' mounts, by its ID, or by where it's mounted and by
 * its service where the same path is mounted in more than one. Only its ID
 * names one of two at a path, one in every service and one in a service.
 */
export const CliMountName = {
  id: Schema.optionalKey(CliMountId),
  target: Schema.optionalKey(MountPath),
  service: Schema.optionalKey(MountService),
}

/** Changes to one of its settings' mounts: what's left out stays. */
export const CliMountUpdateRequest = Schema.Struct({
  readOnly: Schema.optionalKey(Schema.Boolean),
  source: Schema.optionalKey(CliMountSourceRequest),
})

/**
 * A change to what an App mounts, saved in its settings: it applies when
 * the App next deploys. The mount as it's saved, without a file's contents,
 * or null once removed.
 */
export const CliMountChange = Schema.Struct({
  changed: Schema.Boolean,
  mount: Schema.NullOr(
    Schema.Struct({
      id: Schema.String,
      service: Schema.NullOr(Schema.String),
      target: Schema.String,
      readOnly: Schema.Boolean,
      source: Schema.Union([
        Schema.Struct({
          type: Schema.Literal("volume"),
          volumeId: Schema.String,
        }),
        Schema.Struct({ type: Schema.Literal("host"), path: Schema.String }),
        Schema.Struct({ type: Schema.Literal("file") }),
      ]),
    })
  ),
  deployRequired: Schema.Boolean,
})
export type CliMountChange = typeof CliMountChange.Type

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

// What changing something takes, and answers. A request is checked here
// before Hearth sees it, and checked again by the operation it runs, which
// decides what an instance's kind takes.

/** A backup, by its ID. */
export const CliBackupId = Schema.String.check(Schema.isUUID())

export const CliRevoked = Schema.Struct({ revoked: Schema.Literal(true) })

export const CliPowerAction = Schema.Literals([
  "start",
  "stop",
  "restart",
  "kill",
])

export const CliPowerRequest = Schema.Struct({ action: CliPowerAction })

export const CliDeployRequest = Schema.Struct({
  // Builds every layer afresh, for a kind that builds its image.
  noCache: Schema.optionalKey(Schema.Boolean),
})

// Each kind says what a name of its may be.
export const CliRenameRequest = Schema.Struct({
  name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256)),
})

const atLeast = (minimum: number) =>
  Schema.optionalKey(
    Schema.NullOr(Schema.Int.check(Schema.isGreaterThanOrEqualTo(minimum)))
  )

/**
 * Limits to change: one left out stays as it is, and null is no limit.
 */
export const CliLimitsPatch = Schema.Struct({
  memoryBytes: atLeast(MINIMUM_MEMORY_LIMIT_BYTES),
  cpuMillis: atLeast(MINIMUM_CPU_LIMIT_MILLIS),
  diskBytes: atLeast(MINIMUM_INSTANCE_DISK_LIMIT_BYTES),
})
export type CliLimitsPatch = typeof CliLimitsPatch.Type

/**
 * Limits to change, as `CliLimitsPatch`; an App's are one service's, named
 * by `service` when it has more than one.
 */
export const CliLimitsRequest = Schema.Struct({
  ...CliLimitsPatch.fields,
  service: Schema.optionalKey(
    Schema.String.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/u))
  ),
})

// What deleting asks in Hearth too: the instance's name, typed, and the
// account password.
const confirmed = {
  confirmation: Schema.String.check(
    Schema.isMinLength(1),
    Schema.isMaxLength(256)
  ),
  password: Schema.String.check(Schema.isMaxLength(128)),
}

/**
 * Deleting an instance, with a final backup first where its kind takes one,
 * to a destination or, with `storageId` null, its Relay's own disk; or
 * without one.
 */
export const CliDeleteRequest = Schema.Union([
  Schema.Struct({
    ...confirmed,
    finalBackup: Schema.Literal(true),
    storageId: Schema.NullOr(InstanceId),
  }),
  Schema.Struct({ ...confirmed, finalBackup: Schema.Literal(false) }),
])

/**
 * Deleted, or, when it took longer than Hearth waits, still being deleted
 * in the background, which isn't a failure.
 */
export const CliDeleted = Schema.Struct({
  deleted: Schema.Boolean,
  continuing: Schema.Boolean,
})

/**
 * Why a change failed on one of a tunnel's gateways: a refusal in its own
 * words, typed as the API's errors are, or only that it failed, with the
 * Relay's request ID to find it by.
 */
const CliGatewayFailure = Schema.Struct({
  code: Schema.Literals([
    "CliForbidden",
    "CliNotFound",
    "CliConflict",
    "CliInvalid",
    "CliRelayUnavailable",
    "CliUnexpected",
  ]),
  message: Schema.String,
  retryable: Schema.Boolean,
  requestId: Schema.NullOr(Schema.String),
})

/** An instance as a change left it, as far as the change says. */
export const CliInstanceChange = Schema.Struct({
  kind: Schema.Literals(["server", "app", "database", "tunnel", "gateway"]),
  id: InstanceId,
  name: Name,
  // Null where the change doesn't say, as for an App's deployment queued.
  state: State,
  // What it was asked to be, for a kind that keeps one (a game server).
  desiredState: State,
  // A limits change: what is saved now. A game server's take effect when it
  // next restarts; an App's are each service's.
  limits: Schema.optionalKey(CliLimits),
  serviceLimits: Schema.optionalKey(CliServiceLimits),
  // A tunnel's change acts on each of its gateways, and says how each went.
  gateways: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        id: InstanceId,
        relayId: InstanceId,
        failure: Schema.NullOr(CliGatewayFailure),
      })
    )
  ),
})
export type CliInstanceChange = typeof CliInstanceChange.Type

/** Moving an instance to another Relay, by that Relay's ID. */
export const CliMoveRequest = Schema.Struct({
  writersStopped: Schema.Boolean,
  allowEmpty: Schema.Boolean,
  relayId: InstanceId,
  // The copy's name there; the instance's own when left out.
  name: Schema.optionalKey(
    Schema.String.check(
      Schema.isMinLength(1),
      Schema.isMaxLength(MAXIMUM_INSTANCE_NAME_LENGTH)
    )
  ),
})

export const CliMigrationId = Schema.String.check(Schema.isUUID())

// One side of a move: the instance as it was, or its copy, which has an ID
// of its own.
const CliMigrationSide = Schema.Struct({
  id: InstanceId,
  name: Name,
  relay: RelayRef,
})

/**
 * A move as Hearth's progress toast follows it: where it is (`step`), how
 * its data's copy goes, and how it ended. Storage handoff can precede deployment,
 * so the step alone cannot establish which side owns the data.
 */
export const CliMigration = Schema.Struct({
  id: CliMigrationId,
  kind: ResourceKind,
  state: Schema.Literals([
    "running",
    "cancelling",
    "completed",
    "failed",
    "cancelled",
  ]),
  step: Schema.Literals([
    "create",
    "provision",
    "backup",
    "stop",
    "copy",
    "deploy",
    "finish",
  ]),
  // Which of its data's parts is copying, from 1, and how many there are.
  part: Schema.Number,
  parts: Schema.Number,
  receivedBytes: Schema.Number,
  totalBytes: Bytes,
  source: CliMigrationSide,
  destination: CliMigrationSide,
  error: Schema.NullOr(Schema.String),
})
export type CliMigration = typeof CliMigration.Type

/** A move just started, with what to know of it, as the Move dialog says. */
export const CliMoveStarted = Schema.Struct({
  ...CliMigration.fields,
  // Its copy starts empty, its data left on the old one alone: a database
  // whose engine Kiln can't dump.
  emptyCopy: Schema.Boolean,
  notes: Schema.Array(Schema.String),
})
export type CliMoveStarted = typeof CliMoveStarted.Type

export const CliRenamed = Schema.Struct({
  kind: Schema.Literals(["server", "app", "database"]),
  id: InstanceId,
  name: Name,
})

/** A Brick's ID, as its catalog names it: safe to say back, as an address isn't. */
export const CliBrickId = Schema.String.check(
  Schema.isPattern(/^[a-z0-9][a-z0-9.-]{0,63}$/u)
)

/**
 * A Brick: its ID in the caller's catalogs, or the HTTPS address of a
 * catalog's or a custom Brick, without credentials.
 */
export const CliBrick = Schema.Union([
  CliBrickId,
  Schema.String.check(
    Schema.isMaxLength(2_048),
    Schema.makeFilter(
      (value) => {
        if (!URL.canParse(value)) return false
        const url = new URL(value)
        return url.protocol === "https:" && !url.username && !url.password
      },
      { expected: "an HTTPS address without credentials" }
    )
  ),
])

/** A Brick variable's name, as its Brick's input declares it. */
export const CliVariableName = Schema.String.check(
  Schema.isPattern(brickInputKeyPattern)
)

/** What a Kiln file calls a database it names. */
export const CliKilnDatabaseKey = Schema.String.check(
  Schema.isPattern(brickNamePattern)
)

const CliVariables = Schema.Record(
  CliVariableName,
  Schema.Union([
    Schema.String.check(Schema.isMaxLength(4_096)),
    Schema.Finite,
    Schema.Boolean,
  ])
)

export const CliCreateServerRequest = Schema.Struct({
  alias: Schema.optionalKey(Schema.String),
  relayId: InstanceId,
  brick: CliBrick,
  name: Schema.String.check(
    Schema.isMinLength(1),
    Schema.isMaxLength(MAXIMUM_INSTANCE_NAME_LENGTH)
  ),
  variables: Schema.optionalKey(CliVariables),
  // Left out, the Brick's own, and 5 GiB of disk.
  limits: Schema.optionalKey(CliLimitsPatch),
  // Started once it's installed, unless false.
  start: Schema.optionalKey(Schema.Boolean),
  /**
   * Made once per command, so a request sent again creates the same game
   * server rather than a second one.
   */
  idempotencyKey: Schema.String.check(Schema.isUUID()),
})

export const CliCreatedServer = Schema.Struct({
  alias: Schema.optionalKey(Schema.String),
  aliasWarning: Schema.optionalKey(Schema.String),
  tagWarning: Schema.optionalKey(Schema.String),
  id: InstanceId,
  name: Name,
  relayId: InstanceId,
  state: State,
})

// Creating Apps and databases, and what they are created from.

const CliInstanceName = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(MAXIMUM_INSTANCE_NAME_LENGTH)
)

const CliIdempotencyKey = Schema.String.check(Schema.isUUID())

// Keys one choice of a union must not have, so a request naming two is
// refused rather than read as one.
const without = <const Keys extends ReadonlyArray<string>>(...keys: Keys) =>
  Object.fromEntries(
    keys.map((key) => [key, Schema.optionalKey(Schema.Never)])
  ) as { readonly [Key in Keys[number]]: Schema.optionalKey<Schema.Never> }

/** What creating from a Brick asks, as its page asks it. */
export const CliBrickInput = Schema.Struct({
  key: Schema.String,
  label: Schema.String,
  type: Schema.Literals(["text", "number", "boolean", "select", "secret"]),
  required: Schema.Boolean,
  default: Schema.optionalKey(
    Schema.Union([Schema.String, Schema.Number, Schema.Boolean])
  ),
  options: Schema.optionalKey(Schema.Array(Schema.String)),
})

/** A Brick the caller may create an instance of its kind from. */
export const CliInstallableBrick = Schema.Struct({
  id: Schema.String,
  source: Schema.String,
  kind: ResourceKind,
  name: Name,
  description: Schema.NullOr(Schema.String),
  inputs: Schema.Array(CliBrickInput),
})

export const CliBricks = Schema.Struct({
  bricks: Schema.Array(CliInstallableBrick),
})

/**
 * A GitHub source, whether it can read repositories now, and whether it is
 * the caller's own: only one's own is used when a command names none.
 */
export const CliSource = Schema.Struct({
  id: Schema.String,
  account: Schema.NullOr(Schema.String),
  usable: Schema.Boolean,
  mine: Schema.Boolean,
})

export const CliSources = Schema.Struct({ sources: Schema.Array(CliSource) })

export const CliSourceId = Schema.String.check(Schema.isUUID())

/** A saved registry login, by its ID. */
export const CliRegistryLoginId = Schema.String.check(Schema.isUUID())

/**
 * A saved login for a private registry, and never its password. `relays`
 * are the Relays whose Apps may use it, of those the caller may see, or
 * `all`; `apps` counts the Apps that use it, of those too.
 */
export const CliRegistryLogin = Schema.Struct({
  id: CliRegistryLoginId,
  name: Name,
  registry: Schema.String,
  username: Schema.String,
  relays: Schema.Union([Schema.Literal("all"), Schema.Array(InstanceId)]),
  apps: Schema.Number,
  // Whether the caller may change or delete it.
  canManage: Schema.Boolean,
})

export const CliRegistryLogins = Schema.Struct({
  logins: Schema.Array(CliRegistryLogin),
})

const CliRegistryLoginRelays = Schema.Union([
  Schema.Literal("all"),
  Schema.Array(InstanceId).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(1_000)
  ),
])

// The password's schema checks nothing, as a refusal would quote it: Hearth
// checks it, and names only what's wrong.
export const CliRegistryLoginRequest = Schema.Struct({
  // Left out, its username.
  name: Schema.optionalKey(CliInstanceName),
  registry: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(255)),
  username: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(255)),
  password: Schema.String,
  relays: CliRegistryLoginRelays,
})

/**
 * What of a login to change; each left out stays. Another username takes
 * its password with it. `relays` replaces the ones it had.
 */
export const CliRegistryLoginChange = Schema.Struct({
  name: Schema.optionalKey(CliInstanceName),
  username: Schema.optionalKey(
    Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(255))
  ),
  password: Schema.optionalKey(Schema.String),
  relays: Schema.optionalKey(CliRegistryLoginRelays),
})

/** A change's outcome: how many Apps stopped using the login by it. */
export const CliRegistryLoginChanged = Schema.Struct({
  id: CliRegistryLoginId,
  detachedApps: Schema.Number,
})

// An App's logins by ID, at most one for each registry.
const CliAppRegistryLogins = Schema.Array(CliRegistryLoginId).check(
  Schema.isMaxLength(MAXIMUM_APP_REGISTRY_LOGINS)
)

// A saved variable's identity and instructions only. Values stay in Hearth.
export const CliSavedVariables = Schema.Struct({
  variables: Schema.Array(
    Schema.Struct({
      id: CliSourceId,
      name: Schema.String,
      scope: Schema.Struct({
        kind: Schema.Literals(["personal", "group", "relay", "app", "tag"]),
        id: Schema.String,
        label: Schema.String,
      }),
      reference: Schema.String,
      notes: Schema.NullOr(Schema.String),
    })
  ),
})

/** A GitHub repository, owner/name, as the App page takes it. */
export const CliGitHubRepository = Schema.String.check(
  Schema.isPattern(GITHUB_REPOSITORY_NAME_PATTERN)
)

export const CliRepositories = Schema.Struct({
  repositories: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      defaultBranch: Schema.String,
      private: Schema.Boolean,
    })
  ),
})

const CliBranch = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(255)
)

/** The most characters an App's file sent whole holds. */
export const MAXIMUM_APP_FILE_LENGTH = 400_000

/** The most a Dockerfile saved in an App's configuration holds. */
export const MAXIMUM_APP_DOCKERFILE_LENGTH = 200_000

/**
 * A repository to make an App's source. What is left out is the source
 * saved now's: the GitHub source it reads through (or the caller's one
 * usable source), what it builds and where, whether pushes deploy, and its
 * branch while the repository is the same one; otherwise the repository's
 * default branch, a Dockerfile at the top, and every push deploys.
 */
export const CliAppSourceSave = Schema.Struct({
  repository: CliGitHubRepository,
  source: Schema.optionalKey(CliSourceId),
  branch: Schema.optionalKey(CliBranch),
  build: Schema.optionalKey(Schema.Literals(["dockerfile", "compose"])),
  path: Schema.optionalKey(
    Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1_024))
  ),
  autoDeploy: Schema.optionalKey(Schema.Boolean),
  // Deploys its branch's head once saved.
  deploy: Schema.Boolean,
})

export const CliAppSourceSaved = Schema.Struct({
  ...CliAppSource.fields,
  deployQueued: Schema.Boolean,
})

/** A port an App publishes on its Relay. */
export const CliAppPort = Schema.Struct({
  hostPort: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65_535 })),
  containerPort: Schema.Int.check(
    Schema.isBetween({ minimum: 1, maximum: 65_535 })
  ),
  protocol: Schema.Literals(["tcp", "udp"]),
})

/**
 * What an App runs and how, without its environment or the files it
 * mounts: of its Compose file and Dockerfile only how large each saved one
 * is. A setting its Brick or its Kiln file holds is changed there.
 */
export const CliAppConfig = Schema.Struct({
  deployed: DeployedApp,
  sourceType: Schema.Literals(["image", "dockerfile", "compose", "github"]),
  // The repository it deploys from; null unless it runs one.
  source: Schema.NullOr(CliAppSource),
  image: Schema.String,
  // Empty for the image's own.
  command: Schema.String,
  healthCheck: Schema.NullOr(Schema.String),
  ports: Schema.Array(CliAppPort),
  // Each saved file's length in characters; null when none is saved.
  composeLength: Schema.NullOr(Schema.Number),
  dockerfileLength: Schema.NullOr(Schema.Number),
  brick: Schema.NullOr(Schema.Struct({ name: Name })),
  kilnFile: Schema.NullOr(
    Schema.Struct({
      path: Schema.String,
      // What the file sets, which is changed in the repository.
      command: Schema.Boolean,
      healthCheck: Schema.Boolean,
      ports: Schema.Array(Schema.String),
    })
  ),
  // Whether its start command, health check and published ports are used
  // by what it runs: not by a Compose file, saved or from a repository,
  // whose services say their own. They stay saved for a single container.
  containerSettingsApply: Schema.Boolean,
  // The saved logins it pulls private images with; null to a caller who
  // can't configure it.
  registryLogins: Schema.NullOr(
    Schema.Array(
      Schema.Struct({
        id: CliRegistryLoginId,
        name: Name,
        registry: Schema.String,
      })
    )
  ),
})
export type CliAppConfig = typeof CliAppConfig.Type

/**
 * What of an App's configuration to change; each left out stays. What it
 * runs (`runs`) is an image, a Compose file or a Dockerfile, which becomes
 * what it deploys; a repository is saved as its source instead
 * (`PUT /instances/:id/source`). Its ports are changed one at a time
 * (`/instances/:id/ports`). Every change takes effect when it next deploys.
 */
export const CliAppConfigRequest = Schema.Struct({
  // Replaces the ones it uses; empty for none.
  registryLogins: Schema.optionalKey(CliAppRegistryLogins),
  runs: Schema.optionalKey(
    Schema.Union([
      Schema.Struct({
        image: Schema.String.check(
          Schema.isMinLength(1),
          Schema.isMaxLength(512)
        ),
      }),
      Schema.Struct({
        compose: Schema.String.check(
          Schema.isMinLength(1),
          Schema.isMaxLength(MAXIMUM_APP_FILE_LENGTH)
        ),
      }),
      Schema.Struct({
        dockerfile: Schema.String.check(
          Schema.isMinLength(1),
          Schema.isMaxLength(MAXIMUM_APP_DOCKERFILE_LENGTH)
        ),
      }),
    ])
  ),
  // Empty for the image's own.
  command: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(4_000))),
  // Null for none: the image's own, if it has one.
  healthCheck: Schema.optionalKey(
    Schema.NullOr(
      Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2_048))
    )
  ),
})

/** A variable of an App's environment, by its name. */
export const CliAppVariableName = Schema.String.check(
  Schema.isPattern(APP_ENVIRONMENT_NAME_PATTERN),
  Schema.isMaxLength(256)
)

/**
 * The variables an App's environment sets, by name and never with a value,
 * and whether its Kiln file set each: those are changed in its repository.
 * Only those who may configure the App are told them.
 */
export const CliAppEnvironment = Schema.Struct({
  variables: Schema.Array(
    Schema.Struct({ name: Schema.String, kilnFile: Schema.Boolean })
  ),
})

/**
 * Its variables' names after a change, and what the change did to each it
 * named: set to a new value, already that value, removed, or not set to be
 * removed. Names only, as everywhere.
 */
export const CliAppEnvironmentChanged = Schema.Struct({
  ...CliAppEnvironment.fields,
  set: Schema.Array(Schema.String),
  unchanged: Schema.Array(Schema.String),
  removed: Schema.Array(Schema.String),
  notSet: Schema.Array(Schema.String),
})

/**
 * Variables to set and to remove, each by its name, in the environment
 * saved when the change runs: every other line stays as it was written.
 * A value is plain text, on one line; it's never said back, not even in a
 * refusal, so its schema checks nothing that would quote it.
 */
export const CliAppEnvironmentRequest = Schema.Struct({
  set: Schema.Array(
    Schema.Struct({ name: CliAppVariableName, value: Schema.String })
  ).check(Schema.isMaxLength(1_024)),
  unset: Schema.Array(CliAppVariableName).check(Schema.isMaxLength(1_024)),
})

/**
 * A question of the Brick an App follows, its answer, and why that can't be
 * changed now (`lock`): null when it can. A sensitive answer is replaced
 * unseen, so there is never a `value` for one. `warning` is what changing it
 * does that can't be undone.
 */
export const CliAppBrickSetting = Schema.Struct({
  key: Schema.String,
  label: Schema.String,
  help: Schema.optionalKey(Schema.String),
  warning: Schema.optionalKey(Schema.String),
  type: CliBrickInput.fields.type,
  required: Schema.Boolean,
  sensitive: Schema.Boolean,
  options: Schema.optionalKey(Schema.Array(Schema.String)),
  value: Schema.optionalKey(
    Schema.Union([Schema.String, Schema.Number, Schema.Boolean])
  ),
  lock: Schema.NullOr(
    Schema.Literals([
      "group",
      "init",
      "kiln-file",
      "port",
      "revision",
      "storage",
    ])
  ),
})
export type CliAppBrickSetting = typeof CliAppBrickSetting.Type

/**
 * The Brick an App follows, null for none, and the questions it was
 * installed with; none when nothing could ever be changed. Only those who
 * may configure the App are told them.
 */
export const CliAppBrick = Schema.Struct({
  brick: Schema.NullOr(Schema.Struct({ name: Name })),
  settings: Schema.Array(CliAppBrickSetting),
})

export const CliAppBrickChanged = Schema.Struct({
  ...CliAppBrick.fields,
  // False when every answer already stood as it was given.
  changed: Schema.Boolean,
})

/**
 * Answers to give and to take away, each by its input's key. One taken away
 * goes back to its default. An answer may be a secret, so as with an
 * environment's its schema checks nothing that would quote it.
 */
export const CliAppBrickRequest = Schema.Struct({
  set: Schema.Array(
    Schema.Struct({ key: CliVariableName, value: Schema.String })
  ).check(Schema.isMaxLength(256)),
  unset: Schema.Array(CliVariableName).check(Schema.isMaxLength(256)),
})

/**
 * Whether an App follows the Kiln file in its repository, where the file
 * is, whether the request changed that (unfollowing an App that follows
 * none doesn't), and why the deployment asked for as it began to wasn't,
 * if it wasn't.
 */
export const CliAppKilnFile = Schema.Struct({
  following: Schema.Boolean,
  changed: Schema.Boolean,
  path: Schema.NullOr(Schema.String),
  deployError: Schema.NullOr(Schema.String),
})

const CliAppSources = {
  // The saved logins it pulls private images with, by ID.
  registryLogins: Schema.optionalKey(CliAppRegistryLogins),
  references: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        name: Schema.String,
        alias: Schema.String,
        field: Schema.String,
        sourceId: InstanceId,
      })
    )
  ),
  sharedVariables: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        name: Schema.String,
        sourceId: Schema.String.check(Schema.isUUID()),
      })
    )
  ),
}

/**
 * An App, from an App Brick, with a database it starts connected to (a new
 * one, named after it unless named, or one on its Relay), and, for a Brick
 * that builds a file, where the file is: a repository, read through one of
 * the caller's sources, or the file itself.
 */
export const CliCreateAppRequest = Schema.Struct({
  ...CliAppSources,
  alias: Schema.optionalKey(Schema.String),
  relayId: InstanceId,
  brick: CliBrick,
  name: CliInstanceName,
  // Deploy at creation unless false, independently of pushes.
  deploy: Schema.optionalKey(Schema.Boolean),
  variables: Schema.optionalKey(CliVariables),
  idempotencyKey: CliIdempotencyKey,
  database: Schema.optionalKey(
    Schema.Union([
      Schema.Struct({
        brick: CliBrick,
        name: Schema.optionalKey(CliInstanceName),
        variables: Schema.optionalKey(CliVariables),
        ...without("id"),
      }),
      Schema.Struct({ id: InstanceId, ...without("brick") }),
    ])
  ),
  source: Schema.optionalKey(
    Schema.Union([
      Schema.Struct({
        repository: CliGitHubRepository,
        // Left out, the caller's one usable source.
        source: Schema.optionalKey(CliSourceId),
        // Left out, the repository's default branch.
        branch: Schema.optionalKey(CliBranch),
        // Left out, where the Brick says its file is.
        path: Schema.optionalKey(
          Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1_024))
        ),
        // Deploys every push to its branch unless false.
        autoDeploy: Schema.optionalKey(Schema.Boolean),
        ...without("file"),
      }),
      Schema.Struct({
        file: Schema.String.check(
          Schema.isMinLength(1),
          Schema.isMaxLength(MAXIMUM_APP_FILE_LENGTH)
        ),
        ...without("repository"),
      }),
    ])
  ),
})

/**
 * An App from the Kiln file at the top of a repository, which says what it
 * builds and every setting it sets, so it takes no Brick. The file sets the
 * App up once (`init`), or every commit the App deploys is read again and
 * what the file says stays the App's (`follow`).
 */
export const CliCreateKilnFileAppRequest = Schema.Struct({
  ...CliAppSources,
  alias: Schema.optionalKey(Schema.String),
  relayId: InstanceId,
  name: CliInstanceName,
  repository: CliGitHubRepository,
  mode: Schema.Literals(["follow", "init"]),
  // Deploy at creation unless false, independently of pushes.
  deploy: Schema.optionalKey(Schema.Boolean),
  // Left out, the caller's one usable source.
  source: Schema.optionalKey(CliSourceId),
  // Left out, the repository's default branch.
  branch: Schema.optionalKey(CliBranch),
  // Deploys every push to its branch unless false.
  autoDeploy: Schema.optionalKey(Schema.Boolean),
  // The databases the file names that are ones already on its Relay, by
  // the key the file knows each by; the rest are made.
  databases: Schema.optionalKey(Schema.Record(CliKilnDatabaseKey, InstanceId)),
  // The App and the databases made with it are a group unless false.
  group: Schema.optionalKey(Schema.Boolean),
  idempotencyKey: CliIdempotencyKey,
})

/**
 * Made, whether or not its source could be saved, its first deployment
 * asked for, the routes its Kiln file says saved, or a group made: each
 * says why it wasn't. What was made or connected with it is answered by
 * the IDs that find each again.
 */
export const CliCreatedApp = Schema.Struct({
  alias: Schema.optionalKey(Schema.String),
  aliasWarning: Schema.optionalKey(Schema.String),
  tagWarning: Schema.optionalKey(Schema.String),
  id: InstanceId,
  name: Name,
  relayId: InstanceId,
  state: State,
  // The database it was made connected to; with several, the first its
  // Kiln file names. Null for none. Every one is in `databases`.
  databaseId: Schema.NullOr(InstanceId),
  // Every database it was made connected to: one made with it (`made`), or
  // one already on its Relay. `key` is what its Kiln file calls it; null
  // for an App made from a Brick.
  databases: Schema.Array(
    Schema.Struct({
      id: InstanceId,
      key: Schema.NullOr(Schema.String),
      made: Schema.Boolean,
    })
  ),
  // The volumes made for it, by ID, as `kiln volumes` names them.
  volumes: Schema.Array(Schema.Struct({ id: Schema.String, name: Name })),
  // The group it and the databases made with it were put in; null when
  // none was made, and with `groupError` when one couldn't be.
  groupId: Schema.NullOr(InstanceId),
  // The web routes its Kiln file says, as saved; none when `routeError`
  // says why, as `kiln domains` names them.
  routes: Schema.Array(
    Schema.Struct({
      hostname: Schema.String,
      path: Schema.NullOr(Schema.String),
    })
  ),
  deployError: Schema.NullOr(Schema.String),
  groupError: Schema.NullOr(Schema.String),
  routeError: Schema.NullOr(Schema.String),
  sourceError: Schema.NullOr(Schema.String),
})

/** A database, from one of Kiln's database Bricks. */
export const CliCreateDatabaseRequest = Schema.Struct({
  alias: Schema.optionalKey(Schema.String),
  relayId: InstanceId,
  brick: CliBrick,
  name: CliInstanceName,
  variables: Schema.optionalKey(CliVariables),
  // Each generated when left out.
  databaseName: Schema.optionalKey(
    Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(48))
  ),
  username: Schema.optionalKey(
    Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(32))
  ),
  idempotencyKey: CliIdempotencyKey,
})

export const CliCreatedDatabase = Schema.Struct({
  alias: Schema.optionalKey(Schema.String),
  aliasWarning: Schema.optionalKey(Schema.String),
  tagWarning: Schema.optionalKey(Schema.String),
  id: InstanceId,
  name: Name,
  relayId: InstanceId,
  state: State,
})

/**
 * What a database is connected to: each game server, App or other
 * database on its Relay that reaches it, among those the caller may read.
 * One that hasn't joined yet does when it next deploys (an App), or starts
 * or restarts (a game server or a database).
 */
export const CliDatabaseConnections = Schema.Struct({
  id: InstanceId,
  name: Name,
  connections: Schema.Array(
    Schema.Struct({
      kind: ResourceKind,
      id: InstanceId,
      name: Name,
      joined: Schema.Boolean,
    })
  ),
})
export type CliDatabaseConnections = typeof CliDatabaseConnections.Type

/**
 * A dump imported into a database: how many bytes its Relay received and
 * their SHA-256, which the dump sent can be checked against.
 */
export const CliDatabaseImported = Schema.Struct({
  id: InstanceId,
  bytes: Schema.Number,
  sha256: Schema.String,
})
export type CliDatabaseImported = typeof CliDatabaseImported.Type

/**
 * SQL to run against a database, as its viewer's console runs it: one
 * transaction, committed only with `write`, rolled back otherwise.
 */
export const CliDatabaseQueryRequest = Schema.Struct({
  sql: Schema.String.check(
    Schema.isMinLength(1),
    Schema.isMaxLength(DATABASE_BROWSER_MAX_QUERY_LENGTH)
  ),
  write: Schema.Boolean,
})

// A value as the database answered it. JSON has no 64-bit integers or
// bytes, so those are tagged: a blob is its first bytes, base64.
const CliDatabaseValue = Schema.Union([
  Schema.Null,
  Schema.Boolean,
  Schema.Number,
  Schema.String,
  Schema.Struct({ $bigint: Schema.String }),
  Schema.Struct({
    $blob: Schema.String,
    size: Schema.Number,
    truncated: Schema.Boolean,
  }),
])

/**
 * What SQL answered: the last statement's rows, at most 1,000 of them
 * (`truncated` when there were more), and the rows the statements changed,
 * or null when none reported a count. Its values are the database's own
 * data, which whoever may run SQL on it may read.
 */
export const CliDatabaseQueryResult = Schema.Struct({
  id: InstanceId,
  columns: Schema.Array(
    Schema.Struct({ name: Schema.String, type: Schema.NullOr(Schema.String) })
  ),
  rows: Schema.Array(Schema.Array(CliDatabaseValue)),
  truncated: Schema.Boolean,
  changes: Schema.NullOr(Schema.Number),
  durationMs: Schema.Number,
})
export type CliDatabaseQueryResult = typeof CliDatabaseQueryResult.Type

/**
 * A game server's startup: another Brick, which starts from its defaults
 * plus the variables given, or variables merged into the ones it has.
 * Limits are changed on their own (`PATCH /instances/:id/limits`).
 */
export const CliStartupRequest = Schema.Struct({
  brick: Schema.optionalKey(CliBrick),
  variables: Schema.optionalKey(CliVariables),
  // Started, or restarted, with it, unless false.
  start: Schema.optionalKey(Schema.Boolean),
})

export const CliConsoleRequest = Schema.Struct({
  command: Schema.String.check(
    Schema.isMinLength(1),
    Schema.isMaxLength(512),
    Schema.makeFilter(
      (value) => !/[\r\n]/u.test(value) && value.trim() !== "",
      {
        expected: "one line",
      }
    )
  ),
})

export const CliConsoleSent = Schema.Struct({ command: Schema.String })

/** An instance's status as a watch sends it; a game server is `running` once ready, `state` null when unknown. */
export const CliInstanceStatus = Schema.Struct({
  kind: Schema.Literals(["server", "app", "database", "gateway"]),
  id: InstanceId,
  name: Name,
  state: State,
  // What it was asked to be, for a kind that keeps one (a game server).
  desiredState: State,
  // Words its Relay wrote for it, such as a failure's cause.
  reason: Schema.NullOr(Schema.String),
  startedAt: Schema.NullOr(Timestamp),
  readyAt: Schema.NullOr(Timestamp),
  // An App's.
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
})
export type CliInstanceStatus = typeof CliInstanceStatus.Type

// The most one status takes, encoded.
export const cliInstanceStatusMaxBytes = 64 * 1024

/** A file's text, up to the 2 MiB a Relay edits. */
export const CliFileWriteRequest = Schema.Struct({
  path: CliFilePath.check(Schema.isMinLength(1)),
  content: Schema.String.check(Schema.isMaxLength(2 * 1024 * 1024)),
  // Its `modifiedAt` when read: refused if it changed since.
  expectedModifiedAt: Schema.optionalKey(Timestamp),
})

export const CliFileWritten = Schema.Struct({
  path: Schema.String,
  size: Schema.Number,
  modifiedAt: Timestamp,
})

/** A file the Relay downloads into the instance's files. */
export const CliUploadUrlRequest = Schema.Struct({
  path: CliFilePath.check(Schema.isMinLength(1)),
  url: Schema.String.check(
    Schema.isMaxLength(2_048),
    Schema.makeFilter(
      (value) => {
        if (!URL.canParse(value)) return false
        const url = new URL(value)
        return url.protocol === "https:" && !url.username && !url.password
      },
      { expected: "an HTTPS address without credentials" }
    )
  ),
})

export const CliFileUploaded = Schema.Struct({
  path: Schema.String,
  size: Schema.Number,
  sha256: Schema.String,
  modifiedAt: Timestamp,
})

const CliFileTarget = CliFilePath.check(Schema.isMinLength(1))

/** Files and folders to delete; a folder that isn't empty needs `recursive`. */
export const CliFilesDeleteRequest = Schema.Struct({
  paths: Schema.Array(CliFileTarget).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(500)
  ),
  recursive: Schema.Boolean,
  volume: Schema.optionalKey(CliVolumeName),
})

export const CliFilesDeleted = Schema.Struct({
  paths: Schema.Array(Schema.String),
})

/** A folder, with any missing folders above it. */
export const CliFolderRequest = Schema.Struct({
  path: CliFileTarget,
  volume: Schema.optionalKey(CliVolumeName),
})

export const CliFolderMade = Schema.Struct({ path: Schema.String })

/** Moves or renames a file or folder to a path nothing is at. */
export const CliFileMoveRequest = Schema.Struct({
  from: CliFileTarget,
  to: CliFileTarget,
  volume: Schema.optionalKey(CliVolumeName),
})

export const CliFileMoved = Schema.Struct({
  from: Schema.String,
  to: Schema.String,
})

/**
 * Backs up one target, as `GET /backups/targets` names it: a game server's
 * or a database's ID, or a Relay's for its Kiln platform, to a destination
 * or, with `storageId` null, the Relay's own disk.
 */
/**
 * What one backup request backs up, by the kind the CLI names: a game
 * server, a database or a Relay's Kiln platform by its ID; a volume by its
 * Relay's or App's ID and `volume`; or an App, which is each volume it
 * uses, a backup of its own.
 */
export const CliBackupRequest = Schema.Struct({
  kind: Schema.Literals(["server", "database", "platform", "volume", "app"]),
  targetId: InstanceId,
  volume: Schema.optionalKey(CliVolumeName),
  storageId: Schema.NullOr(InstanceId),
  mode: Schema.optionalKey(Schema.Literals(["full", "incremental"])),
  // For volumes: live, or with every App that uses one stopped meanwhile.
  consistency: Schema.optionalKey(Schema.Literals(["live", "stopped"])),
  name: Schema.String.check(
    Schema.isMinLength(1),
    Schema.isMaxLength(120)
  ).pipe(Schema.withDecodingDefaultKey(Effect.succeed("CLI backup"))),
})

export const CliBackupStarted = Schema.Struct({
  // The first, which stands for them; `backupIds` has every one.
  backupId: Schema.String,
  // Each backup the request started: one, or one for each of an App's
  // volumes.
  backupIds: Schema.Array(Schema.String),
  // Those among them that were already waiting to start, the same backups as
  // asked for, so no second ones were added.
  waiting: Schema.Array(
    Schema.Struct({ backupId: Schema.String, name: Schema.String })
  ),
  // False when the Relay is away: it takes the backup once it's back.
  relayAccepted: Schema.Boolean,
})

export const CliBackupsSynced = Schema.Struct({ synced: Schema.Literal(true) })

export const CliRestoreRequest = Schema.Struct({
  // A backup of what it replaces, kept on its Relay, taken first.
  safetyBackup: Schema.Boolean.pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(true))
  ),
  // Another game server or database of the backup's kind to restore into;
  // left out, the backup's own.
  to: Schema.optionalKey(InstanceId),
})

export const CliRestoreStarted = Schema.Struct({
  restoreTaskId: Schema.String,
  safetyBackupId: Schema.NullOr(Schema.String),
  relayAccepted: Schema.Boolean,
})

export const CliDownloadRequest = Schema.Struct({
  // For an incremental backup; left out, its target's usual one.
  format: Schema.optionalKey(
    Schema.Literals(["sql.gz", "sql.zst", "tar.gz", "tar.zst", "zip"])
  ),
  // Asked again while a snapshot's export is being prepared.
  poll: Schema.Boolean.pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(false))
  ),
})

/**
 * A link to download a backup from, for a few minutes, or, for a snapshot,
 * an export being prepared first: ask again until it's ready.
 */
export const CliBackupDownload = Schema.Union([
  Schema.Struct({ status: Schema.Literal("preparing"), taskId: Schema.String }),
  Schema.Struct({
    status: Schema.Literal("ready"),
    url: Schema.String,
    filename: Schema.String,
    expiresAt: Timestamp,
  }),
])

// The backup's ID, typed again.
export const CliBackupDeleteRequest = Schema.Struct({
  confirmation: Schema.String.check(Schema.isMaxLength(64)),
})

export const CliBackupDeleted = Schema.Struct({
  backupId: Schema.String,
  relayAccepted: Schema.Boolean,
})

// What a change to an instance's domains takes.

/** The label a web route is shown with beside its hostname. */
export const CliDomainLabel = Schema.String.check(
  Schema.isMaxLength(WEB_ROUTE_NAME_MAX_LENGTH)
)

/**
 * The URL a web route sends its visitors to instead of a port. Bounded
 * here; Hearth checks it as a route's redirect is saved.
 */
export const CliDomainRedirectTo = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(WEB_ROUTE_REDIRECT_MAX_LENGTH)
)

export const CliDomains = Schema.Struct({ domains: Schema.Array(CliDomain) })

/** Managed hostnames brought in line, including ones already current. */
export const CliDomainsSynced = Schema.Struct({ synced: Schema.Int })

/**
 * A domain's hostname. Bounded here; Hearth checks and normalizes it as a
 * web route's hostname is saved, refusing one that isn't a hostname.
 */
export const CliDomainHostname = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(253)
)

/**
 * The path a web route answers on, where several share its hostname,
 * checked by Hearth as a route's path is saved. Naming one to remove or
 * star, `none` (`NO_ROUTE_PATH`) is the route with no path.
 */
export const CliDomainPath = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(256)
)

const CliDomainPort = Schema.Int.check(
  Schema.isBetween({ minimum: 1, maximum: 65_535 })
)

const CliDomainService = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/u)
)

// What a web route takes beside where it answers and what it reaches, and
// whether its name goes through Cloudflare's proxy. Each left out is what
// a new route has, or what it had.
const routeOptions = {
  name: Schema.optionalKey(CliDomainLabel),
  www: Schema.optionalKey(CliDomainWww),
  httpsRedirect: Schema.optionalKey(Schema.Boolean),
  compress: Schema.optionalKey(Schema.Boolean),
  stripPrefix: Schema.optionalKey(Schema.Boolean),
  proxied: Schema.optionalKey(Schema.Boolean),
}

/**
 * A domain to add. A game server's is a join address, or with a port or a
 * redirect a web route; an App's a web route, to its one service unless
 * one is named; a database's a public name, whose first opens it at the
 * port given. A hostname left out is generated, for a join address or a
 * database's name. A route's options left out are a new route's, and its
 * name's proxy stays as it is.
 */
export const CliDomainRequest = Schema.Struct({
  deferCertificate: Schema.optionalKey(Schema.Boolean),
  hostname: Schema.optionalKey(CliDomainHostname),
  port: Schema.optionalKey(CliDomainPort),
  service: Schema.optionalKey(CliDomainService),
  path: Schema.optionalKey(CliDomainPath),
  primary: Schema.optionalKey(Schema.Boolean),
  ...routeOptions,
  // A redirect has no port; kept permanent and with its path unless asked.
  redirect: Schema.optionalKey(
    Schema.Struct({
      to: CliDomainRedirectTo,
      permanent: Schema.optionalKey(Schema.Boolean),
      preservePath: Schema.optionalKey(Schema.Boolean),
    })
  ),
})

/**
 * A change to one domain: what it names changes, and the rest stays. A
 * redirect given is merged into the one it has (a route that has none
 * needs `to`) and takes its port away; null makes it serve a port again.
 */
export const CliDomainUpdateRequest = Schema.Struct({
  port: Schema.optionalKey(CliDomainPort),
  service: Schema.optionalKey(CliDomainService),
  ...routeOptions,
  redirect: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({
        to: Schema.optionalKey(CliDomainRedirectTo),
        permanent: Schema.optionalKey(Schema.Boolean),
        preservePath: Schema.optionalKey(Schema.Boolean),
      })
    )
  ),
})

export const CliDomainRemoved = Schema.Struct({
  removed: Schema.Literal(true),
})

// An instance's ports, as its Network page lists them. A game server's are
// its game port, those its Brick opens, and those added to it; an App's are
// those it publishes on its Relay.

export const CliPortProtocol = Schema.Literals(["tcp", "udp", "both"])

export const CliPort = Schema.Struct({
  // How a change names it: a game server's allocation ID (`primary`,
  // `brick-…`, or eight hex digits), or an App's public port and protocol
  // (`8080-tcp`).
  id: Schema.String,
  // A game server's port's name; an App's ports have none.
  name: Schema.NullOr(Schema.String),
  // A game server's game port, one its Brick opens, or one added to it; a
  // port an App publishes.
  kind: Schema.Literals(["primary", "brick", "custom", "published"]),
  // Null for a game port that isn't configured.
  internalPort: Schema.NullOr(Schema.Number),
  // Null until it has one, as a game port pending a restart.
  externalPort: Schema.NullOr(Schema.Number),
  protocol: Schema.NullOr(CliPortProtocol),
  // Where players reach a game server's: its Relay's public address and its
  // public port. Null for an App's.
  address: Schema.NullOr(Schema.String),
  // Open while it is published and running. A game port assigned while the
  // game server ran opens when it next restarts; an App's saved since it
  // last deployed waits for its next deploy, and `unknown` is an App's
  // whose Relay didn't say.
  status: Schema.Literals([
    "open",
    "stopped",
    "pending-restart",
    "not-configured",
    "pending-deploy",
    "unknown",
  ]),
})
export type CliPort = typeof CliPort.Type

export const CliPorts = Schema.Struct({ ports: Schema.Array(CliPort) })

/**
 * One port: a game server's by its allocation ID, or by its name where
 * only one has it; an App's by its public port and protocol (`8080-tcp`),
 * or by its public port alone where only one protocol publishes it.
 * Bounded here; Hearth finds it among the instance's.
 */
export const CliPortName = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(64)
)

const CliPortNumber = Schema.Int.check(
  Schema.isBetween({ minimum: 1, maximum: 65_535 })
)

// A game server's port's name, trimmed and checked by Hearth as its Relay
// keeps it.
const CliPortLabel = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(MAXIMUM_PORT_NAME_LENGTH)
)

/**
 * A port to add: TCP unless a protocol is given. A game server's is named,
 * at the public port asked for or one its Relay picks. An App's has no
 * name, is TCP or UDP, and is published on its internal port unless a
 * public port is given. A field its kind doesn't take is refused.
 */
export const CliPortRequest = Schema.Struct({
  name: Schema.optionalKey(CliPortLabel),
  internalPort: CliPortNumber,
  protocol: Schema.optionalKey(CliPortProtocol),
  externalPort: Schema.optionalKey(CliPortNumber),
})

/**
 * What changes of a port; one left out stays. Of a game server's, only the
 * game port's public port moves, and its name stays Default Server. An
 * App's has no name to change.
 */
export const CliPortUpdateRequest = Schema.Struct({
  name: Schema.optionalKey(CliPortLabel),
  internalPort: Schema.optionalKey(CliPortNumber),
  protocol: Schema.optionalKey(CliPortProtocol),
  externalPort: Schema.optionalKey(CliPortNumber),
})

/** An instance's ports changed, and the port as the change left it. */
export const CliPortChange = Schema.Struct({
  instance: CliInstanceChange,
  // None once it's removed.
  port: Schema.NullOr(CliPort),
  // A game server's game port was assigned while it ran: it opens once it
  // restarts.
  restartRequired: Schema.Boolean,
  // The change restarted the running game server to apply it, which is
  // under way; nothing is left to do, unlike `restartRequired`.
  restarting: Schema.Boolean,
  // An App's ports are published as saved when it next deploys.
  deployRequired: Schema.Boolean,
  // False when the port already stood as asked, and nothing was saved.
  changed: Schema.Boolean,
})
export type CliPortChange = typeof CliPortChange.Type

// Groups: a named set of game servers, Apps and databases, on any Relay
// (docs/instances.md). Each instance is in one group at most, and a group
// ends when its last member leaves it.

/** Most instances one change to a group names, as Hearth takes them. */
export const MAXIMUM_CLI_GROUPED = 64

const CliGroupName = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(120)
)

const CliGroupedIds = Schema.Array(InstanceId).check(
  Schema.isMinLength(1),
  Schema.isMaxLength(MAXIMUM_CLI_GROUPED)
)

/** A member of a group, among those the caller may read. */
export const CliGroupMember = Schema.Struct({
  id: InstanceId,
  kind: ResourceKind,
  // Null for one whose name Hearth doesn't know yet.
  name: Schema.NullOr(Name),
  relayId: InstanceId,
})

const groupFields = {
  id: InstanceId,
  name: Name,
  // The Brick that made it, as an HTTPS URL without its credentials, query
  // or fragment; null for one a person made.
  brick: Schema.NullOr(Schema.String),
  // Members the caller may not read, so isn't shown.
  hidden: Schema.Number,
}

/** Every group with a member the caller may read. */
export const CliGroups = Schema.Struct({
  groups: Schema.Array(
    Schema.Struct({ ...groupFields, members: Schema.Array(CliGroupMember) })
  ),
})
export type CliGroups = typeof CliGroups.Type

/** One group, and what the caller may do with it and each member. */
export const CliGroupInfo = Schema.Struct({
  ...groupFields,
  members: Schema.Array(
    Schema.Struct({ ...CliGroupMember.fields, canRemove: Schema.Boolean })
  ),
  // Renaming takes changing every member; deleting, deleting every one.
  canRename: Schema.Boolean,
  canDelete: Schema.Boolean,
})
export type CliGroupInfo = typeof CliGroupInfo.Type

/**
 * A group of instances the caller has, by their IDs; each leaves any group
 * it was in.
 */
export const CliGroupCreateRequest = Schema.Struct({
  name: CliGroupName,
  members: CliGroupedIds,
  idempotencyKey: CliIdempotencyKey,
})

/** Instances put in a group, by their IDs; each leaves any group it was in. */
export const CliGroupMembersRequest = Schema.Struct({
  members: CliGroupedIds,
})

/** Some of a group's members, moved to a new group of their own. */
export const CliGroupSplitRequest = Schema.Struct({
  name: CliGroupName,
  members: CliGroupedIds,
  idempotencyKey: CliIdempotencyKey,
})

export const CliGroupRenameRequest = Schema.Struct({ name: CliGroupName })

/**
 * Deleting a group, as Hearth asks it: its name typed and the account
 * password. The members named in `delete` are deleted with it; the rest
 * stay, in no group.
 */
export const CliGroupDeleteRequest = Schema.Struct({
  ...confirmed,
  delete: Schema.optionalKey(
    Schema.Array(InstanceId).check(Schema.isMaxLength(MAXIMUM_CLI_GROUPED))
  ),
})

/** One member taken out; `ended` when it was the last, which ends it. */
export const CliGroupMemberRemoved = Schema.Struct({
  id: InstanceId,
  instanceId: InstanceId,
  ended: Schema.Boolean,
})

/**
 * The group split off, and the one it left; `ended` when every member
 * left, which ends that one.
 */
export const CliGroupSplit = Schema.Struct({
  group: CliGroupInfo,
  from: InstanceId,
  ended: Schema.Boolean,
})

export const CliGroupRenamed = Schema.Struct({ id: InstanceId, name: Name })

/** Deleted, with how many members' own deletions it started. */
export const CliGroupDeleted = Schema.Struct({
  deleted: Schema.Literal(true),
  deleting: Schema.Number,
})
