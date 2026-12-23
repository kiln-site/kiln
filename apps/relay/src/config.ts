import { readFileSync } from "node:fs"
import { Resolver } from "node:dns/promises"
import { isIP } from "node:net"
import { hostname } from "node:os"
import {
  Config,
  ConfigProvider,
  Effect,
  Option,
  Redacted,
  Result,
} from "effect"

import { ramInBytes } from "./docker-container-spec.js"

import type {
  BrickReadiness,
  RelayInstancePortAllocation,
  RelayInstancePortProtocol,
  RelayJoinLink,
  ResourceLimits,
} from "@workspace/contracts"
import {
  containerLogLimitSetting,
  DEFAULT_CONTAINER_LOG_LIMIT,
  DEFAULT_NETWORK_POOL,
  networkPoolSetting,
  decodeRecoveryCode,
  decodeRelayJoinLink,
  isKilnInstallationId,
  kilnGitRepositoryRawUrl,
  kilnDesktopImage,
  resolveKilnGitRepository,
} from "@workspace/contracts"
import {
  environmentSettings,
  integer,
  matching,
  oneOf,
  port as tcpPort,
  readSetting,
  text,
} from "@workspace/contracts/settings"

export interface RelayInstanceConfig {
  brickFormat?: string
  brickId?: string
  brickConsoleStopCommands?: ReadonlyArray<string>
  brickKind?: "game-server" | "database" | "app"
  brickType?: string
  brickConsoleCompletion?: boolean
  brickNetworkMode?: "direct" | "minecraft-backend"
  brickPrimaryPort?: number
  brickPrimaryPortProtocol?: RelayInstancePortProtocol
  brickReadiness?: BrickReadiness
  brickSupportsSrv?: boolean
  brickSource?: string
  brickSnapshotSha256?: string
  connectAddress: string
  directory: string
  // The server's folder on the Relay's host, its /server bind mount's source.
  hostDirectory?: string
  game: string
  id: string
  implementation: string
  javaVersion: string
  limits: ResourceLimits
  name: string
  ports: Array<RelayInstancePortAllocation>
  publicHost?: string
  publicPort?: number
  service: string
  variables?: Record<string, boolean | number | string>
  version: string
  managedByRelay: boolean
}

export type RelayTlsMode = "development" | "external" | "managed"
/**
 * `node` runs game servers, Apps, and databases for a Hearth. `platform` also
 * installs and runs Kiln itself on this host: Hearth, its database, and its
 * cache. See platform.ts.
 */
export type RelayMode = "node" | "platform"
export type RelayProxyMode = "coolify" | "hearth" | "none" | "traefik"
/**
 * What serves Hearth in platform mode, beside its own published port:
 * bundled Traefik with HTTPS, Coolify's Traefik, or nothing.
 */
export type RelayPlatformProxy = "coolify" | "none" | "traefik"

export interface RelayPlatformEdge {
  /** The host in `KILN_URL`: a domain, or an IP address. */
  readonly host: string
  /** Kiln's network, which Traefik joins to reach Hearth. */
  readonly network: string
  readonly upstream: string
}
export type RelayGameHostSource = "configured" | "public_ip" | "relay"

/**
 * A Hearth that proved the container it runs in, the client it connected
 * as (older records don't say), and what it found beside it then: the database and cache its DB_HOST and CACHE_HOST reached, the
 * database it uses (DB_NAME), and a digest of each secret in its
 * BETTER_AUTH_SECRETS. Coolify removes Hearth's container when it stops
 * Hearth and recreates it under a new ID, so these find Kiln's services,
 * and a Hearth that hasn't connected yet, without it.
 */
export interface ProvenHearth {
  readonly cache: ProvenContainer | null
  readonly clientId?: string
  readonly containerId: string
  readonly database: ProvenContainer | null
  readonly databaseName: string | null
  readonly installationId: string
  readonly secretDigests: ReadonlyArray<string>
}

/**
 * A container by name, and where it keeps its data: each volume
 * (`volume:<name>`) or host folder (`bind:<path>`) and the path it's
 * mounted at. One recreated under the name is only taken for it with the
 * same data in the same places.
 */
export interface ProvenContainer {
  readonly mounts: ReadonlyArray<{
    readonly destination: string
    readonly source: string
  }>
  readonly name: string
}

export interface RelayConfig {
  checksPublicRoute: boolean
  advertisedHost: string
  advertisedHostInferred: boolean
  backupTimeoutMs: number
  brickCatalogUrl: string
  bootstrapToken: Redacted.Redacted<string> | null
  browserOrigin: string
  // From KILN_RELAY_JOIN: the join link from Hearth's Add Relay dialog this
  // Relay pairs with Hearth by (effect/join.ts). It holds a secret.
  join: Redacted.Redacted<RelayJoinLink> | null
  browserLimits: {
    fileReplayEntries: number
    outboxBytes: number
    outboxMessages: number
    pendingFileAuthentications: number
    pendingHandshakes: number
    pendingHandshakesPerIp: number
    sessions: number
    sessionsPerInstance: number
    sessionsPerUser: number
    sessionsPerUserInstance: number
    sublimitsEnforced: boolean
  }
  canProvisionInstances: boolean
  coolifyPublicOrigin: string | null
  connectDomain: string
  connectPort: number
  directBrowserOrigin: string
  directPublicPort: number
  discoveredPublicIp: string | null
  /** Whether a Relay given no host looks up its public IP to advertise. */
  discoversPublicIp: boolean
  dockerSocket: string
  dataDirectory: string
  // Whether Hearth may open shells on, and browse the files of, the host the
  // Relay runs on. Docker access already amounts to root there; this lets an
  // operator keep it out of the panel.
  hostAccess: boolean
  /**
   * The memory to leave for Kiln and the OS, from
   * KILN_RELAY_RESERVED_MEMORY, or null for the default.
   */
  reservedMemoryBytes: number | null
  /** Whether workloads run under a memory limit on the node. */
  workloadMemoryLimit: boolean
  /** The voxl image that streams the node's desktop. */
  desktopImage: string
  /** Where a Relay in Docker on a Mac reaches the Mac's Screen Sharing. */
  screenSharingAddress: { readonly host: string; readonly port: number }
  networkPool: string
  /** How much of its logs each container keeps, or `docker`. */
  containerLogLimit: string
  // Where the host's filesystem is mounted; Files are off when it isn't.
  hostRootDirectory: string
  gameHost: string
  gamePortRange: {
    end: number
    start: number
  }
  gameHostSource: RelayGameHostSource
  gitRepository: string
  healthPort: number
  host: string
  // From KILN_INSTALLATION_ID, or else the ID Hearth gave this Relay, which
  // it saves and loads at startup.
  installationId: string | null
  // Whether KILN_INSTALLATION_ID set it, so Hearth's ID doesn't replace it.
  installationIdConfigured: boolean
  /**
   * The Hearth that last proved the container it runs in, which the Relay
   * saves and loads at startup. While it's for this installation, Kiln's
   * services deployed without Kiln's labels, as Coolify does, are found
   * from it.
   */
  provenHearth: ProvenHearth | null
  managedLabel: string
  mclogsApiUrl: string
  mode: RelayMode
  /**
   * The Relay's own container, from KILN_RELAY_CONTAINER, for when platform
   * mode can't identify it from its mounts (Podman, Docker in Docker).
   */
  selfContainer: string | null
  // The Syft binary the Relay inventories its host and images with, in its
  // own image, where its helpers run it too.
  /** restic, as its helpers find it too. */
  resticPath: string
  syftPath: string
  /** The gate a public database's port goes through, in the Relay's image. */
  databaseGatePath: string
  serverIdLabel: string
  nodeId: string
  nodeName: string
  port: number
  // KILN_PLATFORM_BACKUP_KEY, which only starts a Kiln's key, or the key of
  // the Kiln this Relay installed. See `platform-backup-key.ts`.
  platformBackupKey: Redacted.Redacted<string> | null
  /**
   * The database platform backups use when Hearth's sits on a MySQL it
   * shares, as development stacks do, which no label or proof can name.
   */
  platformDatabase: { container: string; name: string } | null
  /**
   * Hearth behind bundled Traefik, by the host people open it at; set from
   * the installation record once platform mode starts.
   */
  platformEdge: RelayPlatformEdge | null
  platformProxy: RelayPlatformProxy
  publicPort: number
  proxyMode: RelayProxyMode
  resourceNamespace: string | null
  rootDirectory: string
  runtimeRecovery: {
    initialDelayMs: number
    maxRetries: number
    stabilityMs: number
  }
  sftpDevAuthentication: boolean
  sftpPort: number
  tlsCertificatePath: string | null
  tlsKeyPath: string | null
  tlsMode: RelayTlsMode
  /** An ACME directory other than Let's Encrypt's, such as its staging one. */
  traefikAcmeCaServer: string | null
  traefikAcmeEmail: string | null
  traefikImage: string
}

export function loadConfig(
  configuredEnvironment: NodeJS.ProcessEnv = process.env
): RelayConfig {
  const mode = readSetting(
    oneOf(
      "KILN_RELAY_MODE",
      ["node", "platform"],
      "KILN_RELAY_MODE must be node or platform"
    ).pipe(Config.withDefault("node")),
    environmentSettings(configuredEnvironment)
  )
  const environment =
    mode === "platform"
      ? platformEnvironment(configuredEnvironment)
      : configuredEnvironment
  const settings = environmentSettings(environment)
  const read: Read = (config) => readSetting(config, settings)
  const production =
    read(Config.String("NODE_ENV").pipe(Config.withDefault(""))) ===
    "production"
  const dataDirectory = read(
    text("KILN_RELAY_DATA_DIR").pipe(Config.withDefault("/data"))
  )
  const proxyMode = read(
    oneOf(
      "KILN_RELAY_PROXY",
      ["none", "hearth", "traefik", "coolify"],
      "KILN_RELAY_PROXY must be none, hearth, traefik, or coolify"
    ).pipe(Config.withDefault("none"))
  )
  const port = read(tcpPort("KILN_RELAY_PORT").pipe(Config.withDefault(4100)))
  const sftpPort = read(
    tcpPort("KILN_RELAY_SFTP_PORT").pipe(Config.withDefault(2022))
  )
  const healthPort = read(healthPortSetting)
  if (healthPort === port || healthPort === sftpPort) {
    throw new Error(
      "KILN_RELAY_HEALTH_PORT must differ from KILN_RELAY_PORT and KILN_RELAY_SFTP_PORT"
    )
  }
  const configuredHost = read(optionalText("KILN_RELAY_HOST"))
  const coolifyPublicOrigin = relayCoolifyPublicOrigin(
    environment,
    read,
    configuredHost,
    port
  )
  if (proxyMode === "coolify" && !coolifyPublicOrigin && !configuredHost) {
    throw new Error(
      "Coolify proxy mode requires KILN_RELAY_HOST or a Coolify-provided public URL"
    )
  }
  const advertisedHost =
    configuredHost ||
    (coolifyPublicOrigin ? new URL(coolifyPublicOrigin).hostname : null) ||
    hostname() ||
    "localhost"
  const configuredGameHost = read(optionalText("KILN_RELAY_GAME_HOST"))
  const gameHostSource: RelayGameHostSource = !configuredGameHost
    ? "relay"
    : configuredGameHost.toLowerCase() === "public-ip"
      ? "public_ip"
      : "configured"
  const gameHost =
    configuredGameHost && configuredGameHost.toLowerCase() !== "public-ip"
      ? configuredGameHost
      : advertisedHost
  const directPublicPort = read(
    tcpPort("KILN_RELAY_PUBLIC_PORT").pipe(Config.withDefault(port))
  )
  const publicPort =
    proxyMode === "traefik" || proxyMode === "coolify"
      ? coolifyPublicOrigin
        ? effectiveUrlPort(new URL(coolifyPublicOrigin))
        : 443
      : directPublicPort
  const tlsCertificatePath = read(optionalText("KILN_RELAY_TLS_CERT_FILE"))
  const tlsKeyPath = read(optionalText("KILN_RELAY_TLS_KEY_FILE"))
  const tlsMode = read(
    oneOf(
      "KILN_RELAY_TLS_MODE",
      ["development", "external", "managed"],
      "KILN_RELAY_TLS_MODE must be development, external, or managed"
    ).pipe(Config.withDefault(production ? "managed" : "development"))
  )
  if (tlsMode === "development" && production) {
    throw new Error("Development Relay TLS cannot be used in production")
  }
  if (tlsMode === "external" && (!tlsCertificatePath || !tlsKeyPath)) {
    throw new Error(
      "External Relay TLS requires KILN_RELAY_TLS_CERT_FILE and KILN_RELAY_TLS_KEY_FILE"
    )
  }
  const installationId = read(
    matching(
      "KILN_INSTALLATION_ID",
      isKilnInstallationId,
      "KILN_INSTALLATION_ID must use 1-120 letters, numbers, dots, underscores, or hyphens"
    ).pipe(Config.withDefault(null))
  )
  const resourceNamespace = read(
    dockerIdentifier("KILN_RELAY_RESOURCE_NAMESPACE")
  )
  const directBrowserOrigin = relayBrowserOrigin(
    tlsMode,
    advertisedHost,
    directPublicPort
  )
  const gitRepository = resolveKilnGitRepository(
    read(
      text("KILN_GIT_REPO").pipe(
        Config.orElse(() => text("KILN_DEFAULT_GIT_REPO")),
        Config.withDefault(undefined)
      )
    )
  )
  // Hearth owns active catalogs. Preserve only the old local file URL so
  // already-provisioned file-backed instances can be read during upgrades.
  const legacyFileCatalogUrl = URL.parse(
    read(text("KILN_BRICKS_CATALOG_URL").pipe(Config.withDefault("")))
  )
  const sftpDevAuthentication = read(
    trueOrFalse("KILN_RELAY_SFTP_DEV_AUTH", !production)
  )
  if (sftpDevAuthentication && production) {
    throw new Error("Development SFTP authentication cannot run in production")
  }
  return {
    advertisedHost,
    advertisedHostInferred: !configuredHost && !coolifyPublicOrigin,
    backupTimeoutMs:
      read(
        integer("KILN_BACKUP_TIMEOUT", {
          minimum: 1,
          maximum: Number.MAX_SAFE_INTEGER,
          message: "KILN_BACKUP_TIMEOUT must be a positive integer",
        }).pipe(Config.withDefault(60))
      ) * 60_000,
    brickCatalogUrl:
      legacyFileCatalogUrl?.protocol === "file:"
        ? legacyFileCatalogUrl.href
        : kilnGitRepositoryRawUrl(gitRepository, "apps/bricks/index.yml"),
    bootstrapToken: bootstrapToken(read),
    join: read(joinLink),
    browserOrigin:
      proxyMode === "traefik"
        ? `https://${formatUrlHost(advertisedHost)}`
        : proxyMode === "coolify"
          ? (coolifyPublicOrigin ?? `https://${formatUrlHost(advertisedHost)}`)
          : directBrowserOrigin,
    browserLimits: relayBrowserLimits(read),
    // The installer sets it on a Relay it added connecting to Hearth by
    // default, not on one someone asked to keep that way.
    checksPublicRoute:
      read(optionalText("KILN_RELAY_PUBLIC_ROUTE")) === "check",
    canProvisionInstances: read(
      trueOrFalse("KILN_RELAY_ALLOW_PROVISIONING", true)
    ),
    coolifyPublicOrigin,
    connectDomain: "test",
    connectPort: 25_565,
    directBrowserOrigin,
    directPublicPort,
    discoveredPublicIp: null,
    discoversPublicIp: read(trueOrFalse("KILN_RELAY_DISCOVER_PUBLIC_IP", true)),
    dockerSocket: "/var/run/docker.sock",
    dataDirectory,
    hostAccess: read(trueOrFalse("KILN_RELAY_HOST_ACCESS", true)),
    reservedMemoryBytes: read(reservedMemory),
    workloadMemoryLimit: read(
      trueOrFalse("KILN_RELAY_WORKLOAD_MEMORY_LIMIT", true)
    ),
    desktopImage: read(
      text("KILN_RELAY_DESKTOP_IMAGE").pipe(
        Config.withDefault(kilnDesktopImage(gitRepository))
      )
    ),
    screenSharingAddress: read(screenSharingAddress),
    containerLogLimit: read(
      containerLogLimitSetting.pipe(
        Config.withDefault(DEFAULT_CONTAINER_LOG_LIMIT)
      )
    ),
    networkPool: read(
      networkPoolSetting.pipe(Config.withDefault(DEFAULT_NETWORK_POOL))
    ),
    hostRootDirectory: read(
      text("KILN_RELAY_HOST_ROOT").pipe(Config.withDefault("/host"))
    ),
    gameHost,
    gamePortRange: read(gamePortRange),
    gameHostSource,
    gitRepository,
    healthPort,
    host: read(
      text("KILN_RELAY_BIND_HOST").pipe(Config.withDefault("0.0.0.0"))
    ),
    installationId,
    installationIdConfigured: installationId !== null,
    provenHearth: null,
    managedLabel: "kiln.relay.managed=true",
    mclogsApiUrl: read(
      text("MCLOGS_API_URL").pipe(
        Config.withDefault("https://api.mclo.gs/1/log")
      )
    ),
    mode,
    selfContainer: read(optionalText("KILN_RELAY_CONTAINER")),
    resticPath: read(
      text("KILN_RELAY_RESTIC_PATH").pipe(Config.withDefault("restic"))
    ),
    syftPath: read(
      text("KILN_RELAY_SYFT_PATH").pipe(
        Config.withDefault("/usr/local/bin/syft")
      )
    ),
    databaseGatePath: read(
      text("KILN_RELAY_DATABASE_GATE_PATH").pipe(
        Config.withDefault("/usr/local/bin/kiln-database-gate")
      )
    ),
    nodeId: "kiln-relay",
    nodeName: read(text("KILN_RELAY_NAME").pipe(Config.withDefault(""))),
    port,
    platformBackupKey: read(platformBackupKey),
    platformDatabase: platformDatabase(read),
    platformEdge: null,
    platformProxy:
      mode === "platform"
        ? read(
            oneOf(
              "KILN_PLATFORM_PROXY",
              ["none", "traefik", "coolify"],
              "KILN_PLATFORM_PROXY must be none, traefik, or coolify"
            ).pipe(Config.withDefault("none"))
          )
        : "none",
    publicPort,
    proxyMode,
    resourceNamespace,
    rootDirectory: `${dataDirectory}/instances`,
    runtimeRecovery: {
      initialDelayMs:
        read(
          integer("KILN_RELAY_CRASH_RETRY_DELAY_SECONDS", {
            minimum: 0,
            maximum: 300,
          }).pipe(Config.withDefault(5))
        ) * 1_000,
      maxRetries: read(
        integer("KILN_RELAY_CRASH_RETRY_LIMIT", {
          minimum: 0,
          maximum: 10,
        }).pipe(Config.withDefault(2))
      ),
      stabilityMs:
        read(
          integer("KILN_RELAY_CRASH_STABILITY_SECONDS", {
            minimum: 15,
            maximum: 3_600,
          }).pipe(Config.withDefault(300))
        ) * 1_000,
    },
    serverIdLabel: "kiln.server.id",
    sftpDevAuthentication,
    sftpPort,
    tlsCertificatePath,
    tlsKeyPath,
    tlsMode,
    traefikAcmeCaServer: read(acmeCaServer),
    traefikAcmeEmail: read(optionalText("KILN_RELAY_ACME_EMAIL")),
    traefikImage: read(traefikImage),
  }
}

/** Reads one setting, throwing an error that names its variable. */
type Read = <A>(config: Config.Config<A>) => A

/**
 * The Relay's own environment as it is at each read, for settings read
 * outside `loadConfig`.
 */
const processSettings: ConfigProvider.ConfigProvider = environmentSettings(
  process.env
)

/** Reads a setting from the Relay's own environment now. */
function processSetting<A>(config: Config.Config<A>): A {
  return readSetting(config, processSettings)
}

/** The Relay's own container ID: Docker names a container's host after it. */
export function relayContainerId(): string | null {
  return processSetting(optionalText("HOSTNAME"))
}

function optionalText(name: string): Config.Config<string | null> {
  return text(name).pipe(Config.withDefault(null))
}

// Exactly true or false, as the Relay has always read its switches.
function trueOrFalse(name: string, fallback: boolean): Config.Config<boolean> {
  return matching(
    name,
    (value) => value === "true" || value === "false",
    (value) => `Expected true or false, received ${value}`
  ).pipe(
    Config.map((value) => value === "true"),
    Config.withDefault(fallback)
  )
}

// The image's native healthcheck parses this too; accept only plain digits
// so both always agree on the port.
const healthPortSetting = matching(
  "KILN_RELAY_HEALTH_PORT",
  (value) =>
    /^\d+$/u.test(value) && Number(value) <= 65_535 && Number(value) >= 1,
  "KILN_RELAY_HEALTH_PORT must be a valid TCP port"
).pipe(Config.map(Number), Config.withDefault(4101))

/**
 * A Relay that hosts Kiln is reached by Hearth on Kiln's own Docker network,
 * under this name, which its certificate is issued for. Browsers reach it
 * through Hearth, so it needs no public address of its own.
 */
export const PLATFORM_RELAY_HOST = "kiln-relay"

function platformEnvironment(
  environment: NodeJS.ProcessEnv
): NodeJS.ProcessEnv {
  const settings = environmentSettings(environment)
  const host = readSetting(
    text("KILN_RELAY_HOST").pipe(Config.withDefault(PLATFORM_RELAY_HOST)),
    settings
  )
  if (isIP(host)) {
    throw new Error(
      "With KILN_RELAY_MODE=platform, KILN_RELAY_HOST must be a hostname: Hearth reaches the Relay by that name on Kiln's network"
    )
  }
  return {
    ...environment,
    KILN_RELAY_HOST: host,
    KILN_RELAY_PROXY: readSetting(
      text("KILN_RELAY_PROXY").pipe(Config.withDefault("hearth")),
      settings
    ),
  }
}

function relayBrowserLimits(read: Read) {
  const limit = (
    name: string,
    fallback: number,
    minimum: number,
    maximum: number
  ) => {
    const value = read(
      integer(name, { minimum, maximum }).pipe(Config.withDefault(fallback))
    )
    // A default must also fit under a lower limit it depends on.
    if (value > maximum) {
      throw new Error(
        `${name} must be an integer from ${minimum} to ${maximum}`
      )
    }
    return value
  }
  const sessions = limit("KILN_RELAY_BROWSER_SESSIONS_MAX", 512, 1, 100_000)
  const sessionsPerInstance = limit(
    "KILN_RELAY_BROWSER_SESSIONS_PER_INSTANCE_MAX",
    256,
    1,
    sessions
  )
  const sessionsPerUser = limit(
    "KILN_RELAY_BROWSER_SESSIONS_PER_USER_MAX",
    64,
    1,
    sessions
  )
  const sessionsPerUserInstance = limit(
    "KILN_RELAY_BROWSER_SESSIONS_PER_USER_INSTANCE_MAX",
    16,
    1,
    Math.min(sessionsPerInstance, sessionsPerUser)
  )
  const pendingHandshakes = limit(
    "KILN_RELAY_BROWSER_PENDING_HANDSHAKES_MAX",
    64,
    1,
    10_000
  )
  return {
    fileReplayEntries: limit(
      "KILN_RELAY_BROWSER_FILE_REPLAYS_MAX",
      65_536,
      1,
      1_000_000
    ),
    outboxBytes: limit(
      "KILN_RELAY_BROWSER_OUTBOX_BYTES_MAX",
      2 * 1024 * 1024,
      64 * 1024,
      64 * 1024 * 1024
    ),
    outboxMessages: limit(
      "KILN_RELAY_BROWSER_OUTBOX_MESSAGES_MAX",
      256,
      8,
      16_384
    ),
    pendingFileAuthentications: limit(
      "KILN_RELAY_BROWSER_PENDING_FILE_AUTH_MAX",
      16,
      1,
      1_024
    ),
    pendingHandshakes,
    pendingHandshakesPerIp: limit(
      "KILN_RELAY_BROWSER_PENDING_HANDSHAKES_PER_IP_MAX",
      16,
      1,
      pendingHandshakes
    ),
    sessions,
    sessionsPerInstance,
    sessionsPerUser,
    sessionsPerUserInstance,
    sublimitsEnforced: read(
      trueOrFalse("KILN_RELAY_BROWSER_SUBLIMITS_ENFORCE", true)
    ),
  }
}

// The key alone, or the recovery code people save it as.
const backupKey = (value: string) => decodeRecoveryCode(value) ?? value

const platformBackupKey = matching(
  "KILN_PLATFORM_BACKUP_KEY",
  (value) => Buffer.byteLength(backupKey(value), "utf8") >= 32,
  "KILN_PLATFORM_BACKUP_KEY must be at least 32 bytes"
).pipe(
  Config.map((value) => Redacted.make(backupKey(value))),
  Config.withDefault(null)
)

function platformDatabase(read: Read): RelayConfig["platformDatabase"] {
  const container = read(
    dockerIdentifier("KILN_RELAY_PLATFORM_DATABASE_CONTAINER")
  )
  const name = read(optionalText("KILN_RELAY_PLATFORM_DATABASE_NAME"))
  if (!container && !name) return null
  if (!container || !name) {
    throw new Error(
      "KILN_RELAY_PLATFORM_DATABASE_CONTAINER and KILN_RELAY_PLATFORM_DATABASE_NAME must be set together"
    )
  }
  if (!/^[A-Za-z0-9_]{1,64}$/u.test(name)) {
    throw new Error(
      "KILN_RELAY_PLATFORM_DATABASE_NAME must be at most 64 letters, numbers, or underscores"
    )
  }
  return { container, name }
}

function dockerIdentifier(name: string): Config.Config<string | null> {
  return matching(
    name,
    (value) => /^[a-z0-9][a-z0-9_.-]{0,47}$/u.test(value),
    `${name} must be at most 48 lowercase letters, numbers, dots, underscores, or hyphens`
  ).pipe(Config.withDefault(null))
}

const acmeCaServer = matching(
  "KILN_RELAY_ACME_CA_SERVER",
  (value) => URL.parse(value)?.protocol === "https:",
  "KILN_RELAY_ACME_CA_SERVER must be an https URL"
).pipe(
  Config.map((value) => new URL(value).href),
  Config.withDefault(null)
)

function relayCoolifyPublicOrigin(
  environment: NodeJS.ProcessEnv,
  read: Read,
  configuredHost: string | null,
  relayPort: number
): string | null {
  const configuredUrl = read(optionalText("KILN_RELAY_PUBLIC_URL"))
  if (configuredUrl) return parseCoolifyPublicOrigin(configuredUrl)

  if (configuredHost) {
    return parseCoolifyPublicOrigin(`https://${formatUrlHost(configuredHost)}`)
  }

  const generatedServiceUrls = Object.keys(environment).filter((name) =>
    new RegExp(`^SERVICE_(?:URL|FQDN)_.+_${relayPort}$`, "u").test(name)
  )
  const raw = [
    `SERVICE_URL_KILN_RELAY_${relayPort}`,
    `SERVICE_FQDN_KILN_RELAY_${relayPort}`,
    ...generatedServiceUrls,
    "COOLIFY_URL",
    "COOLIFY_FQDN",
  ]
    .flatMap((name) => read(optionalText(name))?.split(",") ?? [])
    .map((value) => value.trim())
    .find(Boolean)
  if (!raw) return null
  const url = new URL(parseCoolifyPublicOrigin(raw))
  // In a Coolify domain, the suffix selects the private container port; the
  // public proxy still serves HTTPS on 443.
  if (url.port === String(relayPort)) url.port = ""
  return url.origin
}

function parseCoolifyPublicOrigin(raw: string): string {
  const withScheme = raw.includes("://") ? raw : `https://${raw}`
  const url = Result.try(() => new URL(withScheme)).pipe(
    Result.getOrThrowWith(
      (cause) => new Error("The Coolify Relay public URL is invalid", { cause })
    )
  )
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  ) {
    throw new Error(
      "The Coolify Relay public URL must be an HTTPS origin without credentials, a path, query, or fragment"
    )
  }
  return url.origin
}

function effectiveUrlPort(url: URL): number {
  if (url.port) return Number(url.port)
  return url.protocol === "https:" ? 443 : 80
}

const SCREEN_SHARING_ADDRESS = /^([A-Za-z0-9.-]+):(\d{1,5})$/u

const screenSharingAddress = matching(
  "KILN_RELAY_SCREEN_SHARING_ADDRESS",
  (value) => Number(SCREEN_SHARING_ADDRESS.exec(value)?.[2]) <= 65_535,
  "KILN_RELAY_SCREEN_SHARING_ADDRESS must be host:port"
).pipe(
  Config.withDefault("host.docker.internal:5900"),
  Config.map((value) => {
    const separator = value.lastIndexOf(":")
    return {
      host: value.slice(0, separator),
      port: Number(value.slice(separator + 1)),
    }
  })
)

const traefikImage = matching(
  "KILN_RELAY_TRAEFIK_IMAGE",
  (value) => /^traefik(?:@sha256:[a-f0-9]{64}|:[A-Za-z0-9._-]+)$/u.test(value),
  "KILN_RELAY_TRAEFIK_IMAGE must use an official pinned Traefik tag or digest"
).pipe(Config.withDefault("traefik:v3.7.13"))

export const discoverRelayAdvertisedHostEffect = Effect.fn(
  "RelayConfig.discoverAdvertisedHost"
)(function* (config: RelayConfig) {
  if (!config.advertisedHostInferred) return "configured"
  if (!config.discoversPublicIp) return "hostname"
  const address = yield* discoverAddress().pipe(
    Effect.catch(() => Effect.succeed(null))
  )
  if (!address) return "hostname"

  config.advertisedHost = address
  config.discoveredPublicIp = address
  if (config.gameHostSource === "relay") config.gameHost = address
  config.directBrowserOrigin = relayBrowserOrigin(
    config.tlsMode,
    address,
    config.directPublicPort
  )
  config.browserOrigin =
    config.proxyMode === "traefik"
      ? `https://${formatUrlHost(address)}`
      : config.proxyMode === "coolify"
        ? (config.coolifyPublicOrigin ?? `https://${formatUrlHost(address)}`)
        : config.directBrowserOrigin
  return "public_ip"
})

export function discoverRelayAdvertisedHost(
  config: RelayConfig
): Promise<"configured" | "hostname" | "public_ip"> {
  return Effect.runPromise(discoverRelayAdvertisedHostEffect(config))
}

export const discoverRelayGameHostEffect = Effect.fn(
  "RelayConfig.discoverGameHost"
)(function* (config: RelayConfig) {
  if (config.gameHostSource === "relay") {
    config.gameHost = config.advertisedHost
    return "relay"
  }
  if (config.gameHostSource === "configured") return "configured"

  const address = yield* discoverAddress().pipe(
    Effect.filterOrFail(
      (value) => value.length > 0,
      () => new Error("Public DNS returned no address")
    ),
    Effect.mapError(
      (cause) =>
        new Error(
          "KILN_RELAY_GAME_HOST=public-ip could not discover a public IPv4 address",
          { cause }
        )
    )
  )
  config.discoveredPublicIp = address
  config.gameHost = address
  return "public_ip"
})

export function discoverRelayGameHost(
  config: RelayConfig
): Promise<RelayGameHostSource> {
  return Effect.runPromise(discoverRelayGameHostEffect(config))
}

function relayBrowserOrigin(
  tlsMode: RelayTlsMode,
  advertisedHost: string,
  publicPort: number
): string {
  const scheme = tlsMode === "development" ? "http" : "https"
  const defaultPort = scheme === "https" ? 443 : 80
  return `${scheme}://${formatUrlHost(advertisedHost)}${publicPort === defaultPort ? "" : `:${publicPort}`}`
}

function discoverAddress() {
  return Effect.tryPromise({
    try: discoverPublicIp,
    catch: (cause) => cause,
  }).pipe(Effect.timeout("2 seconds"))
}

async function discoverPublicIp(): Promise<string> {
  const resolver = new Resolver()
  resolver.setServers(["208.67.222.222", "208.67.220.220"])
  const addresses = await resolver.resolve4("myip.opendns.com")
  const address = addresses[0]
  if (!address) throw new Error("Public DNS returned no address")
  return address
}

const joinLink = matching(
  "KILN_RELAY_JOIN",
  (value) => decodeRelayJoinLink(value) !== null,
  "KILN_RELAY_JOIN must be the join link from Hearth's Add Relay dialog"
).pipe(
  Config.map((value) => {
    const link = decodeRelayJoinLink(value)
    return link && Redacted.make(link)
  }),
  Config.withDefault(null)
)

const highEntropy = (value: string) => Buffer.byteLength(value) >= 32

function bootstrapToken(read: Read): Redacted.Redacted<string> | null {
  const file = read(optionalText("KILN_RELAY_BOOTSTRAP_TOKEN_FILE"))
  if (!file) {
    return read(
      matching(
        "KILN_RELAY_BOOTSTRAP_TOKEN",
        highEntropy,
        "KILN_RELAY_BOOTSTRAP_TOKEN must contain at least 32 bytes"
      ).pipe(Config.map(Redacted.make), Config.withDefault(null))
    )
  }
  if (
    Option.isSome(
      read(Config.option(Config.Redacted("KILN_RELAY_BOOTSTRAP_TOKEN")))
    )
  ) {
    throw new Error(
      "Configure only one of KILN_RELAY_BOOTSTRAP_TOKEN or KILN_RELAY_BOOTSTRAP_TOKEN_FILE"
    )
  }
  const token = readFileSync(file, "utf8").trim()
  if (!token) return null
  if (!highEntropy(token)) {
    throw new Error("Relay bootstrap token file must contain at least 32 bytes")
  }
  return Redacted.make(token)
}

const gamePortRange = matching(
  "KILN_RELAY_GAME_PORT_RANGE",
  (value) => {
    const match = /^(\d{1,5})-(\d{1,5})$/u.exec(value)
    const start = Number(match?.[1])
    const end = Number(match?.[2])
    return match !== null && start >= 1 && end <= 65_535 && start <= end
  },
  "KILN_RELAY_GAME_PORT_RANGE must be an ascending port range such as 30000-39999"
).pipe(
  Config.withDefault("30000-39999"),
  Config.map((value) => {
    const [start = 0, end = 0] = value.split("-").map(Number)
    return { end, start }
  })
)

const reservedMemory = matching(
  "KILN_RELAY_RESERVED_MEMORY",
  (value) => Result.isSuccess(Result.try(() => ramInBytes(value))),
  (value) =>
    `KILN_RELAY_RESERVED_MEMORY must be a size like 3g, received ${value}`
).pipe(Config.map(ramInBytes), Config.withDefault(null))

function formatUrlHost(value: string): string {
  return value.includes(":") && !value.startsWith("[") ? `[${value}]` : value
}

export function relayStateDatabasePath(
  config: Pick<RelayConfig, "dataDirectory">
): string {
  return `${config.dataDirectory}/network/relay.sqlite`
}
