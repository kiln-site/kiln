import { createHash, randomBytes } from "node:crypto"
import { createReadStream, createWriteStream } from "node:fs"
import { mkdir, open, rename, rm, stat, statfs } from "node:fs/promises"
import { join } from "node:path"
import { pipeline } from "node:stream/promises"

import type {
  BrickRecipe,
  RelayInstanceImageCheckResult,
} from "@workspace/contracts"
import { checkContainerImages, installedRevision } from "./image-checks.js"
import type {
  BrickVariableValue,
  DatabaseEngine,
  RelayCreateDatabase,
  RelayDatabaseExport,
  RelayDatabaseImport,
  RelayDatabaseLimits,
  RelayDatabasePublicStatus,
  RelayDatabaseNetwork,
  RelayDatabaseContainer,
  RelayDatabaseWipe,
  RelayDeleteDatabase,
  RelayPowerAction,
  RelayManagedDatabase,
  RelayDatabaseMember,
  DatabaseConnectionMemberKind,
  RelayRotateDatabaseCredentials,
  InstanceObservedState,
  ProvisioningWorkPhase,
  RelayInventoryLookup,
  RelayInventoryItem,
  ResourceLimits,
} from "@workspace/contracts"
import {
  brickInputSensitive,
  brickInputs,
  brickRevision,
  databaseEngineRuntimes,
  databaseEngineSupportsLogicalBackups,
  databaseEngineSchema,
  databaseVersionChangeProblem,
  databaseFileRootId,
  relayDatabaseDumpExportFile,
  NO_RESOURCE_LIMITS,
  relayManagedDatabaseSchema,
  resolveResourceLimits,
} from "@workspace/contracts"
import { Effect, Option, Result } from "effect"

import { resolveDatabaseBrick, type ResolvedDatabaseBrick } from "./bricks.js"
import { RelayRefusalError } from "./effect/errors.js"
import { ensuringPromise } from "./effect/promise.js"
import { traceRelayEffect, traceRelayPromise } from "./effect/runtime.js"
import { collectProcessErrors } from "./database-backups.js"
import type { FileRoot } from "./files.js"
import {
  databaseMemberAliases,
  type DatabaseConnections,
} from "./database-connections.js"
import type { RelayConfig } from "./config.js"
import type { DockerDriver } from "./docker.js"
import {
  type ContainerHealthcheck,
  createContainer,
  runWithInput,
  WORKLOAD_SLICE_LABEL,
} from "./docker-container-spec.js"
import {
  DockerEngine,
  ensureImage,
  isDockerNotFound,
  type DockerContainerSummary,
  type DockerExecProcess,
  streamIntoProcess,
} from "./docker-engine.js"
import { instanceIdFrom, physicalKey } from "./instance-keys.js"
import { provisioningStatus } from "./provisioning.js"
import {
  relayOwnerLabel,
  relayOwnsLabels,
  relayResourceNames,
} from "./relay-resources.js"
import { containerExitedCleanly } from "./power-state.js"
import { containerPower } from "./resource-power.js"
import {
  assertResourceLimitsFit,
  containerLimitSpec,
  containerResourceLimits,
} from "./resource-limits.js"

function databaseObservedState(
  container: DatabaseContainerInspect
): InstanceObservedState {
  if (container.State.Running) {
    if (container.State.Health?.Status === "starting") return "starting"
    return container.State.Health?.Status === "unhealthy" ? "failed" : "running"
  }
  return containerExitedCleanly(
    container.State.ExitCode,
    container.State.OOMKilled ?? false
  )
    ? "stopped"
    : "failed"
}

const DATABASE_KIND_LABEL = "kiln.resource.kind"
const DATABASE_KIND = "database"
// What a database client may print, where its output is kept.
const MAX_CLIENT_OUTPUT_BYTES = 1024 * 1024
// Dumps take as long as the database's data does, up to the deadline of the
// operation that runs them.
const DUMP_TIMEOUT_MS = 60 * 60_000
// A container a limits change set aside. Discovery skips it, and Relay
// startup finishes or undoes a replacement it interrupted.
const REPLACED_MARKER = "-replaced-"
// After the marker: whether the set-aside container was running.
const RUNNING_MARKER = "running-"
const STOPPED_MARKER = "stopped-"
// Docker walks every volume to measure them, so sizes are measured at most
// this often.
const DISK_USAGE_REFRESH_MS = 5 * 60_000

interface DatabaseEngineSpec {
  command?: ReadonlyArray<string>
  dataMount: string
  image: string
  internalPort: number
}

// What each engine's database ran with before databases ran Bricks. A
// container from then says only its engine, so this stands for the Brick
// it would have had. One made from a Brick records these on its labels.
// Frozen: it describes containers that already exist, so it never follows
// what the official Bricks come to say.
const engineSpecs: Record<DatabaseEngine, DatabaseEngineSpec> = {
  mysql: {
    dataMount: "/var/lib/mysql",
    image: "mysql:8.4",
    internalPort: 3306,
  },
  mariadb: {
    dataMount: "/var/lib/mysql",
    image: "mariadb:11.8",
    internalPort: 3306,
  },
  postgres: {
    dataMount: "/var/lib/postgresql/data",
    image: "postgres:17",
    internalPort: 5432,
  },
  redis: {
    command: [
      "redis-server",
      "--appendonly",
      "yes",
      "--aclfile",
      "/data/users.acl",
    ],
    dataMount: "/data",
    image: "redis:8",
    internalPort: 6379,
  },
  valkey: {
    command: [
      "valkey-server",
      "--appendonly",
      "yes",
      "--aclfile",
      "/data/users.acl",
    ],
    dataMount: "/data",
    image: "valkey/valkey:8",
    internalPort: 6379,
  },
}

interface DatabaseContainerInspect {
  Config: {
    Env?: ReadonlyArray<string> | null
    Image: string
    Labels: Record<string, string | undefined> | null
  }
  HostConfig?: {
    Memory?: number
    NanoCpus?: number
  } | null
  Id: string
  /** The image it runs, by ID. */
  Image?: string
  Name: string
  State: {
    Error?: string
    ExitCode: number
    Health?: { Status: string }
    OOMKilled?: boolean
    Running: boolean
    StartedAt?: string
    Status: string
  }
}

function databaseRecoveryLabels(
  config: Pick<RelayConfig, "resourceNamespace">,
  input: Pick<
    RelayCreateDatabase,
    "databaseName" | "flags" | "id" | "name" | "recipe"
  >,
  brick: ResolvedDatabaseBrick,
  createdAt: string
): Record<string, string> {
  const labels: Record<string, string> = {
    // The Brick it runs, and its answers that aren't secret. The login and
    // any secret Kiln made stay in the container's environment.
    "kiln.brick.format": brick.recipe.format,
    "kiln.brick.revision": String(brickRevision(brick.recipe)),
    "kiln.brick.id": brick.recipe.metadata.id,
    "kiln.brick.kind": "database",
    "kiln.brick.source": input.recipe,
    "kiln.brick.type": brick.engine,
    "kiln.brick.variables": JSON.stringify(publicAnswers(brick)),
    ...(brick.command.length === 0
      ? {}
      : { "kiln.database.command": JSON.stringify(brick.command) }),
    "kiln.database.created-at": createdAt,
    // What its Brick said of its container, which a replacement is made
    // from without reading the Brick again.
    "kiln.database.data-mount": brick.dataMount,
    "kiln.database.database-name": input.databaseName,
    "kiln.database.engine": brick.engine,
    ...flagsLabel(input.flags),
    "kiln.database.hostname": databaseHostname(input.id),
    "kiln.database.id": physicalKey(input.id),
    "kiln.database.image": brick.image,
    "kiln.database.name": input.name,
    "kiln.database.port": String(brick.internalPort),
    ...(brick.ready === null ? {} : { "kiln.database.ready": brick.ready }),
    "kiln.database.network": databaseResourceName(config, input.id, "network"),
    "kiln.database.volume": databaseResourceName(config, input.id, "data"),
    "kiln.relay.managed": "true",
    "kiln.relay.owned": "true",
    [DATABASE_KIND_LABEL]: DATABASE_KIND,
  }
  const owner = relayOwnerLabel(config)
  if (owner) {
    const separator = owner.indexOf("=")
    labels[owner.slice(0, separator)] = owner.slice(separator + 1)
  }
  return labels
}

/**
 * Callers hold the database's lane lock for each change (see
 * operation-plans.ts), so these methods don't lock themselves.
 */
export class DatabaseDriver {
  readonly #config: RelayConfig
  readonly #docker: DockerDriver
  readonly #engine: DockerEngine
  // Data volume sizes by volume name, from Docker's last measurement.
  #diskUsage: { measuredAt: number; sizes: ReadonlyMap<string, number> } = {
    measuredAt: 0,
    sizes: new Map(),
  }
  #diskUsageRefresh: Promise<void> | null = null

  constructor(
    config: RelayConfig,
    docker: DockerDriver,
    readonly connections: DatabaseConnections
  ) {
    this.#config = config
    this.#docker = docker
    this.#engine = new DockerEngine(config.dockerSocket)
    docker.allocations.register(DATABASE_KIND, async () =>
      (await this.#existing()).map(({ id, limits }) => ({ id, limits }))
    )
    // A database connected to another joins that one's network with its
    // own container.
    connections.useMembers("database", async (id) => {
      const [container] = await this.#discover([id])
      return container ? [{ container: container.Id }] : null
    })
  }

  /** The database's container, or null when there's no such database. */
  async containerOf(databaseId: string): Promise<string | null> {
    const [container] = await this.#discover([databaseId])
    return container?.Id ?? null
  }

  // What a public MySQL or MariaDB database's container needs for TLS: the
  // volume its certificate is kept in, and filling it before the container
  // starts. Null while it's private, and for other engines.
  #publicTls: (databaseId: string) => Promise<DatabaseTls | null> = async () =>
    null

  usePublicTls(take: (databaseId: string) => Promise<DatabaseTls | null>) {
    this.#publicTls = take
  }

  // Where opening a public database stands, which its listing carries.
  #publicStatus: (
    database: Pick<RelayManagedDatabase, "id">
  ) => RelayDatabasePublicStatus | null = () => null

  usePublicStatus(
    status: (
      database: Pick<RelayManagedDatabase, "id">
    ) => RelayDatabasePublicStatus | null
  ) {
    this.#publicStatus = status
  }

  // Puts a database's container at its addresses on its tailnets:
  // once a replacement's old container is gone, and before it starts, so an
  // attempt that failed is tried again. What it does is beside the
  // replacement or start, which go ahead either way.
  #tailscaleAddresses: (databaseId: string) => Promise<void> = async () => {}

  useTailscaleAddresses(take: (databaseId: string) => Promise<void>) {
    this.#tailscaleAddresses = take
  }

  async #takeTailscaleAddresses(databaseId: string): Promise<void> {
    const done = await promiseResult(() => this.#tailscaleAddresses(databaseId))
    if (Result.isFailure(done)) {
      console.warn(
        `Database ${databaseId} couldn't take its place on its tailnets:`,
        done.failure
      )
    }
  }

  /** Every database, with the placeholders of those still provisioning. */
  async list(): Promise<Array<RelayManagedDatabase>> {
    const [databases, provisioning] = await Promise.all([
      this.#existing(),
      this.#provisioning(),
    ])
    return withProvisioning(databases, provisioning)
  }

  // The databases that exist, as their containers report them.
  async #existing(): Promise<Array<RelayManagedDatabase>> {
    this.#refreshDiskUsage()
    const [containers, diskLimits] = await Promise.all([
      this.#discover(),
      this.#diskLimits(),
    ])
    return Promise.all(
      containers.map((container) =>
        this.#toManagedDatabase(container, diskLimits)
      )
    )
  }

  // Databases still provisioning, by ID: what each shows until it exists.
  async #provisioning(): Promise<ReadonlyMap<string, RelayManagedDatabase>> {
    const jobs = await Effect.runPromise(
      this.connections.state.listProvisioningJobs()
    )
    return new Map(
      jobs.flatMap((job) =>
        job.kind === "database" ? [[job.instanceId, job.placeholder]] : []
      )
    )
  }

  /** What a database shows from its create request until it exists. */
  placeholder(input: RelayCreateDatabase): RelayManagedDatabase {
    const brick = resolvedBrick(input)
    return relayManagedDatabaseSchema.parse({
      brickId: brick.recipe.metadata.id,
      containerId: null,
      createdAt: new Date().toISOString(),
      databaseName: input.databaseName,
      diskUsedBytes: null,
      engine: brick.engine,
      hostname: databaseHostname(input.id),
      id: input.id,
      image: brick.image,
      internalPort: brick.internalPort,
      members: [],
      limits: NO_RESOURCE_LIMITS,
      name: input.name,
      observedState: "provisioning",
      provisioning: { attempt: 0, error: null, phase: "awaiting_claim" },
      status: provisioningStatus("awaiting_claim", "database"),
      supportsImportExport: databaseEngineSupportsLogicalBackups(brick.engine),
      variables: publicAnswers(brick),
      flags: input.flags,
    })
  }

  /** Only the requested views of the requested databases. */
  inventory(
    requests: RelayInventoryLookup["requests"],
    signal: AbortSignal
  ): Promise<Array<RelayInventoryItem>> {
    return traceRelayPromise(
      "Databases.inventory",
      async () => {
        const containers = await this.#discover(
          [...new Set(requests.map((request) => request.id))],
          signal
        )
        const byId = new Map(
          containers.map((container) => [
            databaseIdOf(container.Config.Labels ?? {}),
            container,
          ])
        )
        const provisioning = await this.#provisioning()
        const items = await Promise.all(
          requests.map(async ({ id, view }) => {
            const container = byId.get(id)
            const placeholder = provisioning.get(id)
            if (!container) {
              return placeholder
                ? [
                    {
                      id,
                      view,
                      observedState: placeholder.observedState,
                      ...(view === "detail" && { database: placeholder }),
                    },
                  ]
                : []
            }
            const item: RelayInventoryItem = {
              id,
              view,
              observedState:
                placeholder?.observedState ?? databaseObservedState(container),
            }
            // Only the detail view needs the network's attached containers.
            if (view === "detail") {
              const [database] = withProvisioning(
                [
                  await this.#toManagedDatabase(
                    container,
                    await this.#diskLimits(),
                    signal
                  ),
                ],
                provisioning
              )
              item.database = database
            }
            return [item]
          })
        )
        return items.flat()
      },
      { "database.count": requests.length }
    )
  }

  // The database as Docker reports it, for work that runs inside it.
  async target(id: string): Promise<RelayManagedDatabase> {
    return this.#required(id)
  }

  // The database's container and data volume. Docker measures the volume on
  // request; a measurement that fails leaves its size out, not the rest.
  async inspect(id: string): Promise<RelayDatabaseContainer> {
    const container = await this.#container(id)
    const labels = container.Config.Labels ?? {}
    const volume = requiredLabel(labels, "kiln.database.volume")
    const engine = this.#engine
    const [inspected, volumes] = await Effect.runPromise(
      Effect.all(
        [
          Effect.option(engine.inspectVolume(volume)),
          engine
            .volumeUsage({ timeout: 60_000 })
            .pipe(Effect.orElseSucceed(() => [])),
        ],
        { concurrency: "unbounded" }
      )
    )
    this.#recordDiskUsage(volumes)
    const size = volumes.find((candidate) => candidate.Name === volume)
      ?.UsageData?.Size
    return {
      containerName: container.Name.replace(/^\//u, ""),
      dataDirectory: Option.getOrUndefined(inspected)?.Mountpoint || null,
      volumeBytes: size !== undefined && size >= 0 ? size : null,
    }
  }

  // Deletes everything in the database and leaves it empty, with the same
  // name, login, and connections.
  async wipe(input: RelayDatabaseWipe): Promise<RelayManagedDatabase> {
    const database = await this.#required(input.databaseId)
    if (!database.observedState.match(/^(?:running|starting)$/u)) {
      throw RelayRefusalError.make({
        code: "state_conflict",
        message: "Start the database before wiping it",
      })
    }
    const container = requiredContainerId(database)
    const wipe = databaseWipeClient(database, input.username, input.password)
    await Effect.runPromise(
      this.#engine.execWithInput(container, wipe.command, {
        env: wipe.env,
        input: wipe.input,
        maxOutputBytes: 64 * 1024,
        overflow: "The database wipe printed more than expected",
        timeout: 120_000,
      })
    )
    return this.#required(input.databaseId)
  }

  async backupTarget(id: string): Promise<RelayManagedDatabase> {
    const database = await this.#required(id)
    if (!databaseEngineSupportsLogicalBackups(database.engine)) {
      throw new Error(
        `${database.engine} logical backups are not supported yet`
      )
    }
    if (!database.observedState.match(/^(?:running|starting)$/u)) {
      throw new Error(
        "Start the database before creating or restoring a backup"
      )
    }
    return database
  }

  /**
   * Creates a database and waits until it accepts connections, calling
   * `onPhase` as each step starts. A failed create removes what it made.
   */
  async create(
    input: RelayCreateDatabase,
    onPhase: (phase: ProvisioningWorkPhase) => Promise<void> = async () => {}
  ): Promise<RelayManagedDatabase> {
    await onPhase("preparing")
    if ((await this.#discover([input.id])).length > 0) {
      throw new Error("Database already exists")
    }
    // Worked out before anything is made: a Brick this Relay can't run, or
    // an answer it refuses, leaves nothing behind.
    const brick = resolvedBrick(input)
    const createdAt = new Date().toISOString()
    const labels = databaseRecoveryLabels(this.#config, input, brick, createdAt)
    const container = databaseResourceName(this.#config, input.id, "database")
    const network = labels["kiln.database.network"]
    const volume = labels["kiln.database.volume"]
    let containerCreated = false
    let networkCreated = false
    let volumeCreated = false

    const created = await promiseResult(async () => {
      await onPhase("pulling_image")
      await Effect.runPromise(ensureImage(this.#engine, brick.image))
      await onPhase("creating_container")
      await Effect.runPromise(
        this.#engine.createVolume({ labels, name: volume })
      )
      volumeCreated = true
      await Effect.runPromise(
        this.#engine.createNetwork({ internal: true, labels, name: network })
      )
      networkCreated = true
      if (brick.engine === "redis" || brick.engine === "valkey") {
        await writeAclFile(
          this.#engine,
          brick.image,
          volume,
          input.username,
          input.password
        )
      }
      await Effect.runPromise(
        createContainer(this.#engine, {
          command: [...brick.command, ...input.flags],
          env: brick.environment,
          healthcheck: databaseHealthcheck(brick.engine, brick.ready),
          hostname: databaseHostname(input.id),
          image: brick.image,
          labels,
          mounts: [{ source: volume, target: brick.dataMount, type: "volume" }],
          name: container,
          network: { aliases: databaseHostnames(input.id), name: network },
          restart: "unless-stopped",
          ...this.#docker.allocations.workloadSpec(),
        })
      )
      containerCreated = true
      await onPhase("finalizing")
      await Effect.runPromise(
        this.#engine.startContainer(container, { timeout: 120_000 })
      )
      await waitUntilReady(this.#engine, container)
      return await this.#required(input.id)
    })
    if (Result.isFailure(created)) {
      const engine = this.#engine
      await Effect.runPromise(
        Effect.gen(function* () {
          if (containerCreated) {
            yield* engine
              .removeContainer(container, { force: true })
              .pipe(Effect.ignore)
          }
          if (networkCreated) {
            yield* engine.removeNetwork(network).pipe(Effect.ignore)
          }
          if (volumeCreated) {
            yield* engine.removeVolume(volume).pipe(Effect.ignore)
          }
        })
      )
      throw created.failure
    }
    return created.success
  }

  /**
   * Changes the database's limits. Docker changes memory and CPU limits in
   * place, but can't remove one, so removing one recreates the container
   * over the same data volume. The Relay keeps the disk limit.
   */
  async setLimits(input: RelayDatabaseLimits): Promise<RelayManagedDatabase> {
    const container = await this.#container(input.databaseId)
    const id = input.databaseId
    const current = (
      await this.#toManagedDatabase(container, await this.#diskLimits())
    ).limits
    const next = resolveResourceLimits(current, input.limits)
    const [filesystem, others] = await Promise.all([
      statfs(this.#config.rootDirectory),
      this.#docker.allocations.others(DATABASE_KIND, id),
    ])
    assertResourceLimitsFit({
      assignableMemoryBytes: this.#docker.allocations.assignableMemoryBytes,
      currentDiskBytes: current.diskBytes,
      currentMemoryBytes: current.memoryBytes,
      limits: next,
      nodeDiskBytes: filesystem.blocks * filesystem.bsize,
      others,
    })
    const removed = (key: "cpuMillis" | "memoryBytes") =>
      current[key] !== null && next[key] === null
    if (removed("cpuMillis") || removed("memoryBytes")) {
      // The slow path: a new container over the same data, ready again.
      await traceRelayPromise(
        "relay.databases.replaceContainer",
        () => this.#replaceContainer(container, next),
        { "relay.database_id": input.databaseId }
      )
    } else if (
      next.cpuMillis !== current.cpuMillis ||
      next.memoryBytes !== current.memoryBytes
    ) {
      const spec = containerLimitSpec(next)
      await Effect.runPromise(
        this.#engine.updateContainerResources(container.Id, {
          ...(next.memoryBytes !== null && { memoryBytes: next.memoryBytes }),
          ...(spec.nanoCpus !== undefined && { nanoCpus: spec.nanoCpus }),
        })
      )
    }
    if (next.diskBytes !== current.diskBytes) {
      await Effect.runPromise(
        this.connections.state.setDiskLimit(DATABASE_KIND, id, next.diskBytes)
      )
    }
    return this.#required(id)
  }

  /**
   * Deploys the database again as it is: its image pulled anew, and a new
   * container over the same data. It is away while one stops and the other
   * gets ready. Its image is the tag it was made from, so this runs
   * whatever release that tag names now.
   *
   * The old container is started again if the new one never gets ready.
   * That recovers the container, not the data: the new release opens the
   * same volume, and what it changed there before failing stays changed.
   * Only a backup undoes that.
   */
  async redeploy(
    databaseId: string,
    onPhase: (phase: ProvisioningWorkPhase) => Promise<void> = async () => {},
    /** Says what it found, for the deployment's log. */
    note: (text: string) => Promise<void> = async () => {},
    /**
     * A newer revision of its Brick to install, in place of what it has,
     * and answers it takes in place of its own, such as another version.
     */
    brick?: {
      recipe: string
      recipeDefinition: BrickRecipe
      variables?: Readonly<Record<string, BrickVariableValue>> | undefined
    },
    /** Flags its server starts with from now on, in place of its own. */
    flags?: ReadonlyArray<string>
  ): Promise<RelayManagedDatabase> {
    const container = await this.#container(databaseId)
    const { limits } = await this.#toManagedDatabase(
      container,
      await this.#diskLimits()
    )
    // Worked out before anything is pulled or stopped, so a recipe its
    // answers no longer fit leaves the database as it is.
    const revision = brick ? newRevision(container, brick) : undefined
    if (revision) {
      await note(
        `Installing revision ${revision.labels["kiln.brick.revision"]} of its Brick`
      )
    }
    if (flags !== undefined) {
      await note(
        flags.length === 0
          ? "Starting it without flags"
          : `Starting it with ${flags.join(" ")}`
      )
    }
    const image = revision?.image ?? databaseImage(container)
    // Pulled before anything stops, so a registry that can't be reached
    // leaves the database running.
    await onPhase("pulling_image")
    await Effect.runPromise(this.#engine.pullImage(image, { timeout: 300_000 }))
    // Which image it ran and which it will, to tell an update from a
    // redeploy of the same release, and to find the old one again.
    const pulled = await Effect.runPromise(
      this.#engine
        .inspectImage<{ Id?: string }>(image)
        .pipe(Effect.map(({ Id }) => Id ?? null))
    )
    const ran = container.Image ?? null
    await note(
      pulled !== null && pulled === ran
        ? `${image} is unchanged (${shortImageId(pulled)})`
        : `${image} is now ${shortImageId(pulled)}; it ran ${shortImageId(ran)}`
    )
    await onPhase("creating_container")
    await traceRelayPromise(
      "relay.databases.replaceContainer",
      () => this.#replaceContainer(container, limits, revision, flags),
      { "relay.database_id": databaseId }
    )
    return this.#required(databaseId)
  }

  /**
   * Deploys a MySQL or MariaDB database again with TLS for its gate, or
   * without it once it's private: one restart. The caller holds its lane.
   */
  async redeployForPublic(databaseId: string): Promise<void> {
    const container = await this.#container(databaseId)
    const { limits } = await this.#toManagedDatabase(
      container,
      await this.#diskLimits()
    )
    await traceRelayPromise(
      "relay.databases.replaceContainer",
      () => this.#replaceContainer(container, limits),
      { "relay.database_id": databaseId }
    )
  }

  /** Whether the database's container is there, for work kept beside it. */
  async exists(databaseId: string): Promise<boolean> {
    return (await this.#discover([databaseId])).length > 0
  }

  /**
   * The private network its clients join, as its container names it: the
   * oldest databases' have shorter names than databaseNetworkName gives.
   */
  async network(databaseId: string): Promise<string> {
    return requiredLabel(
      await this.#labels(databaseId),
      "kiln.database.network"
    )
  }

  /**
   * The TLS the database's container runs with: `gate` for its gate's, or
   * another value, as a public database's before its gate ended TLS itself
   * had; null without.
   */
  async tls(databaseId: string): Promise<string | null> {
    return (await this.#labels(databaseId))[TLS_LABEL] ?? null
  }

  /**
   * Keeps MySQL's and MariaDB's root login to their own container, as Kiln
   * uses it, before the database is open to the internet. Answers whether
   * that's so: false while the database isn't running to be asked.
   */
  async keepRootLocal(databaseId: string): Promise<boolean> {
    const database = await this.#required(databaseId)
    const statement = rootLocalStatement(database.engine)
    if (statement === null) return true
    if (database.observedState !== "running") return false
    await Effect.runPromise(
      this.#engine.execWithInput(
        requiredContainerId(database),
        ["sh", "-ec", statement.client],
        {
          input: statement.input,
          maxOutputBytes: MAX_CLIENT_OUTPUT_BYTES,
          overflow: "The database client printed more than expected",
          timeout: 60_000,
        }
      )
    )
    return true
  }

  // A new container over the old one's volume and network, with the same
  // environment. The old one is set aside until the new one is ready, and
  // put back if it never is.
  async #replaceContainer(
    container: DatabaseContainerInspect,
    limits: ResourceLimits,
    /** What a newer revision of its Brick runs, in place of what it has. */
    revision?: DatabaseRevision,
    /** Flags its server starts with, in place of those it has. */
    newFlags?: ReadonlyArray<string>
  ): Promise<void> {
    const recorded = container.Config.Labels ?? {}
    // The old container's labels, or those its new revision gives it, with
    // the flags it starts with from now on.
    const { [FLAGS_LABEL]: _flags, ...given } = revision?.labels ?? recorded
    const flags = newFlags ?? recordedFlags(recorded)
    const labels = { ...given, ...flagsLabel(flags) }
    const id = databaseIdOf(labels)
    const engine = databaseEngineSchema.parse(
      requiredLabel(labels, "kiln.database.engine")
    )
    const spec = recordedSpec(labels, engine)
    const name = container.Name.replace(/^\//u, "")
    const running = container.State.Running
    // A public MySQL or MariaDB database runs with TLS, which only its
    // gate uses.
    const tls = await this.#publicTls(id)
    // The name says whether it was running, for recovery after a restart.
    const aside = `${name}${REPLACED_MARKER}${running ? RUNNING_MARKER : STOPPED_MARKER}${randomBytes(4).toString("hex")}`
    const docker = this.#engine
    let setAside = false
    let created = false
    const replaced = await promiseResult(async () => {
      // Set aside before it stops, so a restart at any later step finds it.
      await Effect.runPromise(docker.renameContainer(container.Id, aside))
      setAside = true
      if (running) {
        await Effect.runPromise(
          docker.stopContainer(container.Id, { seconds: 30, timeout: 45_000 })
        )
      }
      await Effect.runPromise(
        createContainer(docker, {
          // Its flags come after its Brick's command, and Kiln's own for
          // TLS after those, so a flag never takes the gate's certificate
          // away.
          command: tls
            ? withTls(engine, [...(spec.command ?? []), ...flags])
            : [...(spec.command ?? []), ...flags],
          env: revision?.environment ?? containerEnvironment(container),
          healthcheck: databaseHealthcheck(
            engine,
            labels["kiln.database.ready"] ?? null
          ),
          hostname: databaseHostname(id),
          image: revision?.image ?? databaseImage(container),
          // What the old container's label said of it, not this one.
          labels: {
            ...Object.fromEntries(
              Object.entries(stringLabels(labels)).filter(
                ([label]) =>
                  label !== WORKLOAD_SLICE_LABEL && label !== TLS_LABEL
              )
            ),
            ...(tls && { [TLS_LABEL]: GATE_TLS }),
          },
          ...this.#docker.allocations.workloadSpec(),
          mounts: [
            {
              source: requiredLabel(labels, "kiln.database.volume"),
              target: spec.dataMount,
              type: "volume",
            },
            ...(tls
              ? [
                  {
                    source: tls.volume,
                    target: TLS_FOLDER,
                    type: "volume" as const,
                  },
                ]
              : []),
          ],
          name,
          network: {
            aliases: databaseHostnames(id),
            name: requiredLabel(labels, "kiln.database.network"),
          },
          restart: "unless-stopped",
          ...containerLimitSpec(limits),
        })
      )
      created = true
      // Its certificate is in place before it starts, which Redis needs.
      await tls?.fill(name)
      // The databases it's connected to, which it reached on the old one.
      await this.connections.reconcile({ id, kind: "database" }, [
        { container: name },
      ])
      if (running) {
        await Effect.runPromise(
          docker.startContainer(name, { timeout: 120_000 })
        )
        await waitUntilReady(docker, name)
      }
    })
    if (Result.isFailure(replaced)) {
      // The old container comes back as it was, running if it was.
      await Effect.runPromise(
        Effect.gen(function* () {
          if (created) {
            yield* docker
              .removeContainer(name, { force: true })
              .pipe(Effect.ignore)
          }
          if (setAside) yield* docker.renameContainer(container.Id, name)
          if (running) {
            yield* docker.startContainer(container.Id, { timeout: 120_000 })
          }
        }).pipe(Effect.ignore)
      )
      throw replaced.failure
    }
    // A container Docker won't remove now is tried again later; one left
    // behind is skipped, and removed when the Relay starts.
    await Effect.runPromise(
      this.#docker.cleanup.removeContainer(container.Id, {
        owner: { id, kind: "database" },
        reason: "replaced by a change to the database",
      })
    )
    await this.#takeTailscaleAddresses(id)
  }

  /**
   * Finishes replacements a Relay restart interrupted. A set-aside container
   * whose replacement exists goes once the replacement is ready, if the
   * database was running; a replacement that won't get ready makes way for
   * it again.
   * One without a replacement goes back, running if it was.
   */
  async recoverReplacements(): Promise<void> {
    const engine = this.#engine
    const config = this.#config
    // A restart can come between creating the replacement and joining it to
    // the databases this one is connected to.
    const replaced = (databaseId: string) =>
      Effect.promise(() => this.#takeTailscaleAddresses(databaseId))
    const reconnect = (databaseId: string, container: string) =>
      Effect.promise(() =>
        this.connections.reconcile({ id: databaseId, kind: "database" }, [
          { container },
        ])
      )
    const ready = (reference: string) =>
      Effect.tryPromise({
        try: () => waitUntilReady(engine, reference),
        catch: (cause) => cause,
      })
    await Effect.runPromise(
      Effect.gen(function* () {
        const listed = (yield* engine.listContainers({
          all: true,
          filters: { label: [`${DATABASE_KIND_LABEL}=${DATABASE_KIND}`] },
        })).filter((container) => relayOwnsLabels(config, container.Labels))
        const byName = new Map(
          listed.flatMap((container) =>
            container.Names.map((name) => [name, container] as const)
          )
        )
        for (const container of listed) {
          const current = container.Names[0] ?? ""
          const marker = current.lastIndexOf(REPLACED_MARKER)
          if (marker === -1) continue
          const original = current.slice(0, marker)
          const wasRunning = !current
            .slice(marker + REPLACED_MARKER.length)
            .startsWith(STOPPED_MARKER)
          const restore = Effect.gen(function* () {
            yield* engine.renameContainer(container.Id, original.slice(1))
            if (wasRunning) {
              yield* engine.startContainer(container.Id, { timeout: 120_000 })
            }
          })
          const replacement = byName.get(original)
          if (!replacement) {
            yield* restore
            continue
          }
          const databaseId = instanceIdFrom(
            replacement.Labels?.["kiln.database.id"]
          )
          if (databaseId) yield* reconnect(databaseId, replacement.Id)
          // As an uninterrupted change would: the replacement of a running
          // database must be ready, started if the restart caught it first.
          if (wasRunning) {
            const started = yield* Effect.result(
              (replacement.State === "running"
                ? Effect.void
                : engine.startContainer(replacement.Id, { timeout: 120_000 })
              ).pipe(Effect.andThen(ready(replacement.Id)))
            )
            if (started._tag === "Failure") {
              yield* engine
                .removeContainer(replacement.Id, { force: true })
                .pipe(Effect.ignore)
              yield* restore
              continue
            }
          }
          yield* engine
            .removeContainer(container.Id, { force: true })
            .pipe(Effect.ignore)
          if (databaseId) yield* replaced(databaseId)
        }
      }).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Could not finish interrupted database changes", {
            cause,
          })
        )
      )
    )
  }

  async action(input: {
    action: RelayPowerAction
    databaseId: string
  }): Promise<RelayManagedDatabase> {
    const database = await this.#required(input.databaseId)
    const container = requiredContainerId(database)
    // The databases it's connected to, joined before it starts. Only while
    // it's stopped does an attachment without its name there join again
    // with it: a running database keeps its connections until it stops.
    const connect = (repairNames: boolean) =>
      this.connections.reconcile(
        { id: database.id, kind: "database" },
        [{ container }],
        { repairNames }
      )
    // A restart is a stop and a start, with its names put right while it's
    // down.
    if (input.action !== "start") {
      await Effect.runPromise(
        containerPower(
          this.#engine,
          container,
          input.action === "restart" ? "stop" : input.action
        )
      )
    }
    if (input.action === "start" || input.action === "restart") {
      await connect(
        input.action === "restart" ||
          !database.observedState.match(/^(?:running|starting)$/u)
      )
      await this.#takeTailscaleAddresses(database.id)
      await Effect.runPromise(containerPower(this.#engine, container, "start"))
      // Started once its engine answers, not when Docker starts the process.
      await waitUntilReady(this.#engine, container)
    }
    return this.#required(input.databaseId)
  }

  delete(input: RelayDeleteDatabase) {
    return this.#delete(input)
  }

  async #delete(input: RelayDeleteDatabase) {
    const database = (await this.#existing()).find(
      (candidate) => candidate.id === input.databaseId
    )
    const labels = database ? await this.#labels(input.databaseId) : {}
    const container = database?.containerId ?? null
    const [network, volume] = await Promise.all([
      this.#ownedDatabaseResource(
        "network",
        input.databaseId,
        "network",
        labels["kiln.database.network"]
      ),
      this.#ownedDatabaseResource(
        "volume",
        input.databaseId,
        "data",
        labels["kiln.database.volume"]
      ),
    ])
    if (!container && !network && !volume) {
      throw new Error("Database not found")
    }
    const engine = this.#engine
    if (network) {
      const connected = await this.#attachedContainers(network)
      for (const attached of connected) {
        if (attached.Id === container) continue
        await Effect.runPromise(
          engine
            .disconnectNetwork(network, attached.Id, {
              force: true,
            })
            .pipe(Effect.ignore)
        )
      }
    }
    if (container) {
      await Effect.runPromise(
        engine.removeContainer(container, { force: true, timeout: 90_000 })
      )
    }
    // A network that won't go fails the delete, so it can be retried
    // rather than left behind unseen.
    if (network) {
      await Effect.runPromise(
        engine
          .removeNetwork(network)
          .pipe(Effect.catchIf(isDockerNotFound, () => Effect.void))
      )
    }
    await this.connections.forgetDatabase(input.databaseId)
    await Effect.runPromise(
      this.connections.state.setDiskLimit(DATABASE_KIND, input.databaseId, null)
    )
    if (input.deleteData && volume) {
      await Effect.runPromise(engine.removeVolume(volume))
    }
    await rm(join(this.dumpDirectory, physicalKey(input.databaseId)), {
      force: true,
      recursive: true,
    })
    return { databaseId: input.databaseId, deleted: true }
  }

  async rotateCredentials(
    input: RelayRotateDatabaseCredentials
  ): Promise<RelayManagedDatabase> {
    const database = await this.#required(input.databaseId)
    const container = requiredContainerId(database)
    if (!database.observedState.match(/^(?:running|starting)$/u)) {
      throw RelayRefusalError.make({
        code: "state_conflict",
        message: "Start the database before rotating its password",
      })
    }
    if (database.engine === "redis" || database.engine === "valkey") {
      const engine = database.engine
      const labels = await this.#labels(database.id)
      const volume = requiredLabel(labels, "kiln.database.volume")
      await writeAclFile(
        this.#engine,
        database.image,
        volume,
        input.username,
        input.nextPassword
      )
      const loaded = await promiseResult(() =>
        this.#client(
          container,
          databaseAclLoadClient(engine, input.username, input.currentPassword),
          undefined,
          60_000
        )
      )
      if (Result.isFailure(loaded)) {
        await writeAclFile(
          this.#engine,
          database.image,
          volume,
          input.username,
          input.currentPassword
        )
        throw loaded.failure
      }
      return this.#required(input.databaseId)
    }

    const sql = rotationSql(database.engine, input.username, input.nextPassword)
    await this.#client(
      container,
      databaseClient(database, input.username, input.currentPassword, "import"),
      sql,
      60_000
    )
    return this.#required(input.databaseId)
  }

  // The caller holds the database's lock and the member's across lookup,
  // saving intent, and attachment, so a queued connect can't recreate a row
  // after deletion has cleared it. A member without containers, as an App
  // before its first deploy, joins once it has them.
  async updateNetwork(
    input: RelayDatabaseNetwork
  ): Promise<RelayManagedDatabase> {
    const database = await this.#required(input.databaseId)
    const targets = await this.connections.resolve(input.member)
    if (!targets) throw new Error(memberNotFound[input.member.kind])
    await this.connections.set(input.member, database.id, input.connected)
    const issues = await this.connections.reconcile(input.member, targets)
    const failure =
      issues.find((issue) => issue.databaseId === database.id) ??
      issues.find((issue) => issue.databaseId === null)
    if (failure) {
      throw new Error(
        `${failure.message}. ${memberStillRunning[input.member.kind]} Retry the connection from the database page.`
      )
    }
    return this.#required(input.databaseId)
  }

  // Where databases' dump files live, a folder per database, for browsers to
  // transfer as files under `database:<databaseId>`.
  get dumpDirectory(): string {
    return join(this.#config.dataDirectory, "database-dumps")
  }

  /** A database's dump folder, relative to `dumpDirectory`. */
  async dumpFileRoot(databaseId: string): Promise<FileRoot> {
    await this.#dumpable(databaseId)
    await this.#dumpFolder(databaseId)
    return {
      directory: physicalKey(databaseId),
      id: databaseFileRootId(databaseId),
    }
  }

  // Dumps hold all of a database's data, so only the Relay may read them.
  async #dumpFolder(databaseId: string): Promise<string> {
    const folder = join(this.dumpDirectory, physicalKey(databaseId))
    await mkdir(folder, { mode: 0o700, recursive: true })
    return folder
  }

  /**
   * Dumps the database as its own user into its dump folder, for the
   * browser to download. The last export is replaced only by a whole one.
   */
  async exportDump(input: RelayDatabaseExport) {
    const database = await this.#dumpable(input.databaseId)
    const exported = join(
      await this.#dumpFolder(database.id),
      relayDatabaseDumpExportFile
    )
    // Each export writes its own file, so exports at once each finish whole.
    const partial = `${exported}.${randomBytes(8).toString("hex")}.partial`
    const child = await this.#start(
      database,
      databaseClient(database, input.username, input.password, "export"),
      false
    )
    const stderr = collectProcessErrors(child)
    const writing = pipeline(
      child.stdout,
      createWriteStream(partial, { flags: "wx", mode: 0o600 })
    )
    // Waited for alongside the write, so a client that stalls without
    // writing still times out.
    const exited = requireClientSuccess(child, stderr)
    const written = await Effect.runPromise(
      Effect.result(
        Effect.tryPromise({
          try: async () => {
            await Promise.all([writing, exited])
            const { size } = await stat(partial)
            await rename(partial, exported)
            return size
          },
          catch: (cause) => cause,
        })
      )
    )
    if (Result.isFailure(written)) {
      child.kill()
      await Promise.allSettled([writing, exited])
      await rm(partial, { force: true })
      throw written.failure
    }
    const size = written.success
    return {
      fileName: `${safeFileName(database.name)}-${new Date().toISOString().slice(0, 10)}.sql`,
      path: relayDatabaseDumpExportFile,
      size,
    }
  }

  /**
   * Runs the dump the browser uploaded to the database's dump folder into the
   * database as its own user, through pg_restore when it is a PostgreSQL
   * custom-format dump (pg_dump -Fc), then removes it.
   */
  async importDump(input: RelayDatabaseImport) {
    const database = await this.#dumpable(input.databaseId)
    const dump = join(
      this.dumpDirectory,
      physicalKey(database.id),
      input.fileName
    )
    // Each upload is run once, so it goes however its import ends.
    await removingAfter(dump, async () => {
      const custom = (await readDumpHead(dump)).equals(
        POSTGRES_CUSTOM_DUMP_MAGIC
      )
      if (custom && database.engine !== "postgres") {
        throw new Error(
          "PostgreSQL custom-format dumps can only be imported into PostgreSQL"
        )
      }
      const child = await this.#start(
        database,
        custom
          ? postgresRestoreClient(database, input.username, input.password)
          : databaseClient(database, input.username, input.password, "import"),
        true
      )
      const stderr = collectProcessErrors(child)
      // The client's own output isn't kept, but must be read for it to keep
      // going.
      child.stdout.resume()
      await streamIntoProcess(
        child,
        () => pipeline(createReadStream(dump), child.stdin),
        () => requireClientSuccess(child, stderr)
      )
    })
    return { databaseId: database.id, imported: true }
  }

  async #dumpable(id: string): Promise<RelayManagedDatabase> {
    const database = await this.#required(id)
    if (!databaseEngineSupportsLogicalBackups(database.engine)) {
      throw new Error(
        `${database.engine} data import and export are not supported yet`
      )
    }
    return database
  }

  #start(
    database: RelayManagedDatabase,
    client: DatabaseClient,
    stdin: boolean
  ): Promise<DockerExecProcess> {
    return Effect.runPromise(
      this.#engine.execProcess(requiredContainerId(database), client.command, {
        env: client.env,
        stdin,
      })
    )
  }

  /** Starts a process in a database's container, streaming its stdio. */
  process(
    database: Pick<RelayManagedDatabase, "containerId">,
    command: ReadonlyArray<string>,
    options: { readonly stdin?: boolean; readonly user?: string } = {}
  ): Promise<DockerExecProcess> {
    return Effect.runPromise(
      this.#engine.execProcess(requiredContainerId(database), command, options)
    )
  }

  // Runs a database client in the database's container, with `input` on its
  // stdin; credentials go through its environment.
  #client(
    container: string,
    client: DatabaseClient,
    input: string | Uint8Array | undefined,
    timeout: number
  ) {
    return Effect.runPromise(
      this.#engine.execWithInput(container, client.command, {
        env: client.env,
        input,
        maxOutputBytes: MAX_CLIENT_OUTPUT_BYTES,
        overflow: "The database client printed more than expected",
        timeout,
      })
    )
  }

  async #required(id: string): Promise<RelayManagedDatabase> {
    const database = (await this.#existing()).find(
      (candidate) => candidate.id === id
    )
    if (!database) throw new Error("Database not found")
    return database
  }

  async #labels(id: string): Promise<Record<string, string | undefined>> {
    return (await this.#container(id)).Config.Labels ?? {}
  }

  /**
   * What each database's image tag names now, against what its container
   * runs. A deploy pulls that tag again, which is how one takes an update.
   */
  async checkImages(
    ids: ReadonlyArray<string>,
    signal?: AbortSignal
  ): Promise<Array<RelayInstanceImageCheckResult>> {
    const containers = await this.#discover(ids, signal)
    return checkContainerImages(
      this.#engine,
      ids.map((id) => {
        const container = containers.find(
          (candidate) =>
            instanceIdFrom(candidate.Config.Labels?.["kiln.database.id"]) === id
        )
        const labels = container?.Config.Labels ?? {}
        const source = labels["kiln.brick.source"]
        return {
          ...(source && {
            brick: { revision: installedRevision(labels), source },
          }),
          container: container
            ? {
                image: databaseImage(container),
                imageId: container.Image ?? null,
              }
            : null,
          id,
        }
      }),
      signal
    )
  }

  async #container(id: string): Promise<DatabaseContainerInspect> {
    const container = (await this.#discover()).find(
      (candidate) =>
        instanceIdFrom(candidate.Config.Labels?.["kiln.database.id"]) === id
    )
    if (!container) throw new Error("Database not found")
    return container
  }

  async #discover(
    ids?: ReadonlyArray<string>,
    signal?: AbortSignal
  ): Promise<Array<DatabaseContainerInspect>> {
    const engine = this.#engine
    const config = this.#config
    return Effect.runPromise(
      Effect.gen(function* () {
        const listed = yield* engine.listContainers({
          all: true,
          filters: { label: [`${DATABASE_KIND_LABEL}=${DATABASE_KIND}`] },
        })
        return yield* engine.inspectContainers<DatabaseContainerInspect>(
          listed.flatMap((container) =>
            relayOwnsLabels(config, container.Labels) &&
            !container.Names.some((name) => name.includes(REPLACED_MARKER)) &&
            (!ids ||
              ids.includes(
                instanceIdFrom(container.Labels?.["kiln.database.id"]) ?? ""
              ))
              ? [container.Id]
              : []
          )
        )
      }),
      { signal }
    )
  }

  #diskLimits(): Promise<ReadonlyMap<string, number>> {
    return Effect.runPromise(
      this.connections.state.listDiskLimits(DATABASE_KIND)
    )
  }

  // Measures the data volumes in the background when the last measurement
  // is old, so listing never waits on Docker walking every volume.
  #refreshDiskUsage(): void {
    if (
      this.#diskUsageRefresh ||
      Date.now() - this.#diskUsage.measuredAt < DISK_USAGE_REFRESH_MS
    ) {
      return
    }
    // Docker walks every volume, so this is the slow part of reading
    // databases' disk use.
    this.#diskUsageRefresh = Effect.runPromise(
      traceRelayEffect(
        "relay.databases.diskUsage",
        this.#engine.volumeUsage({ timeout: 60_000 })
      ).pipe(
        Effect.map((volumes) => this.#recordDiskUsage(volumes)),
        Effect.ignore,
        Effect.ensuring(
          Effect.sync(() => {
            this.#diskUsageRefresh = null
          })
        )
      )
    )
  }

  #recordDiskUsage(
    volumes: ReadonlyArray<{
      readonly Name: string
      readonly UsageData?: { readonly Size?: number } | null
    }>
  ): void {
    this.#diskUsage = {
      measuredAt: Date.now(),
      sizes: new Map(
        volumes.flatMap((volume) => {
          const size = volume.UsageData?.Size
          return size !== undefined && size >= 0 ? [[volume.Name, size]] : []
        })
      ),
    }
  }

  async #toManagedDatabase(
    container: DatabaseContainerInspect,
    diskLimits: ReadonlyMap<string, number>,
    signal?: AbortSignal
  ): Promise<RelayManagedDatabase> {
    const labels = container.Config.Labels ?? {}
    const id = databaseIdOf(labels)
    const engine = databaseEngineSchema.parse(
      requiredLabel(labels, "kiln.database.engine")
    )
    const network = requiredLabel(labels, "kiln.database.network")
    const members = await this.#members(
      id,
      container.Id,
      network,
      await this.#attachedContainers(network, signal)
    )
    const observedState = databaseObservedState(container)
    const status = container.State.Running
      ? container.State.Health?.Status === "starting"
        ? "Initializing"
        : container.State.Health?.Status === "unhealthy"
          ? "Health check failed"
          : "Ready"
      : container.State.Error ||
        (container.State.ExitCode === 0
          ? "Stopped"
          : `Exited with code ${container.State.ExitCode}`)
    return relayManagedDatabaseSchema.parse({
      containerId: container.Id,
      createdAt: requiredLabel(labels, "kiln.database.created-at"),
      databaseName: requiredLabel(labels, "kiln.database.database-name"),
      engine,
      // Its name by its ID; one from before 12-character IDs answers to the
      // name its label recorded too.
      hostname: databaseHostname(id),
      id,
      // One made before databases ran Bricks runs its engine's.
      brickId: labels["kiln.brick.id"] ?? engine,
      brickRevision: installedRevision(labels),
      image: labels["kiln.database.image"] ?? container.Config.Image,
      internalPort: recordedSpec(labels, engine).internalPort,
      members,
      limits: {
        ...containerResourceLimits(container),
        diskBytes: diskLimits.get(id) ?? null,
      },
      diskUsedBytes:
        this.#diskUsage.sizes.get(
          requiredLabel(labels, "kiln.database.volume")
        ) ?? null,
      name: requiredLabel(labels, "kiln.database.name"),
      public: this.#publicStatus({ id }),
      observedState,
      startedAt:
        container.State.Running && container.State.StartedAt
          ? new Date(container.State.StartedAt).toISOString()
          : null,
      status,
      supportsImportExport: databaseEngineSupportsLogicalBackups(engine),
      variables: savedAnswers(labels),
      flags: recordedFlags(labels),
    })
  }

  // What the Relay keeps connected to the database, and what its network
  // holds now: game servers, App services, and other databases, with the
  // names each answers to there. A container that joined before members had
  // names takes its name when it next starts, restarts, or deploys, so the
  // names come from its attachment, and a name it lacks is reported as
  // pending.
  async #members(
    databaseId: string,
    ownContainer: string,
    network: string,
    attached: ReadonlyArray<DockerContainerSummary>
  ): Promise<Array<RelayDatabaseMember>> {
    const members = new Map<string, RelayDatabaseMember>()
    const member = (kind: DatabaseConnectionMemberKind, id: string) => {
      const key = `${kind}:${id}`
      let found = members.get(key)
      if (!found) {
        found = {
          attached: false,
          hostnames: [],
          id,
          kind,
          pendingHostnames: [],
          saved: false,
        }
        members.set(key, found)
      }
      return found
    }
    for (const saved of this.connections.members(databaseId)) {
      member(saved.kind, saved.id).saved = true
    }
    const resources = relayResourceNames(this.#config)
    // Each attached member container, with the names it should have there.
    const named: Array<{
      container: string
      names: ReadonlyArray<string>
      to: RelayDatabaseMember
    }> = []
    for (const candidate of attached) {
      if (candidate.Id === ownContainer) continue
      const labels = candidate.Labels ?? {}
      const instanceId = instanceIdFrom(labels[this.#config.serverIdLabel])
      const appId = instanceIdFrom(labels["kiln.app.id"])
      const otherDatabase = instanceIdFrom(labels["kiln.database.id"])
      let to: RelayDatabaseMember | null = null
      let names: ReadonlyArray<string> = []
      if (instanceId) {
        to = member("instance", instanceId)
        names = databaseMemberAliases(to)
      } else if (labels[DATABASE_KIND_LABEL] === "app" && appId) {
        to = member("app", appId)
        const service = labels["kiln.app.service"]
        names = service ? resources.appAliases(appId, service) : []
      } else if (
        labels[DATABASE_KIND_LABEL] === DATABASE_KIND &&
        otherDatabase &&
        otherDatabase !== databaseId
      ) {
        to = member("database", otherDatabase)
        names = databaseMemberAliases(to)
      }
      if (!to) continue
      to.attached = true
      named.push({ container: candidate.Id, names, to })
    }
    const inspected = new Map(
      named.length === 0
        ? []
        : (
            await Effect.runPromise(
              this.#engine.inspectContainers(
                named.map(({ container }) => container)
              )
            )
          ).map((container) => [
            container.Id,
            container.NetworkSettings?.Networks?.[network]?.Aliases ?? [],
          ])
    )
    for (const { container, names, to } of named) {
      for (const name of names) {
        if (inspected.get(container)?.includes(name)) {
          if (!to.hostnames.includes(name)) to.hostnames.push(name)
        } else if (!to.pendingHostnames.includes(name)) {
          to.pendingHostnames.push(name)
        }
      }
    }
    for (const found of members.values()) {
      // Not on the network now, it joins under its names.
      if (!found.attached)
        found.pendingHostnames.push(...databaseMemberAliases(found))
      found.pendingHostnames = found.pendingHostnames.filter(
        (name) => !found.hostnames.includes(name)
      )
    }
    return [...members.values()]
  }

  // Listed containers carry their labels, so none is inspected.
  async #attachedContainers(
    network: string,
    signal?: AbortSignal
  ): Promise<ReadonlyArray<DockerContainerSummary>> {
    return Effect.runPromise(
      this.#engine.listContainers({
        all: true,
        filters: { network: [network] },
      }),
      { signal }
    )
  }

  async #ownedDatabaseResource(
    kind: "network" | "volume",
    databaseId: string,
    suffix: "data" | "network",
    preferredName?: string
  ): Promise<string | null> {
    const key = physicalKey(databaseId)
    const fullName = databaseResourceName(this.#config, key, suffix)
    // The oldest databases' were named after an old ID's first 8.
    const legacyName =
      key === databaseId
        ? null
        : databaseResourceName(this.#config, key.slice(0, 8), suffix)
    const candidates = [preferredName, fullName, legacyName].flatMap(
      (name, index, names) =>
        name && names.indexOf(name) === index ? [name] : []
    )
    for (const name of candidates) {
      const inspected = await promiseResult(() =>
        Effect.runPromise<{ readonly Labels: unknown }, unknown>(
          kind === "network"
            ? this.#engine.inspectNetwork(name)
            : this.#engine.inspectVolume(name)
        )
      )
      // Only Docker saying it doesn't exist counts as absent; any other
      // failure fails the lookup, so a delete never reports the database
      // gone while something of it remains.
      if (Result.isFailure(inspected)) {
        if (isDockerNotFound(inspected.failure)) continue
        throw inspected.failure
      }
      const labels = stringLabels(inspected.success.Labels)
      if (
        labels[DATABASE_KIND_LABEL] === DATABASE_KIND &&
        instanceIdFrom(labels["kiln.database.id"]) === databaseId &&
        labels[`kiln.database.${kind}`] === name &&
        relayOwnsLabels(this.#config, labels)
      ) {
        return name
      }
    }
    return null
  }
}

function databaseResourceName(
  config: Pick<RelayConfig, "resourceNamespace">,
  id: string,
  suffix: "data" | "database" | "network"
): string {
  const prefix = config.resourceNamespace ? `${config.resourceNamespace}-` : ""
  return `${prefix}kiln-db-${id}-${suffix}`
}

// The private network a database's clients join to reach it.
export function databaseNetworkName(
  config: Pick<RelayConfig, "resourceNamespace">,
  id: string
): string {
  return databaseResourceName(config, physicalKey(id), "network")
}

// What a public MySQL or MariaDB database's container is given for TLS:
// its gate's login passes a password only on a connection MySQL sees as
// secure. The certificate is the Relay's own, made for the database; the
// gate reaches it on its private network and checks no name.
export interface DatabaseTls {
  /** The volume its certificate and key are kept in. */
  readonly volume: string
  /** Writes them into the container, made but not yet started. */
  readonly fill: (container: string) => Promise<void>
}

/** Where a public database's certificate is, in its container. */
export const TLS_FOLDER = "/kiln-tls"
// A container made to run with it, and the value that says it's for its
// gate.
const TLS_LABEL = "kiln.database.tls"
export const GATE_TLS = "gate"

// Its command with TLS turned on, from the files in TLS_FOLDER. Clients
// choose TLS or not; only its gate uses it.
function withTls(
  engine: DatabaseEngine,
  command: ReadonlyArray<string> | undefined
): Array<string> {
  // The images' entrypoints run the server with arguments that start with
  // a dash.
  if (engine === "mysql" || engine === "mariadb") {
    return [
      ...(command ?? []),
      `--ssl-cert=${TLS_FOLDER}/server.crt`,
      `--ssl-key=${TLS_FOLDER}/server.key`,
    ]
  }
  return [...(command ?? [])]
}

// The images let root in from anywhere; Kiln only uses it on the local
// socket. Null for engines without such a login.
function rootLocalStatement(
  engine: DatabaseEngine
): { readonly client: string; readonly input: string } | null {
  if (engine !== "mysql" && engine !== "mariadb") return null
  const password =
    engine === "mysql" ? "MYSQL_ROOT_PASSWORD" : "MARIADB_ROOT_PASSWORD"
  return {
    client: `MYSQL_PWD="$${password}" exec ${engine} --user=root`,
    input: "DROP USER IF EXISTS 'root'@'%';\n",
  }
}

function databaseHostname(id: string): string {
  return `database-${id}`
}

// Every name it answers to on its network: by its ID, and for a database
// from before 12-character IDs, by its old one, which Apps' configurations
// saved then may still use.
function databaseHostnames(id: string): Array<string> {
  return databaseMemberAliases({ id, kind: "database" })
}

// Its ID, from its labels: one from before 12-character IDs carries its old
// ID, which is its new one's physical key.
function databaseIdOf(
  labels: Readonly<Record<string, string | undefined>>
): string {
  const id = instanceIdFrom(requiredLabel(labels, "kiln.database.id"))
  if (!id)
    throw new Error("Database recovery label kiln.database.id is invalid")
  return id
}

function requiredContainerId(
  database: Pick<RelayManagedDatabase, "containerId">
): string {
  if (!database.containerId) throw new Error("Database container ID is missing")
  return database.containerId
}

// Each check passes only once the database serves its network port. The
// images first initialize on a temporary server that only listens on a local
// socket, and checking that one would report ready before the restart.
// Redis and Valkey answer any connection without a login with NOAUTH, which
// is enough to know they're serving.
//
// Databases are checked twice a second while they start, so they're ready as
// soon as they serve, and every five seconds after the first check passes.
function databaseHealthcheck(
  engine: DatabaseEngine,
  // Its Brick's `ready` command. One made before databases ran Bricks has
  // none recorded, and is checked as its engine always was.
  ready: string | null
): ContainerHealthcheck {
  return {
    command:
      ready ??
      (engine === "mysql"
        ? "mysqladmin ping -h 127.0.0.1 --silent"
        : engine === "mariadb"
          ? "healthcheck.sh --connect --innodb_initialized"
          : engine === "postgres"
            ? 'pg_isready -h 127.0.0.1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"'
            : `${engine === "redis" ? "redis-cli" : "valkey-cli"} ping | grep -qE '^(PONG|NOAUTH)'`),
    intervalMs: 5_000,
    retries: 24,
    startIntervalMs: 500,
    startPeriodMs: 60_000,
    timeoutMs: 3_000,
  }
}

interface DatabaseClient {
  readonly command: ReadonlyArray<string>
  readonly env: ReadonlyArray<string>
}

function databaseClient(
  database: RelayManagedDatabase,
  username: string,
  password: string,
  mode: "export" | "import"
): DatabaseClient {
  if (database.engine === "mysql") {
    return {
      command: [
        mode === "export" ? "mysqldump" : "mysql",
        "--user",
        username,
        ...(mode === "export"
          ? ["--single-transaction", "--skip-lock-tables", "--no-tablespaces"]
          : []),
        database.databaseName,
      ],
      env: [`MYSQL_PWD=${password}`],
    }
  }
  if (database.engine === "mariadb") {
    return {
      command: [
        mode === "export" ? "mariadb-dump" : "mariadb",
        "--user",
        username,
        ...(mode === "export"
          ? ["--single-transaction", "--skip-lock-tables"]
          : []),
        database.databaseName,
      ],
      env: [`MYSQL_PWD=${password}`],
    }
  }
  return {
    command: [
      mode === "export" ? "pg_dump" : "psql",
      "--username",
      username,
      "--dbname",
      database.databaseName,
      ...(mode === "export"
        ? ["--clean", "--if-exists", "--no-owner"]
        : ["--set", "ON_ERROR_STOP=on"]),
    ],
    env: [`PGPASSWORD=${password}`],
  }
}

// SQL databases are dropped and created again as their administrator, from
// inside the container, the way backup restores reach them. The name comes
// from the container's label, which only allows [a-z0-9_]. Redis and Valkey
// flush everything as the database's own user.
function databaseWipeClient(
  database: RelayManagedDatabase,
  username: string,
  password: string
): DatabaseClient & { input: string } {
  const name = database.databaseName
  if (database.engine === "postgres") {
    return {
      command: [
        "psql",
        "--set",
        "ON_ERROR_STOP=on",
        "--username",
        username,
        "--dbname",
        "postgres",
      ],
      env: [`PGPASSWORD=${password}`],
      input: `DROP DATABASE IF EXISTS "${name}" WITH (FORCE);\nCREATE DATABASE "${name}";\n`,
    }
  }
  if (database.engine === "mysql" || database.engine === "mariadb") {
    const root =
      database.engine === "mysql"
        ? "MYSQL_ROOT_PASSWORD"
        : "MARIADB_ROOT_PASSWORD"
    const client = database.engine === "mysql" ? "mysql" : "mariadb"
    return {
      command: ["sh", "-ec", `MYSQL_PWD="$${root}" exec ${client} --user=root`],
      env: [],
      input: `DROP DATABASE IF EXISTS \`${name}\`;\nCREATE DATABASE \`${name}\`;\n`,
    }
  }
  return {
    ...keyValueClient(database.engine, username, password, ["FLUSHALL"]),
    input: "",
  }
}

// Redis and Valkey's clients both read the password from REDISCLI_AUTH, and
// exit 0 on an error reply, such as a failed login, unless given -e.
function keyValueClient(
  engine: "redis" | "valkey",
  username: string,
  password: string,
  command: ReadonlyArray<string>
): DatabaseClient {
  return {
    command: [
      engine === "redis" ? "redis-cli" : "valkey-cli",
      "-e",
      "--user",
      username,
      ...command,
    ],
    env: [`REDISCLI_AUTH=${password}`],
  }
}

// What pg_dump -Fc writes first.
const POSTGRES_CUSTOM_DUMP_MAGIC = Buffer.from("PGDMP")

// Restores a custom-format dump from stdin into the database, leaving
// ownership and grants to the database's own user, and stopping at the
// first error, as text imports do.
function postgresRestoreClient(
  database: RelayManagedDatabase,
  username: string,
  password: string
): DatabaseClient {
  return {
    command: [
      "pg_restore",
      "--username",
      username,
      "--dbname",
      database.databaseName,
      "--no-owner",
      "--no-privileges",
      "--exit-on-error",
    ],
    env: [`PGPASSWORD=${password}`],
  }
}

function databaseAclLoadClient(
  engine: "redis" | "valkey",
  username: string,
  password: string
): DatabaseClient {
  return keyValueClient(engine, username, password, ["ACL", "LOAD"])
}

function rotationSql(
  engine: "mariadb" | "mysql" | "postgres",
  username: string,
  password: string
): string {
  const escapedPassword = password
    .replaceAll("\\", "\\\\")
    .replaceAll("'", "''")
  if (engine === "postgres") {
    return `ALTER USER "${username}" WITH PASSWORD '${escapedPassword}';\n`
  }
  // MariaDB keeps ALTER USER for logins with CREATE USER, which this hasn't,
  // and lets any login set its own password.
  if (engine === "mariadb") {
    return `SET PASSWORD = PASSWORD('${escapedPassword}');\n`
  }
  return `ALTER USER '${username}'@'%' IDENTIFIED BY '${escapedPassword}';\n`
}

// Writes the users file Redis and Valkey load into their data volume, with
// the image's own shell in a one-off container.
async function writeAclFile(
  engine: DockerEngine,
  image: string,
  volume: string,
  username: string,
  password: string
) {
  const passwordHash = createHash("sha256").update(password).digest("hex")
  const acl = `user default off\nuser ${username} reset on #${passwordHash} ~* &* +@all\n`
  await Effect.runPromise(
    runWithInput(
      engine,
      {
        command: [
          "-c",
          "cat > /data/users.acl && chown 999:999 /data/users.acl && chmod 600 /data/users.acl",
        ],
        entrypoint: "sh",
        image,
        mounts: [{ source: volume, target: "/data", type: "volume" }],
        name: "",
      },
      acl,
      { maxOutputBytes: MAX_CLIENT_OUTPUT_BYTES, timeout: 60_000 }
    )
  )
}

// Half the start interval of the health check, so a passing check is seen
// soon after it lands. Inspecting a container is a cheap local request.
const READY_POLL_MS = 250

// A create's Brick with its answers and the login Kiln gives it.
function resolvedBrick(input: RelayCreateDatabase): ResolvedDatabaseBrick {
  return resolveDatabaseBrick(
    input.recipeDefinition,
    input.variables,
    {
      host: databaseHostname(input.id),
      name: input.databaseName,
      password: input.password,
      username: input.username,
    },
    input.recipe
  )
}

/** A container's environment, by name. */
function containerEnvironment(
  container: DatabaseContainerInspect
): Record<string, string> {
  return Object.fromEntries(
    (container.Config.Env ?? []).map((entry) => {
      const separator = entry.indexOf("=")
      return [entry.slice(0, separator), entry.slice(separator + 1)]
    })
  )
}

/** What a database's container is made with under a newer Brick revision. */
interface DatabaseRevision {
  environment: Record<string, string>
  image: string
  labels: Record<string, string | undefined>
}

/**
 * A database's container under a newer revision of its Brick: the recipe
 * resolved with the answers it already has. Its login stays exactly as it
 * is, since the engine made it once from those variables and Kiln's own
 * commands read them back; so does its data, which must be where the new
 * recipe looks for it. Throws, changing nothing, when the recipe can't run
 * that way.
 */
function newRevision(
  container: DatabaseContainerInspect,
  brick: {
    recipe: string
    recipeDefinition: BrickRecipe
    variables?: Readonly<Record<string, BrickVariableValue>> | undefined
  }
): DatabaseRevision {
  const labels = container.Config.Labels ?? {}
  const id = databaseIdOf(labels)
  const engine = databaseEngineSchema.parse(
    requiredLabel(labels, "kiln.database.engine")
  )
  const spec = recordedSpec(labels, engine)
  const environment = containerEnvironment(container)
  const login = databaseEngineRuntimes[engine].env
  const variable = (supplied: string) =>
    Object.entries(login).find(([, value]) => value === supplied)?.[0]
  const kept = (supplied: string) => {
    const name = variable(supplied)
    return (name === undefined ? undefined : environment[name]) ?? ""
  }
  const inputs = brickInputs(brick.recipeDefinition)
  // The answers it has that the recipe still asks, and each secret Kiln
  // made, read back from the variable the recipe gives it to.
  const saved = savedAnswers(labels)
  const answers: Record<string, BrickVariableValue> = Object.fromEntries(
    Object.entries(saved).filter(([key]) =>
      inputs.some((input) => input.key === key)
    )
  )
  const refused = (reason: string) =>
    new Error(`This revision of its Brick can't be installed: ${reason}`)
  // Answers it takes in place of its own: never a secret, which Kiln made
  // and its data was first given, and never a version its data can't move
  // to in place.
  for (const [key, value] of Object.entries(brick.variables ?? {})) {
    const input = inputs.find((candidate) => candidate.key === key)
    if (!input || input.type === "secret") {
      throw refused(`it doesn't take ${key} as a new answer`)
    }
    const was = saved[key]
    if (key === "version" && was !== undefined) {
      const problem = databaseVersionChangeProblem(
        engine,
        String(was),
        String(value)
      )
      if (problem !== null) throw refused(problem)
    }
    answers[key] = value
  }
  const deploy = brick.recipeDefinition.deploy
  for (const [name, supplied] of Object.entries(login)) {
    if (supplied !== "generated") continue
    const key = /^\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}$/u.exec(
      (deploy?.type === "image" ? deploy.env?.[name] : undefined) ?? ""
    )?.[1]
    if (key !== undefined && environment[name] !== undefined) {
      answers[key] = environment[name]
    }
  }
  const resolved = resolveDatabaseBrick(
    brick.recipeDefinition,
    answers,
    {
      host: databaseHostname(id),
      name:
        kept("database.name") || (labels["kiln.database.database-name"] ?? ""),
      password: kept("database.password"),
      username: kept("database.username"),
    },
    brick.recipe
  )
  if (resolved.engine !== engine) {
    throw refused(`it is a ${resolved.engine} database, not ${engine}`)
  }
  // Its data would be left where the old recipe kept it.
  if (resolved.dataMount !== spec.dataMount) {
    throw refused(
      `it keeps its data in ${resolved.dataMount}, and this database's is in ${spec.dataMount}`
    )
  }
  if (resolved.internalPort !== spec.internalPort) {
    throw refused(`it listens on port ${resolved.internalPort}`)
  }
  const {
    "kiln.database.command": _command,
    "kiln.database.ready": _ready,
    ...rest
  } = labels
  return {
    environment: {
      ...resolved.environment,
      // Its login as the engine was first given it.
      ...Object.fromEntries(
        Object.keys(login).flatMap((name) =>
          environment[name] === undefined ? [] : [[name, environment[name]]]
        )
      ),
    },
    image: resolved.image,
    labels: {
      ...rest,
      "kiln.brick.format": resolved.recipe.format,
      "kiln.brick.id": resolved.recipe.metadata.id,
      "kiln.brick.kind": "database",
      "kiln.brick.revision": String(brickRevision(resolved.recipe)),
      "kiln.brick.source": brick.recipe,
      "kiln.brick.type": resolved.engine,
      "kiln.brick.variables": JSON.stringify(publicAnswers(resolved)),
      ...(resolved.command.length === 0
        ? {}
        : { "kiln.database.command": JSON.stringify(resolved.command) }),
      "kiln.database.image": resolved.image,
      ...(resolved.ready === null
        ? {}
        : { "kiln.database.ready": resolved.ready }),
    },
  }
}

// A Brick's answers a label can keep: none of its secrets.
// Its Brick's answers that aren't secret, as its container's label keeps
// them; none for one made before databases ran Bricks.
function savedAnswers(
  labels: Record<string, string | undefined>
): Record<string, BrickVariableValue> {
  return Result.getOrElse(
    Result.try(
      () =>
        JSON.parse(labels["kiln.brick.variables"] ?? "{}") as Record<
          string,
          BrickVariableValue
        >
    ),
    () => ({})
  )
}

function publicAnswers(
  brick: ResolvedDatabaseBrick
): Record<string, BrickVariableValue> {
  const sensitive = new Set(
    brickInputs(brick.recipe).flatMap((input) =>
      brickInputSensitive(input) ? [input.key] : []
    )
  )
  return Object.fromEntries(
    Object.entries(brick.values).filter(([key]) => !sensitive.has(key))
  )
}

// What a database's container is made with: what its Brick recorded on its
// labels, or for one from before then, what its engine ran with.
function recordedSpec(
  labels: Record<string, string | undefined>,
  engine: DatabaseEngine
): Omit<DatabaseEngineSpec, "image"> {
  const fallback = engineSpecs[engine]
  const dataMount = labels["kiln.database.data-mount"]
  const port = Number(labels["kiln.database.port"])
  if (!dataMount || !Number.isInteger(port) || port <= 0) return fallback
  return {
    command: recordedCommand(labels) ?? fallback.command,
    dataMount,
    internalPort: port,
  }
}

// Its flags, as its label keeps them: none without one, or for one that
// can't be read.
const FLAGS_LABEL = "kiln.database.flags"

function flagsLabel(flags: ReadonlyArray<string>): Record<string, string> {
  return flags.length === 0 ? {} : { [FLAGS_LABEL]: JSON.stringify(flags) }
}

function recordedFlags(
  labels: Record<string, string | undefined>
): Array<string> {
  const recorded = labels[FLAGS_LABEL]
  if (recorded === undefined) return []
  const parsed = Result.getOrElse(
    Result.try(() => JSON.parse(recorded) as unknown),
    () => null
  )
  return Array.isArray(parsed) &&
    parsed.every((part): part is string => typeof part === "string")
    ? parsed
    : []
}

function recordedCommand(
  labels: Record<string, string | undefined>
): ReadonlyArray<string> | undefined {
  const recorded = labels["kiln.database.command"]
  if (recorded === undefined) return undefined
  const parsed = Result.getOrElse(
    Result.try(() => JSON.parse(recorded) as unknown),
    () => null
  )
  return Array.isArray(parsed) &&
    parsed.every((part): part is string => typeof part === "string")
    ? parsed
    : undefined
}

// The image a database's containers are made from: the tag it was created
// with, whatever release of it a container runs.
function databaseImage(container: DatabaseContainerInspect): string {
  return (
    container.Config.Labels?.["kiln.database.image"] ?? container.Config.Image
  )
}

// An image's ID as people compare them: its first 12 hex digits.
function shortImageId(id: string | null): string {
  return id === null
    ? "an unknown image"
    : id.replace(/^sha256:/u, "").slice(0, 12)
}

async function waitUntilReady(
  engine: DockerEngine,
  container: string
): Promise<void> {
  const deadline = Date.now() + 180_000
  while (Date.now() < deadline) {
    const { State: state } = await Effect.runPromise(
      engine.inspectContainer<DatabaseContainerInspect>(container)
    )
    if (!state.Running) {
      const said = await lastWords(engine, container)
      throw new Error(
        `${state.Error || `Database exited with code ${state.ExitCode}`}${said ? `: ${said}` : ""}`
      )
    }
    if (!state.Health || state.Health.Status === "healthy") return
    if (state.Health.Status === "unhealthy") {
      throw new Error("Database failed its startup health check")
    }
    await new Promise((resolve) => setTimeout(resolve, READY_POLL_MS))
  }
  throw new Error("Database did not become ready within 3 minutes")
}

// What a database that exited last said, as a flag it doesn't know: its
// last lines, without Docker's timestamps. Empty when they can't be read.
async function lastWords(
  engine: DockerEngine,
  container: string
): Promise<string> {
  const output = await Effect.runPromise(
    engine
      .containerLogs(container, { maxBytes: 64 * 1024, tail: 3, tty: false })
      .pipe(Effect.orElseSucceed(() => ({ stderr: "", stdout: "" })))
  )
  return `${output.stdout}\n${output.stderr}`
    .split("\n")
    .map((line) => line.replace(/^\S+Z\s/u, "").trim())
    .filter((line) => line.length > 0)
    .join(" / ")
    .slice(0, 500)
}

function promiseResult<TResult>(run: () => Promise<TResult>) {
  return Effect.runPromise(
    Effect.result(Effect.tryPromise({ try: run, catch: (cause) => cause }))
  )
}

function requiredLabel(
  labels: Readonly<Record<string, string | undefined>>,
  name: string
): string {
  const value = labels[name]
  if (!value) throw new Error(`Database recovery label ${name} is missing`)
  return value
}

function stringLabels(value: unknown): Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {}
  const labels: Record<string, string> = {}
  for (const [name, label] of Object.entries(value)) {
    if (typeof label === "string") labels[name] = label
  }
  return labels
}

// The start of an uploaded dump, enough to tell a custom-format one.
async function readDumpHead(path: string): Promise<Buffer> {
  const opened = await Effect.runPromise(
    Effect.tryPromise({
      try: () => open(path, "r"),
      catch: (cause) =>
        (cause as NodeJS.ErrnoException).code === "ENOENT"
          ? new Error("Upload a dump to import first")
          : cause,
    })
  )
  const head = Buffer.alloc(POSTGRES_CUSTOM_DUMP_MAGIC.byteLength)
  return ensuringPromise(
    async () => head.subarray(0, (await opened.read(head)).bytesRead),
    () => void opened.close()
  )
}

// Runs `run`, then removes `path` however it went.
function removingAfter<A>(path: string, run: () => Promise<A>): Promise<A> {
  return Effect.runPromise(
    Effect.tryPromise({ try: run, catch: (cause) => cause }).pipe(
      Effect.ensuring(Effect.promise(() => rm(path, { force: true })))
    )
  )
}

async function requireClientSuccess(
  child: DockerExecProcess,
  stderr: () => string
): Promise<void> {
  const code = await child.waitFor({
    timeout: DUMP_TIMEOUT_MS,
    timedOut: "The database client took longer than an hour",
  })
  if (code !== 0) {
    throw new Error(stderr() || `${child.program} exited with code ${code}`)
  }
}

function safeFileName(name: string): string {
  return (
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/gu, "-")
      .replace(/^-+|-+$/gu, "") || "database"
  )
}

// Databases with the state of any still provisioning: one whose container
// exists shows its provisioning until the job finishes, and one without a
// container yet shows its placeholder.
function withProvisioning(
  databases: ReadonlyArray<RelayManagedDatabase>,
  placeholders: ReadonlyMap<string, RelayManagedDatabase>
): Array<RelayManagedDatabase> {
  const pending = new Map(placeholders)
  const listed = databases.map((database) => {
    const placeholder = pending.get(database.id)
    if (!placeholder) return database
    pending.delete(database.id)
    return {
      ...database,
      observedState: placeholder.observedState,
      provisioning: placeholder.provisioning,
      status: placeholder.status,
    }
  })
  return [...listed, ...pending.values()]
}

const memberNotFound = {
  app: "App not found on this Relay",
  database: "Database not found on this Relay",
  instance: "Server not found on this Relay",
} as const

const memberStillRunning = {
  app: "Your app was not stopped.",
  database: "Your database was not stopped.",
  instance: "Your server was not stopped.",
} as const
