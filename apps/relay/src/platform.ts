/**
 * Platform mode: a Relay that installs and runs Kiln itself.
 *
 * With `KILN_RELAY_MODE=platform`, the Relay creates Hearth, Hearth's MySQL
 * database, and a Valkey cache on its own Docker host, pairs with that
 * Hearth, and keeps the three running. Everything they need is generated
 * once and saved in the Relay's data volume (`platform-state.ts`), so
 * installing is `docker run` of the Relay with one URL.
 *
 * Each pass (`reconcile`) creates what's missing and starts what stopped. It
 * never deletes data: once the database has existed, a missing database
 * volume blocks the pass until an operator chooses what to do. It leaves
 * alone a container that's mid-update, and any container it didn't create.
 *
 * Without platform mode the Relay still reports Kiln's services when they
 * run beside it, deployed with Compose or Coolify, but only reads them. It
 * finds them by Kiln's labels, or from the container Hearth proved it runs
 * in, when they were deployed without them.
 */
import {
  createHash,
  createHmac,
  randomUUID,
  timingSafeEqual,
} from "node:crypto"
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises"
import { isIP } from "node:net"
import { join } from "node:path"

import {
  encodeRecoveryCode,
  hostnameContainerId,
  isKilnInstallationId,
  KILN_INSTALL_ENVIRONMENT,
  kilnImageRepository,
  kilnInstallEnvironment,
  kilnInstallReport,
  type RelayPlatformActionInput,
  type RelayPlatformService,
  type RelayPlatformServiceRole,
  type RelayPlatformTarget,
  type RelayPlatformStatus,
  type RelayRecoveryCode,
} from "@workspace/contracts"
import {
  environmentSettings,
  matching,
  port,
  readSetting,
  secret,
  text,
} from "@workspace/contracts/settings"
import {
  Config,
  Effect,
  Fiber,
  Option,
  Redacted,
  Result,
  Schema,
  Semaphore,
} from "effect"

import type { ProvenContainer, ProvenHearth, RelayConfig } from "./config.js"
import { createContainer, type ContainerSpec } from "./docker-container-spec.js"
import {
  type DockerContainerInspect,
  type DockerEngine,
  type DockerMount,
  type DockerEngineError,
  isDockerNotFound,
} from "./docker-engine.js"
import type { RelayClientRecord, RelayStateStore } from "./effect/state.js"
import { type HostedKiln, saveHostedKiln } from "./hosted-kiln.js"
import { adoptProvenHearth } from "./installation.js"
import {
  ensurePlatformBackupKey,
  platformBackupKey,
} from "./platform-backup-key.js"
import { relayOwnerLabels, relayResourceNames } from "./relay-resources.js"
import {
  readOptional,
  renewLease,
  PLATFORM_STATE_FORMAT_VERSION,
  PlatformError,
  type PlatformNames,
  type PlatformState,
  platformSecret,
  platformInstall,
  readPlatformState,
  updatePlatformState,
  withPlatformLock,
  writePlatformState,
} from "./platform-state.js"
import type { RestoreOutcome } from "./restore-outcome.js"
import {
  acquireTargetLockEffect,
  releaseTargetLockEffect,
} from "./system-updates.js"
import { KILN_INSTALLATION_LABEL } from "./update-container.js"

export { PlatformError, type PlatformState } from "./platform-state.js"

export const PLATFORM_ROLE_LABEL = "io.kiln.platform.role"
// A hash of what the Relay creates a service with, apart from its image,
// which Kiln's updates change. When it differs, the Relay recreates it.
export const PLATFORM_SPEC_LABEL = "io.kiln.platform.spec"
const RESOURCE_LABEL = "io.kiln.resource"
const VERSION_LABEL = "org.opencontainers.image.version"

// The resource labels Compose deployments already use, which platform
// backups find the database by.
const resourceLabels: Record<RelayPlatformServiceRole, string> = {
  cache: "hearth-cache",
  database: "hearth-database",
  hearth: "hearth",
}

const DEFAULT_DATABASE_IMAGE = "mysql:8.4"
/** Hearth listens at every address of the machine. */
export const DEFAULT_BIND_ADDRESS = "0.0.0.0"
const DEFAULT_CACHE_IMAGE = "valkey/valkey:9.1.2-alpine"
const HEARTH_CONTAINER_PORT = 3000
const DATABASE_NAME = "hearth"
const DATABASE_USER = "kiln"
// MySQL initializes its data directory on first start, which takes a while
// on slow disks.
const DATABASE_READY_TIMEOUT_MS = 180_000
const PULL_TIMEOUT_MS = 15 * 60_000

/**
 * Hearth settings a Relay in platform mode passes on from its own
 * environment, so they're set in one place. Everything else Hearth needs the
 * Relay generates.
 */
const HEARTH_PASSTHROUGH_ENVIRONMENT = [
  "BETTER_AUTH_TRUSTED_ORIGINS",
  "BETTER_AUTH_URL",
  "DO_NOT_TRACK",
  "KILN_ENABLE_SIGNUPS",
  "KILN_MARKETING_URL",
  "KILN_SUPER_USER_EMAIL",
  "KILN_SUPER_USER_PASSWORD",
  "MCLOGS_API_URL",
  "OTEL_EXPORTER_OTLP_ENDPOINT",
  "OTEL_EXPORTER_OTLP_HEADERS",
  "OTEL_LOGS_EXPORTER",
  "OTEL_METRICS_EXPORTER",
  "OTEL_RESOURCE_ATTRIBUTES",
  "OTEL_SDK_DISABLED",
  "OTEL_TRACES_EXPORTER",
  "OTEL_TRACES_SAMPLER_ARG",
  "RESEND_API_KEY",
  "RESEND_FROM_EMAIL",
  "TZ",
] as const

/** The pass-through settings `value` reads, leaving out unset and empty. */
function hearthPassthrough(
  value: (name: string) => string | null | undefined
): Record<string, string> {
  return Object.fromEntries(
    HEARTH_PASSTHROUGH_ENVIRONMENT.flatMap((name) => {
      const found = value(name)
      return found === undefined || found === null || found === ""
        ? []
        : [[name, found]]
    })
  )
}

/**
 * The record's settings for Hearth, for the Relay's container to be started
 * with, since the running Relay passes on its own environment in their place.
 * A value with a line break can't go in an environment file, so it's left
 * out and named in `unwritable`.
 */
export function platformHearthSettings(state: PlatformState): {
  readonly lines: ReadonlyArray<string>
  readonly unwritable: ReadonlyArray<string>
} {
  const settings = Object.entries(
    hearthPassthrough((name) => state.hearth.environment[name])
  )
  const writable = ([, value]: readonly [string, string]) =>
    !/[\r\n]/u.test(value)
  return {
    lines: settings.filter(writable).map(([name, value]) => `${name}=${value}`),
    unwritable: settings
      .filter((setting) => !writable(setting))
      .map(([name]) => name),
  }
}

/** What the operator chose, from the Relay's environment. */
export interface PlatformInputs {
  /** First start only: an existing installation's, when moving it here. */
  readonly authSecrets: Redacted.Redacted<string> | null
  readonly bindAddress: string | null
  readonly cacheImage: string | null | undefined
  readonly databaseImage: string | null
  readonly environment: Readonly<Record<string, string>>
  readonly hearthImage: string | null
  readonly installationId: string | null
  readonly port: number | null
  readonly url: string | null
}

export function platformInputs(
  environment: NodeJS.ProcessEnv = process.env
): PlatformInputs {
  const settings = environmentSettings(environment)
  const read = <A>(config: Config.Config<A>) =>
    Option.getOrNull(readSetting(Config.option(config), settings))
  const url = read(text("KILN_URL"))
  if (url) platformUrl(url)
  const cacheImage = read(text("KILN_PLATFORM_CACHE_IMAGE"))
  return {
    authSecrets: read(secret("BETTER_AUTH_SECRETS", { trim: true })),
    bindAddress: read(text("KILN_PLATFORM_HEARTH_BIND")),
    // `none` runs Hearth without a cache; unset means the default.
    cacheImage: cacheImage === "none" ? null : (cacheImage ?? undefined),
    databaseImage: read(text("KILN_PLATFORM_DATABASE_IMAGE")),
    environment: hearthPassthrough((name) => environment[name]),
    hearthImage: read(text("KILN_PLATFORM_HEARTH_IMAGE")),
    installationId: read(
      matching(
        "KILN_INSTALLATION_ID",
        isKilnInstallationId,
        "KILN_INSTALLATION_ID must use 1-120 letters, numbers, dots, underscores, or hyphens"
      )
    ),
    port: read(port("KILN_PLATFORM_HEARTH_PORT")),
    url,
  }
}

function platformUrl(value: string): URL {
  const url = Result.getOrThrowWith(
    Result.try(() => new URL(value)),
    () => new Error("KILN_URL must be an absolute http or https URL")
  )
  if (
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new Error(
      "KILN_URL must be an http or https URL without credentials, a query, or a fragment"
    )
  }
  return url
}

/** Names of Kiln's services, within the Relay's resource namespace. */
export function platformNames(
  config: Pick<RelayConfig, "resourceNamespace">
): PlatformNames {
  const name = (base: string) =>
    config.resourceNamespace ? `${config.resourceNamespace}-${base}` : base
  return {
    cache: name("kiln-hearth-cache"),
    database: name("kiln-hearth-mysql"),
    databaseVolume: name("kiln-hearth-mysql"),
    hearth: name("kiln-hearth"),
    network: name("kiln-platform"),
  }
}

/**
 * The Hearth image matching the Relay's own: the same tag from the same
 * distribution, such as `:latest-nightly` beside a nightly Relay. A Relay
 * started from a local or pinned image gets Hearth's `:latest`.
 */
export function defaultHearthImage(
  relayImage: string | null,
  gitRepository: string
): string {
  const relayRepository = kilnImageRepository("relay", gitRepository)
  const hearthRepository = kilnImageRepository("hearth", gitRepository)
  const tag = relayImage?.startsWith(`${relayRepository}:`)
    ? relayImage.slice(relayRepository.length + 1)
    : null
  return tag && /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/u.test(tag)
    ? `${hearthRepository}:${tag}`
    : `${hearthRepository}:latest`
}

/** A new installation's record, with every secret generated. */
export function newPlatformState(
  config: Pick<
    RelayConfig,
    "advertisedHost" | "platformBackupKey" | "port" | "resourceNamespace"
  >,
  inputs: PlatformInputs,
  hearthImage: string
): PlatformState {
  if (!inputs.url) {
    throw new Error(
      "Set KILN_URL to the address people will open Hearth at, such as https://kiln.example.com or http://203.0.113.10:3000"
    )
  }
  return {
    cache:
      inputs.cacheImage === null
        ? null
        : { image: inputs.cacheImage ?? DEFAULT_CACHE_IMAGE },
    createdAt: new Date().toISOString(),
    database: {
      image: inputs.databaseImage ?? DEFAULT_DATABASE_IMAGE,
      name: DATABASE_NAME,
      user: DATABASE_USER,
    },
    databaseInitializedAt: null,
    formatVersion: PLATFORM_STATE_FORMAT_VERSION,
    hearth: {
      bindAddress: inputs.bindAddress ?? DEFAULT_BIND_ADDRESS,
      environment: inputs.environment,
      image: inputs.hearthImage ?? hearthImage,
      port: inputs.port ?? HEARTH_CONTAINER_PORT,
      url: platformUrl(inputs.url).origin,
    },
    installationId: inputs.installationId ?? randomUUID(),
    names: platformNames(config),
    ownerInvitationIds: [],
    phase: "installing",
    relay: { host: config.advertisedHost, port: config.port },
    secrets: {
      authSecrets:
        inputs.authSecrets !== null
          ? Redacted.value(inputs.authSecrets)
          : `1:${platformSecret()}`,
      bootstrapToken: platformSecret(),
      databasePassword: platformSecret(),
      databaseRootPassword: platformSecret(),
      platformBackupKey: config.platformBackupKey
        ? Redacted.value(config.platformBackupKey)
        : platformSecret(),
      setupToken: platformSecret(),
    },
  }
}

/**
 * The record with the settings the running Relay was started with. Images
 * are chosen once, at install: Kiln's updates replace Hearth's, and a
 * database engine is never swapped under its data.
 */
export function withPlatformInputs(
  state: PlatformState,
  inputs: PlatformInputs,
  config: Pick<RelayConfig, "advertisedHost" | "port">
): PlatformState {
  const relay = { host: config.advertisedHost, port: config.port }
  const hearth = {
    ...state.hearth,
    bindAddress: inputs.bindAddress ?? state.hearth.bindAddress,
    environment: inputs.environment,
    port: inputs.port ?? state.hearth.port,
    url: inputs.url ? platformUrl(inputs.url).origin : state.hearth.url,
  }
  return JSON.stringify(hearth) === JSON.stringify(state.hearth) &&
    JSON.stringify(relay) === JSON.stringify(state.relay)
    ? state
    : { ...state, hearth, relay }
}

export function platformSetupUrl(state: PlatformState): string {
  const url = new URL("/", state.hearth.url)
  url.searchParams.set("setup", state.secrets.setupToken)
  return url.href
}

/**
 * Kiln's recovery code, for Hearth to show its platform administrators: the
 * platform backup key of the Kiln this Relay installed, or else of the one
 * it runs beside. Its backups carry the rest.
 */
export const platformRecoveryCode = Effect.fn("Relay.platform.recovery.read")(
  function* (
    config: Pick<RelayConfig, "dataDirectory" | "installationId" | "mode">,
    store: RelayStateStore["Service"]
  ) {
    const state =
      config.mode === "platform"
        ? yield* readPlatformState(config.dataDirectory)
        : null
    if (state) {
      return {
        code: encodeRecoveryCode(state.secrets.platformBackupKey),
        installationId: state.installationId,
      } satisfies RelayRecoveryCode
    }
    const key = yield* platformBackupKey(config, store)
    if (config.installationId && key) {
      return {
        code: encodeRecoveryCode(key),
        installationId: config.installationId,
      } satisfies RelayRecoveryCode
    }
    return yield* new PlatformError({
      reason: "This Relay has no recovery code: Kiln doesn't run beside it",
    })
  }
)

// A Hearth that proved itself with its database beside it has a key.
function hasRecoveryCode(
  config: Pick<RelayConfig, "installationId" | "provenHearth">,
  state: PlatformState | null
): boolean {
  return state !== null || Boolean(provenHearth(config)?.database)
}

interface ServiceSpec {
  readonly role: RelayPlatformServiceRole
  readonly spec: ContainerSpec
}

function serviceSpecs(
  state: PlatformState,
  config: Pick<RelayConfig, "platformProxy" | "resourceNamespace">
): ReadonlyArray<ServiceSpec> {
  const { names } = state
  const labels = (role: RelayPlatformServiceRole) => ({
    ...relayOwnerLabels(config),
    [KILN_INSTALLATION_LABEL]: state.installationId,
    [PLATFORM_ROLE_LABEL]: role,
    [RESOURCE_LABEL]: resourceLabels[role],
  })
  const database: ContainerSpec = {
    env: {
      MYSQL_DATABASE: state.database.name,
      MYSQL_PASSWORD: state.secrets.databasePassword,
      MYSQL_ROOT_PASSWORD: state.secrets.databaseRootPassword,
      MYSQL_USER: state.database.user,
    },
    healthcheck: {
      command:
        'mysqladmin ping -h 127.0.0.1 -u"$MYSQL_USER" -p"$MYSQL_PASSWORD" --silent',
      intervalMs: 5_000,
      retries: 20,
      startIntervalMs: 1_000,
      startPeriodMs: 60_000,
      timeoutMs: 5_000,
    },
    image: state.database.image,
    labels: labels("database"),
    mounts: [
      {
        source: names.databaseVolume,
        target: "/var/lib/mysql",
        type: "volume",
      },
    ],
    name: names.database,
    network: { aliases: [names.database], name: names.network },
    restart: "unless-stopped",
  }
  const cache: ContainerSpec | null = state.cache && {
    command: ["valkey-server", "--save", "", "--appendonly", "no"],
    healthcheck: {
      command: "valkey-cli ping | grep -q PONG",
      intervalMs: 5_000,
      retries: 20,
      startIntervalMs: 1_000,
      startPeriodMs: 10_000,
      timeoutMs: 3_000,
    },
    image: state.cache.image,
    labels: labels("cache"),
    name: names.cache,
    network: { aliases: [names.cache], name: names.network },
    restart: "unless-stopped",
    tmpfs: { "/data": "rw" },
  }
  const hearth: ContainerSpec = {
    env: {
      KILN_URL: state.hearth.url,
      KILN_INSTALLATION_ID: state.installationId,
      KILN_ENVIRONMENT: "prod",
      KILN_SETUP_TOKEN: state.secrets.setupToken,
      DB_HOST: names.database,
      DB_PORT: "3306",
      DB_NAME: state.database.name,
      DB_USERNAME: state.database.user,
      DB_PASSWORD: state.secrets.databasePassword,
      ...(state.database.tablePrefix && {
        DB_TABLE_PREFIX: state.database.tablePrefix,
      }),
      ...(state.cache && { CACHE_HOST: names.cache, CACHE_PORT: "6379" }),
      BETTER_AUTH_SECRETS: state.secrets.authSecrets,
      KILN_RELAY_BOOTSTRAP_TOKEN: state.secrets.bootstrapToken,
      KILN_RELAY_HOST: state.relay.host,
      KILN_RELAY_PORT: String(state.relay.port),
      ...hearthInstallEnvironment(state, config),
      ...Object.fromEntries(
        Object.entries(state.hearth.environment).sort(([left], [right]) =>
          left.localeCompare(right)
        )
      ),
    },
    image: state.hearth.image,
    labels: { ...labels("hearth"), ...coolifyLabels(state, config) },
    // Grype's vulnerability database, about 3 GB, kept across Hearth's
    // updates. It's a cache Hearth downloads again when it's missing, so
    // backups leave it out.
    mounts: [
      {
        source: `${names.hearth}-data`,
        target: "/var/lib/kiln",
        type: "volume",
      },
    ],
    name: names.hearth,
    network: { aliases: [names.hearth], name: names.network },
    ports: [
      {
        containerPort: HEARTH_CONTAINER_PORT,
        hostIp: state.hearth.bindAddress,
        hostPort: state.hearth.port,
        protocol: "tcp",
      },
    ],
    restart: "unless-stopped",
  }
  return [
    { role: "database", spec: withSpecLabel(database) },
    ...(cache ? [{ role: "cache" as const, spec: withSpecLabel(cache) }] : []),
    { role: "hearth", spec: withSpecLabel(hearth) },
  ]
}

/**
 * The host in Hearth's address when a proxy can serve it: https on the
 * default port. An IPv6 address comes without its brackets.
 */
function proxiedHost(state: PlatformState): string | null {
  const url = new URL(state.hearth.url)
  if (url.protocol !== "https:" || url.port) return null
  return url.hostname.replace(/^\[(.*)\]$/u, "$1")
}

// Coolify's Traefik serves its entry points and Let's Encrypt resolver under
// these names, and finds Hearth on Kiln's network, which it joins.
const COOLIFY_PROXY = "coolify-proxy"

/**
 * Labels that route Hearth's domain through Coolify's Traefik, with HTTPS.
 * Coolify's resolver can't issue for an address, so only a domain is routed.
 */
function coolifyLabels(
  state: PlatformState,
  config: Pick<RelayConfig, "platformProxy">
): Record<string, string> {
  const host = proxiedHost(state)
  if (config.platformProxy !== "coolify" || !host || isIP(host) !== 0) {
    return {}
  }
  const router = state.names.hearth
  const rule = `Host(\`${host}\`)`
  return {
    "traefik.enable": "true",
    "traefik.docker.network": state.names.network,
    [`traefik.http.middlewares.${router}-https.redirectscheme.scheme`]: "https",
    [`traefik.http.routers.${router}-http.entrypoints`]: "http",
    [`traefik.http.routers.${router}-http.middlewares`]: `${router}-https`,
    [`traefik.http.routers.${router}-http.rule`]: rule,
    [`traefik.http.routers.${router}.entrypoints`]: "https",
    [`traefik.http.routers.${router}.rule`]: rule,
    [`traefik.http.routers.${router}.service`]: router,
    [`traefik.http.routers.${router}.tls`]: "true",
    [`traefik.http.routers.${router}.tls.certresolver`]: "letsencrypt",
    [`traefik.http.services.${router}.loadbalancer.server.port`]: String(
      HEARTH_CONTAINER_PORT
    ),
  }
}

/** Joins Coolify's Traefik to Kiln's network, so it can reach Hearth. */
const attachCoolifyProxy = Effect.fnUntraced(function* (
  engine: DockerEngine,
  config: Pick<RelayConfig, "platformProxy">,
  state: PlatformState
) {
  if (config.platformProxy !== "coolify") return
  const proxy = yield* inspectOptional(engine.inspectContainer(COOLIFY_PROXY))
  if (!proxy?.State.Running) return
  if (proxy.NetworkSettings?.Networks?.[state.names.network]) return
  yield* engine.connectNetwork(state.names.network, proxy.Id)
})

/** The `KILN_INSTALL_*` variables Kiln's Hearth gets, for its telemetry. */
function hearthInstallEnvironment(
  state: PlatformState,
  config: Pick<RelayConfig, "platformProxy">
): Record<string, string> {
  return kilnInstallEnvironment(
    kilnInstallReport(state.install, config.platformProxy)
  )
}

const INSTALL_VARIABLES: ReadonlySet<string> = new Set(
  Object.values(KILN_INSTALL_ENVIRONMENT)
)

function withSpecLabel(spec: ContainerSpec): ContainerSpec {
  const { image: _image, ...configuration } = spec
  // KILN_INSTALL_* only feed Hearth's telemetry, so they don't restart a
  // running Hearth: Hearth gets them when it's next created or updated
  // (`platformUpdateEnvironment`).
  const env =
    spec.env &&
    Object.fromEntries(
      Object.entries(spec.env).filter(([name]) => !INSTALL_VARIABLES.has(name))
    )
  return {
    ...spec,
    labels: {
      ...spec.labels,
      [PLATFORM_SPEC_LABEL]: createHash("sha256")
        .update(JSON.stringify({ ...configuration, env }))
        .digest("hex")
        .slice(0, 32),
    },
  }
}

export interface PlatformPassResult {
  /** Why the pass stopped short, or null once everything is running. */
  readonly issue: string | null
  /** Whether it stopped for something only an operator can resolve. */
  readonly blocked: boolean
  readonly state: PlatformState | null
}

export interface PlatformContext {
  readonly config: RelayConfig
  readonly engine: DockerEngine
  /**
   * Joins this process's container to Kiln's network as the Relay. Only the
   * running Relay does: a command from a recovery container must not take
   * over the Relay's name.
   */
  readonly attachRelay?: boolean
  /**
   * Runs before Hearth is created or started, so a pairing invitation is
   * waiting for it. Returns a new invitation's ID, to record as the
   * installed Hearth's.
   */
  readonly beforeHearth?: Effect.Effect<string | null>
}

const passed = (state: PlatformState | null): PlatformPassResult => ({
  blocked: false,
  issue: null,
  state,
})
const waiting = (
  state: PlatformState | null,
  issue: string
): PlatformPassResult => ({ blocked: false, issue, state })
const blocked = (
  state: PlatformState | null,
  issue: string
): PlatformPassResult => ({ blocked: true, issue, state })

/**
 * One pass over Kiln's services. Takes the installation lock, so passes from
 * the running Relay and from `kiln-relay platform` never overlap.
 */
export const reconcilePlatform = Effect.fn("Relay.platform.reconcile")(
  function* (context: PlatformContext) {
    const { config, engine } = context
    return yield* withPlatformLock(
      config.dataDirectory,
      Effect.gen(function* () {
        let state = yield* readPlatformState(config.dataDirectory)
        if (!state) return blocked(null, "This Relay hasn't installed Kiln")
        const specs = serviceSpecs(state, config)
        const spec = (role: RelayPlatformServiceRole) =>
          specs.find((candidate) => candidate.role === role)?.spec

        const networkIssue = yield* ensureNetwork(engine, state, config)
        if (networkIssue) return blocked(state, networkIssue)
        if (context.attachRelay) yield* attachRelay(engine, config, state)
        // Coolify's proxy may be restarting; the next pass tries again.
        yield* attachCoolifyProxy(engine, config, state).pipe(Effect.ignore)

        const volume = yield* inspectOptional(
          engine.inspectVolume(state.names.databaseVolume)
        )
        if (
          volume &&
          volume.Labels?.[KILN_INSTALLATION_LABEL] !== state.installationId
        ) {
          return blocked(
            state,
            `A volume named ${state.names.databaseVolume} already exists and doesn't belong to this installation. Start the Relay with another KILN_RELAY_RESOURCE_NAMESPACE.`
          )
        }
        if (!volume && state.databaseInitializedAt) {
          return blocked(
            state,
            `Hearth's database volume ${state.names.databaseVolume} is missing. Restore it, or run \`kiln-relay platform recover --confirm ${state.installationId}\` to start an empty database and restore a platform backup into it.`
          )
        }
        if (!volume) {
          // Docker answers with a volume that appeared meanwhile instead of
          // creating one, so its owner is checked again.
          const created = yield* engine.createVolume({
            labels: {
              ...relayOwnerLabels(config),
              [KILN_INSTALLATION_LABEL]: state.installationId,
              [RESOURCE_LABEL]: resourceLabels.database,
            },
            name: state.names.databaseVolume,
          })
          if (
            created.Labels?.[KILN_INSTALLATION_LABEL] !== state.installationId
          ) {
            return blocked(
              state,
              `A volume named ${state.names.databaseVolume} already exists and doesn't belong to this installation. Start the Relay with another KILN_RELAY_RESOURCE_NAMESPACE.`
            )
          }
        }

        for (const role of ["database", "cache"] as const) {
          const service = spec(role)
          if (!service) continue
          const issue = yield* ensureService(engine, config, state, service)
          if (issue) return blocked(state, issue)
        }
        const databaseReady = yield* waitUntilHealthy(
          engine,
          state.names.database,
          DATABASE_READY_TIMEOUT_MS
        )
        if (!databaseReady) {
          return waiting(state, "Hearth's database isn't healthy yet")
        }
        if (!state.databaseInitializedAt) {
          state = { ...state, databaseInitializedAt: new Date().toISOString() }
          yield* writePlatformState(config.dataDirectory, state)
        }

        if (state.phase === "maintenance") {
          const issue = yield* stopForMaintenance(engine, config, state)
          return issue ? waiting(state, issue) : passed(state)
        }

        const invitationId = yield* context.beforeHearth ?? Effect.succeed(null)
        if (invitationId && !state.ownerInvitationIds.includes(invitationId)) {
          state = {
            ...state,
            ownerInvitationIds: [
              ...state.ownerInvitationIds,
              invitationId,
            ].slice(-OWNER_INVITATIONS_KEPT),
          }
          yield* writePlatformState(config.dataDirectory, state)
        }
        const hearth = spec("hearth")
        if (hearth) {
          const issue = yield* ensureService(engine, config, state, hearth)
          if (issue) return blocked(state, issue)
        }
        if (state.phase === "installing") {
          if (!(yield* waitUntilHealthy(engine, state.names.hearth, 180_000))) {
            return waiting(state, "Hearth is starting")
          }
          state = { ...state, phase: "ready" }
          yield* writePlatformState(config.dataDirectory, state)
        }
        return passed(state)
      })
    )
  },
  Effect.catch((cause) =>
    Effect.succeed(
      waiting(null, cause instanceof Error ? cause.message : String(cause))
    )
  )
)

const ensureNetwork = Effect.fnUntraced(function* (
  engine: DockerEngine,
  state: PlatformState,
  config: Pick<RelayConfig, "resourceNamespace">
) {
  const existing = yield* inspectOptional(
    engine.inspectNetwork(state.names.network)
  )
  if (existing) {
    return existing.Labels?.[KILN_INSTALLATION_LABEL] === state.installationId
      ? null
      : `A network named ${state.names.network} already exists and doesn't belong to this installation. Start the Relay with another KILN_RELAY_RESOURCE_NAMESPACE.`
  }
  yield* engine.createNetwork({
    labels: {
      ...relayOwnerLabels(config),
      [KILN_INSTALLATION_LABEL]: state.installationId,
      [PLATFORM_ROLE_LABEL]: "network",
    },
    name: state.names.network,
  })
  return null
})

/**
 * Joins the Relay's own container to Kiln's network under its advertised
 * host, the name its certificate is for, so Hearth connects to it there.
 */
const attachRelay = Effect.fnUntraced(function* (
  engine: DockerEngine,
  config: Pick<RelayConfig, "selfContainer">,
  state: PlatformState
) {
  const alias = state.relay.host
  const own = yield* ownContainer(engine, config)
  if (!own) {
    return yield* new PlatformError({
      reason:
        "The Relay can't tell which Docker container is its own, so it won't join one to Kiln's network. Set KILN_RELAY_CONTAINER to its container's name.",
    })
  }
  const endpoint = own.NetworkSettings?.Networks?.[state.names.network]
  if (endpoint?.Aliases?.includes(alias)) return
  if (endpoint) {
    yield* engine.disconnectNetwork(state.names.network, own.Id, {
      force: true,
    })
  }
  yield* engine.connectNetwork(state.names.network, own.Id, {
    aliases: [alias],
  })
})

/**
 * The Relay's own container, or null when it can't be proven:
 * `KILN_RELAY_CONTAINER` when the operator named it, or else the container
 * its hostname file is mounted from, once Docker confirms that container
 * holds a file this process just wrote to the root of its own filesystem. A
 * container that shares the Relay's network, hostname, or volumes doesn't.
 */
export const ownContainer = Effect.fnUntraced(function* (
  engine: DockerEngine,
  config: Pick<RelayConfig, "selfContainer">
) {
  if (config.selfContainer) {
    return yield* inspectOptional(engine.inspectContainer(config.selfContainer))
  }
  const mountinfo = yield* readOptional(() =>
    readFile("/proc/self/mountinfo", "utf8")
  )
  const id = mountinfo ? hostnameContainerId(mountinfo) : null
  if (!id) return null
  const candidate = yield* inspectOptional(engine.inspectContainer(id))
  if (candidate?.Id !== id) return null
  // In the root of its own filesystem, which no mount can share with another
  // container (unlike /tmp or TMPDIR). A read-only root fails closed.
  const proof = `/.kiln-relay-self-${randomUUID()}`
  const written = yield* Effect.tryPromise(() =>
    writeFile(proof, "", { flag: "wx", mode: 0o600 })
  ).pipe(
    Effect.as(true),
    Effect.catch(() => Effect.succeed(false))
  )
  if (!written) return null
  const proven = yield* engine.containerPathExists(id, proof).pipe(
    Effect.catch(() => Effect.succeed(false)),
    Effect.ensuring(Effect.promise(() => rm(proof, { force: true })))
  )
  return proven ? candidate : null
})

/**
 * Creates a service that's missing, recreates one whose settings changed,
 * and starts one that stopped. Returns why it couldn't, or null.
 */
const ensureService = Effect.fnUntraced(function* (
  engine: DockerEngine,
  config: Pick<RelayConfig, "dataDirectory">,
  state: PlatformState,
  service: ContainerSpec
) {
  const result = yield* withServiceLock(
    config.dataDirectory,
    service.name,
    Effect.gen(function* () {
      const existing = yield* inspectOptional(
        engine.inspectContainer(service.name)
      )
      if (!existing) {
        yield* createAndStart(engine, service)
        return null
      }
      const labels = existing.Config.Labels ?? {}
      if (
        labels[KILN_INSTALLATION_LABEL] !== state.installationId ||
        !labels[PLATFORM_ROLE_LABEL]
      ) {
        return `A container named ${service.name} already exists and doesn't belong to this installation. Rename or remove it, or start the Relay with another KILN_RELAY_RESOURCE_NAMESPACE.`
      }
      if (
        labels[PLATFORM_SPEC_LABEL] !== service.labels?.[PLATFORM_SPEC_LABEL]
      ) {
        // Keep the image it runs: an update may have moved it on.
        yield* engine.stopContainer(existing.Id, {
          seconds: 30,
          timeout: 45_000,
        })
        yield* engine.removeContainer(existing.Id, {
          force: true,
          timeout: 60_000,
        })
        yield* createAndStart(engine, {
          ...service,
          image: existing.Config.Image,
        })
        yield* Effect.logInfo(`Recreated ${service.name} with its new settings`)
        return null
      }
      if (!existing.State.Running && !existing.State.Restarting) {
        yield* engine.startContainer(existing.Id, { timeout: 120_000 })
      }
      return null
    })
  )
  // An update is replacing it; the next pass looks again.
  return result === BUSY ? null : result
})

function createAndStart(engine: DockerEngine, spec: ContainerSpec) {
  return createContainer(engine, spec, { pullTimeout: PULL_TIMEOUT_MS }).pipe(
    Effect.tap((created) =>
      engine.startContainer(created.Id, { timeout: 120_000 })
    ),
    Effect.tap(() => Effect.logInfo(`Started ${spec.name}`))
  )
}

const stopForMaintenance = Effect.fnUntraced(function* (
  engine: DockerEngine,
  config: Pick<RelayConfig, "dataDirectory">,
  state: PlatformState
) {
  const result = yield* withServiceLock(
    config.dataDirectory,
    state.names.hearth,
    Effect.gen(function* () {
      const hearth = yield* inspectOptional(
        engine.inspectContainer(state.names.hearth)
      )
      if (!hearth?.State.Running && !hearth?.State.Restarting) return
      if (
        hearth.Config.Labels?.[KILN_INSTALLATION_LABEL] !== state.installationId
      ) {
        return
      }
      yield* engine.stopContainer(hearth.Id, { seconds: 30, timeout: 45_000 })
    })
  )
  return result === BUSY
    ? "Hearth is being updated; it will be stopped once the update finishes"
    : null
})

// Kiln's updater holds `updates/<container>.lock` while it replaces a
// container. Passes, restarts, and restores take the same lock, through the
// updater's own protocol, while they change one, so neither ever acts on a
// container the other is halfway through.
const UPDATE_LOCK_ORPHANED_MS = 30_000
const PLATFORM_LOCK_PREFIX = "platform-"
const BUSY = Symbol("busy")

const decodeUpdateRecord = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ status: Schema.String }))
)

function updatesDirectory(dataDirectory: string): string {
  return join(dataDirectory, "updates")
}

function updateLockPath(dataDirectory: string, container: string): string {
  return join(updatesDirectory(dataDirectory), `${container}.lock`)
}

/**
 * Whether Kiln's updater is replacing the container: its lock names an
 * update whose record says it's running, or one just starting. The Relay
 * marks an update whose helper died as failed, so a record never stays
 * running for good. A lock a finished update left behind doesn't count.
 */
const updateRunning = Effect.fnUntraced(function* (
  dataDirectory: string,
  container: string
) {
  const path = updateLockPath(dataDirectory, container)
  const owner = (yield* readOptional(() => readFile(path, "utf8")))?.trim()
  if (!owner || owner.startsWith(PLATFORM_LOCK_PREFIX)) return false
  const record = yield* readOptional(() =>
    readFile(join(updatesDirectory(dataDirectory), `${owner}.json`), "utf8")
  )
  if (record === null) {
    const metadata = yield* readOptional(() => stat(path))
    return (
      metadata !== null &&
      Date.now() - metadata.mtimeMs <= UPDATE_LOCK_ORPHANED_MS
    )
  }
  return Option.getOrNull(decodeUpdateRecord(record))?.status === "running"
})

/**
 * Runs `effect` holding the container's update lock, or answers BUSY while
 * an update (or a process that died moments ago) holds it. The lock is
 * renewed while `effect` runs, so the updater never takes it for orphaned.
 */
function withServiceLock<A, E, R>(
  dataDirectory: string,
  container: string,
  effect: Effect.Effect<A, E, R>
): Effect.Effect<A | typeof BUSY, E | PlatformError, R> {
  const id = `${PLATFORM_LOCK_PREFIX}${randomUUID()}`
  const acquire = Effect.gen(function* () {
    yield* Effect.tryPromise({
      try: () =>
        mkdir(updatesDirectory(dataDirectory), {
          recursive: true,
          mode: 0o700,
        }),
      catch: (cause) =>
        new PlatformError({
          reason: "Kiln's update folder can't be created",
          cause,
        }),
    })
    const taken = yield* acquireTargetLockEffect(
      updatesDirectory(dataDirectory),
      { id, targetContainer: container }
    ).pipe(
      Effect.as(true),
      Effect.catch((cause) =>
        // Held: by an update, or by a holder that died under 30 seconds ago.
        readOptional(() =>
          readFile(updateLockPath(dataDirectory, container), "utf8")
        ).pipe(
          Effect.flatMap((holder) =>
            holder !== null
              ? Effect.succeed(false)
              : Effect.fail(
                  new PlatformError({
                    reason: `The update lock for ${container} can't be taken`,
                    cause,
                  })
                )
          )
        )
      )
    )
    if (!taken) return null
    return yield* Effect.forkDetach(
      renewLease(updateLockPath(dataDirectory, container), `${id}\n`)
    )
  })
  return Effect.acquireUseRelease(
    acquire,
    (renewal): Effect.Effect<A | typeof BUSY, E, R> =>
      renewal ? effect : Effect.succeed(BUSY),
    (renewal) =>
      renewal
        ? Fiber.interrupt(renewal).pipe(
            Effect.andThen(
              releaseTargetLockEffect(
                updatesDirectory(dataDirectory),
                container,
                id
              )
            ),
            Effect.ignore
          )
        : Effect.void
  )
}

function waitUntilHealthy(
  engine: DockerEngine,
  container: string,
  timeoutMs: number
) {
  const deadline = Date.now() + timeoutMs
  return Effect.gen(function* () {
    while (true) {
      const inspected = yield* inspectOptional(
        engine.inspectContainer(container)
      )
      const health = inspected?.State.Health?.Status
      if (inspected?.State.Running && (!health || health === "healthy")) {
        return true
      }
      if (Date.now() >= deadline) return false
      yield* Effect.sleep(1_000)
    }
  })
}

function inspectOptional<A>(effect: Effect.Effect<A, DockerEngineError>) {
  return effect.pipe(
    Effect.map((value): A | null => value),
    Effect.catchIf(isDockerNotFound, () => Effect.succeed(null))
  )
}

// ------------------------------------------------------------------ status

export interface PlatformReadContext {
  readonly config: RelayConfig
  readonly engine: DockerEngine
  /** The last pass's problem, reported until a pass gets past it. */
  readonly issue: string | null
  readonly blocked: boolean
}

/**
 * Whether the Hearth client may restart and repair Kiln's services: it was
 * paired through an invitation this Relay made for the Hearth it installed.
 */
export function isPlatformOwner(
  state: PlatformState | null,
  client: Pick<RelayClientRecord, "invitationId" | "role"> | null
): boolean {
  return (
    state !== null &&
    client !== null &&
    client.role === "full_access" &&
    state.ownerInvitationIds.includes(client.invitationId)
  )
}

/**
 * Whether the Hearth client may read Kiln's recovery code: the Hearth this
 * Relay installed, or else the one that proved it runs beside the Relay.
 * Full access alone isn't enough, since several Hearths may have it.
 */
export function mayReadRecoveryCode(
  config: Pick<RelayConfig, "installationId" | "provenHearth">,
  state: PlatformState | null,
  client: Pick<RelayClientRecord, "id" | "invitationId" | "role"> | null
): boolean {
  if (state) return isPlatformOwner(state, client)
  return (
    client?.role === "full_access" &&
    provenHearth(config)?.clientId === client.id
  )
}

/**
 * Keeps the Hearth this Relay installed able to open terminals and files from
 * a browser once its address changes, as a restore or `KILN_URL` can do: the
 * Relay accepts only the address it was paired at.
 */
export const followHearthAddress = Effect.fn(
  "Relay.platform.followHearthAddress"
)(function* (
  platform: PlatformState,
  store: Pick<RelayStateStore["Service"], "listClients" | "setClientOrigins">
) {
  const origin = new URL(platform.hearth.url).origin
  for (const client of yield* store.listClients()) {
    if (!isPlatformOwner(platform, client) || client.origins.includes(origin)) {
      continue
    }
    yield* store.setClientOrigins(client.id, [origin])
  }
})

export const platformStatus = Effect.fn("Relay.platform.status")(function* (
  context: PlatformReadContext,
  client: Pick<RelayClientRecord, "invitationId" | "role"> | null,
  restored: RestoreOutcome | null
) {
  const { config, engine } = context
  const state =
    config.mode === "platform"
      ? yield* readPlatformState(config.dataDirectory)
      : null
  const containers = yield* platformContainers(engine, config, state)
  const canManage = isPlatformOwner(state, client)
  const updating = new Set<string>()
  for (const role of ["hearth", "database", "cache"] as const) {
    const name = state?.names[role]
    if (name && (yield* updateRunning(config.dataDirectory, name))) {
      updating.add(role)
    }
  }
  const roles: ReadonlyArray<RelayPlatformServiceRole> = state
    ? state.cache
      ? ["hearth", "database", "cache"]
      : ["hearth", "database"]
    : (["hearth", "database", "cache"] as const).filter((role) =>
        containers.has(role)
      )
  const services: Array<RelayPlatformService> = []
  for (const role of roles) {
    const container = containers.get(role) ?? null
    services.push({
      ...serviceStatus(role, container, updating.has(role), canManage),
      ...(state
        ? { managedBy: "kiln" as const }
        : container
          ? { managedBy: externalManager(container) }
          : {}),
      shell: yield* hasShell(engine, container),
    })
  }
  const proxy = yield* platformProxy(engine, config)
  return {
    canManage,
    checkedAt: new Date().toISOString(),
    hearthUrl:
      state?.hearth.url ?? configuredHearthUrl(containers.get("hearth")),
    installationId: state?.installationId ?? config.installationId,
    issue: state ? context.issue : null,
    management: state ? "relay" : "external",
    phase: !state ? "ready" : context.blocked ? "blocked" : state.phase,
    proxy: proxy && {
      ...serviceFields(proxy.container, false, false),
      shell: yield* hasShell(engine, proxy.container),
      // Only the Traefik this Relay runs is Kiln's to restart.
      actions: canManage && proxy.managedBy === "kiln" ? ["restart"] : [],
      managedBy: proxy.managedBy,
    },
    recovery: hasRecoveryCode(config, state),
    restored: restored && { ...restored, undo: restored.undo !== null },
    services,
  } satisfies RelayPlatformStatus
})

function serviceStatus(
  role: RelayPlatformServiceRole,
  container: DockerContainerInspect | null,
  updating: boolean,
  canManage: boolean
): Omit<RelayPlatformService, "shell"> {
  return { ...serviceFields(container, updating, canManage), role }
}

function serviceFields(
  container: DockerContainerInspect | null,
  updating: boolean,
  canManage: boolean
): Omit<RelayPlatformService, "role" | "shell"> {
  const health = container?.State.Health?.Status
  return {
    actions: canManage && container ? ["restart"] : [],
    container: container ? container.Name.replace(/^\//u, "") : null,
    health:
      health === "healthy" || health === "starting" || health === "unhealthy"
        ? health
        : null,
    image: container?.Config.Image ?? null,
    startedAt:
      container?.State.Running && validDate(container.State.StartedAt)
        ? new Date(container.State.StartedAt).toISOString()
        : null,
    state: updating
      ? "updating"
      : !container
        ? "missing"
        : container.State.Restarting
          ? "restarting"
          : !container.State.Running
            ? "stopped"
            : health === "starting"
              ? "starting"
              : health === "unhealthy"
                ? "unhealthy"
                : "running",
    version: container?.Config.Labels?.[VERSION_LABEL]?.slice(0, 100) || null,
  }
}

// Where people open a Hearth this Relay didn't install: its KILN_URL.
function configuredHearthUrl(
  container: DockerContainerInspect | undefined
): string | null {
  const value = container && environmentValue(container, "KILN_URL")?.trim()
  return value &&
    value.length <= 2_000 &&
    /^https?:\/\//u.test(value) &&
    URL.canParse(value)
    ? value
    : null
}

// Who runs a container this Relay didn't install, by the labels they add.
function externalManager(
  container: DockerContainerInspect
): "coolify" | "compose" | "external" {
  const labels = container.Config.Labels ?? {}
  if (labels["coolify.managed"] === "true") return "coolify"
  if (labels["com.docker.compose.project"]) return "compose"
  return "external"
}

function validDate(value: string | undefined): value is string {
  return Boolean(value) && Number.isFinite(Date.parse(value ?? ""))
}

/**
 * Kiln's service containers on this host: the ones this Relay installed, or,
 * without an installation of its own, containers labeled for its
 * installation, or else the ones beside the container its Hearth proved it
 * runs in.
 */
const platformContainers = Effect.fnUntraced(function* (
  engine: DockerEngine,
  config: Pick<RelayConfig, "installationId" | "provenHearth">,
  state: PlatformState | null
) {
  const found = new Map<RelayPlatformServiceRole, DockerContainerInspect>()
  if (state) {
    for (const role of ["hearth", "database", "cache"] as const) {
      const inspected = yield* inspectOptional(
        engine.inspectContainer(state.names[role])
      )
      if (
        inspected &&
        inspected.Config.Labels?.[KILN_INSTALLATION_LABEL] ===
          state.installationId
      ) {
        found.set(role, inspected)
      }
    }
    return found
  }
  if (!config.installationId) return found
  const listed = yield* engine.listContainers({
    all: true,
    filters: {
      label: [`${KILN_INSTALLATION_LABEL}=${config.installationId}`],
    },
  })
  for (const role of ["hearth", "database", "cache"] as const) {
    const match = listed.find(
      (container) => container.Labels?.[RESOURCE_LABEL] === resourceLabels[role]
    )
    if (!match) continue
    const inspected = yield* inspectOptional(engine.inspectContainer(match.Id))
    if (inspected) found.set(role, inspected)
  }
  const proven = provenHearth(config)
  if (found.has("hearth") || !proven) return found
  return yield* containersBesideHearth(engine, proven)
})

/**
 * The container a Hearth claimed it runs in, once proven: `proof` is an
 * HMAC of the session's `transcript` keyed by the BETTER_AUTH_SECRETS in
 * that container's environment, which only that Hearth knows.
 */
export const provenHearthContainer = Effect.fn("Relay.platform.proveHearth")(
  function* (
    engine: DockerEngine,
    claim: {
      readonly containerId: string
      readonly proof: string
      readonly transcript: string
    }
  ) {
    if (!/^[0-9a-f]{64}$/u.test(claim.containerId)) return null
    const container = yield* inspectOptional(
      engine.inspectContainer(claim.containerId)
    )
    // The Hearth connecting runs in it; a stopped one is somewhere else.
    if (container?.Id !== claim.containerId || !container.State.Running) {
      return null
    }
    const secret = environmentValue(container, "BETTER_AUTH_SECRETS")
    if (!secret) return null
    const expected = createHmac("sha256", secret)
      .update(claim.transcript)
      .digest()
    const proof = Buffer.from(claim.proof, "base64url")
    if (proof.length !== expected.length || !timingSafeEqual(proof, expected)) {
      return null
    }
    const beside = yield* servicesBesideHearth(engine, container)
    // Still running once its services are found, so a Hearth that stopped
    // meanwhile doesn't record where it was.
    const after = yield* inspectOptional(engine.inspectContainer(container.Id))
    if (!after?.State.Running) return null
    return {
      cache: provenContainer(beside.get("cache")),
      containerId: container.Id,
      database: provenContainer(beside.get("database")),
      databaseName: environmentValue(container, "DB_NAME")?.trim() || null,
      hosted: hostedKilnIn(container, beside.get("database"), secret),
      secretDigests: hearthSecretDigests(secret),
    }
  }
)

// What a new machine would run this Hearth from, read from its container and
// its database's, with the settings a platform Relay would pass on to it;
// null without a database of its own beside it.
function hostedKilnIn(
  hearth: DockerContainerInspect,
  database: DockerContainerInspect | undefined,
  authSecrets: string
): Omit<HostedKiln, "clientId"> | null {
  const databaseName = environmentValue(hearth, "DB_NAME")?.trim()
  const databaseImage = database?.Config.Image
  const url = environmentValue(hearth, "KILN_URL")?.trim()
  if (!databaseName || !databaseImage || !url) return null
  return {
    authSecrets,
    databaseImage,
    databaseName,
    environment: hearthPassthrough((name) => environmentValue(hearth, name)),
    tablePrefix: environmentValue(hearth, "DB_TABLE_PREFIX")?.trim() || null,
    url,
  }
}

// Hearths' claims are checked one at a time, in the order they arrived, and
// one a newer claim arrived behind is dropped, so a slow check of a Hearth
// being replaced can't save over its replacement.
const identifying = Semaphore.makeUnsafe(1)
let latestClaim = 0

/**
 * Checks the container a full-access Hearth says it runs in and, once
 * proven, saves what's beside it, and what Kiln's backups carry of it: the
 * key they're encrypted with, and what a new machine would run it from.
 * Returns whether it saved it.
 */
export function identifyHearth(
  engine: DockerEngine,
  config: Pick<
    RelayConfig,
    "dataDirectory" | "installationId" | "platformBackupKey" | "provenHearth"
  >,
  state: RelayStateStore["Service"],
  claim: {
    readonly clientId: string
    readonly containerId: string
    readonly installationId: string
    readonly proof: string
    readonly transcript: string
  }
) {
  latestClaim += 1
  const claimed = latestClaim
  return identifying.withPermit(
    Effect.gen(function* () {
      if (claimed !== latestClaim) return false
      const proven = yield* provenHearthContainer(engine, claim)
      if (!proven || claimed !== latestClaim) return false
      const { hosted, ...hearth } = proven
      yield* adoptProvenHearth(config, state, {
        ...hearth,
        clientId: claim.clientId,
        installationId: claim.installationId,
      })
      if (config.provenHearth?.containerId !== proven.containerId) return false
      // Kiln's backups are made here. Only now: a key made without a proven
      // Hearth would have a recovery code nobody could see.
      if (hosted) {
        yield* saveHostedKiln(state, claim.installationId, {
          ...hosted,
          clientId: claim.clientId,
        })
        yield* ensurePlatformBackupKey(config, state)
      }
      return true
    })
  )
}

function provenHearth(
  config: Pick<RelayConfig, "installationId" | "provenHearth">
): ProvenHearth | null {
  return config.provenHearth?.installationId === config.installationId
    ? config.provenHearth
    : null
}

// A container's name, and the volumes and folders it keeps its data in,
// which stay the same when Coolify recreates it.
function provenContainer(
  container: DockerContainerInspect | undefined
): ProvenContainer | null {
  return container
    ? {
        mounts: (container.Mounts ?? []).flatMap((mount) => {
          const source = mountSource(mount)
          return source ? [{ destination: mount.Destination, source }] : []
        }),
        name: containerName(container),
      }
    : null
}

function containerName(container: DockerContainerInspect): string {
  return container.Name.replace(/^\//u, "")
}

function mountSource(mount: DockerMount): string | null {
  if (mount.Type === "volume" && mount.Name) return `volume:${mount.Name}`
  return mount.Type === "bind" ? `bind:${mount.Source}` : null
}

/**
 * Whether a container under a recorded name keeps the recorded data where
 * it was: each recorded volume or folder at the same path, and nothing
 * mounted inside those paths over it.
 */
function holdsRecordedData(
  container: DockerContainerInspect,
  recorded: ProvenContainer
): boolean {
  const mounts = container.Mounts ?? []
  return (
    recorded.mounts.length > 0 &&
    recorded.mounts.every((saved) =>
      mounts.some(
        (mount) =>
          mount.Destination === saved.destination &&
          mountSource(mount) === saved.source
      )
    ) &&
    !mounts.some((mount) =>
      recorded.mounts.some((saved) =>
        mount.Destination.startsWith(`${saved.destination}/`)
      )
    )
  )
}

// Each secret in Hearth's keyring, so one still matches after a rotation
// adds a new secret beside it.
function hearthSecretDigests(keyring: string): Array<string> {
  return keyring
    .split(",")
    .map((entry) => entry.slice(entry.indexOf(":") + 1).trim())
    .filter((secret) => secret.length > 0)
    .map((secret) =>
      createHash("sha256").update(`kiln-hearth-secret\n${secret}`).digest("hex")
    )
}

function environmentValue(
  container: DockerContainerInspect,
  name: string
): string | null {
  const prefix = `${name}=`
  const entry = container.Config.Env?.find((value) => value.startsWith(prefix))
  return entry === undefined ? null : entry.slice(prefix.length)
}

/**
 * The proven Hearth, or a running one Coolify recreated with its secret,
 * and the database and cache beside it. A running Hearth's DB_HOST and
 * CACHE_HOST name them; otherwise, as when Coolify removed Hearth's
 * container to stop it, they're the containers it found when it proved
 * itself, while they still hold the same data.
 */
const containersBesideHearth = Effect.fnUntraced(function* (
  engine: DockerEngine,
  proven: ProvenHearth
) {
  const saved = yield* inspectOptional(
    engine.inspectContainer(proven.containerId)
  )
  const hearth = saved?.State.Running
    ? saved
    : ((yield* sameHearths(engine, proven))[0] ?? saved)
  const found = hearth?.State.Running
    ? yield* servicesBesideHearth(engine, hearth)
    : new Map<RelayPlatformServiceRole, DockerContainerInspect>(
        hearth ? [["hearth", hearth]] : []
      )
  for (const [role, recorded] of [
    ["database", proven.database],
    ["cache", proven.cache],
  ] as const) {
    if (found.has(role) || !recorded) continue
    const container = yield* inspectOptional(
      engine.inspectContainer(recorded.name)
    )
    if (container && holdsRecordedData(container, recorded)) {
      found.set(role, container)
    }
  }
  return found
})

/**
 * Hearth, and the database and cache its DB_HOST and CACHE_HOST name on a
 * network it shares with them.
 */
const servicesBesideHearth = Effect.fnUntraced(function* (
  engine: DockerEngine,
  hearth: DockerContainerInspect
) {
  const found = new Map<RelayPlatformServiceRole, DockerContainerInspect>([
    ["hearth", hearth],
  ])
  for (const [role, variable] of [
    ["database", "DB_HOST"],
    ["cache", "CACHE_HOST"],
  ] as const) {
    const host = environmentValue(hearth, variable)?.trim()
    const container = host
      ? yield* addressedContainer(engine, hearth, host)
      : null
    if (container) found.set(role, container)
  }
  return found
})

/**
 * Running containers with a secret of the proven Hearth's keyring: the
 * proven one, or one Coolify recreated that hasn't connected yet. Fails
 * when Docker can't list or inspect them, so nothing reads that as none.
 */
const sameHearths = Effect.fnUntraced(function* (
  engine: DockerEngine,
  proven: ProvenHearth
) {
  const found: Array<DockerContainerInspect> = []
  for (const container of yield* runningContainers(engine)) {
    const keyring = environmentValue(container, "BETTER_AUTH_SECRETS")
    if (
      keyring &&
      hearthSecretDigests(keyring).some((digest) =>
        proven.secretDigests.includes(digest)
      )
    ) {
      found.push(container)
    }
  }
  return found
})

/**
 * The names of running containers, other than `except`, given a secret of
 * Kiln's keyring: another Hearth of the same Kiln, wherever it's deployed.
 * Fails when Docker can't say, so nothing reads that as none.
 */
export const hearthsWithSecrets = Effect.fnUntraced(function* (
  engine: DockerEngine,
  keyring: string,
  except: string
) {
  const digests = hearthSecretDigests(keyring)
  return (yield* runningContainers(engine)).flatMap((container) => {
    const found = environmentValue(container, "BETTER_AUTH_SECRETS")
    return containerName(container) !== except &&
      found &&
      hearthSecretDigests(found).some((digest) => digests.includes(digest))
      ? [containerName(container)]
      : []
  })
})

// The running containers a Hearth could be among. One from the Relay's image
// isn't a Hearth, whatever it's given: a Relay may have Kiln's secrets to
// install it with, as may a recovery container started beside it.
const runningContainers = Effect.fnUntraced(function* (engine: DockerEngine) {
  const found: Array<DockerContainerInspect> = []
  for (const listed of yield* engine.listContainers()) {
    const container = yield* inspectOptional(engine.inspectContainer(listed.Id))
    if (
      container?.State.Running &&
      container.Config.Labels?.["io.kiln.component"] !== "relay"
    ) {
      found.push(container)
    }
  }
  return found
})

/**
 * Stops the Hearth something else runs here, for a restore, and returns what
 * starts it again.
 */
export const stopProvenHearth = Effect.fn("Relay.platform.stopHearth")(
  function* (
    engine: DockerEngine,
    config: Pick<RelayConfig, "installationId" | "provenHearth">
  ) {
    const proven = provenHearth(config)
    const stopped = proven ? yield* sameHearths(engine, proven) : []
    for (const { Id } of stopped) {
      yield* engine.stopContainer(Id, { seconds: 30, timeout: 90_000 })
    }
    return Effect.forEach(stopped, ({ Id }) => engine.startContainer(Id), {
      discard: true,
    })
  }
)

/**
 * Whether a Hearth may be using Kiln's database where only its proof finds
 * it, for a restore to refuse: a running container with a secret of the
 * proven Hearth's keyring, or any running Hearth whose DB_HOST reaches the
 * database. Fails when Docker can't say.
 */
export const provenHearthRunning = Effect.fn("Relay.platform.hearthRunning")(
  function* (
    engine: DockerEngine,
    config: Pick<RelayConfig, "installationId" | "provenHearth">
  ) {
    const proven = provenHearth(config)
    if (!proven) return false
    if ((yield* sameHearths(engine, proven)).length > 0) return true
    const database = (yield* containersBesideHearth(engine, proven)).get(
      "database"
    )
    if (!database) return false
    for (const container of yield* runningContainers(engine)) {
      const host = environmentValue(container, "DB_HOST")?.trim()
      if (
        host &&
        environmentValue(container, "BETTER_AUTH_SECRETS") &&
        Object.keys(container.NetworkSettings?.Networks ?? {}).some((network) =>
          answersTo(database, network, host)
        )
      ) {
        return true
      }
    }
    return false
  }
)

/**
 * Kiln's database where only Hearth's proof finds it, while it runs and was
 * created for the database Hearth uses: Kiln's backups dump and restore
 * the database a MySQL container was created with.
 */
export const provenDatabaseContainer = Effect.fn(
  "Relay.platform.provenDatabase"
)(function* (
  engine: DockerEngine,
  config: Pick<RelayConfig, "installationId" | "provenHearth">
) {
  const proven = provenHearth(config)
  if (!proven) return null
  const database = (yield* containersBesideHearth(engine, proven)).get(
    "database"
  )
  if (!database?.State.Running) return null
  const created = environmentValue(database, "MYSQL_DATABASE")
  if (!proven.databaseName || created !== proven.databaseName) {
    return yield* new PlatformError({
      reason: `Hearth uses the database ${proven.databaseName ?? "(unset)"}, but its MySQL container was created for ${created ?? "none"}. Kiln backs up the database its MySQL container was created with, so set Hearth's DB_NAME to match.`,
    })
  }
  return database
})

// The container each Hearth's address reached, by Hearth container and
// address, so reads don't search its networks each time. Each read checks
// it still answers there.
const addressed = new Map<string, string>()

/** The container on one of Hearth's networks that answers to `host`. */
const addressedContainer = Effect.fnUntraced(function* (
  engine: DockerEngine,
  hearth: DockerContainerInspect,
  host: string
) {
  const networks = Object.keys(hearth.NetworkSettings?.Networks ?? {}).filter(
    (network) => network !== "host" && network !== "none"
  )
  const key = `${hearth.Id}/${host}`
  const known = addressed.get(key)
  if (known) {
    const container = yield* inspectOptional(engine.inspectContainer(known))
    if (
      container &&
      networks.some((network) => answersTo(container, network, host))
    ) {
      return container
    }
    addressed.delete(key)
  }
  for (const network of networks) {
    const members = (yield* engine.listContainers({
      all: true,
      filters: { network: [network] },
    })).filter((member) => member.Id !== hearth.Id)
    // Coolify addresses its databases by container name; Compose by service.
    const named = members.find((member) => member.Names.includes(`/${host}`))
    for (const member of named ? [named] : members) {
      const container = yield* inspectOptional(
        engine.inspectContainer(member.Id)
      )
      if (container && answersTo(container, network, host)) {
        if (addressed.size >= 64) addressed.clear()
        addressed.set(key, container.Id)
        return container
      }
    }
  }
  return null
})

// Whether Docker's DNS on `network` gives `host` to the container.
function answersTo(
  container: DockerContainerInspect,
  network: string,
  host: string
): boolean {
  const endpoint = container.NetworkSettings?.Networks?.[network]
  return (
    endpoint !== undefined &&
    (containerName(container) === host ||
      endpoint.IPAddress === host ||
      endpoint.Aliases?.includes(host) === true ||
      endpoint.DNSNames?.includes(host) === true)
  )
}

// Whether each container has `sh`, by container ID. Images don't change
// under a container, so each is asked once.
const shells = new Map<string, boolean>()

/**
 * Whether a running container has a shell to open a terminal in, or null
 * when it isn't running or Docker couldn't say.
 */
const hasShell = Effect.fnUntraced(function* (
  engine: DockerEngine,
  container: DockerContainerInspect | null
) {
  if (!container?.State.Running) return null
  const known = shells.get(container.Id)
  if (known !== undefined) return known
  const found = yield* engine
    .exec(container.Id, ["sh", "-c", "true"], { timeout: 5_000 })
    .pipe(
      Effect.as(true),
      Effect.catch((cause) =>
        Effect.succeed(
          /executable file not found|no such file or directory/iu.test(
            cause.message
          )
            ? false
            : null
        )
      )
    )
  if (found === null) return null
  if (shells.size >= 64) shells.clear()
  shells.set(container.Id, found)
  return found
})

// Coolify runs its Traefik under this name.
const COOLIFY_PROXY_CONTAINER = "coolify-proxy"

/**
 * The Traefik in front of Hearth: the one this Relay runs, Coolify's, or
 * another running Traefik published on port 443.
 */
const platformProxy = Effect.fnUntraced(function* (
  engine: DockerEngine,
  config: Pick<RelayConfig, "resourceNamespace">
) {
  const traefik = (inspected: DockerContainerInspect | null) =>
    inspected?.State.Running &&
    /^traefik(?:[:@]|$)/u.test(inspected.Config.Image)
      ? inspected
      : null
  const own = yield* inspectOptional(
    engine.inspectContainer(relayResourceNames(config).traefikContainer)
  )
  if (own?.Config.Labels?.["kiln.relay.infrastructure"] === "traefik") {
    return { container: own, managedBy: "kiln" as const }
  }
  const coolify = traefik(
    yield* inspectOptional(engine.inspectContainer(COOLIFY_PROXY_CONTAINER))
  )
  if (coolify) return { container: coolify, managedBy: "coolify" as const }
  const published = yield* engine
    .listContainers({ filters: { publish: ["443"] } })
    .pipe(Effect.catch(() => Effect.succeed([])))
  for (const listed of published) {
    const external = traefik(
      yield* inspectOptional(engine.inspectContainer(listed.Id))
    )
    if (external) return { container: external, managedBy: "external" as const }
  }
  return null
})

/**
 * Kiln's services on this host, however they were deployed: by this Relay,
 * with Kiln's labels, or, as under Coolify, beside a Hearth that proved its
 * container.
 */
export const platformServiceContainers = Effect.fnUntraced(function* (
  engine: DockerEngine,
  config: Pick<
    RelayConfig,
    "dataDirectory" | "installationId" | "mode" | "provenHearth"
  >
) {
  const state =
    config.mode === "platform"
      ? yield* readPlatformState(config.dataDirectory)
      : null
  return yield* platformContainers(engine, config, state)
})

/** The container for one of Kiln's services, or the proxy in front of it. */
export const platformTargetContainer = Effect.fnUntraced(function* (
  context: Pick<PlatformReadContext, "config" | "engine">,
  target: RelayPlatformTarget
) {
  const { config, engine } = context
  if (target === "proxy") {
    return (yield* platformProxy(engine, config))?.container ?? null
  }
  return (yield* platformServiceContainers(engine, config)).get(target) ?? null
})

/**
 * The container for one of Kiln's services or its proxy, only when this
 * Relay installed and manages it. Shells are opened only in these.
 */
export const platformManagedContainer = Effect.fnUntraced(function* (
  context: Pick<PlatformReadContext, "config" | "engine">,
  target: RelayPlatformTarget
) {
  const { config, engine } = context
  if (config.mode !== "platform") return null
  if (target === "proxy") {
    const proxy = yield* platformProxy(engine, config)
    return proxy?.managedBy === "kiln" ? proxy.container : null
  }
  const state = yield* readPlatformState(config.dataDirectory)
  if (!state) return null
  return (yield* platformContainers(engine, config, state)).get(target) ?? null
})

/** Whether Kiln's services run beside this Relay without it managing them. */
export const externalPlatformPresent = Effect.fn(
  "Relay.platform.externalPresent"
)(function* (
  engine: DockerEngine,
  config: Pick<RelayConfig, "installationId" | "provenHearth">
) {
  if (!config.installationId) return false
  const listed = yield* engine.listContainers({
    filters: {
      label: [
        `${KILN_INSTALLATION_LABEL}=${config.installationId}`,
        `${RESOURCE_LABEL}=${resourceLabels.hearth}`,
      ],
    },
  })
  if (listed.length > 0) return true
  // A recreated Hearth proves its new container as it connects.
  const proven = provenHearth(config)
  if (!proven) return false
  return (
    (yield* inspectOptional(engine.inspectContainer(proven.containerId)))?.State
      .Running === true
  )
})

// ----------------------------------------------------------------- actions

/**
 * A restart or repair Hearth asked for. Only the Hearth this Relay installed
 * may ask; the caller checks with `isPlatformOwner` first.
 */
export const platformAction = Effect.fn("Relay.platform.action")(function* (
  context: PlatformContext,
  input: Exclude<RelayPlatformActionInput, { action: "restore" }>
) {
  if (input.action === "repair") return yield* reconcilePlatform(context)
  if (input.role === "proxy") return yield* restartPlatformProxy(context)
  return yield* restartPlatformService(context, input.role)
})

/**
 * Checks Hearth can be restarted now, so Hearth hears why not before it
 * asks; `restartPlatformService` restarts it once Hearth has its answer.
 */
export const checkHearthRestart = Effect.fn("Relay.platform.checkRestart")(
  function* (context: PlatformContext) {
    const { config, engine } = context
    const state = yield* readPlatformState(config.dataDirectory)
    if (!state) {
      return yield* new PlatformError({
        reason: "This Relay hasn't installed Kiln",
      })
    }
    if (state.phase === "maintenance") {
      return yield* new PlatformError({
        reason:
          "Hearth is held stopped for maintenance; run `kiln-relay platform start-hearth` on the Relay's host",
      })
    }
    if (yield* updateRunning(config.dataDirectory, state.names.hearth)) {
      return yield* new PlatformError({
        reason: `${state.names.hearth} is being updated; try again once the update finishes`,
      })
    }
    const container = yield* inspectOptional(
      engine.inspectContainer(state.names.hearth)
    )
    if (
      !container ||
      container.Config.Labels?.[KILN_INSTALLATION_LABEL] !==
        state.installationId
    ) {
      return yield* new PlatformError({
        reason: `${state.names.hearth} is missing; repair Kiln's services to recreate it`,
      })
    }
    return passed(state)
  }
)

/** Restarts the Traefik this Relay runs in front of Hearth. */
const restartPlatformProxy = Effect.fnUntraced(function* (
  context: PlatformContext
) {
  const { config, engine } = context
  const proxy = yield* platformProxy(engine, config)
  if (proxy?.managedBy !== "kiln") {
    return yield* new PlatformError({
      reason: "Kiln doesn't run the Traefik in front of Hearth here",
    })
  }
  yield* engine.restartContainer(proxy.container.Id, {
    seconds: 10,
    timeout: 60_000,
  })
  return passed(yield* readPlatformState(config.dataDirectory))
})

/**
 * Restarts one of Kiln's services, holding the installation lock and the
 * container's update lock. Hearth isn't restarted while maintenance holds
 * it stopped, which an operator may have started since it was asked for.
 */
export const restartPlatformService = Effect.fn("Relay.platform.restart")(
  function* (context: PlatformContext, role: RelayPlatformServiceRole) {
    const { config, engine } = context
    return yield* withPlatformLock(
      config.dataDirectory,
      Effect.gen(function* () {
        const state = yield* readPlatformState(config.dataDirectory)
        if (!state) {
          return yield* new PlatformError({
            reason: "This Relay hasn't installed Kiln",
          })
        }
        if (role === "hearth" && state.phase === "maintenance") {
          return yield* new PlatformError({
            reason: "Hearth is held stopped for maintenance",
          })
        }
        const name = state.names[role]
        const result = yield* withServiceLock(
          config.dataDirectory,
          name,
          Effect.gen(function* () {
            const container = yield* inspectOptional(
              engine.inspectContainer(name)
            )
            if (
              !container ||
              container.Config.Labels?.[KILN_INSTALLATION_LABEL] !==
                state.installationId
            ) {
              return yield* new PlatformError({
                reason: `${name} is missing; repair Kiln's services to recreate it`,
              })
            }
            yield* engine.restartContainer(container.Id, {
              seconds: 30,
              timeout: 90_000,
            })
          })
        )
        if (result === BUSY) {
          return yield* new PlatformError({
            reason: `${name} is being updated; try again once the update finishes`,
          })
        }
        return passed(state)
      })
    )
  }
)

/**
 * Runs an offline restore of Hearth's database: only while maintenance
 * holds Hearth stopped, and holding Hearth's update lock throughout, so
 * neither a pass, a restart, nor an update starts Hearth mid-restore.
 * Installations this Relay didn't install run it as before.
 */
export const withPlatformRestoreHold = <A, E, R>(
  config: Pick<RelayConfig, "dataDirectory">,
  effect: Effect.Effect<A, E, R>
) =>
  Effect.gen(function* () {
    const installed = yield* readPlatformState(config.dataDirectory)
    if (!installed) return yield* effect
    return yield* withPlatformLock(
      config.dataDirectory,
      Effect.gen(function* () {
        const state = yield* readPlatformState(config.dataDirectory)
        if (state?.phase !== "maintenance") {
          return yield* new PlatformError({
            reason:
              "Run `kiln-relay platform stop-hearth` first, so Hearth stays stopped while its database is restored",
          })
        }
        const result = yield* withServiceLock(
          config.dataDirectory,
          state.names.hearth,
          effect
        )
        if (result === BUSY) {
          return yield* new PlatformError({
            reason: "Hearth is being updated; restore once the update finishes",
          })
        }
        return result
      })
    )
  })

/**
 * Why Kiln's updater may not update a container now: the Hearth a Relay
 * installed is held stopped for maintenance, such as an offline restore.
 */
export const platformUpdateRefusal = Effect.fn("Relay.platform.updateRefusal")(
  function* (dataDirectory: string, container: string) {
    const state = yield* readPlatformState(dataDirectory).pipe(
      Effect.catch(() => Effect.succeed(null))
    )
    return state?.phase === "maintenance" && state.names.hearth === container
      ? "Kiln's Hearth is held stopped for maintenance; run `kiln-relay platform start-hearth` before updating it"
      : null
  }
)

/**
 * Variables an update of Kiln's Hearth sets over those its container has:
 * the `KILN_INSTALL_*` a Hearth created now would get, which don't recreate
 * a running Hearth on their own.
 */
export const platformUpdateEnvironment = Effect.fn(
  "Relay.platform.updateEnvironment"
)(function* (
  config: Pick<RelayConfig, "dataDirectory" | "mode" | "platformProxy">,
  container: string
) {
  if (config.mode !== "platform") return {}
  const state = yield* readPlatformState(config.dataDirectory).pipe(
    Effect.catch(() => Effect.succeed(null))
  )
  return state?.names.hearth === container
    ? hearthInstallEnvironment(state, config)
    : {}
})

// --------------------------------------------------------------- lifecycle

export interface PlatformStartup {
  /** The installation, or null when this Relay doesn't run Kiln. */
  readonly state: PlatformState | null
  /** Why platform mode didn't start, when it was asked for. */
  readonly refused: string | null
}

/**
 * Loads, or on first start creates, the installation record, and points the
 * Relay's configuration at it: its installation ID, bootstrap token, and
 * platform backup key. Runs before pairing, so the bootstrap invitation uses
 * the token Hearth will be given.
 *
 * A Relay that already belongs to an installation (it has paired with a
 * Hearth, or adopted an installation ID) never creates a second one.
 */
export const startPlatform = Effect.fn("Relay.platform.start")(function* (
  config: RelayConfig,
  engine: DockerEngine,
  input: {
    readonly environment?: NodeJS.ProcessEnv
    readonly pairedClients: number
    /** Only the running Relay saves its environment into the record. */
    readonly saveInputs: boolean
  }
) {
  const existing = yield* readPlatformState(config.dataDirectory)
  if (config.mode !== "platform") {
    if (existing) {
      yield* Effect.logWarning(
        "This Relay installed Kiln, but KILN_RELAY_MODE isn't platform, so it leaves Hearth and its database as they are. Set KILN_RELAY_MODE=platform to manage them again."
      )
    }
    return { refused: null, state: null } satisfies PlatformStartup
  }
  const inputs = platformInputs(input.environment)
  let state = existing
  if (!state) {
    // An ID the operator set is the one to install with; one adopted from
    // a Hearth means this Relay already serves an installation.
    const adopted = config.installationId && !config.installationIdConfigured
    if (input.pairedClients > 0 || adopted) {
      return {
        refused:
          "Platform mode installs Kiln only on a new Relay. This one already belongs to an installation, so it keeps running as a Relay node.",
        state: null,
      } satisfies PlatformStartup
    }
    if (!input.saveInputs) {
      return {
        refused: "Kiln isn't installed on this Relay yet",
        state: null,
      } satisfies PlatformStartup
    }
    const own = yield* ownContainer(engine, config).pipe(
      Effect.catch(() => Effect.succeed(null))
    )
    const relayImage = own?.Config.Image ?? null
    const created: PlatformState = {
      ...newPlatformState(
        config,
        inputs,
        defaultHearthImage(relayImage, config.gitRepository)
      ),
      install: platformInstall(input.environment ?? process.env, false),
    }
    state = yield* withPlatformLock(
      config.dataDirectory,
      Effect.gen(function* () {
        // Another process may have installed it while this one waited.
        const raced = yield* readPlatformState(config.dataDirectory)
        if (raced) return raced
        yield* writePlatformState(config.dataDirectory, created)
        return created
      })
    )
    yield* Effect.logInfo(`Installing Kiln ${state.installationId}`)
  } else if (input.saveInputs) {
    const next = withPlatformInputs(state, inputs, config)
    if (next !== state) {
      state = yield* updatePlatformState(config.dataDirectory, (current) =>
        withPlatformInputs(current, inputs, config)
      )
    }
  }
  applyPlatformConfig(config, state)
  return { refused: null, state } satisfies PlatformStartup
})

function applyPlatformConfig(config: RelayConfig, state: PlatformState) {
  if (config.installationId && config.installationId !== state.installationId) {
    console.warn(
      `KILN_INSTALLATION_ID ${config.installationId} differs from the installed Kiln's ${state.installationId}; using ${state.installationId}`
    )
  }
  config.installationId = state.installationId
  config.installationIdConfigured = true
  // Hearth is given the record's token, so the Relay must expect it.
  config.bootstrapToken = Redacted.make(state.secrets.bootstrapToken)
  // The record's key, which the recovery code people saved holds.
  if (
    config.platformBackupKey &&
    Redacted.value(config.platformBackupKey) !== state.secrets.platformBackupKey
  ) {
    console.warn(
      "KILN_PLATFORM_BACKUP_KEY differs from the installed Kiln's backup key; using the installed key, which its recovery code holds"
    )
  }
  config.platformBackupKey = Redacted.make(state.secrets.platformBackupKey)
  config.platformEdge = platformEdge(config, state)
  // Players reach game servers at Hearth's host unless told otherwise.
  if (config.gameHostSource === "relay") {
    config.gameHost = new URL(state.hearth.url).hostname
    config.gameHostSource = "configured"
  }
}

/** Hearth behind bundled Traefik, at the host in its https address. */
function platformEdge(
  config: Pick<RelayConfig, "platformProxy">,
  state: PlatformState
): RelayConfig["platformEdge"] {
  const host = proxiedHost(state)
  if (config.platformProxy !== "traefik" || !host) return null
  return {
    host,
    network: state.names.network,
    upstream: `http://${state.names.hearth}:${HEARTH_CONTAINER_PORT}`,
  }
}

// The latest few. Each new one is made only while no Hearth has paired, so
// older ones expired unused, except the one the installed Hearth paired by.
const OWNER_INVITATIONS_KEPT = 16

/** Records a pairing invitation as the installed Hearth's. */
export function addOwnerInvitation(
  dataDirectory: string,
  invitationId: string
) {
  return updatePlatformState(dataDirectory, (state) =>
    state.ownerInvitationIds.includes(invitationId)
      ? state
      : {
          ...state,
          ownerInvitationIds: [...state.ownerInvitationIds, invitationId].slice(
            -OWNER_INVITATIONS_KEPT
          ),
        }
  )
}

// --------------------------------------------------------------------- CLI

const CLI_USAGE = `Usage: kiln-relay platform <command>

  status                         Show Kiln's services and any problem
  setup-url                      Print the link that creates Hearth's administrator
  repair                         Create what's missing and start what stopped, now
  stop-hearth                    Hold Hearth stopped; its database keeps running
  start-hearth                   Let Hearth run again
  restore <backup>               Put a platform backup back, here or on a new machine
  environment                    Print Hearth's settings in the record, as NAME=VALUE lines
  set <NAME> [<value>]           Change one of Kiln's settings without Hearth's Settings page
  recover --confirm <id>         Start an empty database after its volume was lost`

/**
 * `kiln-relay platform environment`: the record's settings for Hearth, one
 * `NAME=VALUE` line each and nothing else, for the Relay's container to be
 * started with, as from a volume just restored onto. It reads only the
 * record, so it runs before the Relay's first start. A setting whose value
 * has a line break is left out and named on standard error.
 */
export const printPlatformHearthSettings = Effect.fn(
  "Relay.platform.cli.environment"
)(function* (
  dataDirectory: string,
  print: (text: string) => void,
  warn: (text: string) => void
) {
  const state = yield* readPlatformState(dataDirectory)
  if (!state) {
    return yield* new PlatformError({
      reason:
        "This Relay hasn't installed Kiln, so there are no settings for Hearth here. Restore a platform backup onto its volume first.",
    })
  }
  const { lines, unwritable } = platformHearthSettings(state)
  for (const line of lines) print(line)
  for (const name of unwritable) {
    warn(
      `Left out ${name}: its value has a line break, which an environment file can't hold. Set it on the Relay's container yourself.`
    )
  }
})

/**
 * `kiln-relay platform …`, for an operator at the Relay's console. These work
 * without Hearth, and in a recovery container that shares the Relay's data
 * volume and Docker socket.
 */
export const runPlatformCli = Effect.fn("Relay.platform.cli")(function* (
  args: ReadonlyArray<string>,
  context: PlatformContext,
  print: (text: string) => void
) {
  const { config } = context
  const command = args[1]
  const state = yield* readPlatformState(config.dataDirectory)
  if (!state) {
    return yield* new PlatformError({
      reason:
        "This Relay hasn't installed Kiln. Start it with KILN_RELAY_MODE=platform to install.",
    })
  }
  switch (command) {
    case "status": {
      const status = yield* platformStatus(
        { blocked: false, config, engine: context.engine, issue: null },
        null,
        null
      )
      print(
        [
          `Installation ${state.installationId} (${state.phase})`,
          `Hearth       ${state.hearth.url}`,
          ...status.services.map(
            (service) =>
              `${service.role.padEnd(12)} ${service.state}${service.image ? `  ${service.image}` : ""}`
          ),
        ].join("\n")
      )
      return
    }
    case "setup-url":
      print(platformSetupUrl(state))
      return
    case "repair": {
      const result = yield* reconcilePlatform(context)
      if (result.issue)
        return yield* new PlatformError({ reason: result.issue })
      print("Kiln's services are running")
      return
    }
    case "stop-hearth":
    case "start-hearth": {
      const phase = command === "stop-hearth" ? "maintenance" : "ready"
      yield* updatePlatformState(config.dataDirectory, (current) =>
        current.phase === phase ? current : { ...current, phase }
      )
      const result = yield* reconcilePlatform(context)
      if (result.issue)
        return yield* new PlatformError({ reason: result.issue })
      print(
        phase === "maintenance"
          ? "Hearth is stopped and stays stopped until `kiln-relay platform start-hearth`"
          : "Hearth is running"
      )
      return
    }
    case "recover": {
      const confirmIndex = args.indexOf("--confirm")
      if (args[confirmIndex + 1] !== state.installationId || confirmIndex < 0) {
        return yield* new PlatformError({
          reason: `This starts Hearth's database empty. Confirm with --confirm ${state.installationId}`,
        })
      }
      yield* updatePlatformState(config.dataDirectory, (current) => ({
        ...current,
        databaseInitializedAt: null,
        phase: "maintenance",
      }))
      const result = yield* reconcilePlatform(context)
      if (result.issue)
        return yield* new PlatformError({ reason: result.issue })
      print(
        `Hearth's database is empty and Hearth is held stopped. Restore a platform backup with \`kiln-relay platform restore <backup>\`, or start afresh with \`kiln-relay platform start-hearth\`.`
      )
      return
    }
    default:
      return yield* new PlatformError({ reason: CLI_USAGE })
  }
})
