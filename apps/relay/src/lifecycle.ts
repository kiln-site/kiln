import { tunnelProxyConfig } from "./tunnel-https.js"
import { createHash, randomBytes } from "node:crypto"
import {
  access,
  chmod,
  chown,
  mkdir,
  readdir,
  readFile,
  rm,
  statfs,
  writeFile,
} from "node:fs/promises"
import { join, resolve as resolvePath, sep } from "node:path"
import { Effect, Fiber, Schedule } from "effect"

import type { DatabaseConnections } from "./database-connections.js"
import {
  brickProvisioningAnswers,
  resolveBrick,
  resolveBrickForProvisioning,
  tunnelBrick,
} from "./bricks.js"
import { directoryApparentSizeEffect } from "./disk-usage.js"
import { writeFileAtomic } from "./effect/atomic-file.js"
import { recoverPromise, tapPromiseError } from "./effect/promise.js"
import { reportRelayError } from "./effect/runtime.js"
import type {
  BrickRecipe,
  RelayCreateInstance,
  RelayInstance,
  RelayInstancePendingPrimaryPort,
  RelayInstancePortAllocation,
  RelayInstancePortInput,
  RelayInstancePortsState,
  RelayInstancePortsWriteResult,
  RelayInstancePortLease,
  RelayInstancePortLeaseRequest,
  RelayInstanceWebRoute,
  RelayInstanceWebRouteState,
  RelayProxyDiagnostics,
  RelayProxySettings,
  Tunnel,
  TunnelApply,
  TunnelConfig,
  TunnelDns,
  TunnelDnsResult,
  TunnelState,
  RelayUpdateInstanceStartup,
  ProvisioningWorkPhase,
  ResourceLimits,
  ResourceLimitsInput,
  BrickVariableValue,
} from "@workspace/contracts"
import {
  brickRevision,
  appTailscaleMember,
  databaseTailscaleMember,
  instanceTailscaleMember,
  instanceTailscaleMemberId,
  relayProxySettingsSchema,
  relayInstanceSchema,
  resolveResourceLimits,
  resourceLimitsEqual,
  migrateLegacyTailscaleBindings,
  tunnelConfigSchema,
  tunnelDnsSchema,
  tunnelSchema,
  webRouteService,
} from "@workspace/contracts"
import type { BrickCatalog, GameServerBrick } from "./bricks.js"
import {
  relayContainerId,
  type RelayConfig,
  type RelayInstanceConfig,
} from "./config.js"
import type { DockerDriver } from "./docker.js"
import {
  type ContainerSpec,
  createContainer,
  runContainer,
} from "./docker-container-spec.js"
import { containerName, DockerEngine } from "./docker-engine.js"
import {
  INSTALLATION_MARKER_ENV,
  INSTALLATION_MARKER_LABEL,
  INSTALLATION_MARKER_PROTOCOL_LABEL,
  installationMarkerName,
  supportsInstallationMarkerProtocol,
} from "./installation-marker.js"
import { HostPorts } from "./host-ports.js"
import {
  dockerPortBindingsForAllocations,
  portAllocationContainerLabels,
  portLabelsRequireRestart,
  portProtocols,
} from "./port-allocations.js"
import { INSTANCE_STOP_TIMEOUT_SECONDS } from "./power-state.js"
import {
  assertResourceLimitsFit,
  containerLimitSpec,
  formatAllocationBytes,
  resourceLimitLabels,
  widestResourceLimits,
} from "./resource-limits.js"
import {
  exclusive,
  laneKeys,
  LaneRejectedError,
  type OperationLanes,
} from "./operation-lanes.js"
import { checkWebRoutes } from "./web-route-check.js"
import { operation, runOperation } from "./operations/operation.js"
import {
  appIdFromRouteOwner,
  relayOwnerLabels,
  relayOwnsLabels,
  relayResourceNames,
  type RelayResourceNames,
} from "./relay-resources.js"
import type { RelayStoredWebRoute } from "./effect/state.js"
import type { WebCertificates } from "./web-certificates.js"
import { RelayPortAllocationError, RelayRefusalError } from "./effect/errors.js"
import {
  instanceIdFrom,
  physicalKey,
  physicalShortKey,
} from "./instance-keys.js"
import {
  activeTunnelBindings,
  allocateTunnelSubnet,
  assignTailscaleBindingAddresses,
  tunnelCorefile,
  tunnelHostsFile,
  TUNNEL_DNS_MOUNT,
  tunnelFirewallIsCurrent,
  tunnelFirewallRules,
  tunnelServiceAddress,
  tunnelWithoutMembers,
  TUNNEL_FORWARD_CHAIN,
} from "./private-network.js"
import {
  discoverExternalTraefikContainer,
  recoveryRouteLabels,
  routeLabelsRequireRestart,
  traefikCompresses,
  traefikDynamicConfiguration,
  traefikRouteLabels,
  traefikServesRelay,
  traefikServesWebRoutes,
  traefikStaticConfiguration,
  traefikTrialConfiguration,
  type TraefikLabelProfile,
} from "./traefik.js"

import type {
  DatabaseCertificateName,
  TraefikCertificateGate,
} from "./web-certificates.js"

// Containers Relay runs for its own infrastructure, named when created.
type InfrastructureContainer = Omit<ContainerSpec, "name">
// A tunnel's two containers say whose they are and which they are. The
// physical key names it, as its containers and folders are named.
export const TUNNEL_ID_LABEL = "kiln.tunnel.id"
// A CoreDNS container that reads its tunnel's DNS folder, which reloads.
const TUNNEL_DNS_LAYOUT_LABEL = "kiln.tunnel.dns"
const TUNNEL_COMPONENT_LABEL = "kiln.tunnel.component"

function tunnelLabels(
  id: string,
  component: "dns" | "tailscale" | "https"
): Record<string, string> {
  return {
    [TUNNEL_ID_LABEL]: physicalKey(id),
    [TUNNEL_COMPONENT_LABEL]: component,
  }
}
const PORT_LEASE_TTL_MS = 2 * 60_000

interface PortLeaseRecord {
  expiresAt: number
  externalPort: number
  id: string
  instanceId: string
  protocol: RelayInstancePortAllocation["protocol"]
}

function portOperation<TResult>(
  operation: string,
  run: () => Promise<TResult>
) {
  return Effect.tryPromise({
    try: run,
    catch: (cause) =>
      cause instanceof RelayPortAllocationError ||
      cause instanceof RelayRefusalError
        ? cause
        : RelayPortAllocationError.make({
            code: "allocation_failed",
            operation,
            reason:
              cause instanceof Error ? cause.message : "Port allocation failed",
            cause,
          }),
  })
}

function portFailure(code: string, operation: string, reason: string) {
  return Effect.fail(RelayPortAllocationError.make({ code, operation, reason }))
}

function lifecycleOperation<A>(
  run: () => Promise<A>
): Effect.Effect<A, unknown> {
  return Effect.tryPromise({
    try: run,
    catch: (cause) => cause,
  })
}

// What a stack's members are, to tell whether they changed.
function tunnelBasis(config: TunnelConfig | null): string {
  return createHash("sha256")
    .update(
      JSON.stringify(
        (config?.bindings ?? []).map(({ enabled, memberId, httpsPort }) => [
          httpsPort,
          memberId,
          enabled,
        ])
      )
    )
    .digest("hex")
}

function runLifecycle<A>(effect: Effect.Effect<A, unknown>): Promise<A> {
  return Effect.runPromise(effect)
}

function optionalWhenMissing<A>() {
  return (
    effect: Effect.Effect<A, unknown>
  ): Effect.Effect<A | null, unknown> =>
    effect.pipe(
      Effect.catch((cause) =>
        hasErrorCode(cause, "ENOENT")
          ? Effect.succeed(null)
          : Effect.fail(cause)
      )
    )
}

function nextManagedGamePort(input: {
  end: number
  instanceId: string
  start: number
  unavailable: ReadonlySet<number>
}): number {
  const size = input.end - input.start + 1
  const preferred =
    createHash("sha256").update(input.instanceId).digest().readUInt32BE(0) %
    size
  for (let offset = 0; offset < size; offset += 1) {
    const port = input.start + ((preferred + offset) % size)
    if (!input.unavailable.has(port)) return port
  }
  throw new Error(`No game ports are available in ${input.start}-${input.end}`)
}

// The images a tunnel runs, as its Brick pinned them: its Tailscale
// container's, then its CoreDNS container's.
function tunnelImages(config: TunnelConfig): ReadonlyArray<string> {
  return [config.brick.images.tailscale, config.brick.images.dns]
}

function tunnelPendingRemoval(config: TunnelConfig, snapshot: Tunnel): Tunnel {
  return tunnelSchema.parse({
    ...snapshot,
    ...config,
    components: {
      coreDnsRunning: false,
      tailscaleRunning: false,
    },
    observedState: "stopped",
    status: {
      connected: false,
      ipv4Address: null,
      ipv6Address: null,
      message: "Removal pending",
    },
  })
}

function dockerMemoryBytes(value: string): number {
  const match = value.match(/^(\d+)([bkmgt])$/iu)
  if (!match?.[1] || !match[2]) {
    throw new Error(`Invalid Docker memory limit ${value}`)
  }
  const amount = Number(match[1])
  const exponent =
    match[2].toLowerCase() === "b"
      ? 0
      : match[2].toLowerCase() === "k"
        ? 1
        : match[2].toLowerCase() === "m"
          ? 2
          : match[2].toLowerCase() === "g"
            ? 3
            : 4
  const bytes = amount * 1024 ** exponent
  if (!Number.isSafeInteger(bytes)) {
    throw new Error(`Docker memory limit ${value} is too large`)
  }
  return bytes
}

// A Brick may name the CPU architectures it runs on.
function requireSupportedArchitecture(
  name: string,
  server: Pick<GameServerBrick, "architectures">
): void {
  const architecture =
    process.arch === "x64" ? "amd64" : process.arch === "arm64" ? "arm64" : null
  if (
    server.architectures &&
    (!architecture || !server.architectures.includes(architecture))
  ) {
    throw RelayRefusalError.make({
      code: "invalid_input",
      message: `${name} does not support Relay architecture ${architecture}`,
    })
  }
}

/**
 * A game server's limits. Its Brick's memory is the default; a request
 * without `limits` comes from a Hearth that sent only a disk limit.
 */
function gameServerLimits(
  input: {
    diskLimitBytes: number
    limits?: ResourceLimitsInput
  },
  brickMemory: string | null
): ResourceLimits {
  return {
    cpuMillis: input.limits?.cpuMillis ?? null,
    diskBytes:
      input.limits?.diskBytes === undefined
        ? input.diskLimitBytes
        : input.limits.diskBytes,
    memoryBytes:
      input.limits?.memoryBytes === undefined
        ? brickMemory === null
          ? null
          : dockerMemoryBytes(brickMemory)
        : input.limits.memoryBytes,
  }
}

/**
 * What a game server is rebuilt with: a change to its startup, or with no
 * change, as it is, which deploys it again from an image pulled anew.
 */
function resolveInstanceStartupReconfigure(
  existing: RelayInstance,
  input: RelayUpdateInstanceStartup | null
): {
  forcePull: boolean
  limits: ResourceLimits
  recipe: string
  recipeDefinition?: BrickRecipe
  snapshotSha256?: string
  start: boolean
  variables: NonNullable<RelayInstance["variables"]>
} {
  const recipe = input?.recipe ?? existing.brickSource
  if (!recipe) {
    throw new Error("Instance is missing its Brick recipe source")
  }
  const variables = input ? input.variables : existing.variables
  if (!variables) {
    throw input
      ? RelayRefusalError.make({
          code: "invalid_input",
          message: "Enter startup variables",
        })
      : new Error("Instance is missing its applied Brick variables")
  }
  const recipeChanged =
    input?.recipe !== undefined && input.recipe !== existing.brickSource
  const definitionChanged = input?.recipeDefinition !== undefined
  const snapshotSha256 =
    recipeChanged || definitionChanged
      ? undefined
      : existing.brickSnapshotSha256
  return {
    forcePull: input === null,
    limits: input
      ? resolveResourceLimits(
          existing.limits,
          input.limits ??
            (input.diskLimitBytes === undefined
              ? undefined
              : { diskBytes: input.diskLimitBytes })
        )
      : existing.limits,
    recipe,
    ...(input?.recipeDefinition
      ? { recipeDefinition: input.recipeDefinition }
      : {}),
    ...(snapshotSha256 ? { snapshotSha256 } : {}),
    start: input ? input.start : existing.desiredState === "running",
    variables,
  }
}

// An instance's limits to check against the node and hold.
interface AllocationRequest {
  /** Whether its data must already fit the disk limit. */
  checkExistingUsage: boolean
  currentDiskLimitBytes: number | null
  currentMemoryLimitBytes: number | null
  directory: string
  id: string
  limits: ResourceLimits
  /**
   * What it holds meanwhile, when more than `limits`: a reconfigured
   * server's old container keeps its limits until it's gone.
   */
  holds?: ResourceLimits
}

/**
 * A new game server's ID, chosen before its create is admitted; Hearth
 * claims it in its instance directory.
 */
export { newInstanceId } from "@workspace/contracts"

export class LifecycleDriver {
  readonly #bricks: BrickCatalog
  readonly #lanes: OperationLanes
  readonly #config: RelayConfig
  readonly #docker: DockerDriver
  readonly #engine: DockerEngine
  readonly #resources: RelayResourceNames
  #edgeMutation: Promise<void> = Promise.resolve()
  #edgeReconciliationFiber: Fiber.Fiber<void> | null = null
  #hostDataDirectoryPromise: Promise<string> | null = null
  #listenerMode: RelayProxySettings["mode"] | null = null
  // A trial of this Relay's public route, in memory: a restart ends it, and
  // a Relay in Hearth mode removes the Traefik it left.
  #proxyTrial: {
    readonly answer: string
    certificate: boolean
    readonly id: string
    // Traefik joins this, the Relay's own network, and reaches it there.
    readonly relayNetwork: string
    readonly upstream: string
  } | null = null
  // The last reason Traefik couldn't serve Hearth, logged once.
  #platformEdgeError: string | null = null
  readonly #portLeases = new Map<string, PortLeaseRecord>()
  readonly #portLeaseTimers = new Map<string, NodeJS.Timeout>()
  readonly #tailscaleConfigs = new Map<string, TunnelConfig>()
  #tailscaleConfigsDiscovered = false
  readonly #tailscaleFirewallGenerations = new Map<string, string>()
  #webRoutes: ReadonlyArray<RelayStoredWebRoute> = []
  #databaseNames: ReadonlyArray<DatabaseCertificateName> = []
  /** Certificates for the routes the bundled Traefik serves. */
  readonly certificates: WebCertificates
  /** The ports published on the host, for every kind that publishes one. */
  readonly hostPorts: HostPorts

  constructor(
    config: RelayConfig,
    docker: DockerDriver,
    bricks: BrickCatalog,
    readonly databaseConnections: DatabaseConnections,
    lanes: OperationLanes,
    certificates: WebCertificates
  ) {
    this.#lanes = lanes
    this.#bricks = bricks
    this.#config = config
    this.#docker = docker
    this.#engine = new DockerEngine(config.dockerSocket)
    this.hostPorts = new HostPorts(this.#engine)
    this.#resources = relayResourceNames(config)
    this.certificates = certificates
  }

  /**
   * Starts, stops, restarts or kills a tunnel: its Tailscale container, and
   * its CoreDNS, which lives in the Tailscale container's network and so
   * stops first and starts after. A start waits for Tailscale to connect
   * with the identity it keeps, then advertises its routes again.
   */
  async runTunnelAction(
    id: string,
    action: "start" | "stop" | "restart" | "kill"
  ): Promise<Tunnel> {
    const config = await this.#readTunnelConfig(id)
    if (!config) throw new Error(`Tunnel ${id} was not found`)
    const tailscale = this.#resources.tunnelContainer(id)
    const coreDns = this.#resources.tunnelDnsContainer(id)
    if (action === "stop" || action === "kill") {
      await runLifecycle(
        (action === "stop"
          ? this.#engine.stopContainer(coreDns)
          : this.#engine.killContainer(coreDns)
        ).pipe(Effect.ignore)
      )
      await runLifecycle(
        action === "stop"
          ? this.#engine.stopContainer(tailscale, { timeout: 60_000 })
          : this.#engine.killContainer(tailscale)
      )
      return this.#tunnel(config)
    }
    await this.#assertTunnelRemovalNotPending(id, action)
    await runLifecycle(
      action === "restart"
        ? this.#engine.restartContainer(tailscale, { timeout: 60_000 })
        : this.#engine.startContainer(tailscale, { timeout: 60_000 })
    )
    if (!(await this.#waitForTunnelConnection(id, 45_000))) {
      throw new Error("Tailscale did not reconnect with its persisted identity")
    }
    await this.#configureTunnelRouting(config)
    await runLifecycle(
      (action === "restart"
        ? this.#engine.restartContainer(coreDns)
        : this.#engine.startContainer(coreDns)
      ).pipe(Effect.ignore)
    )
    return this.#tunnel(config)
  }

  /**
   * Makes each tunnel's containers again with a tunnel's labels, once:
   * those made while tunnels ran as game servers carry a game server's. The
   * Tailscale container keeps its state, so it reconnects as the same node
   * advertising the same routes, and one that was stopped stays stopped.
   * One whose container went missing, as when the Relay stopped between
   * removing and making it, is made again. Runs at startup.
   */
  async relabelTunnels(): Promise<number> {
    let relabeled = 0
    for (const config of await this.#tunnelConfigs()) {
      if (await this.#tunnelRemovalPending(config.id)) continue
      const name = this.#resources.tunnelContainer(config.id)
      const container = await recoverPromise(
        () => runLifecycle(this.#engine.inspectContainer(name)),
        () => null
      )
      if (container && stringLabels(container.Config.Labels)[TUNNEL_ID_LABEL])
        continue
      const running = container?.State.Running ?? true
      await this.#ensureTunnelNetwork(config)
      await this.#removeOwnedContainer(
        this.#resources.tunnelDnsContainer(config.id)
      )
      await this.#replaceContainer(name, await this.#tunnelContainer(config))
      await this.#renderTunnelDns(config)
      if (!running) {
        await runLifecycle(
          this.#engine
            .stopContainer(this.#resources.tunnelDnsContainer(config.id))
            .pipe(Effect.ignore)
        )
        await runLifecycle(this.#engine.stopContainer(name))
      }
      relabeled += 1
    }
    return relabeled
  }

  /**
   * Deploys a tunnel again: both its images pulled anew, and its containers
   * made from them. Its Tailscale container keeps its state, so it comes
   * back as the same node advertising the same routes, and its CoreDNS
   * serves the records Hearth last sent.
   */
  async redeployTunnel(
    id: string,
    onPhase: (phase: ProvisioningWorkPhase) => Promise<void>,
    note: (text: string) => Promise<void>
  ): Promise<Tunnel> {
    const config = await this.#readTunnelConfig(id)
    if (!config) throw new Error(`Tunnel ${id} was not found`)
    await this.#assertTunnelRemovalNotPending(id, "redeploy")
    await onPhase("pulling_image")
    for (const image of tunnelImages(config)) {
      await note(`Pulling ${image}`)
      await runLifecycle(this.#engine.pullImage(image, { timeout: 300_000 }))
    }
    await onPhase("creating_container")
    await this.#ensureTunnelNetwork(config)
    await this.#restartTunnel(config)
    await onPhase("finalizing")
    await this.#configureTunnelRouting(config)
    await this.#renderTunnelDns(config)
    return this.#tunnel(config)
  }

  /** A tunnel's container: its Tailscale one, or its CoreDNS. */
  tunnelContainerName(id: string, component: "coredns" | "tailscale"): string {
    return component === "coredns"
      ? this.#resources.tunnelDnsContainer(id)
      : this.#resources.tunnelContainer(id)
  }

  /** The container a tunnel's shell opens in, or null when it has none. */
  async tunnelTerminalContainer(
    id: string
  ): Promise<{ id: string; running: boolean } | null> {
    if (!(await this.#readTunnelConfig(id))) {
      throw new Error(`Tunnel ${id} was not found`)
    }
    const container = await recoverPromise(
      () =>
        runLifecycle(
          this.#engine.inspectContainer(this.#resources.tunnelContainer(id))
        ),
      () => null
    )
    return container
      ? { id: container.Id, running: container.State.Running }
      : null
  }

  async tunnels(): Promise<Array<Tunnel>> {
    const entries = await recoverPromise(
      () =>
        readdir(this.#config.rootDirectory, {
          encoding: "utf8",
          withFileTypes: true,
        }),
      (cause) => {
        if (hasErrorCode(cause, "ENOENT")) return []
        throw cause
      }
    )
    const stacks = await Promise.all(
      entries.map(async (entry) => {
        const id = entry.isDirectory() ? tunnelDirectoryId(entry.name) : null
        const config = id ? await this.#readTunnelConfig(id) : null
        return config ? this.#tunnel(config) : null
      })
    )
    return stacks
      .filter((stack): stack is Tunnel => stack !== null)
      .sort((left, right) => left.name.localeCompare(right.name))
  }

  /**
   * What each tailnet's DNS is made from on this node, as saved,
   * whatever its containers are doing: its members, each marked frozen
   * while it's being deleted, and whether its removal is pending. Hearth
   * builds every node's records from these.
   */
  async tunnelStates(): Promise<Array<TunnelState>> {
    return Promise.all(
      (await this.#tunnelConfigs()).map(async (config) => ({
        bindings: config.bindings.map((binding) => ({
          ...binding,
          frozen: this.#frozenMember(binding.memberId),
        })),
        id: config.id,
        removalPending: await this.#tunnelRemovalPending(config.id),
        tailnetId: config.tailnetId,
      }))
    )
  }

  /**
   * Restores each stack's forwarding rules once its container has started
   * again, as its own operation holding the stack, so it never writes rules
   * an apply or removal has since replaced. It carries on while the Relay is
   * paused, and skips a stack something else holds until the next pass.
   */
  async reconcileTunnelFirewalls(): Promise<void> {
    const configs = await this.#knownTunnelConfigs()
    const stackIds = new Set(configs.map(({ id }) => id))
    for (const id of this.#tailscaleFirewallGenerations.keys()) {
      if (!stackIds.has(id)) this.#tailscaleFirewallGenerations.delete(id)
    }
    const results = await Promise.allSettled(
      configs.map(({ id }) =>
        Effect.runPromise(
          runOperation(this.#lanes, this.#repairStackFirewall, id, {
            kind: "timer",
          }).pipe(
            Effect.catchIf(
              (cause) => cause instanceof LaneRejectedError,
              () => Effect.void
            )
          )
        )
      )
    )
    const failures = results.flatMap((result, index) =>
      result.status === "rejected"
        ? [
            `${configs[index]?.name ?? "Unknown stack"}: ${
              result.reason instanceof Error
                ? result.reason.message
                : "unknown error"
            }`,
          ]
        : []
    )
    if (failures.length > 0) {
      throw new Error(
        `Could not restore Tailscale forwarding rules: ${failures.join("; ")}`
      )
    }
  }

  /**
   * A stack's members as saved now, for planning the locks a change to it
   * takes, and what they were planned from, which the change checks once
   * it runs (`planned` on `applyTunnel`, `removeTunnel`).
   */
  async tunnelPlan(stackId: string): Promise<{
    basis: string
    bindings: ReadonlyArray<{
      enabled: boolean
      memberId: string
      httpsPort?: number
    }>
  }> {
    const config = await this.#readTunnelConfig(stackId)
    return {
      basis: tunnelBasis(config),
      bindings: config?.bindings ?? [],
    }
  }

  // A change planned from other members than the stack has once it runs
  // may join or leave members it didn't lock.
  #assertTunnelPlanned(
    config: TunnelConfig | null,
    planned: string | undefined
  ): void {
    if (planned === undefined || planned === tunnelBasis(config)) return
    throw new Error(
      "This tailnet changed while the change waited its turn. Send it again."
    )
  }

  async applyTunnel(rawInput: TunnelApply, planned?: string): Promise<Tunnel> {
    const input = rawInput
    await this.#assertTunnelRemovalNotPending(input.id, "apply changes to")
    const existing = await this.#readTunnelConfig(input.id)
    this.#assertTunnelPlanned(existing, planned)
    if (existing && existing.tailnetId !== input.tailnetId) {
      throw new Error("This tunnel belongs to another tailnet")
    }
    // A tunnel keeps the Brick it was made from; a new one names its own,
    // and runs only a type and images Kiln runs.
    const brick =
      existing?.brick ??
      (input.brick
        ? tunnelBrick(input.brick.definition, input.brick.source)
        : null)
    if (!brick) throw new Error("A new tunnel names the Brick it runs")
    const instances = await this.#docker.inspectInstances()
    for (const binding of input.bindings) {
      const app = appTailscaleMember(binding.memberId)
      if (binding.httpsPort && !app)
        throw new Error("Private HTTPS needs an App service")
      if (app) {
        // Throws for an app that isn't on this Relay. One not deployed yet
        // joins when it deploys.
        await this.#appServiceContainer?.(app.appId, app.service)
        continue
      }
      const databaseId = databaseTailscaleMember(binding.memberId)
      if (databaseId) {
        if (!(await this.#databaseContainer?.(databaseId))) {
          throw new Error(`Database ${binding.memberId} was not found`)
        }
        continue
      }
      const instanceId = instanceTailscaleMember(binding.memberId)
      const instance = instances.find(
        (candidate) => candidate.id === instanceId
      )
      if (!instanceId || !instance || !instance.managedByRelay) {
        throw new Error(`Game server ${binding.memberId} was not found`)
      }
    }

    const reservedSubnets = new Set(
      (await this.#tunnelConfigs())
        .filter((config) => config.id !== input.id)
        .map((config) => config.subnet)
    )
    const subnet =
      existing?.subnet ??
      allocateTunnelSubnet(input.id, this.#config.nodeId, reservedSubnets)
    const bindings = assignTailscaleBindingAddresses(
      subnet,
      existing?.bindings ?? [],
      input.bindings
    )
    const config = tunnelConfigSchema.parse({
      bindings,
      brick,
      domains: input.domains,
      hostname: input.hostname,
      id: input.id,
      name: input.name,
      subnet,
      tailnetId: input.tailnetId,
    })

    const containerName = this.#resources.tunnelContainer(input.id)
    const containerExists = await this.#containerExists(containerName)
    if (!containerExists && !input.authKey) {
      throw new Error(
        "An auth key is required to install Tailscale on this node"
      )
    }
    const rollbackStackApply = () => this.#rollbackTunnelApply(config, existing)

    return runLifecycle(
      lifecycleOperation(async () => {
        await this.#ensureTunnelNetwork(config)
        await this.#writeTunnelConfig(config)
        // Only its Tailscale node's name restarts it: its domain is its
        // CoreDNS's, which reloads in place.
        const remade =
          !containerExists ||
          (existing !== null && existing.hostname !== config.hostname)
        if (!containerExists) {
          await this.#installTunnel(config, input.authKey!)
        } else if (remade) {
          await this.#restartTunnel(config)
        }
        // Docker can attach and detach a running game container from this
        // private bridge without recreating or restarting it.
        await this.#reconcileTunnelBindings(
          config.id,
          existing?.bindings ?? [],
          config.bindings
        )
        await this.#configureTunnelRouting(config)
        // Hearth rewrites the records for the new members once this is done.
        await this.#renderTunnelDns(config, { recreate: remade })
        return this.#tunnel(config)
      }).pipe(
        Effect.catch((cause) =>
          Effect.gen(function* () {
            const rollbackMessage = yield* lifecycleOperation(() =>
              rollbackStackApply()
            ).pipe(
              Effect.as(""),
              Effect.catch((rollbackCause) =>
                Effect.succeed(
                  ` Rollback also failed: ${
                    rollbackCause instanceof Error
                      ? rollbackCause.message
                      : "unknown error"
                  }.`
                )
              )
            )
            const message =
              cause instanceof Error
                ? input.authKey
                  ? cause.message.replaceAll(input.authKey, "[REDACTED]")
                  : cause.message
                : "unknown error"
            return yield* Effect.fail(
              new Error(
                `Could not apply Tailscale stack: ${message}.${rollbackMessage}`
              )
            )
          })
        )
      )
    )
  }

  async syncTunnelDns(
    input: TunnelDns,
    planned?: string
  ): Promise<TunnelDnsResult> {
    await this.#assertTunnelRemovalNotPending(input.id, "synchronize DNS for")
    const config = await this.#readTunnelConfig(input.id)
    if (!config) throw new Error("Tailscale stack not found")
    this.#assertTunnelPlanned(config, planned)
    const duplicate = input.records.find(
      (record, index, records) =>
        records.findIndex((candidate) => candidate.name === record.name) !==
        index
    )
    if (duplicate) throw new Error(`Duplicate name ${duplicate.name}`)
    await this.#ensureTunnelDns(config, input.records)
    // A failed proxy must not block direct DNS or other services. Report
    // errors only once every binding had its chance so Hearth retries.
    const failures: string[] = []
    for (const binding of config.bindings) {
      if (!binding.httpsPort) continue
      await recoverPromise(
        () => this.#syncPrivateProxy(config.id, binding, input),
        (cause) => {
          failures.push(cause instanceof Error ? cause.message : String(cause))
        }
      )
    }
    return { httpsError: failures.length ? failures.join("; ") : null }
  }

  async removeTunnel(
    id: string,
    mode: "commit" | "prepare" | "rollback" = "commit",
    controlPlaneDeviceRemoved = false,
    planned?: string
  ): Promise<void> {
    this.#assertTunnelPlanned(await this.#readTunnelConfig(id), planned)
    if (mode === "prepare") {
      await this.#prepareTunnelRemoval(id)
      return
    }
    if (mode === "rollback") {
      await this.#rollbackTunnelRemoval(id)
      return
    }

    await this.#prepareTunnelRemoval(id)
    await this.#commitTunnelRemoval(id, controlPlaneDeviceRemoved)
  }

  async #prepareTunnelRemoval(id: string): Promise<void> {
    const config = await this.#readTunnelConfig(id)
    if (!config) return
    const alreadyPending = await this.#tunnelRemovalPending(id)
    if (!alreadyPending) {
      const snapshot = await this.#tunnel(config)
      await writeFile(
        this.#tunnelRemovalSnapshot(id),
        `${JSON.stringify(snapshot, null, 2)}\n`,
        { mode: 0o600 }
      )
      const marker = this.#tunnelRemovalMarker(id)
      await writeFile(marker, "prepared\n", { mode: 0o600 })
    }
    const network = this.#resources.tunnelNetwork(id)
    await runLifecycle(
      lifecycleOperation(async () => {
        for (const binding of config.bindings) {
          if (binding.httpsPort) {
            await this.#removePrivateProxy(id, binding.memberId)
            continue
          }
          const container = await this.#tailscaleMemberContainer(
            binding.memberId
          )
          if (container) {
            await runLifecycle(
              this.#engine
                .disconnectNetwork(network, container, { force: true })
                .pipe(Effect.ignore)
            )
          }
        }
        await this.#removeOwnedContainer(this.#resources.tunnelDnsContainer(id))
        const container = this.#resources.tunnelContainer(id)
        if (await this.#containerRunning(container)) {
          await runLifecycle(
            this.#engine.stopContainer(container, {
              seconds: 10,
              timeout: 30_000,
            })
          )
        }
      }).pipe(
        Effect.catch((cause) =>
          (alreadyPending
            ? Effect.void
            : lifecycleOperation(() => this.#rollbackTunnelRemoval(id)).pipe(
                Effect.ignore
              )
          ).pipe(Effect.flatMap(() => Effect.fail(cause)))
        )
      )
    )
  }

  async #rollbackTunnelRemoval(id: string): Promise<void> {
    if (!(await this.#tunnelRemovalPending(id))) return
    const config = await this.#readTunnelConfig(id)
    if (!config) return
    await this.#ensureTunnelNetwork(config)
    await this.#restartTunnel(config)
    await this.#reconcileTunnelBindings(id, [], config.bindings)
    await this.#configureTunnelRouting(config)
    await this.#renderTunnelDns(config)
    await rm(this.#tunnelRemovalMarker(id), { force: true })
    await rm(this.#tunnelRemovalSnapshot(id), { force: true })
  }

  async #commitTunnelRemoval(
    id: string,
    controlPlaneDeviceRemoved = false
  ): Promise<void> {
    const config = await this.#readTunnelConfig(id)
    if (!config) return
    const network = this.#resources.tunnelNetwork(id)
    const container = this.#resources.tunnelContainer(id)
    if (
      !controlPlaneDeviceRemoved &&
      !(await this.#containerExists(container)) &&
      (await this.#tunnelIdentityExists(id))
    ) {
      await this.#ensureTunnelNetwork(config)
      await this.#replaceContainer(
        container,
        await this.#tunnelContainer(config)
      )
    }
    if (
      !controlPlaneDeviceRemoved &&
      (await this.#containerExists(container))
    ) {
      await runLifecycle(
        this.#engine.startContainer(container, { timeout: 30_000 })
      )
      await runLifecycle(
        lifecycleOperation(() => this.#logoutTunnel(container)).pipe(
          Effect.catch((cause) =>
            this.#engine
              .stopContainer(container, { seconds: 10, timeout: 30_000 })
              .pipe(
                Effect.ignore,
                Effect.flatMap(() =>
                  Effect.fail(
                    new Error(
                      `Could not log the Tailscale machine out; local identity was preserved for retry: ${
                        cause instanceof Error ? cause.message : "unknown error"
                      }`,
                      { cause }
                    )
                  )
                )
              )
          )
        )
      )
    }
    await this.#removeOwnedContainer(this.#resources.tunnelDnsContainer(id))
    await this.#removeOwnedContainer(container)
    await this.#removeOwnedNetwork(network)
    await rm(
      join(
        this.#config.dataDirectory,
        "infrastructure",
        "tailscale-stacks",
        physicalKey(id)
      ),
      { force: true, recursive: true }
    )
    await rm(join(this.#config.rootDirectory, physicalKey(id)), {
      force: true,
      recursive: true,
    })
    this.#tailscaleConfigs.delete(id)
  }

  async #logoutTunnel(container: string): Promise<void> {
    await Effect.runPromise(
      this.#engine
        .exec(container, ["tailscale", "logout"], { timeout: 30_000 })
        .pipe(
          Effect.retry({
            schedule: Schedule.spaced("500 millis"),
            times: 2,
          }),
          Effect.asVoid
        )
    )
  }

  #tunnelRemovalMarker(id: string): string {
    return join(this.#config.rootDirectory, physicalKey(id), ".removing")
  }

  #tunnelRemovalSnapshot(id: string): string {
    return join(
      this.#config.rootDirectory,
      physicalKey(id),
      ".removing-stack.json"
    )
  }

  async #tunnelRemovalPending(id: string): Promise<boolean> {
    return runLifecycle(
      lifecycleOperation(() => readFile(this.#tunnelRemovalMarker(id))).pipe(
        Effect.as(true),
        Effect.catch((cause) =>
          hasErrorCode(cause, "ENOENT")
            ? Effect.succeed(false)
            : Effect.fail(cause)
        )
      )
    )
  }

  async #assertTunnelRemovalNotPending(
    id: string,
    operation: string
  ): Promise<void> {
    if (!(await this.#tunnelRemovalPending(id))) return
    throw new Error(
      `Cannot ${operation} this Tailscale deployment while removal cleanup is pending. Retry removing the node from Infrastructure → Tailscale first.`
    )
  }

  async #readTunnelRemovalSnapshot(id: string): Promise<Tunnel | null> {
    return runLifecycle(
      lifecycleOperation(async () =>
        tunnelSchema.parse(
          JSON.parse(await readFile(this.#tunnelRemovalSnapshot(id), "utf8"))
        )
      ).pipe(optionalWhenMissing())
    )
  }

  async proxySettings(): Promise<RelayProxySettings> {
    return runLifecycle(
      lifecycleOperation(async () =>
        relayProxySettingsSchema.parse(
          JSON.parse(
            await readFile(
              join(this.#config.dataDirectory, "proxy.json"),
              "utf8"
            )
          )
        )
      ).pipe(
        Effect.catch((cause) => {
          if (!hasErrorCode(cause, "ENOENT")) return Effect.fail(cause)
          const seeded = relayProxySettingsSchema.parse({
            acmeEmail: this.#config.traefikAcmeEmail,
            mode: this.#config.proxyMode,
            traefikImage: this.#config.traefikImage,
          })
          return lifecycleOperation(() =>
            this.#writeProxySettings(seeded)
          ).pipe(Effect.as(seeded))
        })
      )
    )
  }

  async configureProxy(
    input: RelayProxySettings,
    routes: ReadonlyArray<RelayStoredWebRoute>
  ): Promise<{
    diagnostics: RelayProxyDiagnostics
    settings: RelayProxySettings
  }> {
    const settings = relayProxySettingsSchema.parse(input)
    if (
      this.#listenerMode &&
      usesProxyTlsTermination(this.#listenerMode) !==
        usesProxyTlsTermination(settings.mode)
    ) {
      throw new Error(
        "Switching proxy TLS termination on or off changes Relay's private listener protocol. Set KILN_RELAY_PROXY, remove /data/proxy.json once, and restart Relay."
      )
    }
    // A trial's Traefik answers on the Relay's own network too.
    const trial = this.#proxyTrial !== null
    this.#proxyTrial = null
    await this.#writeProxySettings(settings)
    this.hydrateProxySettings(settings)
    await this.configureWebRoutes(routes, settings)
    if (settings.mode === "traefik") {
      const diagnostics = await this.proxyDiagnostics(settings)
      if (diagnostics.status !== "blocked") {
        // Saving settings that change nothing Traefik starts with leaves it
        // running: a new Traefik without an ACME email registers a new
        // account, which Let's Encrypt can briefly not know, and then fails
        // every certificate until it starts again.
        await this.#ensureTraefik(settings, routes, trial)
      }
    } else if (this.#config.platformEdge) {
      await this.#ensurePlatformTraefik(settings, routes)
    } else {
      await this.#removeBundledTraefik()
    }
    this.#scheduleEdgeReconciliation(settings)
    return { diagnostics: await this.proxyDiagnostics(settings), settings }
  }

  /**
   * Starts a trial of this Relay's public route, while it stays in Hearth
   * mode: Traefik comes up on ports 80 and 443 and answers only the trial's
   * path. Returns why it can't, with nothing left running.
   */
  async startProxyTrial(input: {
    readonly answer: string
    readonly id: string
    readonly upstreamTls: boolean
  }): Promise<string | null> {
    const settings = await this.proxySettings()
    if (settings.mode !== "hearth") {
      return "This Relay already has a route of its own."
    }
    if (!traefikServesRelay(this.#config, settings.traefikImage)) {
      return `This Relay's Traefik can't serve ${this.#config.advertisedHost}.`
    }
    const { conflicts } = await this.#traefikPortConflicts(settings)
    if (conflicts) return conflicts
    // Traefik mode refuses to start with it published.
    if ((await this.#publishedListenerBindings()).length > 0) {
      return `This Relay's port ${this.#config.port} is published, so it can't use its Traefik. Run the install command again to set it up without it.`
    }
    const listener = await this.#relayListenerOnItsNetwork(input.upstreamTls)
    if (!listener) return "This Relay isn't on a network Traefik can join."
    this.#proxyTrial = {
      answer: input.answer,
      certificate: false,
      id: input.id,
      relayNetwork: listener.network,
      upstream: listener.upstream,
    }
    const problem = await recoverPromise(
      async () => {
        await this.#ensureTraefik(settings, [], true)
        return null
      },
      (cause) => (cause instanceof Error ? cause.message : String(cause))
    )
    if (problem) {
      this.#proxyTrial = null
      await this.#removeBundledTraefik()
    }
    return problem
  }

  /** What the trial named `id` answers, if it's the one running. */
  proxyTrialAnswer(id: string): string | null {
    return this.#proxyTrial?.id === id ? this.#proxyTrial.answer : null
  }

  /** Has the trial's Traefik ask for the certificate the Relay will need. */
  async requestProxyTrialCertificate(id: string): Promise<string | null> {
    const trial = this.#proxyTrial
    if (trial?.id !== id) return "That trial is over."
    trial.certificate = true
    await this.#writeTraefikRoutes(this.#webRoutes, await this.proxySettings())
    return null
  }

  /**
   * Keeps what the trial proved: the Relay next starts in Traefik mode, on
   * the Traefik and certificate already in place. The caller restarts it,
   * which is what changes its listener's protocol.
   */
  async commitProxyTrial(id: string): Promise<string | null> {
    const trial = this.#proxyTrial
    if (trial?.id !== id || !trial.certificate) return "That trial is over."
    await this.#writeProxySettings({
      ...(await this.proxySettings()),
      mode: "traefik",
    })
    // Decided: neither a late `stop` nor the trial's expiry may undo it.
    this.#proxyTrial = null
    // From its restart Traefik reaches the Relay on their own network.
    await recoverPromise(
      () =>
        disconnectNetwork(
          this.#engine,
          this.#resources.traefikContainer,
          trial.relayNetwork
        ),
      () => undefined
    )
    return null
  }

  // Where Traefik can reach this Relay without it joining anything: a
  // network change can take the Relay's connections down with it, and a
  // trial leaves it connected throughout.
  async #relayListenerOnItsNetwork(upstreamTls: boolean) {
    const networks = await containerNetworks(
      this.#engine,
      requiredRelayContainerReference()
    )
    const found = Object.entries(networks).find(
      ([, network]) => network.IPAddress
    )
    if (!found) return null
    const [network, { IPAddress: address }] = found
    return {
      network,
      upstream: `${upstreamTls ? "https" : "http"}://${address}:${this.#config.port}`,
    }
  }

  /** Ends the trial named `id`, if it's still running, changing nothing. */
  async stopProxyTrial(id: string): Promise<void> {
    if (this.#proxyTrial?.id !== id) return
    this.#proxyTrial = null
    await this.#removeBundledTraefik()
  }

  async initializeProxy(
    routes: ReadonlyArray<RelayStoredWebRoute>,
    configuredSettings?: RelayProxySettings
  ): Promise<void> {
    const settings = configuredSettings ?? (await this.proxySettings())
    this.hydrateProxySettings(settings)
    this.#listenerMode = settings.mode
    await this.configureWebRoutes(routes, settings)
    if (settings.mode === "traefik") {
      const diagnostics = await this.proxyDiagnostics(settings)
      if (diagnostics.status !== "blocked") {
        await this.#ensureTraefik(settings, routes, false)
      } else {
        console.error(
          "Bundled Traefik is configured but could not start:",
          diagnostics.warnings.join(" ")
        )
      }
    } else if (this.#config.platformEdge) {
      await this.#ensurePlatformTraefik(settings, routes)
    } else {
      await this.#removeBundledTraefik()
    }
    this.#scheduleEdgeReconciliation(settings)
  }

  /**
   * After each platform pass: starts bundled Traefik for Hearth if it isn't
   * running, such as after ports 80 and 443 were busy, and joins it to
   * Kiln's network, which the pass creates after the Relay starts.
   */
  async reconcilePlatformEdge(): Promise<void> {
    const edge = this.#config.platformEdge
    if (!edge || this.#config.proxyMode === "traefik") return
    const settings = await this.proxySettings()
    const running = await recoverPromise(
      () =>
        runLifecycle(
          this.#engine.inspectContainer(this.#resources.traefikContainer)
        ),
      () => null
    )
    if (
      running?.State.Running &&
      running.Config.Image === settings.traefikImage
    ) {
      await connectNetwork(
        this.#engine,
        this.#resources.traefikContainer,
        edge.network
      )
      return
    }
    await this.#ensurePlatformTraefik(settings, this.#webRoutes)
  }

  // In platform mode Traefik serves Hearth whatever the Relay's own proxy
  // mode. Without ports 80 and 443 Hearth stays at its own port, so the
  // Relay starts anyway and the next platform pass tries again.
  async #ensurePlatformTraefik(
    settings: RelayProxySettings,
    routes: ReadonlyArray<RelayStoredWebRoute>
  ): Promise<void> {
    const edge = this.#config.platformEdge
    if (!edge) return
    await this.#serializeEdgeMutation(() =>
      recoverPromise(
        async () => {
          await this.#ensureTraefik(settings, routes, false)
          await connectNetwork(
            this.#engine,
            this.#resources.traefikContainer,
            edge.network
          )
          this.#platformEdgeError = null
        },
        (cause) => {
          const message = cause instanceof Error ? cause.message : String(cause)
          if (message === this.#platformEdgeError) return
          this.#platformEdgeError = message
          console.error(
            "Bundled Traefik isn't serving Hearth, so Hearth is only at its own port:",
            message
          )
        }
      )
    )
  }

  close(): void {
    this.#edgeReconciliationFiber?.interruptUnsafe()
    this.#edgeReconciliationFiber = null
  }

  async assertPrivateProxyListener(): Promise<void> {
    if (!usesProxyTlsTermination(this.#config.proxyMode)) return
    if ((await this.#publishedListenerBindings()).length > 0) {
      throw new Error(
        `Proxy TLS mode refuses to start because Relay's private HTTP port ${this.#config.port} is published on the host. Remove the host port mapping and expose the port only to the private Traefik network.`
      )
    }
  }

  // Where the host publishes the Relay's listener, beyond its own loopback.
  async #publishedListenerBindings() {
    const reference = relayContainerId()
    if (!reference) {
      throw new Error(
        "Proxy TLS mode could not identify the Relay container to verify that private HTTP port 4100 is not published."
      )
    }
    const inspected = await tapPromiseError(
      () => runLifecycle(this.#engine.inspectContainer(reference)),
      (cause) => {
        throw new Error(
          "Proxy TLS mode could not inspect its Relay container through the Docker socket. Keep the socket mounted so Relay can verify its private listener.",
          { cause }
        )
      }
    )
    const bindings = inspected.HostConfig?.PortBindings
    const published = bindings?.[`${this.#config.port}/tcp`] ?? []
    return published.filter(
      (binding) => binding.HostIp !== "127.0.0.1" && binding.HostIp !== "::1"
    )
  }

  hydrateProxySettings(settings: RelayProxySettings): void {
    this.#config.proxyMode = settings.mode
    this.#config.traefikImage = settings.traefikImage
    this.#config.traefikAcmeEmail = settings.acmeEmail
    if (settings.mode === "traefik") {
      this.#config.publicPort = 443
      this.#config.browserOrigin = `https://${formatPublicHost(this.#config.advertisedHost)}`
    } else if (settings.mode === "coolify") {
      this.#config.publicPort = this.#config.coolifyPublicOrigin
        ? effectiveUrlPort(new URL(this.#config.coolifyPublicOrigin))
        : 443
      this.#config.browserOrigin =
        this.#config.coolifyPublicOrigin ??
        `https://${formatPublicHost(this.#config.advertisedHost)}`
    } else {
      this.#config.publicPort = this.#config.directPublicPort
      this.#config.browserOrigin = this.#config.directBrowserOrigin
    }
  }

  async proxyDiagnostics(
    configuredSettings?: RelayProxySettings
  ): Promise<RelayProxyDiagnostics> {
    const settings = configuredSettings ?? (await this.proxySettings())
    // The host port is what a bundled proxy needs to bind. Docker's
    // publish filter matches the container side and some engines reject it.
    const containers = await runLifecycle(this.#engine.listContainers())
    const ports = ([80, 443] as const).map((port) => {
      const owners = containers
        .filter((container) =>
          container.Ports?.some(
            (binding) => binding.Type === "tcp" && binding.PublicPort === port
          )
        )
        .map(containerName)
      const conflictingOwner = owners.find(
        (owner) => owner !== this.#resources.traefikContainer
      )
      return {
        available: !conflictingOwner,
        owner: conflictingOwner ?? owners[0] ?? null,
        port,
      }
    })
    const bundledContainerRunning = await this.#containerRunning(
      this.#resources.traefikContainer
    )
    const coolifyProxy =
      settings.mode === "coolify"
        ? await this.#externalTraefikContainer(settings)
        : null
    const containerRunning =
      settings.mode === "coolify"
        ? Boolean(coolifyProxy)
        : bundledContainerRunning
    const conflicts = ports.filter((port) => !port.available)
    const warnings: Array<string> = []
    if (settings.mode === "traefik" && conflicts.length > 0) {
      warnings.push(
        conflicts
          .map(
            (port) =>
              `Port ${port.port} is already used by ${port.owner ?? "another process"}.`
          )
          .join(" ")
      )
    }
    if (settings.mode === "traefik") {
      warnings.push(
        "Public reachability and DNS cannot be proven from inside the Relay. Hearth and the browser must complete the external probe."
      )
    }
    const webRoutes =
      settings.mode === "coolify" ||
      traefikServesWebRoutes({ ...this.#config, proxyMode: settings.mode })
    if (settings.mode === "hearth" && !webRoutes) {
      warnings.push(
        "Hearth proxy mode covers Kiln console and file traffic; public Ember websites require an external or bundled Traefik edge."
      )
    }
    if (settings.mode === "none") {
      warnings.push(
        `Manual edge mode does not modify an external proxy. Attach it to ${this.#resources.edgeNetwork} before publishing Ember routes.`
      )
    }
    let coolifyReady = false
    if (settings.mode === "coolify") {
      if (!coolifyProxy) {
        warnings.push(
          "Coolify mode could not find a running coolify-proxy container. Confirm this Relay is on a Coolify host using its Traefik proxy."
        )
      } else if (
        !(await containerUsesNetwork(
          this.#engine,
          coolifyProxy,
          this.#resources.edgeNetwork
        ))
      ) {
        warnings.push(
          `Coolify Traefik is not attached to ${this.#resources.edgeNetwork}. Relay will keep retrying the private edge attachment.`
        )
      } else {
        coolifyReady = true
      }
    }
    return {
      browserOrigin: this.#config.browserOrigin,
      containerRunning,
      mode: settings.mode,
      ports,
      publicReachability: "unknown",
      status:
        settings.mode === "none"
          ? "disabled"
          : settings.mode === "hearth"
            ? "hearth"
            : settings.mode === "coolify"
              ? coolifyReady
                ? "ready"
                : "blocked"
              : conflicts.length > 0
                ? "blocked"
                : containerRunning
                  ? "ready"
                  : "starting",
      warnings,
      webRoutes,
    }
  }

  async configureWebRoutes(
    routes: ReadonlyArray<RelayStoredWebRoute>,
    configuredSettings?: RelayProxySettings
  ): Promise<void> {
    const settings = configuredSettings ?? (await this.proxySettings())
    this.#webRoutes = routes
    const served = traefikServesWebRoutes(this.#config)
    if (served) await this.certificates.track(routes, this.#databaseNames)
    else this.certificates.suspend()
    await this.#writeTraefikRoutes(routes, settings)
    if (settings.mode === "none" || settings.mode === "coolify") {
      await this.#serializeEdgeMutation(() =>
        this.#reconcileExternalTraefikRoutes(routes, settings)
      )
    } else {
      await this.#removeExternalTraefikRoutes()
      await this.#serializeEdgeMutation(() =>
        this.#disableExternalEdge(settings)
      )
      if (served) {
        await this.#connectTraefikToApps(routes)
      }
    }
  }

  /**
   * Has the bundled Traefik ask for public databases' certificates. The
   * caller holds the routes lock.
   */
  async configureDatabaseCertificates(
    names: ReadonlyArray<DatabaseCertificateName>
  ): Promise<void> {
    this.#databaseNames = names
    if (!traefikServesWebRoutes(this.#config)) return
    await this.certificates.track(this.#webRoutes, names)
    await this.#writeTraefikRoutes(this.#webRoutes, await this.proxySettings())
  }

  /**
   * The public databases' names, as the Relay starts, for the first time it
   * writes Traefik's routes: nothing is written now.
   */
  useDatabaseCertificates(names: ReadonlyArray<DatabaseCertificateName>) {
    this.#databaseNames = names
  }

  /** Whether this Relay runs its own Traefik, which public databases need. */
  get runsTraefik(): boolean {
    return traefikServesWebRoutes(this.#config)
  }

  /**
   * Starts the bundled Traefik again, so it asks Let's Encrypt with an
   * account it can use. Failed names stay excluded. The caller
   * holds the routes lock.
   */
  async restartTraefik(): Promise<void> {
    if (!traefikServesWebRoutes(this.#config)) return
    await runLifecycle(
      this.#engine.restartContainer(this.#resources.traefikContainer, {
        timeout: 60_000,
      })
    )
  }

  /** Rewrites the bundled Traefik's routes. The caller holds the routes lock. */
  async refreshTraefikCertificates(): Promise<void> {
    if (!traefikServesWebRoutes(this.#config)) {
      // No bundled Traefik reads them; nothing is owed.
      this.certificates.wrote(this.certificates.gate())
      return
    }
    await this.#writeTraefikRoutes(this.#webRoutes, await this.proxySettings())
  }

  async #writeTraefikRoutes(
    routes: ReadonlyArray<RelayStoredWebRoute>,
    settings: RelayProxySettings
  ): Promise<void> {
    const directory = join(
      this.#config.dataDirectory,
      "infrastructure",
      "traefik",
      "dynamic"
    )
    await mkdir(directory, { recursive: true, mode: 0o700 })
    const gate = this.certificates.gate()
    await writeFile(
      join(directory, "kiln.yaml"),
      this.#traefikDynamicConfiguration(routes, settings, gate),
      { mode: 0o600 }
    )
    this.certificates.wrote(gate)
  }

  #traefikDynamicConfiguration(
    routes: ReadonlyArray<RelayStoredWebRoute>,
    settings: RelayProxySettings,
    gate: TraefikCertificateGate
  ): string {
    return this.#proxyTrial
      ? traefikTrialConfiguration(this.#config, settings, this.#proxyTrial)
      : traefikDynamicConfiguration(
          this.#config,
          routes,
          settings,
          gate,
          this.#databaseNames
        )
  }

  // Bundled Traefik reaches routed apps on their own networks.
  async #connectTraefikToApps(routes: ReadonlyArray<RelayStoredWebRoute>) {
    const appIds = new Set(
      routes.flatMap((route) => {
        const appId = appIdFromRouteOwner(route.instanceId)
        return appId ? [appId] : []
      })
    )
    for (const appId of appIds) {
      await recoverPromise(
        () =>
          connectNetwork(
            this.#engine,
            this.#resources.traefikContainer,
            this.#resources.appNetwork(appId)
          ),
        () => undefined
      )
    }
  }

  // The Traefik labels each of an app's services needs for its routes, and
  // the edge network Traefik reaches them on. Only an external Traefik reads
  // labels; bundled Traefik routes from its file configuration.
  async appRoutePlan(routes: ReadonlyArray<RelayInstanceWebRoute>): Promise<{
    labels: (service: string) => Record<string, string>
    network: string | null
  }> {
    const settings = await this.proxySettings()
    if (
      routes.length === 0 ||
      (settings.mode !== "none" && settings.mode !== "coolify")
    ) {
      return { labels: () => ({}), network: null }
    }
    await this.#serializeEdgeMutation(() => this.#ensureEdgeNetwork())
    const profile = this.#externalTraefikProfile(settings)
    return {
      labels: (service) => {
        const own = appServiceRoutes(routes, service)
        return own.length > 0
          ? traefikRouteLabels(own, profile, this.#resources.edgeNetwork)
          : {}
      },
      network: this.#resources.edgeNetwork,
    }
  }

  // Whether an app's routes are live: bundled Traefik applies them as soon
  // as they're saved; an external one once a deploy puts their labels on
  // the app's containers.
  async appWebRouteState(
    routes: ReadonlyArray<RelayInstanceWebRoute>,
    containers: ReadonlyArray<{
      readonly labels: Readonly<Record<string, string>>
      readonly networks: ReadonlyArray<string>
      readonly service: string
    }>
  ): Promise<Omit<RelayInstanceWebRouteState, "routes">> {
    const settings = await this.proxySettings()
    if (traefikServesWebRoutes({ ...this.#config, proxyMode: settings.mode })) {
      return {
        compresses: traefikCompresses(settings.traefikImage),
        edgeConnected: false,
        message:
          "Bundled Traefik routes to this app as soon as routes are saved.",
        proxyConnected: true,
        requiresRestart: false,
        status: "ready",
      }
    }
    if (settings.mode === "hearth") {
      return {
        compresses: false,
        edgeConnected: false,
        message:
          "Hearth proxy mode does not publish websites. Choose an existing or bundled Traefik edge.",
        proxyConnected: false,
        requiresRestart: false,
        status: routes.length > 0 ? "blocked" : "ready",
      }
    }
    const profile = this.#externalTraefikProfile(settings)
    const edge = this.#resources.edgeNetwork
    const routesFor = (service: string) => appServiceRoutes(routes, service)
    const requiresDeploy = containers.some((container) => {
      const own = routesFor(container.service)
      return routeLabelsRequireRestart(
        container.labels,
        own,
        own.length > 0 ? traefikRouteLabels(own, profile, edge) : {}
      )
    })
    const edgeConnected = containers
      .filter((container) => routesFor(container.service).length > 0)
      .every((container) => container.networks.includes(edge))
    const proxy = await this.#externalTraefikContainer(settings)
    const proxyConnected = Boolean(
      proxy && (await containerUsesNetwork(this.#engine, proxy, edge))
    )
    if (routes.length > 0 && containers.length === 0) {
      return {
        compresses: false,
        edgeConnected,
        message: "Deploy this app to publish its routes.",
        proxyConnected,
        requiresRestart: true,
        status: "pending_restart",
      }
    }
    if (requiresDeploy) {
      return {
        compresses: false,
        edgeConnected,
        message:
          routes.length > 0
            ? "Deploy this app to apply its pending Traefik labels."
            : "Deploy once to remove this app's stale Traefik labels.",
        proxyConnected,
        requiresRestart: true,
        status: "pending_restart",
      }
    }
    if (routes.length > 0 && (!edgeConnected || !proxyConnected)) {
      return {
        compresses: false,
        edgeConnected,
        message: proxy
          ? `Relay found ${proxy}, but the ${edge} attachment is not ready yet.`
          : settings.mode === "coolify"
            ? "Relay could not find Coolify's running coolify-proxy container."
            : `Attach your Traefik container to ${edge} to activate these routes.`,
        proxyConnected,
        requiresRestart: false,
        status: "blocked",
      }
    }
    return {
      compresses: false,
      edgeConnected,
      message:
        routes.length > 0
          ? "Traefik labels and edge network membership are applied."
          : "This app is not exposed to the edge network.",
      proxyConnected,
      requiresRestart: false,
      status: "ready",
    }
  }

  /**
   * What bundled Traefik answers for each of an instance's routes now, or
   * null when another proxy serves them.
   */
  async checkWebRoutes(routes: ReadonlyArray<RelayInstanceWebRoute>) {
    const { mode } = await this.proxySettings()
    return traefikServesWebRoutes({ ...this.#config, proxyMode: mode })
      ? checkWebRoutes(this.#resources.traefikContainer, routes)
      : null
  }

  async webRouteState(
    instanceId: string,
    routes: ReadonlyArray<RelayInstanceWebRoute>
  ): Promise<RelayInstanceWebRouteState> {
    const settings = await this.proxySettings()
    if (traefikServesWebRoutes({ ...this.#config, proxyMode: settings.mode })) {
      return {
        compresses: traefikCompresses(settings.traefikImage),
        edgeConnected: false,
        message:
          routes.length > 0
            ? "Bundled Traefik applies this route dynamically. Container recovery labels sync on the next Ember restart."
            : "Bundled Traefik applies route changes dynamically.",
        proxyConnected: true,
        requiresRestart: false,
        routes: [...routes],
        status: "ready",
      }
    }
    if (settings.mode === "hearth") {
      return {
        compresses: false,
        edgeConnected: false,
        message:
          "Hearth proxy mode does not publish Ember websites. Choose an existing or bundled Traefik edge.",
        proxyConnected: false,
        requiresRestart: false,
        routes: [...routes],
        status: routes.length > 0 ? "blocked" : "ready",
      }
    }

    const instance = await this.#docker.findInstance(instanceId)
    if (!instance) throw new Error("Instance not found")
    const profile = this.#externalTraefikProfile(settings)
    const desiredLabels = traefikRouteLabels(
      routes,
      profile,
      this.#resources.edgeNetwork
    )
    const labels = await containerLabels(this.#engine, instance.service)
    const requiresRestart = routeLabelsRequireRestart(
      labels,
      routes,
      desiredLabels
    )
    const edgeConnected = await containerUsesNetwork(
      this.#engine,
      instance.service,
      this.#resources.edgeNetwork
    )
    const proxy = await this.#externalTraefikContainer(settings)
    const proxyConnected = Boolean(
      proxy &&
      (await containerUsesNetwork(
        this.#engine,
        proxy,
        this.#resources.edgeNetwork
      ))
    )

    if (requiresRestart) {
      return {
        compresses: false,
        edgeConnected,
        message:
          routes.length > 0
            ? "Restart this Ember to apply its pending Traefik labels."
            : "Public access is disabled now; restart once to remove stale Traefik labels.",
        proxyConnected,
        requiresRestart: true,
        routes: [...routes],
        status: "pending_restart",
      }
    }
    if (routes.length > 0 && (!edgeConnected || !proxyConnected)) {
      return {
        compresses: false,
        edgeConnected,
        message: proxy
          ? `Relay found ${proxy}, but the ${this.#resources.edgeNetwork} attachment is not ready yet.`
          : settings.mode === "coolify"
            ? "Relay could not find Coolify's running coolify-proxy container."
            : `Attach your Traefik container to ${this.#resources.edgeNetwork} to activate this route.`,
        proxyConnected,
        requiresRestart: false,
        routes: [...routes],
        status: "blocked",
      }
    }
    return {
      compresses: false,
      edgeConnected,
      message:
        routes.length > 0
          ? "Traefik labels and edge network membership are applied."
          : "This Ember is not exposed to the edge network.",
      proxyConnected,
      requiresRestart: false,
      routes: [...routes],
      status: "ready",
    }
  }

  async runInstanceAction(
    instance: RelayInstanceConfig,
    action: "start" | "stop" | "restart" | "kill",
    routes: ReadonlyArray<RelayInstanceWebRoute>,
    pendingPrimaryPort: RelayInstancePendingPrimaryPort | null = null
  ): Promise<RelayInstance> {
    const pendingLimits =
      action === "start" || action === "restart"
        ? await this.#docker.pendingLimits(instance.id)
        : null
    if (action === "start" || action === "restart") {
      const usedBytes = await runLifecycle(
        directoryApparentSizeEffect(
          join(this.#config.rootDirectory, instance.directory)
        )
      )
      const { diskBytes } = pendingLimits ?? instance.limits
      if (diskBytes !== null && usedBytes > diskBytes) {
        throw RelayRefusalError.make({
          code: "state_conflict",
          message: `Cannot ${action} ${instance.name}: its ${formatAllocationBytes(usedBytes)} of files exceed the ${formatAllocationBytes(diskBytes)} disk quota`,
        })
      }
    }
    const settings = await this.proxySettings()
    if (
      instance.managedByRelay &&
      (action === "start" || action === "restart")
    ) {
      const hasPrimary = instance.ports.some(
        (allocation) => allocation.kind === "primary"
      )
      const inspected = pendingPrimaryPort
        ? await this.#docker.inspectInstances()
        : null
      const pendingExternalPort =
        pendingPrimaryPort && !hasPrimary && inspected
          ? await this.#reserveGamePort(
              instance.id,
              pendingPrimaryPort.protocol,
              inspected
            )
          : null
      const recreated = await runLifecycle(
        lifecycleOperation(async () => {
          const allocations =
            pendingPrimaryPort && pendingExternalPort
              ? [
                  {
                    externalPort: pendingExternalPort,
                    id: "primary" as const,
                    internalPort: pendingPrimaryPort.internalPort,
                    kind: "primary" as const,
                    name: "Default Server",
                    protocol: pendingPrimaryPort.protocol,
                  },
                  ...instance.ports,
                ]
              : instance.ports
          const desiredLabels = this.#containerWebRouteLabels(routes, settings)
          const labels = await containerLabels(this.#engine, instance.service)
          const primary = allocations.find(
            (allocation) => allocation.kind === "primary"
          )
          const desiredPortLabels = primary
            ? portAllocationContainerLabels(allocations)
            : null
          const portConfiguration =
            primary && desiredPortLabels
              ? {
                  bindings: dockerPortBindingsForAllocations(allocations),
                  labels: {
                    ...desiredPortLabels,
                    "kiln.traefik.service.port": String(primary.internalPort),
                  },
                }
              : undefined
          // Only when it's stopping anyway: a start sent to a running server
          // mustn't take it down for these.
          const stopping =
            action === "restart" ||
            !(await this.#containerRunning(instance.service))
          const limits = pendingLimits && stopping ? pendingLimits : undefined
          if (
            pendingExternalPort ||
            limits ||
            (this.#docker.allocations.wouldMoveWorkload(labels) && stopping) ||
            routeLabelsRequireRestart(labels, routes, desiredLabels) ||
            (desiredPortLabels &&
              portLabelsRequireRestart(labels, desiredPortLabels))
          ) {
            const usesExternalEdge =
              settings.mode === "none" || settings.mode === "coolify"
            if (usesExternalEdge && routes.length > 0) {
              await this.#ensureEdgeNetwork()
            }
            const updated = await this.#docker.recreateOwnedInstance(
              instance,
              desiredLabels,
              usesExternalEdge && routes.length > 0
                ? this.#resources.edgeNetwork
                : null,
              action,
              portConfiguration,
              limits
            )
            if (limits) await this.#docker.setPendingLimits(instance.id, null)
            await this.reattachTailscaleMember(
              instanceTailscaleMemberId(instance.id)
            )
            return updated
          }
          return undefined
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              if (pendingPrimaryPort && pendingExternalPort) {
                this.hostPorts.release(
                  pendingExternalPort,
                  portProtocols(pendingPrimaryPort.protocol)
                )
              }
            })
          )
        )
      )
      if (recreated) return recreated
    }
    return this.#docker.runAction(instance, action)
  }

  async #writeProxySettings(settings: RelayProxySettings): Promise<void> {
    await mkdir(this.#config.dataDirectory, { recursive: true })
    await writeFile(
      join(this.#config.dataDirectory, "proxy.json"),
      `${JSON.stringify(settings, null, 2)}\n`,
      { mode: 0o600 }
    )
  }

  /**
   * Saves a game server's whole list of ports, and says what that did.
   * `saved.pendingPrimaryPort` is the game port the Relay keeps set aside
   * for its next restart. Given the state the list was derived from
   * (`saved.expected`), the save is refused unless every allocation and
   * that game port are as it says, and one that then asks for nothing new
   * is answered without touching the container. The caller holds the
   * server's lane, so nothing changes them between this check and the save.
   */
  async updateInstancePorts(
    instanceId: string,
    requested: ReadonlyArray<RelayInstancePortInput>,
    routes: ReadonlyArray<RelayInstanceWebRoute>,
    saved: {
      readonly expected: RelayInstancePortsState | null
      readonly pendingPrimaryPort: RelayInstancePendingPrimaryPort | null
    }
  ): Promise<RelayInstancePortsWriteResult> {
    const inspected = await this.#docker.inspectInstances()
    const instance = inspected.find((candidate) => candidate.id === instanceId)
    if (!instance) throw new Error("Instance not found")
    if (!instance.managedByRelay) {
      throw new Error(
        "Relay can only configure ports for containers it created"
      )
    }
    // As snapshots show it: set aside only while it has no game port.
    const pendingPrimaryPort = instance.ports.some(
      (allocation) => allocation.kind === "primary"
    )
      ? null
      : saved.pendingPrimaryPort
    if (saved.expected) {
      if (
        !portsAsExpected(instance.ports, pendingPrimaryPort, saved.expected)
      ) {
        throw RelayRefusalError.make({
          code: "state_conflict",
          message:
            "This game server's ports changed after this change read them, so nothing was saved. Read them again and retry.",
        })
      }
      if (asksNothingNew(instance, pendingPrimaryPort, requested)) {
        return {
          changed: false,
          instance: pendingPrimaryPort
            ? { ...instance, pendingPrimaryPort }
            : instance,
          recreated: false,
        }
      }
    }
    const existingById = new Map(
      instance.ports.map((allocation) => [allocation.id, allocation])
    )
    const systemAllocations = instance.ports.filter(
      (allocation) => allocation.kind !== "custom"
    )
    const hasPrimary = systemAllocations.some(
      (allocation) => allocation.kind === "primary"
    )
    const primaryInput = requested.find((input) => input.id === "primary")
    if (!hasPrimary && !primaryInput) {
      throw RelayRefusalError.make({
        code: "invalid_input",
        message:
          "Configure the Default Server before allocating additional ports.",
      })
    }
    for (const allocation of systemAllocations) {
      if (!requested.some((input) => input.id === allocation.id)) {
        throw RelayRefusalError.make({
          code: "invalid_input",
          message: `${allocation.name} is required by this server`,
        })
      }
    }
    if (!hasPrimary && primaryInput && instance.desiredState === "running") {
      const unchangedExistingPorts = requested
        .filter((input) => input.id !== "primary")
        .every((input) => {
          const existing = input.id ? existingById.get(input.id) : undefined
          return (
            existing !== undefined &&
            existing.internalPort === input.internalPort &&
            existing.name === input.name &&
            existing.protocol === input.protocol
          )
        })
      if (
        requested.length !== instance.ports.length + 1 ||
        !unchangedExistingPorts
      ) {
        throw RelayRefusalError.make({
          code: "invalid_input",
          message:
            "Assign the Default Server separately before changing other ports.",
        })
      }
      return {
        changed: true,
        instance: {
          ...instance,
          pendingPrimaryPort: {
            id: "primary",
            internalPort: primaryInput.internalPort,
            name: "Default Server",
            protocol: primaryInput.protocol,
          },
        },
        recreated: false,
      }
    }

    const pending: Array<{
      port: number
      protocol: RelayInstancePortAllocation["protocol"]
    }> = []
    const allocations: Array<RelayInstancePortAllocation> = []
    return runLifecycle(
      lifecycleOperation(async () => {
        for (const input of requested) {
          const existing = input.id ? existingById.get(input.id) : undefined
          if (input.id && !existing) {
            if (input.id !== "primary" || hasPrimary) {
              throw new Error(`Port allocation ${input.id} no longer exists`)
            }
            const externalPort = await this.#claimPortLease(
              instance.id,
              input,
              inspected
            )
            pending.push({ port: externalPort, protocol: input.protocol })
            allocations.push({
              externalPort,
              id: "primary",
              internalPort: input.internalPort,
              kind: "primary",
              name: "Default Server",
              protocol: input.protocol,
            })
            continue
          }
          if (existing) {
            const externalPort =
              input.externalPort !== undefined && input.leaseId !== undefined
                ? await this.#claimPortLease(instance.id, input, inspected)
                : existing.externalPort
            const previousProtocols = new Set(portProtocols(existing.protocol))
            const addedProtocols = portProtocols(input.protocol).filter(
              (protocol) => !previousProtocols.has(protocol)
            )
            if (
              externalPort === existing.externalPort &&
              addedProtocols.length > 0
            ) {
              await this.#reservePublishedPortProtocols(
                existing.externalPort,
                addedProtocols,
                inspected.filter((other) => other.id !== instance.id)
              )
              for (const protocol of addedProtocols) {
                pending.push({ port: existing.externalPort, protocol })
              }
            }
            if (externalPort !== existing.externalPort) {
              pending.push({ port: externalPort, protocol: input.protocol })
            }
            allocations.push({
              ...existing,
              externalPort,
              internalPort: input.internalPort,
              name: input.name,
              protocol: input.protocol,
            })
            continue
          }

          const externalPort = await this.#claimPortLease(
            instance.id,
            input,
            inspected
          )
          pending.push({ port: externalPort, protocol: input.protocol })
          let id = randomBytes(4).toString("hex")
          while (
            existingById.has(id) ||
            allocations.some((allocation) => allocation.id === id)
          ) {
            id = randomBytes(4).toString("hex")
          }
          allocations.push({
            externalPort,
            id,
            internalPort: input.internalPort,
            kind: "custom",
            name: input.name,
            protocol: input.protocol,
          })
        }

        const primary = allocations.find(
          (allocation) => allocation.kind === "primary"
        )
        if (!primary) throw new Error("The primary game port is required")
        const settings = await this.proxySettings()
        const routeLabels = this.#containerWebRouteLabels(routes, settings)
        const usesExternalEdge =
          settings.mode === "none" || settings.mode === "coolify"
        if (usesExternalEdge && routes.length > 0) {
          await this.#ensureEdgeNetwork()
        }
        const limits = await this.#pendingLimitsThatFit(instance)
        const updated = await this.#docker.recreateOwnedInstance(
          instance,
          routeLabels,
          usesExternalEdge && routes.length > 0
            ? this.#resources.edgeNetwork
            : null,
          instance.desiredState === "running" ? "restart" : "stop",
          {
            bindings: dockerPortBindingsForAllocations(allocations),
            labels: {
              ...portAllocationContainerLabels(allocations),
              "kiln.traefik.service.port": String(primary.internalPort),
            },
          },
          limits
        )
        if (limits) await this.#docker.setPendingLimits(instance.id, null)
        await this.reattachTailscaleMember(
          instanceTailscaleMemberId(instance.id)
        )
        return { changed: true, instance: updated, recreated: true }
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            for (const allocation of pending) {
              this.hostPorts.release(
                allocation.port,
                portProtocols(allocation.protocol)
              )
            }
          })
        )
      )
    )
  }

  reserveInstancePortEffect(
    instanceId: string,
    input: RelayInstancePortLeaseRequest
  ) {
    let reserved: Pick<PortLeaseRecord, "externalPort" | "protocol"> | undefined
    const criticalSection = Effect.gen({ self: this }, function* () {
      const now = Date.now()
      this.#pruneExpiredPortLeases(now)
      const inspected = yield* portOperation("lease.inspectInstances", () =>
        this.#docker.inspectInstances()
      )
      const instance = inspected.find(
        (candidate) => candidate.id === instanceId
      )
      if (!instance) {
        return yield* portFailure(
          "instance_not_found",
          "lease.reserve",
          "Instance not found"
        )
      }
      if (!instance.managedByRelay) {
        return yield* portFailure(
          "instance_unmanaged",
          "lease.reserve",
          "Relay can only reserve ports for containers it created"
        )
      }

      const previous = input.leaseId
        ? this.#portLeases.get(input.leaseId)
        : undefined
      if (previous && previous.instanceId !== instanceId) {
        return yield* portFailure(
          "lease_owner_mismatch",
          "lease.reserve",
          "Port reservation does not belong to this server"
        )
      }
      if (previous) this.#removePendingPort(previous)

      const externalPort = yield* portOperation("lease.reservePort", () =>
        this.#reserveGamePortUnlocked(
          instanceId,
          input.protocol,
          inspected,
          input.externalPort ?? previous?.externalPort,
          input.overridePortRange
        )
      )
      reserved = { externalPort, protocol: input.protocol }

      const id = previous?.id ?? randomBytes(16).toString("hex")
      const lease: PortLeaseRecord = {
        expiresAt: Date.now() + PORT_LEASE_TTL_MS,
        externalPort,
        id,
        instanceId,
        protocol: input.protocol,
      }
      this.#portLeases.set(id, lease)
      this.#schedulePortLeaseExpiry(lease)
      reserved = undefined
      return {
        expiresAt: new Date(lease.expiresAt).toISOString(),
        externalPort: lease.externalPort,
        id: lease.id,
        protocol: lease.protocol,
      } satisfies RelayInstancePortLease
    }).pipe(
      Effect.onError(() =>
        Effect.sync(() => {
          if (reserved) this.#removePendingPort(reserved)
          const previous = input.leaseId
            ? this.#portLeases.get(input.leaseId)
            : undefined
          if (previous && previous.instanceId === instanceId) {
            this.#addPendingPort(previous)
          }
        })
      ),
      // Once the permit is held, complete or compensate the reservation before
      // observing interruption so the pending-port set cannot be stranded.
      Effect.uninterruptible
    )
    return this.hostPorts
      .locked(criticalSection)
      .pipe(Effect.withSpan("relay.ports.reserve"))
  }

  releaseInstancePortEffect(instanceId: string, leaseId: string) {
    return this.hostPorts
      .locked(
        Effect.sync(() => {
          this.#pruneExpiredPortLeases(Date.now())
          return this.#portLeases.get(leaseId)
        }).pipe(
          Effect.flatMap((lease) => {
            if (!lease) return Effect.void
            if (lease.instanceId !== instanceId) {
              return portFailure(
                "lease_owner_mismatch",
                "lease.release",
                "Port reservation does not belong to this server"
              )
            }
            return Effect.sync(() => this.#deletePortLease(lease))
          }),
          Effect.uninterruptible
        )
      )
      .pipe(Effect.withSpan("relay.ports.release"))
  }

  /**
   * A new server as it waits to be provisioned, and the answers its
   * provisioning takes as given: what was sent, and what was looked up here.
   */
  async prepareInstance(
    id: string,
    input: RelayCreateInstance
  ): Promise<{
    answers: Readonly<Record<string, BrickVariableValue>>
    placeholder: RelayInstance
  }> {
    const definition =
      input.recipeDefinition ?? (await this.#bricks.recipe(input.recipe))
    const snapshotSha256 = await this.#bricks.saveSnapshot(definition)
    const answers = await brickProvisioningAnswers(definition, input.variables)
    const resolved = resolveBrick(definition, answers, input.recipe)
    const server = resolved.server
    const primaryPort = server.ports[0]
    if (!primaryPort) {
      throw new Error("Brick primary network port disappeared after validation")
    }
    requireSupportedArchitecture(definition.metadata.name, server)
    const installationMarkerValue =
      resolved.environment[INSTALLATION_MARKER_ENV]
    if (
      installationMarkerValue &&
      !installationMarkerName(installationMarkerValue)
    ) {
      throw new Error(
        `${INSTALLATION_MARKER_ENV} must be a .kiln-* filename containing only letters, numbers, dots, underscores, or hyphens`
      )
    }
    const version = Object.hasOwn(resolved.values, "version")
      ? String(resolved.values.version)
      : "custom"
    const limits = gameServerLimits(input, resolved.memory)
    // Refused before Hearth records the server, not once provisioning began.
    await this.#assertAllocationFits({
      currentDiskLimitBytes: null,
      currentMemoryLimitBytes: null,
      id,
      limits,
    })
    const placeholder = relayInstanceSchema.parse({
      brickFormat: definition.format,
      brickRevision: brickRevision(definition),
      brickId: definition.metadata.id,
      brickKind: definition.kind === "group" ? undefined : definition.kind,
      ...(server.type ? { brickType: server.type } : {}),
      brickConsoleCompletion: server.consoleCompletion,
      brickNetworkMode: server.networkMode,
      brickPrimaryPort: primaryPort.container,
      brickPrimaryPortProtocol: primaryPort.protocol,
      brickSnapshotSha256: snapshotSha256,
      brickSource: input.recipe,
      brickSupportsSrv: server.supportsSrv,
      connectAddress: this.#config.gameHost,
      containerId: null,
      desiredState: input.start ? "running" : "stopped",
      directory: id,
      game: server.game,
      id,
      implementation: definition.metadata.name,
      javaVersion: resolved.runtimeName,
      limits,
      managedByRelay: true,
      name: input.name ?? `kiln-${id}`,
      observedState: "provisioning",
      ports: [],
      provisioning: {
        attempt: 0,
        error: null,
        phase: "awaiting_claim",
      },
      publicHost: this.#config.gameHost,
      recovery: null,
      resources: null,
      service: this.#resources.instanceContainer(id),
      stateReason: null,
      status: "Waiting for Hearth",
      variables: resolved.values,
      version,
    })
    return { answers, placeholder }
  }

  async createInstanceWithId(
    id: string,
    input: RelayCreateInstance,
    onPhase?: (phase: ProvisioningWorkPhase) => Promise<void>
  ): Promise<RelayInstance> {
    return this.#provisionManagedInstance({
      grandfatheredDiskLimitBytes: null,
      grandfatheredMemoryLimitBytes: null,
      id,
      limits: input,
      onPhase,
      prepareDirectory: true,
      recipe: input.recipe,
      recipeDefinition: input.recipeDefinition,
      start: input.start,
      variables: input.variables,
    })
  }

  // Limits saved for a container being replaced anyway. A disk limit its
  // files have since outgrown keeps waiting, for the start that says so.
  async #pendingLimitsThatFit(
    instance: RelayInstanceConfig
  ): Promise<ResourceLimits | undefined> {
    const limits = await this.#docker.pendingLimits(instance.id)
    if (!limits) return undefined
    if (limits.diskBytes === null) return limits
    const usedBytes = await runLifecycle(
      directoryApparentSizeEffect(
        join(this.#config.rootDirectory, instance.directory)
      )
    )
    return usedBytes > limits.diskBytes ? undefined : limits
  }

  /**
   * Saves a game server's limits for its next restart, leaving its container
   * alone. They're checked and their capacity held from here, so the restart
   * can't fail for want of room.
   */
  async setInstanceLimits(
    instance: RelayInstanceConfig,
    limits: ResourceLimits
  ): Promise<void> {
    if (!instance.managedByRelay) {
      throw new Error("Relay can only change containers it created")
    }
    if (resourceLimitsEqual(limits, instance.limits)) {
      await this.#docker.setPendingLimits(instance.id, null)
      return
    }
    const release = await this.#reserveAllocation({
      checkExistingUsage: true,
      currentDiskLimitBytes: instance.limits.diskBytes,
      currentMemoryLimitBytes: instance.limits.memoryBytes,
      directory: join(this.#config.rootDirectory, instance.directory),
      holds: widestResourceLimits(instance.limits, limits),
      id: instance.id,
      limits,
    })
    await Effect.runPromise(
      Effect.promise(() =>
        this.#docker.setPendingLimits(instance.id, limits)
      ).pipe(Effect.ensuring(Effect.sync(release)))
    )
  }

  /** Deploys a game server again as it is set up, from an image pulled anew. */
  redeployInstance(
    instanceId: string,
    onPhase?: (phase: ProvisioningWorkPhase) => Promise<void>
  ): Promise<RelayInstance> {
    return this.reconfigureInstance(instanceId, null, onPhase)
  }

  async reconfigureInstance(
    instanceId: string,
    /** Its startup change, or null to rebuild it as it is. */
    input: RelayUpdateInstanceStartup | null,
    /** Reports each phase of a deploy or change of Brick, for its log. */
    onPhase?: (phase: ProvisioningWorkPhase) => Promise<void>
  ): Promise<RelayInstance> {
    const inspected = await this.#docker.inspectInstances()
    const existing = inspected.find((item) => item.id === instanceId)
    if (!existing) throw new Error("Instance not found")
    if (!existing.managedByRelay) {
      throw new Error("Relay can only reconfigure containers it created")
    }
    if (!existing.ports.some((allocation) => allocation.kind === "primary")) {
      throw RelayRefusalError.make({
        code: "state_conflict",
        message:
          "This server does not have a recoverable primary port. Recreate it before changing startup settings.",
      })
    }
    const {
      forcePull,
      limits,
      recipe,
      recipeDefinition,
      snapshotSha256,
      start,
      variables,
    } = resolveInstanceStartupReconfigure(
      {
        ...existing,
        limits:
          (await this.#docker.pendingLimits(instanceId)) ?? existing.limits,
      },
      input
    )
    const definition =
      recipeDefinition ?? (await this.#bricks.recipe(recipe, snapshotSha256))
    // Worked out once, as provisioning would, while the server still runs:
    // a refused answer or a version lookup that fails leaves it running. The
    // answers found are the ones provisioning then takes as given.
    const resolved = await resolveBrickForProvisioning(
      definition,
      variables,
      recipe
    )
    // Held from before the old container goes until the new one exists.
    return this.#holdingAllocation(
      {
        checkExistingUsage: true,
        currentDiskLimitBytes: existing.limits.diskBytes,
        currentMemoryLimitBytes: existing.limits.memoryBytes,
        directory: join(this.#config.rootDirectory, existing.directory),
        holds: widestResourceLimits(existing.limits, limits),
        id: existing.id,
        limits,
      },
      async () => {
        if (forcePull) {
          await onPhase?.("pulling_image")
          await runLifecycle(
            this.#engine.pullImage(resolved.image, { timeout: 300_000 })
          )
        }

        await runLifecycle(
          this.#engine
            .stopContainer(existing.service, {
              seconds: INSTANCE_STOP_TIMEOUT_SECONDS,
              timeout: (INSTANCE_STOP_TIMEOUT_SECONDS + 15) * 1_000,
            })
            .pipe(Effect.ignore)
        )
        return runLifecycle(
          lifecycleOperation(async () => {
            const reconfigured = await this.#provisionManagedInstance({
              grandfatheredDiskLimitBytes: existing.limits.diskBytes,
              grandfatheredMemoryLimitBytes: existing.limits.memoryBytes,
              id: existing.id,
              limits,
              prepareDirectory: false,
              ports: existing.ports,
              recipe,
              recipeDefinition: definition,
              // The stopped container keeps its ports and Tailscale address
              // claimed until the new one takes them, under the routes.
              replacing: () =>
                runLifecycle(
                  this.#engine.removeContainer(existing.service, {
                    force: true,
                    timeout: 90_000,
                  })
                ),
              skipImagePull: forcePull,
              ...(onPhase ? { onPhase } : {}),
              start,
              variables: resolved.values,
            })
            // The new container joins its tailnets where the old one
            // was.
            await this.reattachTailscaleMember(
              instanceTailscaleMemberId(existing.id)
            )
            await this.#docker.setPendingLimits(existing.id, null)
            return reconfigured
          }).pipe(
            Effect.mapError(
              (error) =>
                new Error(
                  `Failed to reconfigure ${existing.name}: ${error instanceof Error ? error.message : "unknown error"}`,
                  { cause: error }
                )
            )
          )
        )
      }
    )
  }

  async #provisionManagedInstance(input: {
    grandfatheredDiskLimitBytes: number | null
    grandfatheredMemoryLimitBytes: number | null
    id: string
    /** Limits to apply, or a create request to take them from. */
    limits:
      | ResourceLimits
      | Pick<RelayCreateInstance, "diskLimitBytes" | "limits">
    onPhase?: (phase: ProvisioningWorkPhase) => Promise<void>
    prepareDirectory: boolean
    ports?: ReadonlyArray<RelayInstancePortAllocation>
    recipe: string
    recipeDefinition?: BrickRecipe
    /**
     * Removes the container this one replaces, first once it holds the
     * routes, so nothing claims its ports or address in between.
     */
    replacing?: () => Promise<void>
    snapshotSha256?: string
    skipImagePull?: boolean
    start: boolean
    variables: RelayCreateInstance["variables"]
  }): Promise<RelayInstance> {
    await input.onPhase?.("preparing")
    const definition =
      input.recipeDefinition ??
      (await this.#bricks.recipe(input.recipe, input.snapshotSha256))
    const snapshotSha256 = await this.#bricks.saveSnapshot(definition)
    const resolved = await resolveBrickForProvisioning(
      definition,
      input.variables,
      input.recipe
    )
    const installationMarkerValue =
      resolved.environment[INSTALLATION_MARKER_ENV]
    const installationMarker = installationMarkerName(installationMarkerValue)
    if (installationMarkerValue && !installationMarker) {
      throw new Error(
        `${INSTALLATION_MARKER_ENV} must be a .kiln-* filename containing only letters, numbers, dots, underscores, or hyphens`
      )
    }
    const limits =
      "diskLimitBytes" in input.limits
        ? gameServerLimits(input.limits, resolved.memory)
        : input.limits
    // Held until the container exists, so its capacity stays claimed.
    return this.#holdingAllocation(
      {
        checkExistingUsage: !input.prepareDirectory,
        currentDiskLimitBytes: input.grandfatheredDiskLimitBytes,
        currentMemoryLimitBytes: input.grandfatheredMemoryLimitBytes,
        directory: join(this.#config.rootDirectory, physicalKey(input.id)),
        id: input.id,
        limits,
      },
      async () => {
        const server = resolved.server
        requireSupportedArchitecture(definition.metadata.name, server)

        const id = input.id
        const defaultInstanceName = `kiln-${physicalShortKey(id)}`
        const containerName = this.#resources.instanceContainer(id)
        const version = Object.hasOwn(resolved.values, "version")
          ? String(resolved.values.version)
          : "custom"
        const image = resolved.image
        const directory = join(this.#config.rootDirectory, physicalKey(id))
        const hostDirectory = join(
          await this.#hostDataDirectory(),
          "instances",
          physicalKey(id)
        )
        const primaryPort = server.ports[0]
        if (!primaryPort) {
          throw new Error(
            "Brick primary network port disappeared after validation"
          )
        }
        if (installationMarker) {
          await rm(join(directory, installationMarker), { force: true })
        }
        // Downloading the image reads nothing the routes guard, so it runs
        // before them, as the checks above do.
        let managedInstallationMarker: string | null = null
        const pullImage = () =>
          this.#engine.pullImage(image, { timeout: 300_000 })
        if (!input.skipImagePull) {
          await input.onPhase?.("pulling_image")
          if (installationMarker) {
            await runLifecycle(
              pullImage().pipe(
                Effect.catch(() => this.#engine.inspectImage(image)),
                Effect.asVoid
              )
            )
          } else {
            await runLifecycle(
              this.#engine.inspectImage(image).pipe(
                Effect.catch(() => pullImage()),
                Effect.asVoid
              )
            )
          }
        }
        if (installationMarker) {
          const protocol = await runLifecycle(
            this.#engine
              .inspectImage(image)
              .pipe(
                Effect.map(
                  (inspected) =>
                    inspected.Config?.Labels?.[
                      INSTALLATION_MARKER_PROTOCOL_LABEL
                    ]?.trim() ?? ""
                )
              )
          )
          if (supportsInstallationMarkerProtocol(protocol)) {
            managedInstallationMarker = installationMarker
          }
        }

        // The rest reads the game servers, their routes and ports, and the
        // proxy settings, so it holds the routes alone and reads them now.
        await input.onPhase?.("creating_container")
        await this.#holdingRoutes(id, async () => {
          await input.replacing?.()
          const existing = await this.#docker.inspectInstances()
          const webRoutes = this.#webRoutes.filter(
            (route) => route.instanceId === input.id
          )
          const proxySettings = await this.proxySettings()
          const routeLabels = this.#containerWebRouteLabels(
            webRoutes,
            proxySettings
          )
          const usesExternalEdge =
            proxySettings.mode === "none" || proxySettings.mode === "coolify"

          if (input.prepareDirectory) {
            await mkdir(directory, { recursive: true })
            if (server.user) {
              const identity = server.user.split(":")
              const user = Number(identity[0])
              const group = identity.length === 2 ? Number(identity[1]) : user
              await chown(directory, user, group)
            }
          }
          await this.#ensureNetwork()
          if (usesExternalEdge && webRoutes.length > 0) {
            await this.#ensureEdgeNetwork()
          }

          const reservedPorts: Array<{
            port: number
            protocol: RelayInstancePortAllocation["protocol"]
          }> = []
          const portAllocations: Array<RelayInstancePortAllocation> =
            input.ports ? [...input.ports] : []
          if (portAllocations.length === 0) {
            const publishedPorts =
              server.type === "minecraft" ? [primaryPort] : server.ports
            for (const port of publishedPorts) {
              const externalPort =
                port.host ??
                (await this.#reserveGamePort(id, port.protocol, existing))
              if (port.host === undefined) {
                reservedPorts.push({
                  port: externalPort,
                  protocol: port.protocol,
                })
              }
              const primary = port === primaryPort
              portAllocations.push({
                externalPort,
                id: primary ? "primary" : `brick-${port.name}`,
                internalPort: port.container,
                kind: primary ? "primary" : "brick",
                name: port.name.replaceAll("-", " "),
                protocol: port.protocol,
              })
            }
          }
          const primaryAllocation = portAllocations.find(
            (allocation) => allocation.kind === "primary"
          )
          if (!primaryAllocation) {
            throw new Error(
              "Managed server port allocations require a primary port"
            )
          }
          const portLabels = portAllocationContainerLabels(portAllocations)
          const variablesLabel = JSON.stringify(resolved.values)
          const labels: Record<string, string> = {
            "kiln.relay.managed": "true",
            "kiln.relay.owned": "true",
            // Named after its physical key, as everything of it is
            // (instance-keys.ts); read back as its ID.
            "kiln.server.id": physicalKey(id),
            "kiln.brick.id": definition.metadata.id,
            "kiln.brick.format": definition.format,
            "kiln.brick.revision": String(brickRevision(definition)),
            "kiln.brick.source": input.recipe,
            "kiln.brick.snapshot-sha256": snapshotSha256,
            "kiln.brick.variables": variablesLabel,
            "kiln.brick.kind": definition.kind,
            ...(server.type ? { "kiln.brick.type": server.type } : {}),
            "kiln.brick.console-completion": String(server.consoleCompletion),
            "kiln.brick.network-mode": server.networkMode,
            "kiln.brick.supports-srv": String(server.supportsSrv),
            "kiln.traefik.managed": "true",
            "kiln.traefik.service.port": String(primaryAllocation.internalPort),
            "kiln.instance.name": defaultInstanceName,
            "kiln.instance.version": version,
            "kiln.instance.java": resolved.runtimeName,
            "kiln.instance.game": server.game,
            "kiln.instance.public-host": this.#config.gameHost,
            "kiln.instance.directory": physicalKey(id),
            // Older Relays read these, with 0 for no limit.
            "kiln.instance.memory-bytes": String(limits.memoryBytes ?? 0),
            "kiln.instance.disk-bytes": String(limits.diskBytes ?? 0),
            "kiln.instance.mount": server.mount,
            ...resourceLimitLabels(limits),
          }
          if (managedInstallationMarker) {
            labels[INSTALLATION_MARKER_LABEL] = managedInstallationMarker
          }
          Object.assign(labels, portLabels)
          if (server.readiness) {
            labels["kiln.brick.readiness"] = JSON.stringify(server.readiness)
          }
          if (server.stopCommands) {
            labels["kiln.brick.console-stop-commands"] = JSON.stringify(
              server.stopCommands
            )
          }
          Object.assign(labels, relayOwnerLabels(this.#config), routeLabels)
          Object.assign(labels, await this.databaseConnections.labels(id))
          const ports = Object.entries(
            dockerPortBindingsForAllocations(portAllocations)
          ).flatMap(([binding, candidates]) => {
            const hostPort = candidates[0]?.HostPort
            const [containerPort, protocol] = binding.split("/")
            return hostPort
              ? [
                  {
                    containerPort: Number(containerPort),
                    hostPort,
                    protocol:
                      protocol === "udp" ? ("udp" as const) : ("tcp" as const),
                  },
                ]
              : []
          })
          const spec: ContainerSpec = {
            binds: [`${hostDirectory}:${server.mount}`],
            capDrop: ["ALL"],
            command: [
              ...(server.entrypoint?.slice(1) ?? []),
              ...server.command,
            ],
            ...(server.entrypoint?.[0] && {
              entrypoint: server.entrypoint[0],
            }),
            env: resolved.environment,
            hostname: containerName,
            image,
            interactive: true,
            labels,
            ...containerLimitSpec(limits),
            ...this.#docker.allocations.workloadSpec(),
            name: containerName,
            network: {
              aliases: [containerName],
              name: this.#resources.gameNetwork,
            },
            pidsLimit: server.pids,
            ports,
            readOnly: true,
            restart: "no",
            securityOpt: ["no-new-privileges:true"],
            ...(server.stopSignal && { stopSignal: server.stopSignal }),
            tmpfs: { "/tmp": "rw,exec,nosuid,nodev,size=128m" },
            tty: true,
            ...(server.user && { user: server.user }),
            ...(server.workingDirectory && {
              workdir: server.workingDirectory,
            }),
          }

          await runLifecycle(
            lifecycleOperation(async () => {
              await runLifecycle(createContainer(this.#engine, spec))
              await input.onPhase?.("finalizing")
              if (usesExternalEdge && webRoutes.length > 0) {
                await runLifecycle(
                  this.#engine.connectNetwork(
                    this.#resources.edgeNetwork,
                    containerName,
                    { aliases: [containerName] }
                  )
                )
              }
              await this.databaseConnections.reconcile(
                { id, kind: "instance" },
                [{ container: containerName }]
              )
              if (input.start) {
                await runLifecycle(
                  this.#engine.startContainer(containerName, {
                    timeout: 120_000,
                  })
                )
              }
              await this.#docker.recordProvisionedState(
                id,
                input.start ? "running" : "stopped"
              )
            }).pipe(
              Effect.catch((error) =>
                this.#engine
                  .removeContainer(containerName, { force: true })
                  .pipe(
                    Effect.ignore,
                    Effect.flatMap(() =>
                      input.prepareDirectory
                        ? lifecycleOperation(() =>
                            rm(directory, { recursive: true, force: true })
                          )
                        : Effect.void
                    ),
                    Effect.flatMap(() => Effect.fail(error))
                  )
              ),
              Effect.ensuring(
                Effect.sync(() => {
                  for (const allocation of reservedPorts) {
                    this.hostPorts.release(
                      allocation.port,
                      portProtocols(allocation.protocol)
                    )
                  }
                })
              )
            )
          )
        })

        const created = (await this.#docker.inspectInstances()).find(
          (instance) => instance.id === id
        )
        if (!created)
          throw new Error(
            "Docker created the instance but Relay could not discover it"
          )
        return created
      }
    )
  }

  /**
   * Runs the part of a game server's create or startup change that reads
   * the game servers, their routes and ports, and the proxy settings, and
   * makes its container from them, holding the routes alone. The operation
   * it runs in holds the server, never the routes: the lanes don't know
   * it's the same operation, so it would wait for itself.
   */
  #holdingRoutes<A>(instanceId: string, run: () => Promise<A>): Promise<A> {
    return runLifecycle(
      this.#lanes
        .runNested(
          { label: "instance.routes", locks: [exclusive(laneKeys.routes)] },
          lifecycleOperation(run)
        )
        .pipe(
          Effect.withSpan("relay.instance.routes", {
            attributes: { "kiln.instance_id": instanceId },
          })
        )
    )
  }

  async #reserveGamePort(
    instanceId: string,
    protocol: RelayInstancePortAllocation["protocol"],
    existing: ReadonlyArray<RelayInstance>
  ): Promise<number> {
    return this.#withGamePortLock(() => {
      this.#pruneExpiredPortLeases(Date.now())
      return this.#reserveGamePortUnlocked(instanceId, protocol, existing)
    })
  }

  async #reservePublishedPortProtocols(
    port: number,
    protocols: ReadonlyArray<"tcp" | "udp">,
    // The other game servers, whose ports stay theirs while they're stopped.
    others: ReadonlyArray<RelayInstance>
  ): Promise<void> {
    for (const protocol of protocols) {
      if (others.some((other) => allocatesPort(other, port, protocol))) {
        throw RelayRefusalError.make({
          code: "invalid_input",
          message: `Public port ${port}/${protocol} is already in use`,
        })
      }
    }
    await this.hostPorts.claim(
      protocols.map((protocol) => ({ port, protocol }))
    )
  }

  async #claimPortLease(
    instanceId: string,
    input: RelayInstancePortInput,
    existing: ReadonlyArray<RelayInstance>
  ): Promise<number> {
    if (input.externalPort === undefined || input.leaseId === undefined) {
      return this.#reserveGamePort(instanceId, input.protocol, existing)
    }
    const externalPort = input.externalPort
    const leaseId = input.leaseId
    return this.#withGamePortLock(async () => {
      this.#pruneExpiredPortLeases(Date.now())
      const lease = this.#portLeases.get(leaseId)
      if (!lease) {
        return this.#reserveGamePortUnlocked(
          instanceId,
          input.protocol,
          existing,
          externalPort
        )
      }
      if (lease.instanceId !== instanceId) {
        throw new Error("Port reservation does not belong to this server")
      }
      if (
        lease.externalPort !== externalPort ||
        lease.protocol !== input.protocol
      ) {
        throw new Error("Port reservation no longer matches this allocation")
      }
      this.#consumePortLease(lease)
      return lease.externalPort
    })
  }

  async #reserveGamePortUnlocked(
    instanceId: string,
    protocol: RelayInstancePortAllocation["protocol"],
    existing: ReadonlyArray<RelayInstance>,
    requestedPort?: number,
    overridePortRange = false
  ): Promise<number> {
    const protocols = portProtocols(protocol)
    const { end, start } = this.#config.gamePortRange
    // Whatever holds them: another game server, an App, a lease.
    const unavailable = await this.hostPorts.taken(protocols)
    // A game server's ports as its labels name them, should its container
    // not bind one.
    for (const instance of existing) {
      for (const candidate of protocols) {
        for (const port of allocatedPorts(instance, candidate)) {
          unavailable.add(port)
        }
      }
    }
    if (
      requestedPort !== undefined &&
      !overridePortRange &&
      (requestedPort < start || requestedPort > end)
    ) {
      throw RelayRefusalError.make({
        code: "invalid_input",
        message: `Public port must be between ${start} and ${end} on this Relay`,
      })
    }
    if (requestedPort !== undefined && unavailable.has(requestedPort)) {
      throw RelayRefusalError.make({
        code: "invalid_input",
        message: `Public port ${requestedPort} is already in use`,
      })
    }
    const port =
      requestedPort ??
      nextManagedGamePort({
        end,
        instanceId,
        start,
        unavailable,
      })
    this.hostPorts.promise(port, protocols)
    return port
  }

  #addPendingPort(
    allocation: Pick<PortLeaseRecord, "externalPort" | "protocol">
  ): void {
    this.hostPorts.promise(
      allocation.externalPort,
      portProtocols(allocation.protocol)
    )
  }

  #removePendingPort(
    allocation: Pick<PortLeaseRecord, "externalPort" | "protocol">
  ): void {
    this.hostPorts.release(
      allocation.externalPort,
      portProtocols(allocation.protocol)
    )
  }

  #consumePortLease(lease: PortLeaseRecord): void {
    this.#portLeases.delete(lease.id)
    const timer = this.#portLeaseTimers.get(lease.id)
    if (timer) clearTimeout(timer)
    this.#portLeaseTimers.delete(lease.id)
  }

  #deletePortLease(lease: PortLeaseRecord): void {
    this.#consumePortLease(lease)
    this.#removePendingPort(lease)
  }

  #pruneExpiredPortLeases(now: number): void {
    for (const lease of this.#portLeases.values()) {
      if (lease.expiresAt <= now) this.#deletePortLease(lease)
    }
  }

  #schedulePortLeaseExpiry(lease: PortLeaseRecord): void {
    const previous = this.#portLeaseTimers.get(lease.id)
    if (previous) clearTimeout(previous)
    const timer = setTimeout(
      () => {
        void this.#withGamePortLock(() => {
          const current = this.#portLeases.get(lease.id)
          if (current && current.expiresAt <= Date.now()) {
            this.#deletePortLease(current)
          }
          return Promise.resolve()
        })
      },
      Math.max(lease.expiresAt - Date.now(), 0)
    )
    timer.unref()
    this.#portLeaseTimers.set(lease.id, timer)
  }

  #withGamePortLock<Result>(action: () => Promise<Result>): Promise<Result> {
    return Effect.runPromise(
      this.hostPorts.locked(
        Effect.tryPromise({
          try: action,
          catch: (cause) => cause,
        })
      )
    )
  }

  // Runs `run` holding the instance's reserved limits, released however it
  // ends.
  async #holdingAllocation<A>(
    input: AllocationRequest,
    run: () => Promise<A>
  ): Promise<A> {
    const release = await this.#reserveAllocation(input)
    return Effect.runPromise(
      Effect.tryPromise({ try: run, catch: (cause) => cause }).pipe(
        Effect.ensuring(Effect.sync(release))
      )
    )
  }

  /**
   * Checks an instance's limits against every other instance's and holds
   * them until the returned release, so nothing else claims the same
   * capacity while its container is replaced or created. Its data is
   * measured first, outside the node's allocations lane.
   */
  async #reserveAllocation(input: AllocationRequest): Promise<() => void> {
    const diskLimitBytes = input.limits.diskBytes
    if (input.checkExistingUsage && diskLimitBytes !== null) {
      const usedBytes = await runLifecycle(
        directoryApparentSizeEffect(input.directory)
      )
      if (usedBytes > diskLimitBytes) {
        throw RelayRefusalError.make({
          code: "invalid_input",
          message: `Disk quota is below this server's current ${formatAllocationBytes(usedBytes)} usage`,
        })
      }
    }
    return runLifecycle(
      this.#lanes.runNested(
        {
          label: "instance.allocations",
          locks: [exclusive(laneKeys.allocations)],
        },
        lifecycleOperation(async () => {
          await this.#assertAllocationFits(input)
          return this.#docker.allocations.reserve(
            "server",
            input.id,
            input.holds ?? input.limits
          )
        })
      )
    )
  }

  // Whether an instance's limits fit beside every other instance's now.
  async #assertAllocationFits(
    input: Pick<
      AllocationRequest,
      "currentDiskLimitBytes" | "currentMemoryLimitBytes" | "id" | "limits"
    >
  ): Promise<void> {
    const [filesystem, others] = await Promise.all([
      statfs(this.#config.rootDirectory),
      this.#docker.allocations.others("server", input.id),
    ])
    assertResourceLimitsFit({
      assignableMemoryBytes: this.#docker.allocations.assignableMemoryBytes,
      currentDiskBytes: input.currentDiskLimitBytes,
      currentMemoryBytes: input.currentMemoryLimitBytes,
      limits: input.limits,
      nodeDiskBytes: filesystem.blocks * filesystem.bsize,
      others,
    })
  }

  /**
   * Deletes a game server Hearth froze for its deletion and whose DNS
   * records Hearth already removed from every node, then takes it off its
   * tailnets. A server already gone still leaves its networks, so
   * a deletion sent again finishes.
   */
  async deleteInstance(id: string, deleteData: boolean): Promise<void> {
    const member = instanceTailscaleMemberId(id)
    const instance = await this.#docker.findInstance(id)
    if (!instance) {
      await this.removeFromTailscale((memberId) => memberId === member)
      throw new Error("Instance not found")
    }
    if (!instance.managedByRelay) {
      throw new Error("Relay can only delete containers it created")
    }
    await runLifecycle(
      this.#engine
        .stopContainer(instance.service, {
          seconds: INSTANCE_STOP_TIMEOUT_SECONDS,
          timeout: (INSTANCE_STOP_TIMEOUT_SECONDS + 15) * 1_000,
        })
        .pipe(Effect.ignore)
    )
    await runLifecycle(
      this.#engine.removeContainer(instance.service, {
        force: true,
        timeout: 90_000,
      })
    )
    await this.removeFromTailscale((memberId) => memberId === member)
    await this.#docker.forgetRecoveryState(instance.id)
    if (deleteData) {
      // Its incremental snapshots' repository stays, so they can still be
      // restored into another server until each is deleted.
      await rm(join(this.#config.rootDirectory, instance.directory), {
        recursive: true,
        force: true,
      })
    }
  }

  async deletePreparedInstance(id: string, deleteData: boolean): Promise<void> {
    await this.#docker.forgetRecoveryState(id)
    if (!deleteData) return
    await rm(join(this.#config.rootDirectory, physicalKey(id)), {
      recursive: true,
      force: true,
    })
  }

  async #ensureNetwork(): Promise<void> {
    await this.#ensureOwnedNetwork(this.#resources.gameNetwork, "game")
  }

  // What already holds a port Traefik needs, for saying so.
  async #traefikPortConflicts(
    settings: RelayProxySettings
  ): Promise<{ readonly conflicts: string | null }> {
    const diagnostics = await this.proxyDiagnostics(settings)
    const conflicts = diagnostics.ports.filter((port) => !port.available)
    return {
      conflicts:
        conflicts.length > 0
          ? conflicts
              .map(
                (port) =>
                  `Bundled Traefik cannot start because port ${port.port} is already in use by ${port.owner ?? "another process"}. Choose KILN_RELAY_PROXY=none for an existing proxy, or free ports 80 and 443.`
              )
              .join(" ")
          : null,
    }
  }

  async #ensureTraefik(
    settings: RelayProxySettings,
    routes: ReadonlyArray<RelayStoredWebRoute>,
    replace: boolean
  ): Promise<void> {
    const { conflicts } = await this.#traefikPortConflicts(settings)
    if (conflicts) throw new Error(conflicts)

    await this.#ensureNetwork()
    await this.#ensureRelayEdgeNetwork()
    if (!this.#proxyTrial) {
      await connectNetworkWithAlias(
        this.#engine,
        requiredRelayContainerReference(),
        this.#resources.relayEdgeNetwork,
        this.#resources.relayEdgeAlias
      )
    }
    const infrastructure = join(
      this.#config.dataDirectory,
      "infrastructure",
      "traefik"
    )
    const hostInfrastructure = join(
      await this.#hostDataDirectory(),
      "infrastructure",
      "traefik"
    )
    await Promise.all([
      mkdir(join(infrastructure, "dynamic"), {
        recursive: true,
        mode: 0o700,
      }),
      mkdir(join(infrastructure, "state"), {
        recursive: true,
        mode: 0o700,
      }),
    ])
    // A trial's Traefik is the one the Relay keeps, resolvers and all.
    const staticConfiguration = traefikStaticConfiguration(
      settings,
      this.#proxyTrial
        ? { ...this.#config, proxyMode: "traefik" }
        : this.#config
    )
    // Traefik reads its static configuration only when it starts.
    const staticChanged = await recoverPromise(
      async () =>
        (await readFile(join(infrastructure, "traefik.yaml"), "utf8")) !==
        staticConfiguration,
      () => true
    )
    const gate = this.certificates.gate()
    await Promise.all([
      writeFile(join(infrastructure, "traefik.yaml"), staticConfiguration, {
        mode: 0o600,
      }),
      writeFile(
        join(infrastructure, "dynamic", "kiln.yaml"),
        this.#traefikDynamicConfiguration(routes, settings, gate),
        { mode: 0o600 }
      ),
      ensureProtectedFile(join(infrastructure, "state", "acme.json")),
    ])
    this.certificates.wrote(gate)

    const traefik: InfrastructureContainer = {
      binds: [
        `${join(hostInfrastructure, "traefik.yaml")}:/etc/traefik/traefik.yaml:ro`,
        `${join(hostInfrastructure, "dynamic")}:/etc/traefik/dynamic:ro`,
        `${join(hostInfrastructure, "state")}:/var/lib/traefik`,
      ],
      image: settings.traefikImage,
      labels: { "kiln.relay.infrastructure": "traefik" },
      network: { name: this.#resources.relayEdgeNetwork },
      ports: [
        { containerPort: 80, hostPort: 80, protocol: "tcp" },
        { containerPort: 443, hostPort: 443, protocol: "tcp" },
      ],
      restart: "unless-stopped",
    }
    // A stopped Traefik, such as one whose ports were busy, or one on
    // another image than the settings name is replaced.
    const existing = await recoverPromise(
      () =>
        runLifecycle(
          this.#engine.inspectContainer(this.#resources.traefikContainer)
        ),
      () => null
    )
    const stale =
      existing !== null &&
      (!existing.State.Running ||
        existing.Config.Image !== settings.traefikImage)
    await runLifecycle(
      lifecycleOperation(async () => {
        await this.#ensureContainer(
          this.#resources.traefikContainer,
          replace || staticChanged || stale,
          traefik
        )
        await connectNetwork(
          this.#engine,
          this.#resources.traefikContainer,
          this.#resources.relayEdgeNetwork
        )
        await connectNetwork(
          this.#engine,
          this.#resources.traefikContainer,
          this.#resources.gameNetwork
        )
        if (this.#proxyTrial) {
          await connectNetwork(
            this.#engine,
            this.#resources.traefikContainer,
            this.#proxyTrial.relayNetwork
          )
        }
        // A new Traefik container joins routed apps' networks too.
        await this.#connectTraefikToApps(routes)
      }).pipe(
        Effect.mapError((cause) =>
          isPortBindingFailure(cause)
            ? new Error(
                "Bundled Traefik could not bind ports 80 and 443. A host process may already own one of them even though Docker could not identify it. Free both ports or choose KILN_RELAY_PROXY=none for an existing/manual Traefik setup.",
                { cause }
              )
            : cause
        )
      )
    )
  }

  async #reconcileExternalTraefikRoutes(
    routes: ReadonlyArray<RelayStoredWebRoute>,
    settings: RelayProxySettings
  ): Promise<void> {
    await this.#removeExternalTraefikRoutes()
    if (routes.length === 0) {
      await this.#disableExternalEdge(settings)
      return
    }
    await this.#ensureEdgeNetwork()
    if (settings.mode === "coolify") {
      const proxy = await this.#externalTraefikContainer(settings)
      if (proxy)
        await connectNetwork(this.#engine, proxy, this.#resources.edgeNetwork)
    }

    const routedInstances = new Set(routes.map((route) => route.instanceId))
    const instances = await this.#docker.inspectInstances()
    await Promise.all(
      instances
        .filter((instance) => instance.managedByRelay)
        .map((instance) =>
          routedInstances.has(instance.id)
            ? connectNetwork(
                this.#engine,
                instance.service,
                this.#resources.edgeNetwork
              )
            : disconnectNetwork(
                this.#engine,
                instance.service,
                this.#resources.edgeNetwork
              )
        )
    )
  }

  async #removeBundledTraefik(): Promise<void> {
    await this.#removeOwnedContainer(this.#resources.traefikContainer)
    const relayContainer = relayContainerId()
    if (relayContainer) {
      await disconnectNetwork(
        this.#engine,
        relayContainer,
        this.#resources.relayEdgeNetwork
      )
    }
    await this.#removeOwnedNetwork(this.#resources.relayEdgeNetwork)
  }

  async #ensureEdgeNetwork(): Promise<void> {
    await this.#ensureOwnedNetwork(this.#resources.edgeNetwork, "edge")
  }

  async #ensureRelayEdgeNetwork(): Promise<void> {
    await this.#ensureOwnedNetwork(
      this.#resources.relayEdgeNetwork,
      "relay-edge"
    )
  }

  async #externalTraefikContainer(
    settings: RelayProxySettings
  ): Promise<string | null> {
    return discoverExternalTraefikContainer({
      docker: this.#engine,
      edgeNetwork: this.#resources.edgeNetwork,
      resourceNamespace: this.#config.resourceNamespace,
      settings,
    })
  }

  #externalTraefikProfile(settings: RelayProxySettings): TraefikLabelProfile {
    return settings.mode === "coolify"
      ? {
          certificateResolver: "letsencrypt",
          httpEntryPoint: "http",
          httpsEntryPoint: "https",
        }
      : {
          certificateResolver: "kiln",
          httpEntryPoint: "web",
          httpsEntryPoint: "websecure",
        }
  }

  #containerWebRouteLabels(
    routes: ReadonlyArray<RelayInstanceWebRoute>,
    settings: RelayProxySettings
  ): Record<string, string> {
    if (settings.mode === "none" || settings.mode === "coolify") {
      return traefikRouteLabels(
        routes,
        this.#externalTraefikProfile(settings),
        this.#resources.edgeNetwork
      )
    }
    return recoveryRouteLabels(routes)
  }

  #scheduleEdgeReconciliation(settings: RelayProxySettings): void {
    this.#edgeReconciliationFiber?.interruptUnsafe()
    this.#edgeReconciliationFiber = null
    if (settings.mode !== "coolify") return
    const reconcile = runOperation(
      this.#lanes,
      this.#reconcileCoolifyEdge,
      undefined,
      { kind: "timer" }
    ).pipe(
      Effect.catch((cause) =>
        cause instanceof LaneRejectedError
          ? Effect.void
          : Effect.sync(() =>
              reportRelayError(cause, { operation: "relay.edge.reconcile" })
            )
      )
    )
    this.#edgeReconciliationFiber = Effect.runFork(
      Effect.sleep("30 seconds").pipe(Effect.andThen(reconcile), Effect.forever)
    )
  }

  // Keeps routed game servers on the edge Coolify's Traefik reaches. Each
  // pass takes its turn with route and proxy changes and reads them once it
  // has it; one that would wait, or a paused Relay's, is skipped.
  readonly #reconcileCoolifyEdge = operation<void>()({
    name: "relay.edge.reconcile",
    locks: () => [exclusive(laneKeys.routes)],
    onlyIfFree: true,
    run: () =>
      Effect.tryPromise({
        try: async () => {
          const settings = await this.proxySettings()
          if (settings.mode !== "coolify") return
          await this.#serializeEdgeMutation(() =>
            this.#reconcileExternalTraefikRoutes(this.#webRoutes, settings)
          )
        },
        catch: (cause) => cause,
      }),
  })

  #serializeEdgeMutation(operation: () => Promise<void>): Promise<void> {
    const result = recoverPromise(
      () => this.#edgeMutation,
      () => undefined
    ).then(operation)
    this.#edgeMutation = recoverPromise(
      () => result,
      () => undefined
    )
    return result
  }

  async #disableExternalEdge(settings: RelayProxySettings): Promise<void> {
    const instances = await this.#docker.inspectInstances()
    const proxy = await this.#externalTraefikContainer(settings)
    // Apps join the edge network for their routes too.
    const apps = await recoverPromise(
      async () =>
        (
          await runLifecycle(
            this.#engine.listContainers({
              all: true,
              filters: {
                label: ["kiln.resource.kind=app"],
                network: [this.#resources.edgeNetwork],
              },
            })
          )
        ).map(containerName),
      () => []
    )
    await Promise.all([
      ...apps.map((app) =>
        disconnectNetwork(this.#engine, app, this.#resources.edgeNetwork)
      ),
      ...instances
        .filter((instance) => instance.managedByRelay)
        .map((instance) =>
          disconnectNetwork(
            this.#engine,
            instance.service,
            this.#resources.edgeNetwork
          )
        ),
      ...(proxy
        ? [disconnectNetwork(this.#engine, proxy, this.#resources.edgeNetwork)]
        : []),
    ])
    await this.#removeOwnedNetwork(this.#resources.edgeNetwork)
  }

  async #removeExternalTraefikRoutes(): Promise<void> {
    const listed = await runLifecycle(
      this.#engine.listContainers({
        all: true,
        filters: { label: ["kiln.relay.web-route=true"] },
      })
    )
    const names = listed
      .map(containerName)
      .filter((name) =>
        name.startsWith(
          this.#config.resourceNamespace
            ? `${this.#config.resourceNamespace}-kiln-route-`
            : "kiln-route-"
        )
      )
    await Promise.all(names.map((name) => this.#removeOwnedContainer(name)))
  }

  /**
   * Removes what the Relay ran before tailnets, and its private
   * networking: Tailscale on the host's network, its CoreDNS, and Limbo,
   * with their settings and files. Nothing makes them any more. Runs at
   * startup; safe to repeat.
   */
  async removeRetiredInfrastructure(): Promise<void> {
    await Promise.all(
      [
        this.#resources.tailscaleContainer,
        this.#resources.coreDnsContainer,
        this.#resources.limboContainer,
      ].map((name) =>
        // Another Relay's, or one it can't remove now, is left alone.
        recoverPromise(
          () => this.#removeOwnedContainer(name),
          (cause) => {
            console.warn(`Could not remove ${name}:`, cause)
          }
        )
      )
    )
    const data = this.#config.dataDirectory
    await Promise.all(
      [
        join(data, "tailscale.json"),
        join(data, "networking.json"),
        join(data, "infrastructure", "tailscale"),
        join(data, "infrastructure", "coredns"),
        join(data, "infrastructure", "limbo"),
      ].map((path) => rm(path, { force: true, recursive: true }))
    )
  }

  /**
   * Rewrites the stacks saved before Tailscale members were typed, each
   * stack's `stack.json` and a pending removal's snapshot, so everything
   * after reads typed member IDs. Runs at startup before anything reads a
   * stack. Safe to repeat: a file already rewritten is left alone, and each
   * is replaced whole, so a restart midway leaves it old or new.
   */
  async migrateTunnelMembers(): Promise<number> {
    const entries = await recoverPromise(
      () =>
        readdir(this.#config.rootDirectory, {
          encoding: "utf8",
          withFileTypes: true,
        }),
      (cause) => {
        if (hasErrorCode(cause, "ENOENT")) return []
        throw cause
      }
    )
    let migrated = 0
    for (const entry of entries) {
      if (!entry.isDirectory() || !tunnelDirectoryId(entry.name)) continue
      for (const [path, schema] of [
        [
          join(this.#config.rootDirectory, entry.name, "stack.json"),
          tunnelConfigSchema,
        ],
        [this.#tunnelRemovalSnapshot(entry.name), tunnelSchema],
      ] as const) {
        const saved = await recoverPromise(
          () => readFile(path, "utf8"),
          (cause) => {
            if (hasErrorCode(cause, "ENOENT")) return null
            throw cause
          }
        )
        if (saved === null) continue
        const rewritten = await recoverPromise(
          async () => {
            const legacy = migrateLegacyTailscaleBindings(JSON.parse(saved))
            return legacy ? schema.parse(legacy) : null
          },
          (cause) => {
            // Read as it is, it fails as any unreadable stack does.
            console.warn(
              `Could not migrate Tailscale members in ${path}:`,
              cause
            )
            return null
          }
        )
        if (!rewritten) continue
        await runLifecycle(
          writeFileAtomic(
            path,
            `${JSON.stringify(rewritten, null, 2)}\n`,
            0o600
          )
        )
        migrated += 1
      }
    }
    this.#tailscaleConfigs.clear()
    this.#tailscaleConfigsDiscovered = false
    return migrated
  }

  async #readTunnelConfig(id: string): Promise<TunnelConfig | null> {
    return runLifecycle(
      lifecycleOperation(async () =>
        tunnelConfigSchema.parse(
          JSON.parse(
            await readFile(
              join(this.#config.rootDirectory, physicalKey(id), "stack.json"),
              "utf8"
            )
          )
        )
      ).pipe(optionalWhenMissing())
    )
  }

  async #tunnelConfigs(): Promise<Array<TunnelConfig>> {
    const entries = await recoverPromise(
      () =>
        readdir(this.#config.rootDirectory, {
          encoding: "utf8",
          withFileTypes: true,
        }),
      (cause) => {
        if (hasErrorCode(cause, "ENOENT")) return []
        throw cause
      }
    )
    const configs = await Promise.all(
      entries.map((entry) => {
        const id = entry.isDirectory() ? tunnelDirectoryId(entry.name) : null
        return id ? this.#readTunnelConfig(id) : Promise.resolve(null)
      })
    )
    const found = configs.filter(
      (config): config is TunnelConfig => config !== null
    )
    for (const config of found) this.#tailscaleConfigs.set(config.id, config)
    this.#tailscaleConfigsDiscovered = true
    return found
  }

  async #knownTunnelConfigs(): Promise<Array<TunnelConfig>> {
    if (!this.#tailscaleConfigsDiscovered) {
      await this.#tunnelConfigs()
    }
    return [...this.#tailscaleConfigs.values()]
  }

  async #writeTunnelConfig(config: TunnelConfig): Promise<void> {
    const directory = join(this.#config.rootDirectory, physicalKey(config.id))
    await mkdir(directory, { recursive: true, mode: 0o700 })
    await writeFile(
      join(directory, "stack.json"),
      `${JSON.stringify(config, null, 2)}\n`,
      { mode: 0o600 }
    )
    this.#tailscaleConfigs.set(config.id, config)
    this.#tailscaleConfigsDiscovered = true
  }

  async #ensureTunnelNetwork(config: TunnelConfig): Promise<void> {
    const name = this.#resources.tunnelNetwork(config.id)
    const labels = await this.#networkLabels(name)
    if (labels) {
      if (
        labels["kiln.relay.network"] !==
          `tailscale:${physicalKey(config.id)}` ||
        !relayOwnsLabels(this.#config, labels)
      ) {
        throw new Error(
          `Docker network ${name} exists but is not owned by this Tailscale stack`
        )
      }
      return
    }
    await runLifecycle(
      this.#engine.createNetwork({
        labels: {
          "kiln.relay.network": `tailscale:${physicalKey(config.id)}`,
          ...relayOwnerLabels(this.#config),
        },
        name,
        subnet: config.subnet,
      })
    )
  }

  #frozenMember(memberId: string): boolean {
    const app = appTailscaleMember(memberId)
    if (app) return this.#lanes.isFrozen("app", app.appId)
    const databaseId = databaseTailscaleMember(memberId)
    if (databaseId) return this.#lanes.isFrozen("database", databaseId)
    const instanceId = instanceTailscaleMember(memberId)
    return instanceId !== null && this.#lanes.isFrozen("instance", instanceId)
  }

  #privateProxy(id: string, memberId: string) {
    const key = createHash("sha256").update(memberId).digest("hex").slice(0, 24)
    const relative = join(
      "infrastructure",
      "tailscale-stacks",
      physicalKey(id),
      "https",
      key
    )
    return {
      name: this.#resources.tunnelContainer(id) + "-web-" + key,
      relative,
      directory: join(this.#config.dataDirectory, relative),
    }
  }

  async #removePrivateProxy(id: string, memberId: string) {
    const proxy = this.#privateProxy(id, memberId)
    await this.#removeOwnedContainer(proxy.name)
    await rm(proxy.directory, { force: true, recursive: true })
  }

  async #syncPrivateProxy(
    id: string,
    binding: TunnelConfig["bindings"][number],
    input: TunnelDns
  ) {
    const { memberId, address } = binding
    const app = appTailscaleMember(memberId)
    if (!app) throw new Error("Private HTTPS needs an App service")
    const names = input.records
      .filter((r) => r.address === address)
      .map((r) => r.name)
      .sort()
    const certificates = input.certificates.filter(
      (c) => c.memberId === memberId
    )
    if (!binding.enabled || this.#frozenMember(memberId) || !names.length) {
      await this.#removePrivateProxy(id, memberId)
      return
    }
    if (!certificates.length)
      throw new Error("Missing private HTTPS certificate")
    const { name, directory, relative } = this.#privateProxy(id, memberId)
    const appNetwork = this.#resources.appNetwork(app.appId)
    const tunnelNetwork = this.#resources.tunnelNetwork(id)
    const { configuration, fingerprint, expiresAt } = tunnelProxyConfig(
      binding,
      this.#resources.appAlias(app.appId, app.service),
      names,
      certificates.map((c) => c.chain)
    )
    const labels = await containerLabels(this.#engine, name)
    if (
      labels["kiln.https.config"] === fingerprint &&
      Number(labels["kiln.https.expiry"]) > Date.now() + 31 * 86400000 &&
      (await this.#containerRunning(name)) &&
      (await containerUsesNetwork(this.#engine, name, appNetwork)) &&
      (await containerUsesNetwork(this.#engine, name, tunnelNetwork))
    )
      return
    await mkdir(directory, { recursive: true, mode: 0o700 })
    await runLifecycle(
      writeFileAtomic(join(directory, "nginx.conf"), configuration, 0o600)
    )
    for (const [index, certificate] of certificates.entries()) {
      await runLifecycle(
        writeFileAtomic(
          join(directory, `chain-${index}.pem`),
          certificate.chain,
          0o600
        )
      )
      await runLifecycle(
        writeFileAtomic(
          join(directory, `key-${index}.pem`),
          certificate.key,
          0o600
        )
      )
    }
    await this.#replaceContainer(name, {
      image:
        "nginx:1.31.9-alpine@sha256:fb4658584bd9a916ffb6f6e365f97c25cfdb2923801f551ea08356e695f14ff7",
      entrypoint: "nginx",
      command: ["-c", "/private/nginx.conf", "-g", "daemon off;"],
      binds: [join(await this.#hostDataDirectory(), relative) + ":/private:ro"],
      network: { name: appNetwork },
      labels: {
        ...tunnelLabels(id, "https"),
        "kiln.https.config": fingerprint,
        "kiln.https.expiry": String(expiresAt),
      },
      restart: "unless-stopped",
      securityOpt: ["no-new-privileges"],
    })
    await attachTailscaleMember(this.#engine, name, tunnelNetwork, address)
    // Remove withdrawn keys and the single-chain files from older installs.
    for (const file of await readdir(directory)) {
      const match = /^(?:chain|key)(?:-(\d+))?\.pem$/u.exec(file)
      if (match && (!match[1] || Number(match[1]) >= certificates.length))
        await rm(join(directory, file), { force: true })
    }
  }

  async #reconcileTunnelBindings(
    stackId: string,
    previous: ReadonlyArray<TunnelConfig["bindings"][number]>,
    desired: ReadonlyArray<TunnelConfig["bindings"][number]>
  ): Promise<void> {
    const network = this.#resources.tunnelNetwork(stackId)
    const previousById = new Map(
      activeTunnelBindings(previous).map((binding) => [
        binding.memberId,
        binding,
      ])
    )
    const desiredById = new Map(
      activeTunnelBindings(desired).map((binding) => [
        binding.memberId,
        binding,
      ])
    )
    for (const binding of previousById.values()) {
      const replacement = desiredById.get(binding.memberId)
      if (
        replacement?.address === binding.address &&
        replacement.httpsPort === binding.httpsPort
      )
        continue
      if (binding.httpsPort) {
        await this.#removePrivateProxy(stackId, binding.memberId)
        continue
      }
      if (this.#frozenMember(binding.memberId)) continue
      const container = await this.#tailscaleMemberContainer(binding.memberId)
      if (!container) continue
      await runLifecycle(
        this.#engine
          .disconnectNetwork(network, container, { force: true })
          .pipe(Effect.ignore)
      )
    }
    for (const binding of desiredById.values()) {
      if (binding.httpsPort) continue
      // A member being deleted keeps its network as it was until it's gone.
      if (this.#frozenMember(binding.memberId)) continue
      const container = await this.#tailscaleMemberContainer(binding.memberId)
      if (!container) continue
      await attachTailscaleMember(
        this.#engine,
        container,
        network,
        binding.address
      )
    }
  }

  async #installTunnel(config: TunnelConfig, authKey: string): Promise<void> {
    const stateDirectory = join(
      this.#config.dataDirectory,
      "infrastructure",
      "tailscale-stacks",
      physicalKey(config.id),
      "state"
    )
    await mkdir(stateDirectory, { recursive: true, mode: 0o700 })
    for (const image of tunnelImages(config)) {
      await runLifecycle(
        this.#engine.inspectImage(image).pipe(
          Effect.catch(() =>
            this.#engine.pullImage(image, { timeout: 300_000 })
          ),
          Effect.asVoid
        )
      )
    }
    const name = this.#resources.tunnelContainer(config.id)
    await runLifecycle(
      lifecycleOperation(async () => {
        await this.#replaceContainer(
          name,
          await this.#tunnelContainer(config, authKey)
        )
        if (!(await this.#waitForTunnelConnection(config.id, 90_000))) {
          throw new Error("Tailscale did not connect in time")
        }
        // Remove the one-time key from Docker metadata after the persisted
        // machine identity has authenticated.
        await this.#replaceContainer(name, await this.#tunnelContainer(config))
        if (!(await this.#waitForTunnelConnection(config.id, 45_000))) {
          throw new Error(
            "Tailscale did not reconnect with its persisted identity"
          )
        }
      }).pipe(
        Effect.mapError((cause) => {
          const message =
            cause instanceof Error
              ? cause.message.replaceAll(authKey, "[REDACTED]")
              : "unknown error"
          return new Error(message)
        })
      )
    )
  }

  async #tunnelContainer(
    config: TunnelConfig,
    authKey?: string
  ): Promise<InfrastructureContainer> {
    const hostRoot = await this.#hostDataDirectory()
    return {
      binds: [
        `${join(hostRoot, "instances", physicalKey(config.id))}:/config`,
        `${join(hostRoot, "infrastructure", "tailscale-stacks", physicalKey(config.id), "state")}:/var/lib/tailscale`,
      ],
      capAdd: ["CAP_NET_ADMIN", "CAP_NET_RAW"],
      devices: ["/dev/net/tun"],
      env: {
        TS_STATE_DIR: "/var/lib/tailscale",
        TS_USERSPACE: "false",
        TS_ACCEPT_DNS: "false",
        TS_AUTH_ONCE: "true",
        TS_HOSTNAME: config.hostname,
        TS_EXTRA_ARGS: "--accept-dns=false",
        // Its own forwarding and masquerading rules go through the backend
        // its network namespace already uses: left to default, it takes
        // legacy iptables, which a kernel with only nftables refuses.
        TS_DEBUG_FIREWALL_MODE: "auto",
        ...(authKey !== undefined && { TS_AUTHKEY: authKey }),
      },
      hostname: config.hostname,
      image: config.brick.images.tailscale,
      labels: tunnelLabels(config.id, "tailscale"),
      memory: "64m",
      memoryReservation: "16m",
      memorySwap: "64m",
      network: {
        ipv4Address: tunnelServiceAddress(config.subnet),
        name: this.#resources.tunnelNetwork(config.id),
      },
      pidsLimit: 128,
      restart: "unless-stopped",
      sysctls: {
        "net.ipv4.ip_forward": "1",
        "net.ipv6.conf.all.forwarding": "1",
      },
    }
  }

  async #restartTunnel(config: TunnelConfig): Promise<void> {
    await this.#removeOwnedContainer(
      this.#resources.tunnelDnsContainer(config.id)
    )
    await this.#replaceContainer(
      this.#resources.tunnelContainer(config.id),
      await this.#tunnelContainer(config)
    )
    if (!(await this.#waitForTunnelConnection(config.id, 45_000))) {
      throw new Error("Tailscale did not reconnect with its persisted identity")
    }
  }

  async #configureTunnelRouting(config: TunnelConfig): Promise<void> {
    await this.#ensureTunnelFirewall(config)
    const container = this.#resources.tunnelContainer(config.id)
    await runLifecycle(
      this.#engine.exec(
        container,
        [
          "tailscale",
          "set",
          `--hostname=${config.hostname}`,
          `--advertise-routes=${config.subnet}`,
        ],
        { timeout: 30_000 }
      )
    )
  }

  readonly #repairStackFirewall = operation<string>()({
    name: "tunnel.firewall",
    locks: ({ input: stackId }) => [exclusive(laneKeys.instance(stackId))],
    onlyIfFree: true,
    carriesOnWhilePaused: true,
    run: ({ input: stackId }) =>
      Effect.annotateCurrentSpan("kiln.instance_id", stackId).pipe(
        Effect.andThen(
          lifecycleOperation(() => this.#repairTunnelFirewall(stackId))
        )
      ),
  })

  // Reads the stack again holding it, so the rules match what an apply or
  // removal that ran before left.
  async #repairTunnelFirewall(id: string): Promise<void> {
    const config = await this.#readTunnelConfig(id)
    const generation =
      config && !(await this.#tunnelRemovalPending(id))
        ? await this.#tunnelContainerGeneration(id)
        : null
    if (!config || !generation) {
      this.#tailscaleFirewallGenerations.delete(id)
      return
    }
    if (this.#tailscaleFirewallGenerations.get(id) === generation) return
    await this.#ensureTunnelFirewall(config)
    this.#tailscaleFirewallGenerations.set(id, generation)
  }

  async #ensureTunnelFirewall(config: TunnelConfig): Promise<void> {
    const container = this.#resources.tunnelContainer(config.id)
    const chain = TUNNEL_FORWARD_CHAIN
    const program = await this.#tunnelIptables(container)
    const iptables = (...arguments_: Array<string>) =>
      runLifecycle(this.#engine.exec(container, [program, ...arguments_]))
    const [hook, specification] = await Promise.all([
      recoverPromise(
        () => iptables("-C", "FORWARD", "-i", "tailscale0", "-j", chain),
        () => null
      ),
      recoverPromise(
        () => iptables("-S", chain),
        () => null
      ),
    ])
    if (
      specification &&
      tunnelFirewallIsCurrent(
        Boolean(hook),
        specification.stdout,
        activeTunnelBindings(config.bindings)
      )
    ) {
      return
    }
    await recoverPromise(
      () => iptables("-N", chain),
      () => undefined
    )
    if (!hook) {
      await iptables("-I", "FORWARD", "1", "-i", "tailscale0", "-j", chain)
    }
    await iptables("-F", chain)
    for (const rule of tunnelFirewallRules(
      activeTunnelBindings(config.bindings)
    )) {
      await iptables(...rule)
    }
  }

  // The Tailscale image's `iptables` is the legacy one, which a kernel with
  // only nftables, as recent distributions ship, refuses; `iptables-nft`
  // takes the same rules there.
  async #tunnelIptables(container: string): Promise<string> {
    const legacy = await recoverPromise(
      async () => {
        await runLifecycle(
          this.#engine.exec(container, ["iptables", "-S", "FORWARD"])
        )
        return true
      },
      () => false
    )
    return legacy ? "iptables" : "iptables-nft"
  }

  async #rollbackTunnelApply(
    attempted: TunnelConfig,
    existing: TunnelConfig | null
  ): Promise<void> {
    if (existing) {
      await this.#writeTunnelConfig(existing)
      await this.#restartTunnel(existing)
      await this.#reconcileTunnelBindings(
        existing.id,
        attempted.bindings,
        existing.bindings
      )
      await this.#configureTunnelRouting(existing)
      await this.#renderTunnelDns(existing)
      return
    }

    if (
      await this.#containerExists(this.#resources.tunnelContainer(attempted.id))
    ) {
      await this.#prepareTunnelRemoval(attempted.id)
      await this.#commitTunnelRemoval(attempted.id)
      return
    }
    if (await this.#tunnelIdentityExists(attempted.id)) {
      await this.#ensureTunnelNetwork(attempted)
      await this.#replaceContainer(
        this.#resources.tunnelContainer(attempted.id),
        await this.#tunnelContainer(attempted)
      )
      await this.#prepareTunnelRemoval(attempted.id)
      await this.#commitTunnelRemoval(attempted.id)
      return
    }

    await this.#reconcileTunnelBindings(attempted.id, attempted.bindings, [])
    await this.#removeOwnedContainer(
      this.#resources.tunnelDnsContainer(attempted.id)
    )
    await this.#removeOwnedNetwork(this.#resources.tunnelNetwork(attempted.id))
    await rm(join(this.#config.rootDirectory, physicalKey(attempted.id)), {
      force: true,
      recursive: true,
    })
    this.#tailscaleConfigs.delete(attempted.id)
    await rm(
      join(
        this.#config.dataDirectory,
        "infrastructure",
        "tailscale-stacks",
        physicalKey(attempted.id)
      ),
      { force: true, recursive: true }
    )
  }

  // Saves the records Hearth sent and serves them. Hearth is their only
  // writer: it builds every node's records from what each node reports
  // (`tunnelStates`), in the network's lane.
  /**
   * Saves the records Hearth sent and serves them. CoreDNS reads its folder,
   * mounted whole: the records as a hosts file it reads again by itself, and
   * a Corefile it reloads as it changes, so new records or a new domain
   * never restart it. Each file is replaced whole, by a rename the mount
   * sees. The container is made only when it's missing, predates the folder,
   * or `recreate` asks, as when its Tailscale container, whose network it
   * lives in, was made again.
   */
  async #ensureTunnelDns(
    config: TunnelConfig,
    records: ReadonlyArray<{ address: string; name: string }>,
    recreate = false
  ): Promise<void> {
    await runLifecycle(
      writeFileAtomic(
        this.#tunnelDnsRecordsPath(config.id),
        `${JSON.stringify({ id: config.id, records }, null, 2)}\n`,
        0o600
      )
    )
    const directory = join(
      this.#config.rootDirectory,
      physicalKey(config.id),
      "dns"
    )
    await mkdir(directory, { mode: 0o755, recursive: true })
    await chmod(directory, 0o755)
    await writeIfChanged(join(directory, "hosts"), tunnelHostsFile(records))
    await writeIfChanged(
      join(directory, "Corefile"),
      tunnelCorefile(config.domains)
    )
    const name = this.#resources.tunnelDnsContainer(config.id)
    const labels = await this.#containerLabels(name)
    if (!recreate && labels?.[TUNNEL_DNS_LAYOUT_LABEL] === "folder") return
    const hostDirectory = join(
      await this.#hostDataDirectory(),
      "instances",
      physicalKey(config.id),
      "dns"
    )
    await this.#replaceContainer(name, {
      binds: [`${hostDirectory}:${TUNNEL_DNS_MOUNT}:ro`],
      capAdd: ["CAP_NET_BIND_SERVICE"],
      capDrop: ["ALL"],
      command: ["-conf", `${TUNNEL_DNS_MOUNT}/Corefile`],
      image: config.brick.images.dns,
      labels: {
        ...tunnelLabels(config.id, "dns"),
        [TUNNEL_DNS_LAYOUT_LABEL]: "folder",
      },
      memory: "32m",
      network: `container:${this.#resources.tunnelContainer(config.id)}`,
      pidsLimit: 64,
      readOnly: true,
      restart: "unless-stopped",
      securityOpt: ["no-new-privileges:true"],
    })
    // Its Corefile from before it read a folder.
    await rm(
      join(this.#config.rootDirectory, physicalKey(config.id), "Corefile"),
      {
        force: true,
      }
    )
  }

  // Serves the records Hearth last sent again, making CoreDNS again unless
  // told it still has the Tailscale container it lives in.
  async #renderTunnelDns(
    config: TunnelConfig,
    { recreate = true }: { recreate?: boolean } = {}
  ): Promise<void> {
    await this.#ensureTunnelDns(
      config,
      await this.#readTunnelDnsRecords(config),
      recreate
    )
  }

  #tunnelDnsRecordsPath(id: string): string {
    return join(this.#config.rootDirectory, physicalKey(id), "dns-records.json")
  }

  async #tunnelIdentityExists(id: string): Promise<boolean> {
    return runLifecycle(
      lifecycleOperation(() =>
        access(
          join(
            this.#config.dataDirectory,
            "infrastructure",
            "tailscale-stacks",
            physicalKey(id),
            "state",
            "tailscaled.state"
          )
        )
      ).pipe(
        Effect.as(true),
        Effect.catch((cause) =>
          hasErrorCode(cause, "ENOENT")
            ? Effect.succeed(false)
            : Effect.fail(cause)
        )
      )
    )
  }

  async #tunnelContainerGeneration(id: string): Promise<string | null> {
    const inspected = await recoverPromise(
      () =>
        runLifecycle(
          this.#engine.inspectContainer(this.#resources.tunnelContainer(id))
        ),
      () => null
    )
    return inspected?.State.Running
      ? `${inspected.Id}|${inspected.State.StartedAt}`
      : null
  }

  // The records Hearth last sent; none before it sent any.
  async #readTunnelDnsRecords(
    config: TunnelConfig
  ): Promise<Array<{ address: string; name: string }>> {
    return runLifecycle(
      lifecycleOperation(
        async () =>
          tunnelDnsSchema
            .omit({ certificates: true })
            .parse(
              JSON.parse(
                await readFile(this.#tunnelDnsRecordsPath(config.id), "utf8")
              )
            ).records
      ).pipe(
        Effect.catch((cause) =>
          hasErrorCode(cause, "ENOENT")
            ? Effect.succeed([])
            : Effect.fail(cause)
        )
      )
    )
  }

  async #waitForTunnelConnection(
    id: string,
    timeoutMs: number
  ): Promise<boolean> {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      const status = await this.#tunnelAddresses(id)
      if (status.ipv4Address || status.ipv6Address) return true
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 1_000))
    }
    return false
  }

  async #tunnelAddresses(id: string): Promise<{
    ipv4Address: string | null
    ipv6Address: string | null
  }> {
    const name = this.#resources.tunnelContainer(id)
    const [ipv4, ipv6] = await Promise.all(
      (["-4", "-6"] as const).map((family) =>
        recoverPromise(
          () =>
            runLifecycle(
              this.#engine.exec(name, ["tailscale", "ip", family], {
                timeout: 10_000,
              })
            ),
          () => null
        )
      )
    )
    return {
      ipv4Address: ipv4?.stdout.trim().split("\n")[0] || null,
      ipv6Address: ipv6?.stdout.trim().split("\n")[0] || null,
    }
  }

  async #tunnel(config: TunnelConfig): Promise<Tunnel> {
    if (await this.#tunnelRemovalPending(config.id)) {
      const snapshot = await this.#readTunnelRemovalSnapshot(config.id)
      if (!snapshot) {
        throw new Error(
          `Tailscale stack ${config.name} is pending removal but its recovery snapshot is missing`
        )
      }
      return tunnelPendingRemoval(config, snapshot)
    }
    const container = await recoverPromise(
      () =>
        runLifecycle(
          this.#engine.inspectContainer(
            this.#resources.tunnelContainer(config.id)
          )
        ),
      () => null
    )
    if (!container) {
      throw new Error(
        `Tunnel ${config.name} is configured but its container is missing`
      )
    }
    const tailscaleRunning = container.State.Running
    const [addresses, coreDnsRunning] = await Promise.all([
      this.#tunnelAddresses(config.id),
      this.#containerRunning(this.#resources.tunnelDnsContainer(config.id)),
    ])
    const connected = Boolean(addresses.ipv4Address || addresses.ipv6Address)
    return tunnelSchema.parse({
      ...config,
      components: { coreDnsRunning, tailscaleRunning },
      observedState: container.State.Restarting
        ? "starting"
        : tailscaleRunning
          ? "running"
          : container.State.Status === "dead"
            ? "failed"
            : "stopped",
      status: {
        connected,
        ipv4Address: addresses.ipv4Address,
        ipv6Address: addresses.ipv6Address,
        message: connected
          ? null
          : tailscaleRunning
            ? "Waiting for Tailscale"
            : "Tailscale is stopped",
      },
    })
  }

  async #containerExists(name: string): Promise<boolean> {
    return (await this.#containerLabels(name)) !== null
  }

  async #containerRunning(name: string): Promise<boolean> {
    return recoverPromise(
      async () =>
        (await runLifecycle(this.#engine.inspectContainer(name))).State.Running,
      () => false
    )
  }

  // A container's labels, or null when Docker cannot inspect it.
  async #containerLabels(name: string): Promise<Record<string, string> | null> {
    return recoverPromise(
      async () =>
        stringLabels(
          (await runLifecycle(this.#engine.inspectContainer(name))).Config
            .Labels
        ),
      () => null
    )
  }

  // A network's labels, or null when Docker cannot inspect it.
  async #networkLabels(name: string): Promise<Record<string, string> | null> {
    return recoverPromise(
      async () =>
        stringLabels(
          (await runLifecycle(this.#engine.inspectNetwork(name))).Labels
        ),
      () => null
    )
  }

  // Creates and starts the container, after removing the one of that name.
  async #replaceContainer(
    name: string,
    container: InfrastructureContainer
  ): Promise<void> {
    await this.#removeOwnedContainer(name)
    await runLifecycle(
      runContainer(
        this.#engine,
        {
          ...container,
          labels: { ...relayOwnerLabels(this.#config), ...container.labels },
          name,
        },
        { timeout: 180_000 }
      )
    )
  }

  // The running container, other than `except`, whose data directory the
  // files at `sources` are in: its infrastructure or instances.
  async #runningRelayHolding(
    sources: ReadonlyArray<string>,
    except: string
  ): Promise<string | null> {
    // Not knowing who runs on this host is no reason to remove anything,
    // so a failed listing fails the removal.
    const running = await runLifecycle(
      this.#engine.listContainers({ filters: { status: ["running"] } })
    )
    for (const container of running) {
      if (container.Id === except || container.State !== "running") continue
      for (const mount of container.Mounts ?? []) {
        const root = resolvePath(mount.Source)
        if (
          sources.some(
            (source) =>
              isWithin(join(root, "infrastructure"), source) ||
              isWithin(join(root, "instances"), source)
          )
        ) {
          return (container.Names[0] ?? container.Id).replace(/^\//u, "")
        }
      }
    }
    return null
  }

  async #ensureContainer(
    name: string,
    replace: boolean,
    container: InfrastructureContainer
  ): Promise<void> {
    if (!replace) {
      const labels = await this.#containerLabels(name)
      if (labels) {
        if (!relayOwnsLabels(this.#config, labels)) {
          throw new Error(
            `Docker container ${name} exists but is not owned by this Relay`
          )
        }
        return
      }
    }
    await this.#replaceContainer(name, container)
  }

  async #removeOwnedContainer(name: string): Promise<void> {
    const existing = await recoverPromise(
      () => runLifecycle(this.#engine.inspectContainer(name)),
      () => null
    )
    if (!existing) return
    if (!relayOwnsLabels(this.#config, stringLabels(existing.Config.Labels))) {
      throw new Error(
        `Docker container ${name} is not owned by this Relay and will not be removed`
      )
    }
    // Two Relays in one resource namespace, such as a stack from Kiln's old
    // compose.yaml beside a platform Relay, both own these names. What a
    // Relay runs reads its files from that Relay's data directory, so a
    // running one reading another directory, while the Relay holding that
    // directory runs, is that Relay's and stays. Once that Relay stopped,
    // as when moving an install or restoring one onto a new volume, it's
    // this one's to replace.
    const ours = resolvePath(await this.#hostDataDirectory())
    const sources = (existing.Mounts ?? [])
      .filter((mount) => mount.Type === "bind")
      .map((mount) => resolvePath(mount.Source))
    if (
      existing.State.Running &&
      sources.length > 0 &&
      !sources.some((source) => isWithin(ours, source))
    ) {
      const owner = await this.#runningRelayHolding(sources, existing.Id)
      if (owner) {
        throw new Error(
          `Docker container ${name} is running for another Relay on this host, ${owner}. Stop that Relay first, or run this one with another KILN_RELAY_RESOURCE_NAMESPACE.`
        )
      }
    }
    await runLifecycle(this.#engine.removeContainer(name, { force: true }))
  }

  async #ensureOwnedNetwork(name: string, kind: string): Promise<void> {
    const labels = await this.#networkLabels(name)
    if (labels) {
      const legacyGameNetwork =
        !this.#config.resourceNamespace &&
        kind === "game" &&
        labels["kiln.relay.network"] === undefined
      if (
        (!legacyGameNetwork && labels["kiln.relay.network"] !== kind) ||
        !relayOwnsLabels(this.#config, labels)
      ) {
        throw new Error(
          `Docker network ${name} already exists but is not owned by this Relay`
        )
      }
      return
    }
    await runLifecycle(
      this.#engine.createNetwork({
        labels: {
          "kiln.relay.network": kind,
          ...relayOwnerLabels(this.#config),
        },
        name,
      })
    )
  }

  async #removeOwnedNetwork(name: string): Promise<void> {
    const labels = await this.#networkLabels(name)
    if (!labels) return
    if (!relayOwnsLabels(this.#config, labels)) {
      throw new Error(
        `Docker network ${name} is not owned by this Relay and will not be removed`
      )
    }
    await runLifecycle(this.#engine.removeNetwork(name))
  }

  // An app service's current container, for its Tailscale memberships. Set
  // once the app driver exists, since that driver needs this one.
  #appServiceContainer:
    | ((appId: string, service: string) => Promise<string | null>)
    | null = null

  useAppServiceContainers(
    resolve: (appId: string, service: string) => Promise<string | null>
  ) {
    this.#appServiceContainer = resolve
  }

  // A database's container, or null when there's no such database. Set
  // once the database driver exists.
  #databaseContainer: ((databaseId: string) => Promise<string | null>) | null =
    null

  useDatabaseContainers(
    resolve: (databaseId: string) => Promise<string | null>
  ) {
    this.#databaseContainer = resolve
  }

  // The container a Tailscale member runs in: a game server's, an App
  // service's newest, or a database's. Null when it has none yet.
  async #tailscaleMemberContainer(memberId: string): Promise<string | null> {
    const app = appTailscaleMember(memberId)
    if (app) {
      return this.#appServiceContainer
        ? this.#appServiceContainer(app.appId, app.service)
        : null
    }
    const databaseId = databaseTailscaleMember(memberId)
    if (databaseId) {
      return this.#databaseContainer
        ? this.#databaseContainer(databaseId)
        : null
    }
    const instanceId = instanceTailscaleMember(memberId)
    if (!instanceId) return null
    return (await this.#docker.findInstance(instanceId))?.service ?? null
  }

  // Every enabled membership whose member matches, with the network and the
  // address it holds there.
  async tailscaleMemberships(
    matches: (memberId: string) => boolean
  ): Promise<Array<{ address: string; memberId: string; network: string }>> {
    return (await this.#tunnelConfigs()).flatMap((config) =>
      activeTunnelBindings(config.bindings)
        .filter((binding) => !binding.httpsPort && matches(binding.memberId))
        .map((binding) => ({
          address: binding.address,
          memberId: binding.memberId,
          network: this.#resources.tunnelNetwork(config.id),
        }))
    )
  }

  /**
   * Puts every matching member's container back at its addresses: at
   * startup, after a crash between replacing a container and reattaching
   * it, and as a member starts. A member that can't be reattached is logged
   * and skipped, and tried again when it next starts.
   */
  async reattachTailscaleMembers(
    matches: (memberId: string) => boolean
  ): Promise<void> {
    const memberIds = new Set(
      (await this.tailscaleMemberships(matches)).map(
        (membership) => membership.memberId
      )
    )
    for (const memberId of memberIds) {
      await recoverPromise(
        () => this.reattachTailscaleMember(memberId),
        (cause) => {
          console.warn(`Could not put ${memberId} back on its tailnets:`, cause)
        }
      )
    }
  }

  // Puts a member's container back at its address on each of its Tailscale
  // networks: after the container was recreated, or as it starts.
  async reattachTailscaleMember(memberId: string): Promise<void> {
    const container = await this.#tailscaleMemberContainer(memberId)
    if (!container) return
    for (const membership of await this.tailscaleMemberships(
      (candidate) => candidate === memberId
    )) {
      await attachTailscaleMember(
        this.#engine,
        container,
        membership.network,
        membership.address
      )
    }
  }

  /**
   * Takes every matching member off its tailnets, once what it ran
   * in is gone: a deleted game server, App, or database. Hearth removed its
   * DNS records from every node before the deletion, and the member stays
   * frozen until it's done, so this only changes the network: each stack in
   * its own lane, even one whose removal is pending.
   */
  async removeFromTailscale(
    matches: (memberId: string) => boolean
  ): Promise<void> {
    for (const candidate of await this.#tunnelConfigs()) {
      if (!candidate.bindings.some((binding) => matches(binding.memberId))) {
        continue
      }
      await runLifecycle(
        this.#lanes.runNested(
          {
            label: "tailscale.member.remove",
            locks: [exclusive(laneKeys.instance(candidate.id))],
          },
          lifecycleOperation(async () => {
            const previous = await this.#readTunnelConfig(candidate.id)
            if (!previous) return
            const next = tunnelWithoutMembers(previous, matches)
            if (next.bindings.length === previous.bindings.length) return
            await this.#reconcileTunnelBindings(
              previous.id,
              previous.bindings,
              next.bindings
            )
            await this.#writeTunnelConfig(next)
            // A stack being removed is stopped. Rolling its removal back
            // routes what's saved then.
            if (await this.#tunnelRemovalPending(next.id)) return
            await this.#configureTunnelRouting(next)
          })
        )
      )
    }
  }

  // The Relay's data directory as the Docker host sees it, for bind mounts.
  hostDataDirectory(): Promise<string> {
    return this.#hostDataDirectory()
  }

  async #hostDataDirectory(): Promise<string> {
    this.#hostDataDirectoryPromise ??= this.#resolveHostDataDirectory()
    return this.#hostDataDirectoryPromise
  }

  async #resolveHostDataDirectory(): Promise<string> {
    const containerId = relayContainerId()
    if (containerId) {
      const source = await runLifecycle(
        this.#engine.inspectContainer(containerId).pipe(
          Effect.map(
            (container) =>
              container.Mounts?.find(
                (mount) => mount.Destination === this.#config.dataDirectory
              )?.Source
          ),
          // A host-run Relay can use its local data path directly.
          Effect.catch(() => Effect.succeed(undefined))
        )
      )
      if (source) return source
    }
    return this.#config.dataDirectory
  }
}

async function ensureProtectedFile(path: string): Promise<void> {
  await runLifecycle(
    lifecycleOperation(() =>
      writeFile(path, "{}\n", { flag: "wx", mode: 0o600 })
    ).pipe(
      Effect.catch((cause) =>
        hasErrorCode(cause, "EEXIST") ? Effect.void : Effect.fail(cause)
      )
    )
  )
  await chmod(path, 0o600)
}

// Puts a container on a tailnet at its member address, moving it
// there if it holds another.
async function attachTailscaleMember(
  docker: DockerEngine,
  container: string,
  network: string,
  address: string
): Promise<void> {
  const attached = async () => {
    const endpoint = (await containerNetworks(docker, container))[network]
    return endpoint ? endpointAddress(endpoint) === address : null
  }
  // Something else can move it meanwhile, as a member's start does beside
  // an apply that keeps its membership: a step that fails is fine if the
  // endpoint is where that step was taking it.
  const unless = (done: (now: boolean | null) => boolean) =>
    Effect.catch((cause: unknown) =>
      Effect.promise(attached).pipe(
        Effect.flatMap((now) => (done(now) ? Effect.void : Effect.fail(cause)))
      )
    )
  const before = await attached()
  if (before) return
  if (before === false) {
    await runLifecycle(
      docker
        .disconnectNetwork(network, container, { force: true })
        .pipe(unless((now) => now !== false))
    )
  }
  await runLifecycle(
    docker
      .connectNetwork(network, container, { ipv4Address: address })
      .pipe(unless((now) => now === true))
  )
}

// The address a container holds on a network, or is configured to take when
// it starts.
function endpointAddress(endpoint: {
  readonly IPAMConfig?: { readonly IPv4Address?: string } | null
  readonly IPAddress?: string
}): string | null {
  return endpoint.IPAMConfig?.IPv4Address || endpoint.IPAddress || null
}

async function containerNetworks(
  docker: DockerEngine,
  name: string
): Promise<
  Readonly<
    Record<
      string,
      {
        readonly Aliases?: unknown
        readonly IPAMConfig?: { readonly IPv4Address?: string } | null
        readonly IPAddress?: string
      }
    >
  >
> {
  return recoverPromise(
    async () =>
      (await Effect.runPromise(docker.inspectContainer(name))).NetworkSettings
        ?.Networks ?? {},
    () => ({})
  )
}

async function containerUsesNetwork(
  docker: DockerEngine,
  name: string,
  network: string
): Promise<boolean> {
  return Object.hasOwn(await containerNetworks(docker, name), network)
}

async function containerLabels(
  docker: DockerEngine,
  name: string
): Promise<Record<string, string>> {
  return recoverPromise(
    async () =>
      stringLabels(
        (await Effect.runPromise(docker.inspectContainer(name))).Config.Labels
      ),
    () => ({})
  )
}

function stringLabels(value: unknown): Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {}
  return Object.fromEntries(
    Object.entries(value).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string"
    )
  )
}

async function connectNetwork(
  docker: DockerEngine,
  name: string,
  network: string
): Promise<void> {
  if (await containerUsesNetwork(docker, name, network)) return
  await Effect.runPromise(docker.connectNetwork(network, name))
}

async function connectNetworkWithAlias(
  docker: DockerEngine,
  name: string,
  network: string,
  alias: string
): Promise<void> {
  const networks = await containerNetworks(docker, name)
  const aliases = networks[network]?.Aliases
  if (Array.isArray(aliases) && aliases.includes(alias)) return
  if (Object.hasOwn(networks, network)) {
    await Effect.runPromise(docker.disconnectNetwork(network, name))
  }
  await Effect.runPromise(
    docker.connectNetwork(network, name, { aliases: [alias] })
  )
}

async function disconnectNetwork(
  docker: DockerEngine,
  name: string,
  network: string
): Promise<void> {
  if (!(await containerUsesNetwork(docker, name, network))) return
  await Effect.runPromise(
    docker.disconnectNetwork(network, name, { force: true })
  )
}

function formatPublicHost(hostname: string): string {
  return hostname.includes(":") && !hostname.startsWith("[")
    ? `[${hostname}]`
    : hostname
}

function requiredRelayContainerReference(): string {
  const reference = relayContainerId()
  if (reference) return reference
  throw new Error(
    "Bundled Traefik could not identify the Relay container through HOSTNAME"
  )
}

function usesProxyTlsTermination(mode: RelayProxySettings["mode"]): boolean {
  return mode === "coolify" || mode === "traefik"
}

function effectiveUrlPort(url: URL): number {
  if (url.port) return Number(url.port)
  return url.protocol === "https:" ? 443 : 80
}

function isPortBindingFailure(cause: unknown): boolean {
  const message =
    cause && typeof cause === "object" && "message" in cause
      ? String(cause.message)
      : ""
  return /(?:address already in use|bind:|port is already allocated)/iu.test(
    message
  )
}

function hasErrorCode(cause: unknown, code: string): boolean {
  return (
    cause !== null &&
    typeof cause === "object" &&
    "code" in cause &&
    cause.code === code
  )
}

// Whether `path` is `directory` or inside it; both already resolved.
function isWithin(directory: string, path: string): boolean {
  return path === directory || path.startsWith(`${directory}${sep}`)
}

// The routes whose Traefik labels an app's service carries. A redirect
// reaches no service, so every service carries it: one that's running is
// enough for Traefik to serve it.
function appServiceRoutes<Route extends RelayInstanceWebRoute>(
  routes: ReadonlyArray<Route>,
  service: string
): Array<Route> {
  return routes.filter(
    (route) => route.redirect || webRouteService(route) === service
  )
}

// The public ports a game server is allocated for `protocol`, whether or not
// it's running: its primary one and every other allocation.
function allocatedPorts(
  instance: RelayInstance,
  protocol: "tcp" | "udp"
): Array<number> {
  const ports = instance.ports
    .filter((allocation) =>
      portProtocols(allocation.protocol).includes(protocol)
    )
    .map((allocation) => allocation.externalPort)
  const primaryProtocol = instance.brickPrimaryPortProtocol
  if (
    instance.publicPort &&
    primaryProtocol &&
    portProtocols(primaryProtocol).includes(protocol)
  ) {
    ports.push(instance.publicPort)
  }
  return ports
}

// Whether a game server's ports stand as the state a save was derived from
// says: the same allocations, each in full, and the same game port set
// aside for its next restart, or none. Anything else could have changed
// what the save asks for, so a save is accepted only from the ports as they
// stand.
function portsAsExpected(
  allocations: ReadonlyArray<RelayInstancePortAllocation>,
  pendingPrimaryPort: RelayInstancePendingPrimaryPort | null,
  expected: RelayInstancePortsState
): boolean {
  const byId = new Map(expected.allocations.map((port) => [port.id, port]))
  const pending = expected.pendingPrimaryPort
  return (
    byId.size === allocations.length &&
    expected.allocations.length === allocations.length &&
    allocations.every((allocation) => {
      const port = byId.get(allocation.id)
      return (
        port !== undefined &&
        port.kind === allocation.kind &&
        port.name === allocation.name &&
        port.internalPort === allocation.internalPort &&
        port.externalPort === allocation.externalPort &&
        port.protocol === allocation.protocol
      )
    }) &&
    (pending === null || pendingPrimaryPort === null
      ? pending === pendingPrimaryPort
      : pending.name === pendingPrimaryPort.name &&
        pending.internalPort === pendingPrimaryPort.internalPort &&
        pending.protocol === pendingPrimaryPort.protocol)
  )
}

// Whether a list asks for nothing its game server doesn't have: each of
// its allocations sent back as it is, no new port and no new public port,
// and a game port it has none of only as the one already set aside while
// it runs (a stopped one would be given it now).
function asksNothingNew(
  instance: RelayInstance,
  pendingPrimaryPort: RelayInstancePendingPrimaryPort | null,
  requested: ReadonlyArray<RelayInstancePortInput>
): boolean {
  const byId = new Map(instance.ports.map((port) => [port.id, port]))
  let kept = 0
  for (const input of requested) {
    if (input.id === undefined || input.leaseId !== undefined) return false
    const existing = byId.get(input.id)
    if (existing) {
      if (
        existing.name !== input.name ||
        existing.internalPort !== input.internalPort ||
        existing.protocol !== input.protocol
      ) {
        return false
      }
      kept += 1
      continue
    }
    if (
      input.id !== "primary" ||
      pendingPrimaryPort === null ||
      instance.desiredState !== "running" ||
      pendingPrimaryPort.internalPort !== input.internalPort ||
      pendingPrimaryPort.protocol !== input.protocol
    ) {
      return false
    }
  }
  return kept === instance.ports.length
}

function allocatesPort(
  instance: RelayInstance,
  port: number,
  protocol: "tcp" | "udp"
): boolean {
  return allocatedPorts(instance, protocol).includes(port)
}

// The tailnet a folder of the instances directory may hold: one
// named after its ID, or after its old one before 12-character IDs
// (instance-keys.ts). Game servers' folders share the directory, so only
// one holding a `stack.json` is a network.
function tunnelDirectoryId(name: string): string | null {
  return /^(?:[a-f0-9]{40}|[a-f0-9]{12})$/u.test(name)
    ? instanceIdFrom(name)
    : null
}

// Replaces a file whole, by a rename a folder's mount sees, unless it
// already says that.
async function writeIfChanged(path: string, content: string): Promise<void> {
  const current = await recoverPromise(
    () => readFile(path, "utf8"),
    () => null
  )
  if (current === content) return
  await runLifecycle(writeFileAtomic(path, content, 0o644))
}
