import {
  HostShell,
  hostTerminalTarget,
  HostAccessDisabledError,
} from "./host-shell.js"
import { ScreenSharingDesktop } from "./desktop-screen-sharing.js"
import { VoxlDesktop } from "./desktop-voxl.js"
import { Desktop } from "./desktop.js"
import { createServer as createHttpServer } from "node:http"
import { createServer as createHttpsServer } from "node:https"
import { createHmac, randomBytes, randomUUID } from "node:crypto"
import { mkdir, rm, statfs } from "node:fs/promises"
import { hostname } from "node:os"
import { join, relative } from "node:path"
import {
  Cause,
  Effect,
  Fiber,
  Predicate,
  Redacted,
  Result,
  Schema,
} from "effect"
import { logException } from "@workspace/telemetry"

import {
  RelayInventoryLookupSchema,
  backupRestoreResolveSchema,
  backupTaskCancelRequestSchema,
  backupTaskListRequestSchema,
  decodeRelayJoinLink,
  relayInstallationReplaceInputSchema,
  DEFAULT_CONTAINER_LOG_LIMIT,
  DEFAULT_NETWORK_POOL,
  relayKilnWatchHoldSchema,
  relayKilnWatchReadSchema,
  relayKilnWatchTestSchema,
  relayKilnWatchWriteSchema,
  relayLogDrainWriteSchema,
  relaySettingsWriteSchema,
  backupTaskInputSchema,
  redactRelayBackupTask,
  relayConsoleCommandSchema,
  relayTerminalAttachSchema,
  relayTerminalClaimSchema,
  relayTerminalDetachSchema,
  relayTerminalHeartbeatSchema,
  relayTerminalRestartSchema,
  relayTerminalWriteSchema,
  relayConsoleCompletionInputSchema,
  relayConsoleShareInputSchema,
  relayPrepareDatabaseSchema,
  relayProvisionDatabaseSchema,
  relayPrepareAppSchema,
  relayProvisionAppSchema,
  appIdFromFileRoot,
  appVolumeFromFileRoot,
  databaseIdFromFileRoot,
  volumeIdFromTransferRoot,
  isRelayFileRoot,
  relayFileRootId,
  RelayTransferPullStartSchema,
  RelayTransferReferenceSchema,
  RelayTransferSpaceRequestSchema,
  RelayTransferSourcePrepareSchema,
  appTailscaleMember,
  databaseTailscaleMemberId,
  instanceTailscaleMemberId,
  relayInstanceWebRouteStateSchema,
  relayInstanceWebRoutesCheckSchema,
  relayUptimeCheckInputSchema,
  relayUptimeCheckResultSchema,
  relayWebReachInputSchema,
  relayWebReachResultSchema,
  relayInstanceWebRoutesReadSchema,
  relayCarriedPrimaryRoutesSchema,
  relayForgetCarriedPrimaryRoutesSchema,
  relayInstanceWebRoutesWriteSchema,
  relayDeleteAppSchema,
  relayAppDeploymentAbortSchema,
  relayInstanceImageCheckSchema,
  relayHostPackagesRequestSchema,
  relaySecurityInventoryRequestSchema,
  relayDeployInstanceSchema,
  relayInstanceLimitsWriteSchema,
  type ResourceLimits,
  relayDatabaseDataReadSchema,
  relayDatabaseDataWriteSchema,
  relayPlatformDatabaseReadSchema,
  relayPlatformDatabaseWriteSchema,
  relayDesktopDetachSchema,
  relayDesktopHeartbeatSchema,
  relayDatabaseExportSchema,
  relayDatabaseImportSchema,
  relayDatabaseInspectRequestSchema,
  relayDatabaseUsageReadSchema,
  relayWorkloadUsageReadSchema,
  relayDatabaseWipeSchema,
  relayDatabaseNetworkImportSchema,
  relayDatabaseNetworkSchema,
  relayDatabasePublicWriteSchema,
  relayDeleteDatabaseSchema,
  relayResourceFreezeSchema,
  type RelayResourceFreeze,
  relayAuditQuerySchema,
  relayCreateInstanceSchema,
  relayPrepareInstanceSchema,
  relayProvisionInstanceSchema,
  relayClaimInstanceProvisioningSchema,
  relayDeploymentReadSchema,
  relayInstanceActionSchema,
  relayInstanceNameSchema,
  relayInstanceSchema,
  relayRemoveDatabaseConnectionSchema,
  relayInstancePortLeaseReleaseSchema,
  relayInstancePortLeaseRequestSchema,
  relayInstancePortsWriteSchema,
  relayProxyBrowserMetadataSchema,
  relayProxyReadInputSchema,
  relayCertificateCheckInputSchema,
  relayCertificateCheckResultSchema,
  relayCertificateReleaseInputSchema,
  relayProxyConfigurationSchema,
  RELAY_PROXY_TRIAL_PATH,
  relayProxySettingsSchema,
  relayProxyTrialInputSchema,
  relayProxyTrialResultSchema,
  type RelayProxyTrialInput,
  relayStorageSyncSchema,
  relayVolumeCreateSchema,
  relayVolumeReadSchema,
  relayVolumeDeleteSchema,
  relayDockerCleanupInputSchema,
  relayDockerPolicyWriteSchema,
  relayAppVolumesImportSchema,
  relayAppVolumesKeepSchema,
  relayAppVolumesWriteSchema,
  relayVolumeRenameSchema,
  relayDirectoryPageInputSchema,
  relayDirectorySizesInputSchema,
  relayFileMutationInputSchema,
  relayFilePutInputSchema,
  relayIconMaxBytes,
  relayIconReadInputSchema,
  relayIconReadResultSchema,
  sniffIconImage,
  relayFilePutResultSchema,
  relayFileSearchPageInputSchema,
  relayFileStatInputSchema,
  relayFileDatabaseReadInputSchema,
  relayFileDatabaseWriteInputSchema,
  relayRemoteFileUploadResultSchema,
  relayRemoteFileUploadSchema,
  relaySaveFileInputSchema,
  tunnelApplySchema,
  tunnelDnsSchema,
  tunnelRemoveSchema,
  relayRotateDatabaseCredentialsSchema,
  relayUpdateInstanceStartupSchema,
  relayBootstrapDiscoveryTranscript,
  relayControlDeadlineMs,
  relayOperationRetentionMs,
  relaySystemUpdateSchema,
  RelayBrowserAuthorizationReviseSchema,
  relayBrowserAuthorizationReviseMaxItems,
  relayPlatformActionInputSchema,
  type RelayPlatformActionInput,
  RelayTunnelOpenSchema,
  relayWorkWaitBeforeSchema,
  webRouteService,
  type ResourceType,
} from "@workspace/contracts"
import { relayScheduleProjectionSchema } from "@workspace/contracts/schedules"
import type {
  RelayBackupTask,
  RelayControlOperation,
  RelayControlRequest,
  RelayDirectorySizes,
  RelayInstance,
  RelayTerminalAttach,
  RelayTerminalAttached,
  TerminalTarget,
} from "@workspace/contracts"

import { DatabaseConnections } from "./database-connections.js"
import { BrickCatalog } from "./bricks.js"
import { backupLinks } from "./transfers/backup-links.js"
import { TransferGate } from "./transfers/gate.js"
import { peerTransferRoute } from "./transfers/peer/route.js"
import { TransferPulls } from "./transfers/peer/pulls.js"
import { transferSpace } from "./transfers/peer/space.js"
import {
  databaseTransferRoot,
  fileTransferRoot,
  volumeTransferRoot,
  type TransferRootResolver,
} from "./transfers/peer/roots.js"
import { TransferSources } from "./transfers/peer/sources.js"
import { BackupManager } from "./backups.js"
import { askHearthForRepositoryAccess } from "./backups/destinations/s3/restic-bridge.js"
import { TarRestoreFences } from "./backups/tar-restore-journal.js"
import { attachBrowserSocket } from "./browser-socket.js"
import {
  discoverRelayAdvertisedHost,
  discoverRelayGameHost,
  loadConfig,
  relayContainerId,
} from "./config.js"
import { attachControlSocket } from "./control-socket.js"
import { followKilnAddress, startControlDials } from "./control-dial.js"
import { dialWakePath, sendDialWake } from "./dial-wake.js"
import { openControlTunnel } from "./control-tunnel.js"
import { DockerDriver } from "./docker.js"
import { DatabaseBrowser } from "./database-browser.js"
import { DatabaseDriver } from "./databases.js"
import { PublicDatabases } from "./database-public.js"
import {
  browseManagedDatabase,
  type BrowsableDatabase,
} from "./database-sql-browser.js"
import { consoleSources } from "./console-sources.js"
import {
  ContainerTerminals,
  containerShell,
  terminalTargetKey,
  type PushTerminalOutput,
} from "./container-terminal.js"
import { AppDriver } from "./apps.js"
import { revokeStorage, syncStorage } from "./storage-gateway.js"
import {
  appIdFromRouteOwner,
  appRouteOwner,
  relayResourceNames,
} from "./relay-resources.js"
import { clearRegistryLogins } from "./registry-auth.js"
import {
  isPlatformHostname,
  platformHostnameClaim,
  traefikDynamicConfiguration,
  traefikRouteUpstream,
  traefikServesWebRoutes,
  traefikStaticConfiguration,
} from "./traefik.js"
import {
  type CertificateCheck,
  certificateTarget,
  nameResolver,
  networkDnsQueries,
  WebCertificates,
  webCertificateStorePath,
} from "./web-certificates.js"
import { checkUptime } from "./uptime-check.js"
import { webReachable } from "./web-reach.js"
import {
  forkPromise,
  promiseEffect,
  recoverPromise,
  tapPromiseError,
} from "./effect/promise.js"
import { DockerCleanup } from "./docker-cleanup.js"
import { DockerEngine } from "./docker-engine.js"
import { composeVolumeId, RelayVolumes } from "./volumes.js"
import { materializeBackupArtifact } from "./backup-restore.js"
import { platformBackupKey } from "./platform-backup-key.js"
import { inspectEncryptedPlatformBackup } from "./platform-backups.js"
import { restoreForHearth, restorePlatform } from "./platform-restore.js"
import { readRestoreOutcome } from "./restore-outcome.js"
import { FilesystemDriver, type FileRoot } from "./files.js"
import { HostFiles } from "./host-files.js"
import { reportHostInfo } from "./host-info.js"
import { KilnWatch } from "./kiln-watch.js"
import {
  lookAtAddress,
  lookAtContainer,
  sendSealedPush,
} from "./kiln-watch-looks.js"
import { LogDrain } from "./log-drain.js"
import { HostPackages } from "./host-packages.js"
import { SecurityInventory } from "./security-inventory.js"
import {
  adoptInstallationId,
  installationFixed,
  loadInstallationId,
  replaceInstallationId,
} from "./installation.js"
import { useContainerLogLimit } from "./container-logs.js"
import { loadInstallationSettings } from "./installation-settings.js"
import { LifecycleDriver, newInstanceId } from "./lifecycle.js"
import { expandFilesystem, inspectFilesystem } from "./filesystem-expansion.js"
import { nodeSnapshot } from "./node.js"
import { reportRelayMemoryMetrics } from "./relay-memory.js"
import { sampleRelayCapacity } from "./relay-capacity.js"
import { sampleNodeMetrics, watchContainerEvents } from "./node-metrics.js"
import { WorkloadSlice } from "./workload-slice.js"
import {
  RelayPairingError,
  RelayRefusalError,
  RelaySystemUpdateError,
} from "./effect/errors.js"
import {
  loadOrCreateRelayIdentity,
  renameRelayIdentity,
} from "./effect/identity.js"
import {
  decodePairingRequest,
  createPairingInvitation,
  type InitialPairingResult,
  initializePairing,
  pairHearth,
  renderPairingInvitation,
} from "./effect/pairing.js"
import { describeRelayJoinEvent, runRelayJoin } from "./effect/join.js"
import {
  disposeRelayRuntime,
  forkRelayEffect,
  initializeRelayRuntime,
  reportRelayError,
  runRelayEffect,
  runRelayEffectUntraced,
  traceRelayPromise,
} from "./effect/runtime.js"
import { RelayStateStore } from "./effect/state.js"
import type {
  RelayClientGrant,
  RelayClientRole,
  RelayResourceFreezeUndo,
  RelayStoredPendingPrimaryPort,
} from "./effect/state.js"
import { loadRelayTls } from "./effect/tls.js"
import { applyStoredInstanceNames } from "./instance-names.js"
import { normalizedRoute } from "./route-label.js"
import { uploadConsoleLogToMclogs } from "./mclogs.js"
import { closeRelayServer } from "./shutdown.js"
import { handleHealthRequest, listenRelayHealthServerEffect } from "./health.js"
import { rejectMalformedUpgrades, requestUrl } from "./request-url.js"
import { attachSftpServer } from "./sftp-server.js"
import { ResourceFreezes } from "./resource-freezes.js"
import {
  exclusive,
  laneKeys,
  LaneRejectedError,
  OperationLanes,
  shared,
  type LaneAdmission,
} from "./operation-lanes.js"
import { operation, runOperation } from "./operations/operation.js"
import {
  controlRequestLocks,
  databaseLocks,
  databaseReadLocks,
  appReadLocks,
  instanceReadLocks,
  instanceLifecycleLocks,
  transferInstallLocks,
  transferPackLocks,
} from "./operation-plans.js"
import { actionsForRole, relayActions } from "./permissions.js"
import { ContainerCommands } from "./container-commands.js"
import { RestartWait, type RestartReservation } from "./restart-wait.js"
import { ResourcePower, type PowerAction } from "./resource-power.js"
import type { RelayAction } from "./permissions.js"
import { normalizeSourceCidrs } from "./source-policy.js"
import { withRemoteFileSource } from "./remote-file-source.js"
import { RelaySnapshotHub } from "./snapshot-hub.js"
import { WorkloadHealth } from "./workload-health.js"
import { WorkloadResources } from "./workload-resources.js"
import { retainProvisioningInstances } from "./instance-mutation-snapshot.js"
import { readRecoveryCode } from "./recovery-code-input.js"
import { RuntimeRecoveryManager } from "./runtime-recovery.js"
import {
  hostProvisioningCapacity,
  ProvisioningManager,
} from "./provisioning.js"
import { DeploymentLogs } from "./deployment-logs.js"
import { appProvisioning } from "./app-provisioning.js"
import { databaseProvisioning } from "./database-provisioning.js"
import { serverProvisioning } from "./server-provisioning.js"
import { SystemUpdateManager } from "./system-updates.js"
import {
  addOwnerInvitation,
  checkHearthRestart,
  externalPlatformPresent,
  followHearthAddress,
  isPlatformOwner,
  identifyHearth,
  platformAction,
  platformSetupUrl,
  printPlatformHearthSettings,
  platformStatus,
  platformUpdateRefusal,
  platformManagedContainer,
  mayReadRecoveryCode,
  ownContainer,
  platformRecoveryCode,
  platformTargetContainer,
  reconcilePlatform,
  restartPlatformService,
  runPlatformCli,
  startPlatform,
  type PlatformContext,
  type PlatformPassResult,
} from "./platform.js"
import { setPlatformSetting } from "./platform-settings.js"
import { askHearthForBucketBackups, ScheduleManager } from "./schedules.js"
import { migrateInstanceIds } from "./instance-id-migration.js"
import {
  migrateTunnelBricks,
  migrateTunnelIds,
  migrateTunnelNames,
} from "./tunnel-ids.js"
import { assignRelayWebRouteIds, webRouteCollision } from "./web-route-ids.js"
import { planWebRouteRecovery } from "./web-route-labels.js"
import type {
  IncomingMessage,
  Server as HttpServer,
  ServerResponse,
} from "node:http"

const WEB_ROUTE_RECOVERY_METADATA_KEY = "web_routes_recovery_v1"

// The installation's settings as the Relay last kept them, which it reads
// its own from along with its container's environment.
const installationSettings = loadInstallationSettings()
const config = loadConfig(installationSettings.environment)
useContainerLogLimit(config.containerLogLimit)
// The installer reads what `platform environment` prints, so it runs before
// anything else could print beside it, and before the Relay's first start.
if (process.argv[2] === "platform" && process.argv[3] === "environment") {
  await recoverPromise(
    () =>
      Effect.runPromise(
        printPlatformHearthSettings(
          config.dataDirectory,
          (text) => console.log(text),
          (text) => console.error(text)
        )
      ),
    reportCliFailure
  )
  // Exiting drops what a pipe hasn't taken yet, so the lines go out first.
  await new Promise<void>((written) =>
    process.stdout.write("", () => written())
  )
  process.exit()
}
const advertisedHostSource = await discoverRelayAdvertisedHost(config)
if (advertisedHostSource !== "configured") {
  console.warn(
    advertisedHostSource === "public_ip"
      ? `KILN_RELAY_HOST was not set; inferred ${config.advertisedHost} from public DNS.`
      : `KILN_RELAY_HOST was not set; using hostname ${config.advertisedHost}.`
  )
  console.warn(
    "The inferred Relay endpoint is unverified and may be unusable behind NAT, inside Docker, or when an origin address should remain hidden. Set KILN_RELAY_HOST explicitly after checking reachability."
  )
}
const gameHostSource = await discoverRelayGameHost(config)
if (gameHostSource === "public_ip") {
  console.info(
    `KILN_RELAY_GAME_HOST=public-ip; discovered ${config.gameHost} from public DNS for game traffic.`
  )
}
await mkdir(config.rootDirectory, { recursive: true })
await mkdir(`${config.dataDirectory}/network`, {
  recursive: true,
  mode: 0o700,
})
initializeRelayRuntime(config, installationSettings.environment)
// `platform restore` puts back the Relay's identity and TLS authority, so it
// runs before they're loaded or made.
if (process.argv[2] === "platform" && process.argv[3] === "restore") {
  await recoverPromise(
    () => runPlatformRestore(process.argv.slice(4)),
    reportCliFailure
  )
  await disposeRelayRuntime()
  process.exit()
}
const startupCore = await runRelayEffect(
  "relay.startup",
  Effect.gen(function* () {
    const state = yield* RelayStateStore
    const identity = yield* loadOrCreateRelayIdentity(config)
    yield* loadInstallationId(config, state)
    const journalId = yield* state.operationJournalId()
    return { identity, journalId, state }
  })
)
// Before anything reads Docker or admits work: the move to 12-character
// instance IDs, once, and the old IDs migrated instances keep their names by.
await migrateInstanceIds({
  config,
  engine: new DockerEngine(config.dockerSocket),
  identity: startupCore.identity,
  state: startupCore.state,
})
await migrateTunnelIds({
  config,
  relayId: startupCore.identity.id,
  state: startupCore.state,
})
await migrateTunnelNames(config)
await migrateTunnelBricks(config)
const cliArguments = process.argv.slice(2)
// Before pairing, so the bootstrap invitation expects the token the
// installed Hearth is given.
const platformStartup = await runRelayEffect(
  "relay.startup.platform",
  Effect.gen(function* () {
    const clients = yield* startupCore.state.listClients()
    const startup = yield* startPlatform(
      config,
      new DockerEngine(config.dockerSocket),
      {
        // Kiln's address is the installation's once the Relay has been
        // sent it, in place of the one its container was started with.
        environment: {
          ...process.env,
          KILN_URL: installationSettings.environment.KILN_URL,
        },
        pairedClients: clients.length,
        saveInputs: cliArguments.length === 0,
      }
    )
    if (startup.state && cliArguments.length === 0) {
      yield* followHearthAddress(startup.state, startupCore.state)
    }
    return startup
  })
)
if (platformStartup.refused && cliArguments.length === 0) {
  console.error(platformStartup.refused)
}
let relayIdentity = startupCore.identity
config.nodeId = relayIdentity.id
config.nodeName = relayIdentity.name
const bricks = new BrickCatalog(config.brickCatalogUrl, config.dataDirectory)
const deploymentLogs = new DeploymentLogs(config.dataDirectory)
// Resources being deleted refuse every change but their final backup and
// their deletion, from the first operation admitted.
const resourceFreezes = await runRelayEffect(
  "relay.startup.resourceFreezes",
  ResourceFreezes.load(startupCore.state)
)
// Every change to a game server, App, or database waits its turn here,
// whichever actor asks for it. See operation-plans.ts.
const lanes = new OperationLanes({ frozen: resourceFreezes })
// Restores of volumes that began swapping and didn't
// finish fence their targets: read before any work is admitted.
const restoreFences = await TarRestoreFences.load(config)
lanes.addRefusal((label, locks) => restoreFences.refusal(label, locks))
// A Relay a Hearth paused stays paused across restarts: nothing starts until
// it's resumed, so this is read before any worker runs.
lanes.setPaused(
  (
    await runRelayEffect(
      "relay.startup.pauseHolds",
      startupCore.state.listPauseHolds()
    )
  ).length > 0
)
const runtimeRecovery = new RuntimeRecoveryManager(
  config,
  startupCore.state,
  lanes
)
await runRelayEffect(
  "relay.startup.runtimeRecovery",
  runtimeRecovery.initialize()
)
// Changes that were running when the Relay last stopped may or may not have
// taken effect; lookups report them as interrupted. Records of finished
// changes are kept a week (`relayOperationRetentionMs`).
await runRelayEffect(
  "relay.startup.operations",
  startupCore.state
    .interruptRunningOperations(Date.now())
    .pipe(
      Effect.andThen(
        startupCore.state.pruneOperations(
          Date.now() - relayOperationRetentionMs
        )
      )
    )
)
const operationPruneFiber = forkRelayEffect(
  "relay.operations.prune",
  Effect.sleep("6 hours").pipe(
    Effect.andThen(
      Effect.suspend(() =>
        startupCore.state.pruneOperations(
          Date.now() - relayOperationRetentionMs
        )
      )
    ),
    Effect.ignore,
    Effect.forever
  )
)
const databaseConnections = new DatabaseConnections(config, startupCore.state)
// Removes containers Relay is done with, trying again what Docker refuses,
// and what finished updates leave. See docker-cleanup.ts.
const dockerCleanup = new DockerCleanup({
  config,
  engine: new DockerEngine(config.dockerSocket),
  lanes,
  state: startupCore.state,
  updates: () => systemUpdates.cleanupState(),
})
const docker = new DockerDriver(
  config,
  runtimeRecovery,
  bricks,
  startupCore.state,
  databaseConnections,
  lanes,
  dockerCleanup
)
const databases = new DatabaseDriver(config, docker, databaseConnections)
const hostShell = new HostShell(config)
const desktop = new Desktop(
  [
    new ScreenSharingDesktop(config, hostShell, lanes),
    new VoxlDesktop(config, hostShell),
  ],
  config,
  lanes
)
const relayEngine = new DockerEngine(config.dockerSocket)
const terminals = new ContainerTerminals(config)
// The config itself, not a copy: it reads the installation ID Hearth gives
// the Relay later.
// An update batch's records are written in their turn after a Docker
// cleanup deciding which images to remove, so it either sees them or is
// done before the batch pulls its images (docker-cleanup.ts).
const recordUpdate = operation<Effect.Effect<void, RelaySystemUpdateError>>()({
  name: "relay.update.record",
  locks: () => [shared(laneKeys.dockerCleanup)],
  carriesOnWhilePaused: true,
  run: ({ input }) => input,
})
const restartWait = new RestartWait(lanes, () => {
  forkPromise(refreshAfterChange)
})
const systemUpdates = new SystemUpdateManager(config, {
  restartWait,
  ownContainer: ownContainer(
    new DockerEngine(config.dockerSocket),
    config
  ).pipe(
    Effect.map((container) => container?.Id ?? null),
    Effect.catch(() => Effect.succeed(null))
  ),
  refuseTarget: (container) =>
    platformUpdateRefusal(config.dataDirectory, container),
  recordOperations: (write) =>
    runOperation(lanes, recordUpdate, write, { kind: "worker" }).pipe(
      Effect.catchIf(
        (cause) => cause instanceof LaneRejectedError,
        (cause) =>
          Effect.fail(
            new RelaySystemUpdateError({
              phase: "start.record",
              reason: cause.message,
              rollbackFailures: [],
            })
          )
      )
    ),
})
// Set once a restart of the Relay or its host is under way, so a second
// request in the moment before the Relay goes down doesn't start another.
let restarting = false
let restartReservation: RestartReservation | null = null

// The restart didn't happen: another may begin, and work goes on.
function restartFailed() {
  restarting = false
  restartReservation?.finished()
  restartReservation = null
}

const aboutToRestart = "This Relay is about to restart. Try again after."
const deployAfterRestart =
  "Its Relay is about to restart. Deploy again once it has reconnected."

// Reserves the restart before anything is awaited, so concurrent requests
// can't both begin one, and releases it if the restart never begins.
// Fails here, while Hearth is still waiting, when the Relay isn't a
// container Docker can restart.
const reserveRelayRestart = () =>
  reserveRestart(
    "relay.restart.inspect",
    relayEngine.inspectContainer(hostname())
  )

// Docker restarts the Relay once Hearth has its answer. `onFailure` replaces
// giving up, for a restart the Relay can't go without.
function restartRelayContainer(
  container: { readonly Id: string },
  onFailure: () => void = restartFailed
) {
  forkRelayEffect(
    "relay.restart",
    Effect.sleep("1 second").pipe(
      Effect.andThen(
        relayEngine.restartContainer(container.Id, { seconds: 15 })
      ),
      Effect.withSpan("Relay.restart"),
      Effect.catch((cause) =>
        Effect.sync(() => {
          onFailure()
          reportRelayError(cause, { operation: "relay.restart" })
        })
      )
    )
  )
}

// Answers Hearth at once and begins the restart after what it would cut off,
// or for up to `waitMs`. False when there's nothing to wait for.
function restartAfterWork(
  what: "restart" | "hostRestart",
  waitMs: number,
  begin: Effect.Effect<unknown, unknown>
): boolean {
  if (!restartReservation || !restartWait.needed(waitMs)) return false
  forkRelayEffect(
    "relay.restart.wait",
    restartReservation.wait(what, waitMs).pipe(
      Effect.andThen(begin),
      Effect.catch((cause) =>
        Effect.sync(() => {
          restartFailed()
          reportRelayError(cause, { operation: "relay.restart.wait" })
        })
      )
    )
  )
  return true
}

// The host is handed its reboot and never says that it failed, so a Relay
// still running this long after takes it that it did, and carries on.
const hostRestartLimit = "5 minutes"

const rebootHost = promiseEffect(() => hostShell.restartHost()).pipe(
  Effect.tap(() =>
    Effect.sync(() =>
      forkRelayEffect(
        "relay.host.restart.watch",
        Effect.sleep(hostRestartLimit).pipe(
          Effect.andThen(
            Effect.sync(() => {
              restartFailed()
              reportRelayError(new Error("The host didn't restart"), {
                operation: "relay.host.restart",
              })
            })
          )
        )
      )
    )
  )
)

// How long a request lets work finish first; none unless it says.
const requestedWaitMs = (payload: Record<string, unknown>) =>
  typeof payload.waitMs === "number" && payload.waitMs > 0 ? payload.waitMs : 0

// Longer than Hearth keeps a trial open, so this only ends one Hearth lost
// track of, by restarting partway through.
const PROXY_TRIAL_LIMIT = "5 minutes"

const expireProxyTrial = operation<string>()({
  name: "relay.proxy.trial.expire",
  locks: () => [exclusive(laneKeys.routes)],
  carriesOnWhilePaused: true,
  run: ({ input }) => relayOperation(() => lifecycle.stopProxyTrial(input)),
})

async function runProxyTrialStep(
  input: RelayProxyTrialInput
): Promise<string | null> {
  switch (input.step) {
    case "start": {
      if (input.automatic && !config.checksPublicRoute) {
        return "This Relay wasn't installed to look for a public route."
      }
      const problem = await lifecycle.startProxyTrial({
        answer: input.answer,
        id: input.id,
        upstreamTls: activeTls !== null,
      })
      if (problem) return problem
      forkRelayEffect(
        "relay.proxy.trial.expire",
        Effect.sleep(PROXY_TRIAL_LIMIT).pipe(
          Effect.andThen(
            runOperation(lanes, expireProxyTrial, input.id, { kind: "timer" })
          ),
          Effect.catch((cause) =>
            Effect.sync(() =>
              reportRelayError(cause, {
                operation: "relay.proxy.trial.expire",
              })
            )
          )
        )
      )
      return null
    }
    case "certificate":
      return lifecycle.requestProxyTrialCertificate(input.id)
    case "stop":
      await lifecycle.stopProxyTrial(input.id)
      return null
    case "commit": {
      const relayContainer = await reserveRelayRestart()
      const problem = await tapPromiseError(
        () => lifecycle.commitProxyTrial(input.id),
        restartFailed
      )
      if (problem) {
        restartFailed()
        return problem
      }
      // Its saved mode and running listener now differ, so it can't stay up.
      // Exiting has Docker's restart policy start it instead.
      restartRelayContainer(relayContainer, () => {
        process.kill(process.pid, "SIGTERM")
      })
      return null
    }
  }
}

function reserveRestart<A, E>(
  name: string,
  begin: Effect.Effect<A, E, RelayStateStore>
): Promise<A> {
  if (restarting) {
    return Promise.reject(new Error("This Relay is already restarting."))
  }
  restarting = true
  return runRelayEffect(
    name,
    systemUpdates.running().pipe(
      Effect.flatMap((updating): Effect.Effect<A, unknown, RelayStateStore> => {
        if (updating) {
          return Effect.fail(
            new Error("Wait for this Relay's update to finish.")
          )
        }
        restartReservation = restartWait.reserve()
        return begin
      }),
      Effect.onError(() => Effect.sync(restartFailed))
    )
  )
}
const filesystem = new FilesystemDriver(config)
const databaseBrowser = new DatabaseBrowser(filesystem)
const lifecycle = new LifecycleDriver(
  config,
  docker,
  bricks,
  databaseConnections,
  lanes,
  new WebCertificates({
    readLog: (since, onLine) =>
      runRelayEffect(
        "relay.certificates.traefikLog",
        relayEngine.containerLogLines(
          relayResourceNames(config).traefikContainer,
          { since: new Date(since).toISOString(), timeout: 30_000, tty: false },
          onLine
        )
      ),
    resolve: nameResolver(networkDnsQueries, () => config.gameHost),
    storePath: webCertificateStorePath(config),
  })
)
// Before anything reads a Tailscale stack.
await lifecycle.migrateTunnelMembers()
await lifecycle.relabelTunnels()
await lifecycle.removeRetiredInfrastructure()
lifecycle.useDatabaseContainers((databaseId) =>
  databases.containerOf(databaseId)
)
// A game server's container takes its addresses on its tailnets
// whenever it starts, its recovery starts included.
runtimeRecovery.useTailscaleAddresses((instanceId) =>
  lifecycle.reattachTailscaleMember(instanceTailscaleMemberId(instanceId))
)
// A database's container takes its addresses on its tailnets once
// a replacement's old one has let them go, and whenever it starts.
databases.useTailscaleAddresses((databaseId) =>
  lifecycle.reattachTailscaleMember(databaseTailscaleMemberId(databaseId))
)
// Databases opened to the internet (database-public.ts), before anything
// deploys a database again, which gives a public one its certificate.
const publicDatabases = new PublicDatabases({
  certificates: lifecycle.certificates,
  config,
  databases,
  engine: new DockerEngine(config.dockerSocket),
  hostPorts: lifecycle.hostPorts,
  proxy: lifecycle,
  state: startupCore.state,
})
await publicDatabases.load()
lifecycle.useDatabaseCertificates(publicDatabases.names())
databases.usePublicTls((databaseId) => publicDatabases.tls(databaseId))
databases.usePublicStatus((database) => publicDatabases.status(database))
// Before anything reads the databases, so none shows twice.
await databases.recoverReplacements()
await publicDatabases.removeStrayGates()
// What each queued change to a Tailscale stack planned its locks from, so it
// can tell, once it runs, whether the stack changed meanwhile.
const tunnelPlans = new WeakMap<object, string>()
// The ID each queued game server create will make, chosen as it arrives so
// it waits in the new server's lane.
const newInstanceIds = new WeakMap<object, string>()
const volumes = new RelayVolumes(
  config,
  new DockerEngine(config.dockerSocket),
  startupCore.state,
  () => lifecycle.hostDataDirectory()
)
// Before anything deploys: a Relay that stopped mid-deployment may have left
// the registry logins it was using.
await runRelayEffect(
  "relay.apps.registryLogins.clear",
  clearRegistryLogins(config.dataDirectory).pipe(
    Effect.catch((cause) =>
      Effect.logError("Could not remove old registry logins", cause)
    )
  )
)
const apps = new AppDriver(
  config,
  () => lifecycle.hostDataDirectory(),
  {
    hostPorts: lifecycle.hostPorts,
    routes: async (appId) =>
      lifecycle.appRoutePlan(
        await runRelayEffect(
          "relay.apps.routes",
          startupCore.state.listInstanceRoutes(appRouteOwner(appId))
        )
      ),
    reattachTailscale: (appId) =>
      lifecycle.reattachTailscaleMembers(
        (memberId) => appTailscaleMember(memberId)?.appId === appId
      ),
    tailscale: async (appId) =>
      (
        await lifecycle.tailscaleMemberships(
          (memberId) => appTailscaleMember(memberId)?.appId === appId
        )
      ).map((membership) => ({
        ...membership,
        service: appTailscaleMember(membership.memberId)!.service,
      })),
  },
  lanes,
  { allocations: docker.allocations, state: startupCore.state },
  databaseConnections,
  (dockerNames) =>
    runRelayEffect("relay.apps.volumes", volumes.idsByDockerName(dockerNames)),
  {
    absent: (ids) =>
      runRelayEffect("relay.apps.composeVolumes", volumes.idsMissing(ids)),
    ensure: (appId, appName, keys, named) =>
      runRelayEffect(
        "relay.apps.composeVolumes",
        volumes.composeVolumes(appId, appName, keys, named)
      ),
    id: composeVolumeId,
    settle: (appId, keys) =>
      runRelayEffect(
        "relay.apps.composeVolumes",
        volumes.settleComposeVolumes(appId, keys)
      ),
  },
  dockerCleanup,
  deploymentLogs
)
lifecycle.useAppServiceContainers(async (appId, service) => {
  await apps.get(appId)
  return (await apps.serviceContainer(appId, service))?.name ?? null
})
// Every member whose container lost an address on its tailnets
// takes it again: a container the Relay replaced but stopped before
// reattaching, or one Docker disconnected while the Relay was down.
await lifecycle.reattachTailscaleMembers(() => true)
const appFilesystem = new FilesystemDriver({
  ...config,
  rootDirectory: apps.rootDirectory,
})
// Saves overwrite host files in place, as editors do, so hard links and
// containers that bind-mount a file see the change.
const hostFilesystem = new FilesystemDriver(
  { ...config, rootDirectory: config.hostRootDirectory },
  { saveInPlace: true }
)
const hostFiles = new HostFiles(config)
const securityInventory = new SecurityInventory(config)
const hostPackages = new HostPackages(hostShell)
const hostDatabaseBrowser = new DatabaseBrowser(hostFilesystem)
async function hostFileRoot(id: string): Promise<FileRoot> {
  if (!config.hostAccess) throw new HostAccessDisabledError()
  if (id !== relayFileRootId(relayIdentity.id))
    throw new Error("Relay not found")
  return { id, directory: "." }
}
const appDatabaseBrowser = new DatabaseBrowser(appFilesystem)
// A volume opened through an App that owns or uses it. Its files are on the
// host, so they read and save as the host's do, confined to the volume.
async function appVolumeFileRoot(rootId: string): Promise<FileRoot> {
  const volume = appVolumeFromFileRoot(rootId)
  if (!volume) throw new Error("Volume not found")
  if (!(await hostFiles.ready())) {
    throw new Error("Mount this Relay's host files to open its volumes")
  }
  await apps.get(volume.appId)
  const mountpoint = await runRelayEffect(
    "relay.apps.volume.mountpoint",
    volumes.appVolumeMountpoint(volume.appId, volume.volumeId)
  )
  return { directory: relative("/", mountpoint), id: rootId }
}
const databaseDumpFilesystem = new FilesystemDriver({
  ...config,
  rootDirectory: databases.dumpDirectory,
})
// A helper left from when host access was on goes; one still in use has its
// sessions swept with the rest. Only the Relay itself sweeps: a CLI command
// runs beside it, often from one of those sessions.
if (!hostShell.enabled && cliArguments.length === 0) {
  forkPromise(() => desktop.remove())
  forkPromise(() => hostShell.remove())
}
if (cliArguments.length === 0)
  forkPromise(async () => {
    const [
      managedDatabases,
      managedApps,
      hostContainer,
      platformContainers,
      gameServerContainers,
    ] = await Promise.all([
      databases.list(),
      apps.list(),
      hostShell.enabled ? hostShell.runningContainer() : null,
      Promise.all(
        (["database", "cache", "proxy"] as const).map((target) =>
          runRelayEffect(
            "relay.platform.terminal.sweepTarget",
            platformManagedContainer({ config, engine: relayEngine }, target)
          )
        )
      ),
      docker.runningContainerIds(),
    ])
    await terminals.sweep([
      ...(hostContainer ? [hostContainer] : []),
      ...gameServerContainers,
      ...platformContainers.flatMap((container) =>
        container?.State.Running ? [container.Id] : []
      ),
      ...managedDatabases.flatMap((database) =>
        database.containerId && database.observedState === "running"
          ? [database.containerId]
          : []
      ),
      ...managedApps.flatMap((app) =>
        app.containers.flatMap((container) =>
          container.running ? [container.id] : []
        )
      ),
    ])
  })
// Resources frozen for their deletion are quieted again before anything
// else starts: Docker may have started one, or the Relay may have stopped
// between freezing one and quieting it. One that can't be quieted now stays
// frozen, and its deletion freezing it again tries once more.
await resourceFreezes.reapply((freeze, record) =>
  recoverPromise(
    () => quietFrozenResource(freeze, record, true),
    (error) => {
      console.warn(`Could not quiet ${freeze.kind} ${freeze.id}:`, error)
    }
  )
)
const databaseConnectionSnapshots = await docker.databaseConnectionSnapshots()
await databaseConnections.initialize(databaseConnectionSnapshots)
for (const snapshot of databaseConnectionSnapshots) {
  await runRelayEffect(
    "relay.startup.databaseConnections",
    Effect.tryPromise(() =>
      databaseConnections.reconcile(
        { id: snapshot.instanceId, kind: "instance" },
        [{ container: snapshot.service }]
      )
    ).pipe(
      Effect.catch((error) =>
        Effect.sync(() => {
          console.warn(
            `Could not restore database connections for ${snapshot.service}:`,
            error
          )
        })
      )
    )
  )
}
const startupProxySettings = await lifecycle.proxySettings()
lifecycle.hydrateProxySettings(startupProxySettings)
let activeTls = await runRelayEffect("relay.startup.tls", loadRelayTls(config))
const startup = { ...startupCore, tls: activeTls }
if (
  cliArguments[0] === "pair" ||
  cliArguments[0] === "hearth" ||
  cliArguments[0] === "platform"
) {
  await recoverPromise(() => runRelayCli(cliArguments), reportCliFailure)
  await disposeRelayRuntime()
  // With the code a command set, such as a join that didn't pair.
  process.exit()
}
// A Relay joining Hearth pairs through the join's own invitation, so it
// makes and prints none of its own.
let initialPairing: InitialPairingResult = config.join
  ? { invitation: null, kind: "none" }
  : await runRelayEffect(
      "relay.startup.pairing",
      initializePairing({
        config,
        identity: relayIdentity,
        state: startup.state,
        tls: startup.tls,
      })
    )
if (initialPairing.kind === "automatic") {
  console.log(
    "Automatic Relay pairing is pending; the bootstrap token has been redacted."
  )
} else if (initialPairing.invitation) {
  console.log(renderPairingInvitation(initialPairing.invitation))
}
if (
  platformStartup.state &&
  initialPairing.kind === "automatic" &&
  initialPairing.invitation
) {
  await runRelayEffect(
    "relay.startup.platform.owner",
    addOwnerInvitation(
      config.dataDirectory,
      initialPairing.invitation.envelope.invitationId
    )
  )
}
if (platformStartup.state?.phase === "installing") {
  console.log(
    `Kiln is installing. Once Hearth is up, create its administrator at:\n  ${platformSetupUrl(platformStartup.state)}`
  )
}
await lifecycle.initializeProxy(
  await loadStartupWebRoutes(),
  startupProxySettings
)
let tailscaleFirewallError: string | null = null
const reconcileTailscaleFirewalls = Effect.tryPromise({
  try: () => lifecycle.reconcileTunnelFirewalls(),
  catch: (cause) => cause,
}).pipe(
  Effect.matchEffect({
    onFailure: (cause) =>
      Effect.sync(() => {
        const message = cause instanceof Error ? cause.message : "unknown error"
        if (message !== tailscaleFirewallError) {
          console.error(
            "Relay could not restore Tailscale forwarding rules",
            cause
          )
          tailscaleFirewallError = message
        }
      }),
    onSuccess: () =>
      Effect.sync(() => {
        if (tailscaleFirewallError) {
          console.log("Relay restored Tailscale forwarding rules")
          tailscaleFirewallError = null
        }
      }),
  })
)
await runRelayEffect(
  "relay.tailscale.reconcileFirewalls.initial",
  reconcileTailscaleFirewalls
)
// Control revocations run this immediately. The same operation drains
// CLI revocations and interrupted work, including while the Relay is paused.
const drainStorageRevocations = revokeStorage(
  config,
  relayEngine,
  () => lifecycle.hostDataDirectory(),
  startup.state
)
const removeStorageGrants = operation<void>()({
  name: "relay.storage.revoke",
  locks: () => [exclusive(laneKeys.storage)],
  carriesOnWhilePaused: true,
  run: () => drainStorageRevocations,
})
const storageRevocationFiber = forkRelayEffect(
  "relay.storage.revocations",
  Effect.gen(function* () {
    let failures = 0
    for (;;) {
      const result = yield* Effect.result(
        startup.state.storageRevocations().pipe(
          Effect.flatMap((pending) =>
            pending.length
              ? runOperation(lanes, removeStorageGrants, undefined, {
                  kind: "timer",
                })
              : Effect.void
          )
        )
      )
      if (Result.isSuccess(result)) failures = 0
      else if (++failures === 1 || failures % 60 === 0)
        reportRelayError(result.failure, { operation: "relay.storage.revoke" })
      yield* Effect.sleep("5 seconds")
    }
  })
)
const tailscaleFirewallFiber = forkRelayEffect(
  "relay.tailscale.reconcileFirewalls",
  Effect.sleep("10 seconds").pipe(
    Effect.andThen(reconcileTailscaleFirewalls),
    Effect.forever
  )
)
// A server being recreated stays in snapshots as it was, so it doesn't
// vanish from Hearth while its container is replaced.
const retainedInstances = new Map<string, RelayInstance>()
const snapshotHub = new RelaySnapshotHub(relaySnapshot)
// Keep one shared snapshot sampler active so crash recovery does not depend on
// a Hearth control connection. Interactive readers reuse the same cached loop.
// It also samples the Relay's own memory for its metrics, reported once a
// minute.
snapshotHub.subscribe(reportRelayMemoryMetrics, false)
// Apps' and databases' usage, sampled as game servers' are, on the same
// loop, so their history covers the same minutes.
const workloadHealth = new WorkloadHealth(config, relayEngine, (appId) =>
  apps.deploying(appId)
)
const workloadResources = new WorkloadResources(config, relayEngine, (listed) =>
  workloadHealth.observe(listed)
)
snapshotHub.subscribe(() => workloadResources.tick(), false)
const provisioningManager = await runRelayEffect(
  "relay.startup.provisioning",
  ProvisioningManager.make({
    adapters: {
      app: appProvisioning(apps),
      database: databaseProvisioning(databases),
      server: serverProvisioning({
        deploymentLogs,
        lifecycle,
        refreshSnapshot: () => snapshotHub.refresh(),
        state: startupCore.state,
      }),
    },
    capacity: hostProvisioningCapacity(),
    lanes,
    restartWait,
  })
)
const logDrain = new LogDrain(config, relayEngine, {
  host: hostShell,
  hostDataDirectory: () => lifecycle.hostDataDirectory(),
  lanes,
  relayName: () => relayIdentity.name,
})
const logDrainFiber = forkRelayEffect("relay.log-drain", logDrain.run())
const kilnWatch = new KilnWatch(config, {
  lookAtAddress,
  lookAtHearth: () =>
    platformTargetContainer({ config, engine: relayEngine }, "hearth").pipe(
      Effect.map((container) =>
        lookAtContainer(container, config.mode === "platform")
      ),
      Effect.catch(() =>
        Effect.succeed({
          answered: false,
          detail: "Docker didn't answer",
          state: "unknown" as const,
        })
      )
    ),
  paused: () => lanes.paused,
  send: sendSealedPush,
})
const kilnWatchFiber = forkRelayEffect("relay.kiln-watch", kilnWatch.run())
const provisioningFiber = forkRelayEffect(
  "relay.provisioning.worker",
  provisioningManager.run()
)
const backupManager = await runRelayEffect(
  "relay.startup.backups",
  BackupManager.make({
    apps: {
      isRunning: async (appId) =>
        (await apps.get(appId)).containers.some(
          (container) => container.running
        ),
      start: async (appId) => {
        await apps.action({ action: "start", appId })
      },
      stop: async (appId) => {
        await apps.action({ action: "stop", appId })
      },
      volumes: (appId) =>
        runRelayEffect("relay.apps.volumes", volumes.appVolumeIds(appId)),
    },
    config,
    databases,
    fences: restoreFences,
    restartWait,
    hostDataDirectory: () => lifecycle.hostDataDirectory(),
    lanes,
    repositoryAccess: (request) =>
      askHearthForRepositoryAccess(
        (...ask) => controlSocket.requestClients(...ask),
        request
      ),
    volumes,
    findInstance: (instanceId) => docker.findInstance(instanceId),
    isInstanceStopped: async (instanceId) => {
      const instance = (await docker.inspectInstances()).find(
        (candidate) => candidate.id === instanceId
      )
      return (
        instance?.observedState === "stopped" &&
        instance.desiredState === "stopped"
      )
    },
  })
)
const backupFiber = forkRelayEffect("relay.backups.worker", backupManager.run())
// What is copied between Relays: artifacts this Relay packs for others, and
// pulls it makes from them. A game server's, an App's and the host's files
// are packed as they are; a database is packed as its dump, and a volume as
// the archive a backup of it is.
const transferRoot: TransferRootResolver = async (rootId) => {
  const locks = (lockedId: string) => ({
    installLocks: transferInstallLocks(lockedId),
    packLocks: transferPackLocks(lockedId),
  })
  if (isRelayFileRoot(rootId)) {
    return fileTransferRoot(
      hostFilesystem,
      await hostFileRoot(rootId),
      locks(rootId)
    )
  }
  // A volume is copied whole: as an App's, which only that App's may be,
  // or as the Relay's.
  const appVolume = appVolumeFromFileRoot(rootId)
  const volumeId = appVolume?.volumeId ?? volumeIdFromTransferRoot(rootId)
  if (volumeId !== null) {
    return volumeTransferRoot(
      { config, engine: relayEngine, volumes },
      { appId: appVolume?.appId ?? null, volumeId },
      locks(rootId)
    )
  }
  const appId = appIdFromFileRoot(rootId)
  if (appId) {
    return fileTransferRoot(
      appFilesystem,
      await apps.fileRoot(appId),
      locks(rootId)
    )
  }
  const databaseId = databaseIdFromFileRoot(rootId)
  if (databaseId !== null) {
    return databaseTransferRoot(databases, databaseId, locks(rootId))
  }
  const root = await requiredFileRoot(rootId)
  return fileTransferRoot(filesystem, root, locks(root.id))
}
const transferSources = new TransferSources({
  directory: join(config.dataDirectory, "transfers", "outgoing"),
  lanes,
  resolveRoot: transferRoot,
})
const transferPulls = new TransferPulls({
  directory: join(config.dataDirectory, "transfers", "incoming"),
  identity: relayIdentity,
  lanes,
  resolveRoot: transferRoot,
  restartWait,
})
if (cliArguments.length === 0) {
  await runRelayEffect(
    "relay.startup.transfers",
    Effect.all([transferSources.load(), transferPulls.load()], {
      concurrency: 2,
      discard: true,
    })
  )
}
const transferSweepFiber = forkRelayEffect(
  "relay.transfers.sweep",
  Effect.sleep("1 hour").pipe(
    Effect.andThen(transferSources.sweep()),
    Effect.ignore,
    Effect.forever
  )
)
// A minute after starting, then hourly, and sooner while the disk is
// nearly full. A pass after a Relay's own update finds its helper still
// running, and leaves what the update left to the next.
const dockerCleanupFiber = forkRelayEffect(
  "relay.docker.cleanup",
  dockerCleanup.run()
)
// Every power change to a game server, App, or database, whoever asks.
const power = new ResourcePower({
  adapters: {
    // Whoever changes an App's power, a person or a schedule, overrides the
    // start a stopped backup owes it (`notePowerChange`).
    app: async (appId, action) => {
      await notePowerChange(appId)
      return apps.action({ action, appId })
    },
    database: (databaseId, action) => databases.action({ action, databaseId }),
    instance: runInstancePower,
    tunnel: (tunnelId, action) => lifecycle.runTunnelAction(tunnelId, action),
  },
  lanes,
  // A schedule's power step takes what the same request from Hearth would:
  // an App's start also holds the volumes it mounts.
  locks: async (kind, id, action) =>
    (await controlRequestLocks(
      "instance.action",
      { action, id, kind },
      resolveInstanceReference,
      (appId) =>
        runRelayEffect("relay.apps.volumes", volumes.appVolumeIds(appId)),
      undefined,
      (frozenKind, frozenId) => lanes.isFrozen(frozenKind, frozenId)
    )) ?? [],
  replacements: { app: (appId) => apps.replacements(appId) },
})
// One-off commands in an App's service or a database's container.
const containerCommands = new ContainerCommands({
  apps,
  databases,
  engine: relayEngine,
  lanes,
})
const scheduleManager = await ScheduleManager.make({
  takeBackups: (inputs, dueAt) =>
    runRelayEffect(
      "relay.schedules.backup.enqueue",
      backupManager.takeScheduled(inputs, dueAt)
    ),
  findInstance: (instanceId) => docker.findInstance(instanceId),
  findVolume: (volumeId) =>
    runRelayEffect("relay.schedules.volume", volumes.find(volumeId)),
  forkEffect: (name, effect) => forkRelayEffect(name, effect),
  getBackup: (taskId) =>
    runRelayEffect("relay.schedules.backup.get", backupManager.get(taskId)),
  listAppIds: async () => new Set((await apps.list()).map(({ id }) => id)),
  listDatabaseIds: async () =>
    new Set((await databases.list()).map((database) => database.id)),
  platformTargetId: () => config.installationId ?? relayIdentity.id,
  relayId: relayIdentity.id,
  takeBucketBackups: (request) =>
    askHearthForBucketBackups(
      (...ask) => controlSocket.requestClients(...ask),
      request
    ),
  reportError: (message, cause) => {
    reportRelayError(
      cause instanceof Error ? cause : new Error(message, { cause }),
      { operation: "schedule.occurrence" }
    )
  },
  isPaused: () => lanes.paused,
  powerIntent: (kind, id) => power.intent(kind, id),
  runContainerCommand: (target, command) =>
    containerCommands.run(target, command),
  // A schedule's own steps don't count as someone changing the target's
  // power; a later step only runs while nobody else has.
  runPower: (kind, id, action, powerIntent) =>
    power.scheduled(kind, id, action, powerIntent),
  sendConsoleCommand: (instanceId, command) =>
    inLane(
      {
        label: "schedule.console.write",
        locks: instanceLifecycleLocks(instanceId),
      },
      async () => {
        const instance = await docker.findInstance(instanceId)
        if (!instance) throw new Error("Instance not found")
        await docker.sendCommand(instance, command)
      }
    ),
  stateDirectory: `${config.dataDirectory}/schedules`,
  state: startup.state.schedules,
})
const scheduleFiber = forkRelayEffect(
  "relay.schedules.worker",
  scheduleManager.run()
)
// Every direct transfer the Relay serves draws from one gate.
const transferGate = new TransferGate()
const backupDownloads = backupLinks({
  config,
  gate: transferGate,
  identity: relayIdentity,
  state: startup.state,
})
const peerTransfers = peerTransferRoute({
  gate: transferGate,
  identity: relayIdentity,
  sources: transferSources,
  state: startup.state,
})

async function loadStartupWebRoutes() {
  const { initialized, persisted } = await runRelayEffect(
    "relay.startup.webRoutes",
    Effect.gen(function* () {
      const initialized = yield* startup.state.getMetadata(
        WEB_ROUTE_RECOVERY_METADATA_KEY
      )
      const persisted = yield* startup.state.listWebRoutes()
      return { initialized, persisted }
    })
  )
  if (initialized) return persisted

  // Labels are a last-applied recovery snapshot, not a second live source of
  // truth. Only import them for a fresh database so stale labels cannot undo a
  // normal route edit that is still waiting for container recreation.
  const snapshots = await docker.webRouteLabelSnapshots()
  const plan = planWebRouteRecovery(persisted, snapshots)
  for (const warning of plan.warnings) {
    console.warn(`Skipped web route recovery label: ${warning}`)
  }
  await runRelayEffect(
    "relay.startup.webRouteRecovery",
    Effect.gen(function* () {
      for (const recovery of plan.recoveries) {
        yield* startup.state.replaceInstanceRoutes(
          recovery.instanceId,
          recovery.routes
        )
      }
      yield* startup.state.setMetadata(
        WEB_ROUTE_RECOVERY_METADATA_KEY,
        String(Date.now())
      )
    })
  )
  const recoveredCount = plan.recoveries.reduce(
    (count, recovery) => count + recovery.routes.length,
    0
  )
  if (recoveredCount > 0) {
    console.log(
      `Recovered ${recoveredCount} web route${recoveredCount === 1 ? "" : "s"} from Ember container labels.`
    )
  }
  return runRelayEffect(
    "relay.startup.webRoutes.recovered",
    startup.state.listWebRoutes()
  )
}

// A command's failure as its message alone: Node's report of an uncaught
// error leads with the bundled line that threw, longer than a pipe carries
// before the Relay exits, so the installer would never see why.
function reportCliFailure(cause: unknown): void {
  console.error(
    `Error: ${cause instanceof Error ? cause.message : String(cause)}`
  )
  process.exitCode = 1
}

async function runPlatformRestore(
  arguments_: ReadonlyArray<string>
): Promise<void> {
  const source = arguments_.find((argument) => !argument.startsWith("--"))
  if (!source) {
    throw new Error(
      "Usage: kiln-relay platform restore <backup> [--move] [--without-undo]; a recovery code it needs is read from standard input"
    )
  }
  const restored = await runRelayEffect(
    "relay.cli.platform.restore",
    Effect.gen(function* () {
      const state = yield* RelayStateStore
      // Which Kiln runs beside it, where this Relay didn't install it.
      yield* loadInstallationId(config, state)
      return yield* restorePlatform({
        config,
        engine: new DockerEngine(config.dockerSocket),
        move: arguments_.includes("--move"),
        print: (text) => console.log(text),
        recoveryCode: readRecoveryCode,
        source,
        state,
        withoutUndo: arguments_.includes("--without-undo"),
      })
    })
  )
  console.log(
    restored
      ? "Hearth starts as the Relay next checks Kiln's services"
      : "Start Hearth again where it's deployed"
  )
}

async function runRelayCli(arguments_: ReadonlyArray<string>): Promise<void> {
  const [resource, command = resource === "pair" ? "create" : "list"] =
    arguments_
  if (resource === "platform" && command === "pair") {
    // An invitation for the installed Hearth, such as one restored onto a
    // new host, which then manages Kiln's services as the original did.
    const invitation = await runRelayEffect(
      "relay.cli.platform.pair",
      Effect.gen(function* () {
        const created = yield* createPairingInvitation({
          config,
          identity: relayIdentity,
          role: "full_access",
          state: startup.state,
          tls: startup.tls,
        })
        yield* addOwnerInvitation(
          config.dataDirectory,
          created.envelope.invitationId
        )
        return created
      })
    )
    console.log(renderPairingInvitation(invitation))
    return
  }
  if (resource === "platform" && command === "set") {
    await runRelayEffect(
      "relay.cli.platform.set",
      setPlatformSetting(
        arguments_.slice(2),
        { config, engine: relayEngine },
        (text) => console.log(text)
      )
    )
    return
  }
  if (resource === "platform") {
    await runRelayEffect(
      "relay.cli.platform",
      runPlatformCli(arguments_, { config, engine: relayEngine }, (text) =>
        console.log(text)
      )
    )
    return
  }
  if (resource === "pair" && command === "create") {
    const role = arguments_.includes("--read-only")
      ? "read_only"
      : "full_access"
    const invitation = await runRelayEffect(
      "relay.cli.pair.create",
      Effect.gen(function* () {
        const created = yield* createPairingInvitation({
          config,
          identity: relayIdentity,
          role,
          state: startup.state,
          tls: startup.tls,
        })
        const initialized = yield* startup.state.getMetadata(
          "networking_initial_invitation"
        )
        if (!initialized) {
          yield* startup.state.setMetadata(
            "networking_initial_invitation",
            JSON.stringify({
              createdAt: Date.now(),
              invitationId: created.envelope.invitationId,
              kind: "cli",
            })
          )
        }
        return created
      })
    )
    console.log(renderPairingInvitation(invitation))
    console.log(
      `Created ${role} invitation ${invitation.envelope.invitationId}; its token was displayed only in this terminal.`
    )
    return
  }
  if (resource === "pair" && command === "join") {
    // The installer asks this first, to tell an older Relay from one that
    // can join.
    if (arguments_[2] === "--check") {
      console.log("This Relay can join a Kiln from a join link.")
      return
    }
    const link = decodeRelayJoinLink(
      requiredCliArgument(arguments_[2], "join link")
    )
    if (!link) {
      throw new Error("That isn't a join link from Hearth's Add Relay dialog")
    }
    const outcome = await runRelayEffect(
      "relay.cli.pair.join",
      runRelayJoin(
        {
          config,
          identity: relayIdentity,
          link,
          state: startup.state,
          tls: startup.tls,
          // The Relay server, running beside this command.
          wakeDials: sendDialWake(dialWakePath(config.dataDirectory)).pipe(
            Effect.asVoid
          ),
        },
        (event) => console.log(describeRelayJoinEvent(event, link.hearthOrigin))
      )
    )
    if (outcome !== "paired") process.exitCode = 1
    return
  }
  if (resource === "pair" && command === "list") {
    const invitations = await runRelayEffect(
      "relay.cli.pair.list",
      startup.state.listInvitations(Date.now())
    )
    console.log(
      JSON.stringify(
        invitations.map(
          ({ tokenHash: _tokenHash, ...invitation }) => invitation
        ),
        null,
        2
      )
    )
    return
  }
  if (resource === "pair" && command === "revoke") {
    const invitationId = requiredCliArgument(arguments_[2], "invitation ID")
    const revoked = await runRelayEffect(
      "relay.cli.pair.revoke",
      startup.state.revokeInvitation(invitationId, Date.now())
    )
    console.log(revoked ? `Revoked ${invitationId}` : "Invitation not found")
    return
  }
  if (resource === "hearth" && command === "list") {
    const clients = await runRelayEffect(
      "relay.cli.hearth.list",
      startup.state.listClients()
    )
    console.log(
      JSON.stringify(
        clients.map(({ publicKey: _publicKey, ...client }) => client),
        null,
        2
      )
    )
    return
  }
  if (resource === "hearth" && command === "revoke") {
    const clientId = requiredCliArgument(arguments_[2], "client ID")
    const revoked = await runRelayEffect(
      "relay.cli.hearth.revoke",
      startup.state.revokeClient(clientId, Date.now())
    )
    console.log(revoked ? `Revoked ${clientId}` : "Hearth client not found")
    return
  }
  throw new Error(
    "Usage: kiln-relay pair create|list|revoke; kiln-relay pair join <link>; or kiln-relay hearth list|revoke"
  )
}

function requiredCliArgument(
  value: string | undefined,
  description: string
): string {
  if (!value?.trim()) throw new Error(`Missing ${description}`)
  return value.trim()
}

const requestHandler = (
  request: IncomingMessage,
  response: ServerResponse
): void => {
  // Route handlers below parse the target with `new URL()`; reject what it
  // cannot parse (e.g. `//%`) before they run.
  if (!requestUrl(request)) {
    json(response, 400, {
      error: "Invalid request target",
      code: "invalid_request",
    })
    return
  }
  Effect.runFork(
    relayOperation(async () => {
      if (handleHealthRequest(request, response)) return
      if (trustProbe(request, response)) return
      if (proxyTrialProbe(request, response)) return
      if (bootstrapDiscovery(request, response)) return
      if (await pairingRequest(request, response)) return
      if (await backupDownloads.handleRequest(request, response)) return
      if (await peerTransfers.handleRequest(request, response)) return
      if (await browserSocket.handleRequest(request, response)) return
      json(response, 426, {
        error: "Relay control operations require a WebSocket transport",
        code: "websocket_required",
      })
    }).pipe(
      Effect.catch((cause) =>
        Effect.sync(() => {
          if (cause instanceof RelayPairingError) {
            json(response, 401, { error: cause.message, code: cause.code })
            return
          }
          reportRelayError(cause, {
            operation: normalizedRequestOperation(request),
          })
          console.error(cause)
          json(response, 500, {
            error: cause.message,
            code: "internal_error",
          })
        })
      )
    )
  )
}

const server = activeTls
  ? createHttpsServer(
      { cert: activeTls.certificatePem, key: activeTls.keyPem },
      requestHandler
    )
  : createHttpServer(requestHandler)

async function renameRelay(name: string) {
  relayIdentity = await runRelayEffect(
    "relay.control.rename",
    renameRelayIdentity(config, relayIdentity, name)
  )
  config.nodeName = relayIdentity.name
  config.nodeId = relayIdentity.id
}

const controlSocket = attachControlSocket({
  adoptInstallationId: (installationId) =>
    recoverPromise(
      () =>
        runRelayEffect(
          "relay.installation.adopt",
          adoptInstallationId(config, startup.state, installationId)
        ),
      (cause) => {
        reportRelayError(cause, { operation: "relay.installation.adopt" })
      }
    ),
  adoptRelayName: (name) =>
    recoverPromise(
      async () => {
        if (name.trim() === relayIdentity.name) return
        await renameRelay(name)
        // Not awaited: this runs under the connection's authentication
        // deadline, and a snapshot waits on Docker.
        forkPromise(
          () => snapshotHub.refresh(),
          (cause) => {
            reportRelayError(cause, { operation: "relay.name.adopt" })
          }
        )
      },
      (cause) => {
        reportRelayError(cause, { operation: "relay.name.adopt" })
      }
    ),
  identifyHearth: (claim) => {
    // A Relay that installed Kiln knows its containers already.
    if (platformStartup.state) return
    forkPromise(
      () =>
        runRelayEffect(
          "relay.platform.identifyHearth",
          Effect.gen(function* () {
            const saved = yield* identifyHearth(
              relayEngine,
              config,
              startup.state,
              claim
            )
            if (saved) yield* refreshExternalPlatform
          })
        ),
      (cause) => {
        reportRelayError(cause, { operation: "relay.platform.identifyHearth" })
      }
    )
  },
  beforeRun: (request) => {
    if (request.operation === "app.delete") {
      const appId = lockFields(request.payload).appId
      if (typeof appId === "string") apps.abortDeployment(appId)
    }
  },
  execute: executeControlRequest,
  // Which import each Hearth's protection of volumes counts is its current
  // connection's.
  clientConnected: (clientId, connectionId) =>
    volumes.clientConnected(clientId, connectionId),
  identity: relayIdentity,
  journalId: startup.journalId,
  initialSnapshot: () => snapshotHub.read(),
  lanes,
  requestLocks: (request) =>
    controlRequestLocks(
      request.operation,
      request.operation === "instance.create"
        ? { instanceId: plannedInstanceId(request) }
        : lockFields(request.payload),
      resolveInstanceReference,
      (appId) =>
        runRelayEffect("relay.apps.volumes", volumes.appVolumeIds(appId)),
      async (stackId) => {
        const plan = await lifecycle.tunnelPlan(stackId)
        tunnelPlans.set(request, plan.basis)
        return plan.bindings
      },
      (kind, id) => lanes.isFrozen(kind, id)
    ),
  runEffect: (effect) => runRelayEffect("relay.control.state", effect),
  dialIssue: (clientId) => controlDials.issueFor(clientId),
  hearthDisconnected: (clientId) => controlDials.hearthDisconnected(clientId),
  saveDial: (clientId, url) => {
    controlDials.save(clientId, url)
  },
  server,
  state: startup.state,
  subscribeSnapshots: (listener) =>
    snapshotHub.subscribe(({ snapshot }) => listener(snapshot), false),
})
// The control connections this Relay opens to Hearths that asked for one.
const controlDials = startControlDials({
  adopt: controlSocket.adoptDialed,
  state: startup.state,
  // Only the Relay itself listens; a command never takes its socket.
  ...(cliArguments.length === 0
    ? { wakePath: dialWakePath(config.dataDirectory) }
    : {}),
})
rejectMalformedUpgrades(server)
desktop.attachServer(server)
const browserSocket = attachBrowserSocket({
  config,
  gate: transferGate,
  hostFiles: { filesystem: hostFilesystem, root: hostFileRoot },
  appFiles: {
    filesystem: appFilesystem,
    root: (appId) => apps.fileRoot(appId),
  },
  appVolumeFiles: { filesystem: hostFilesystem, root: appVolumeFileRoot },
  databaseFiles: {
    filesystem: databaseDumpFilesystem,
    root: (databaseId) => databases.dumpFileRoot(databaseId),
  },
  consoleSources: consoleSources(
    docker,
    databases,
    apps,
    () => ({
      containerId: relayContainerId(),
      id: config.nodeId,
    }),
    {
      authorize: requirePlatformReader,
      container: async (target) =>
        (
          await runRelayEffect(
            "relay.platform.console",
            platformTargetContainer(platformReadContext(), target)
          )
        )?.Id ?? null,
    },
    (id, component) => lifecycle.tunnelContainerName(id, component),
    (databaseId) => publicDatabases.gateContainer(databaseId)
  ),
  docker,
  filesystem,
  identity: relayIdentity,
  lanes,
  onConsoleStop: (instanceId) => power.changed("instance", instanceId),
  runEffect: (effect) => runRelayEffect("relay.browser.state", effect),
  server,
  state: startup.state,
  subscribeSnapshots: (listener) => snapshotHub.subscribe(listener),
  workloadUsage: (kind, id, history) =>
    workloadResources.usage(kind, id, history),
})
// SFTP starts after the capacity metrics, which count no connections until
// then.
let sftpConnections = (): number => 0
// How full the Relay's shared capacity is, for its metrics.
const capacityMetricsFiber = forkRelayEffect(
  "relay.capacity.metrics",
  sampleRelayCapacity(
    () => config.nodeId,
    () => ({
      control: controlSocket.capacity(),
      filesystems: [
        { filesystem: "instances", capacity: filesystem.capacity() },
        { filesystem: "apps", capacity: appFilesystem.capacity() },
        { filesystem: "host", capacity: hostFilesystem.capacity() },
      ],
      terminals: terminals.capacity(),
      transfers: browserSocket.activeTransfers(),
      connections: {
        control: controlSocket.connections(),
        browser: browserSocket.connections(),
        sftp: sftpConnections(),
      },
      consoles: browserSocket.consoleBuffers(),
    })
  )
)
// What the node and its containers spend, for its metrics.
const nodeMetricsFiber = forkRelayEffect(
  "relay.node.metrics",
  sampleNodeMetrics(
    () => config.nodeId,
    relayEngine,
    config,
    docker.allocations
  )
)
// The ceiling on what the node's workloads use together.
const workloadSliceFiber = forkRelayEffect(
  "relay.workload-slice",
  new WorkloadSlice(
    config,
    relayEngine,
    hostShell,
    docker.allocations,
    lanes
  ).reconcile()
)
const containerEventsFiber = forkRelayEffect(
  "relay.container.events",
  watchContainerEvents(() => config.nodeId, relayEngine, config)
)
// What kind of machine the node is, for its metrics.
const hostInfoFiber = forkRelayEffect(
  "relay.host.info",
  reportHostInfo(
    () => config.nodeId,
    relayEngine,
    config,
    systemUpdates.ownUpdateChannel()
  )
)
let startingSftpServer: Awaited<ReturnType<typeof attachSftpServer>> | null =
  null
let healthServer: HttpServer | null = null
const sftpServer = await Effect.runPromise(
  relayOperation(() =>
    attachSftpServer({
      // Resolve the role the same way the control and browser sockets do, so
      // a full-access Hearth paired before an action existed still has it.
      clientActions: async (clientId) => {
        const client = await runRelayEffect(
          "relay.sftp.clientGrant",
          startup.state.findClientById(clientId)
        )
        return client ? actionsForRole(client.role, client.actions) : []
      },
      config,
      control: controlSocket,
      docker,
      lanes,
    })
  ).pipe(
    Effect.tap((sftp) =>
      Effect.sync(() => {
        startingSftpServer = sftp
        sftpConnections = sftp.connections
      })
    ),
    Effect.tap(() =>
      relayOperation(() => lifecycle.assertPrivateProxyListener())
    ),
    Effect.tap(() => listenRelayServerEffect(server, config.port, config.host)),
    // Start the Docker healthcheck listener only once the main listener is up,
    // so "healthy" keeps meaning the Relay is serving.
    Effect.tap(() =>
      listenRelayHealthServerEffect(config.healthPort).pipe(
        Effect.tap((listening) =>
          Effect.sync(() => {
            healthServer = listening
          })
        )
      )
    ),
    Effect.onError(() =>
      Effect.sync(() => {
        storageRevocationFiber.interruptUnsafe()
        logDrainFiber.interruptUnsafe()
        kilnWatchFiber.interruptUnsafe()
        tailscaleFirewallFiber.interruptUnsafe()
        capacityMetricsFiber.interruptUnsafe()
        nodeMetricsFiber.interruptUnsafe()
        containerEventsFiber.interruptUnsafe()
        hostInfoFiber.interruptUnsafe()
        workloadSliceFiber.interruptUnsafe()
        operationPruneFiber.interruptUnsafe()
        backupFiber.interruptUnsafe()
        transferSweepFiber.interruptUnsafe()
        dockerCleanupFiber.interruptUnsafe()
        provisioningFiber.interruptUnsafe()
        scheduleFiber.interruptUnsafe()
        scheduleManager.close()
        lifecycle.close()
        snapshotHub.close()
      }).pipe(
        Effect.andThen(
          Effect.all(
            [
              cleanupOperation("control dials", () => controlDials.close()),
              cleanupOperation("control socket", () => controlSocket.close()),
              cleanupOperation("browser socket", () => browserSocket.close()),
              cleanupOperation("SFTP server", () =>
                startingSftpServer
                  ? startingSftpServer.close()
                  : Promise.resolve()
              ),
              cleanupOperation("Effect runtime", disposeRelayRuntime),
            ],
            { concurrency: 5, discard: true }
          )
        )
      )
    )
  )
)
startingSftpServer = null
console.log(
  `Relay ${relayIdentity.id} (${relayIdentity.name}) listening on ${activeTls ? "https" : "http"}://${config.host}:${config.port}`
)
console.log(
  `Discovering ${config.managedLabel} containers in ${config.rootDirectory}`
)
const tlsRefreshFiber = forkRelayEffect(
  "relay.tls.refreshLoop",
  tlsRefreshLoop()
)
// Started with a join link, the Relay announces itself to that Hearth until
// someone there confirms it (effect/join.ts).
const joining = config.join && Redacted.value(config.join)
const joinFiber = joining
  ? forkRelayEffect(
      "relay.join",
      runRelayJoin(
        {
          config,
          identity: relayIdentity,
          link: joining,
          state: startup.state,
          tls: startup.tls,
          wakeDials: Effect.sync(() => {
            controlDials.wake()
          }),
        },
        (event) =>
          console.log(describeRelayJoinEvent(event, joining.hearthOrigin))
      ).pipe(
        Effect.catch((error) =>
          Effect.sync(() => {
            console.error(error.message)
          })
        )
      )
    )
  : null
// The last pass over Kiln's services, reported in snapshots and to Hearth.
let platformPass: PlatformPassResult = {
  blocked: false,
  issue: null,
  state: platformStartup.state,
}
// Without platform mode: whether Hearth runs beside this Relay anyway.
let externalPlatform = false
// Looks again, refreshing snapshots when that changed.
const refreshExternalPlatform = Effect.suspend(() =>
  externalPlatformPresent(relayEngine, config)
).pipe(
  Effect.tap((present) =>
    Effect.sync(() => {
      if (present !== externalPlatform) {
        externalPlatform = present
        void snapshotHub.refresh()
      }
    })
  )
)
const platformContext: PlatformContext = {
  attachRelay: true,
  beforeHearth: Effect.suspend(() => ensurePlatformInvitation()),
  config,
  engine: relayEngine,
}
// Starts bundled Traefik for Hearth, or joins it to Kiln's network, after a
// platform pass. It changes the routes and reads Kiln's services.
const repairPlatformEdge = operation<void>()({
  name: "relay.platform.edge",
  locks: () => [exclusive(laneKeys.routes), shared(laneKeys.platform)],
  run: () =>
    Effect.tryPromise(() => lifecycle.reconcilePlatformEdge()).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Traefik couldn't serve Hearth", cause)
      )
    ),
})

// Keeps each public database where it should be: open once its name has its
// certificate, given the certificate again once it's renewed. Each in its
// own turn on the database's lane; Traefik's routes follow which names are
// public in theirs.
const reconcilePublicDatabase = operation<string>()({
  name: "relay.database.public",
  locks: ({ input }) => databaseLocks(input),
  run: ({ input }) =>
    Effect.tryPromise(() => publicDatabases.reconcile(input)).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("A public database couldn't open", cause)
      )
    ),
})
let publicDatabaseNames = ""
const followPublicDatabaseNames = operation<void>()({
  name: "relay.database.public.names",
  locks: () => [exclusive(laneKeys.routes)],
  run: () =>
    Effect.tryPromise(async () => {
      const names = publicDatabases.names()
      await lifecycle.configureDatabaseCertificates(names)
      publicDatabaseNames = JSON.stringify(names)
    }),
})

const platformFiber = forkRelayEffect("relay.platform", platformLoop())
const publicDatabaseFiber = forkRelayEffect(
  "relay.databases.public",
  publicDatabaseLoop()
)
// See web-certificates.ts.
const certificateFiber = forkRelayEffect(
  "relay.certificates",
  certificateLoop()
)

// The last restore Hearth asked for, which may still run.
let kilnRestoreFiber: ReturnType<typeof forkRelayEffect> | null = null

let shutdownStarted = false
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    if (shutdownStarted) return
    shutdownStarted = true
    void shutdownRelay(signal)
  })
}

async function pairingRequest(
  request: IncomingMessage,
  response: ServerResponse
): Promise<boolean> {
  const method = request.method ?? "GET"
  const url = new URL(request.url ?? "/", "http://relay")
  if (method !== "POST" || url.pathname !== "/v1/pair") return false
  const result = await runRelayEffect(
    "relay.pairing.enroll",
    Effect.gen(function* () {
      const input = yield* Effect.tryPromise(() => readJson(request))
      const pairing = yield* decodePairingRequest(input)
      return yield* pairHearth({
        bootstrapToken: config.bootstrapToken,
        identity: relayIdentity,
        request: pairing,
        state: startup.state,
      })
    }).pipe(
      Effect.mapError((cause) =>
        cause instanceof RelayPairingError
          ? cause
          : RelayPairingError.make({ code: "invalid_pairing_request", cause })
      )
    )
  )
  json(response, 201, result)
  return true
}

// Answers a trial of the Relay's public route (lifecycle.ts). The path names
// the trial, so anyone along the route may see it; what answers it they
// can't have, which is how Hearth knows the route ends at this Relay.
function proxyTrialProbe(
  request: IncomingMessage,
  response: ServerResponse
): boolean {
  const { pathname } = new URL(request.url ?? "/", "http://relay")
  if (
    request.method !== "GET" ||
    !pathname.startsWith(`${RELAY_PROXY_TRIAL_PATH}/`)
  ) {
    return false
  }
  const answer = lifecycle.proxyTrialAnswer(
    pathname.slice(RELAY_PROXY_TRIAL_PATH.length + 1)
  )
  if (!answer) {
    json(response, 404, { error: "No such trial" })
    return true
  }
  response
    .writeHead(200, {
      "Cache-Control": "no-store",
      "Content-Length": String(Buffer.byteLength(answer)),
      "Content-Type": "text/plain",
    })
    .end(answer)
  return true
}

function trustProbe(
  request: IncomingMessage,
  response: ServerResponse
): boolean {
  const method = request.method ?? "GET"
  const url = new URL(request.url ?? "/", "http://relay")
  if (
    url.pathname === "/v1/trust/ca.pem" &&
    (method === "GET" || method === "HEAD")
  ) {
    if (!activeTls?.caCertificatePem) {
      json(response, 404, { error: "Relay does not use a managed local CA" })
      return true
    }
    response
      .writeHead(200, {
        "Access-Control-Allow-Origin": "*",
        "Cache-Control": "public, max-age=3600",
        "Content-Disposition": "attachment; filename=kiln-relay-ca.pem",
        "Content-Length": String(Buffer.byteLength(activeTls.caCertificatePem)),
        "Content-Type": "application/x-pem-file",
        "X-Content-Type-Options": "nosniff",
      })
      .end(method === "HEAD" ? undefined : activeTls.caCertificatePem)
    return true
  }
  if (url.pathname !== "/v1/trust" || (method !== "GET" && method !== "HEAD")) {
    return false
  }
  response
    .writeHead(200, {
      "Access-Control-Allow-Origin": "*",
      "Cache-Control": "no-store",
      "Content-Type": "application/json; charset=utf-8",
    })
    .end(
      method === "HEAD"
        ? undefined
        : JSON.stringify({
            relayFingerprint: relayIdentity.fingerprint,
            relayName: relayIdentity.name,
            proxyMode: config.proxyMode,
            tlsFingerprint: activeTls?.fingerprint ?? null,
            version: 1,
          })
    )
  return true
}

function bootstrapDiscovery(
  request: IncomingMessage,
  response: ServerResponse
): boolean {
  const method = request.method ?? "GET"
  const url = new URL(request.url ?? "/", "http://relay")
  if (url.pathname !== "/v1/bootstrap" || method !== "GET") return false
  const invitation = initialPairing.invitation
  const clientNonce = url.searchParams.get("nonce")
  if (
    initialPairing.kind !== "automatic" ||
    !invitation ||
    !config.bootstrapToken ||
    !clientNonce ||
    Buffer.from(clientNonce, "base64url").length < 16
  ) {
    json(response, 404, { error: "Automatic pairing is not available" })
    return true
  }
  const serverNonce = randomBytes(32).toString("base64url")
  const transcript = {
    clientNonce,
    controlEndpoint: invitation.envelope.controlEndpoint,
    expiresAt: invitation.envelope.expiresAt,
    invitationId: invitation.envelope.invitationId,
    relayFingerprint: invitation.envelope.relayFingerprint,
    relayPublicKeyPem: invitation.envelope.relayPublicKeyPem,
    serverNonce,
    tlsFingerprint:
      activeTls?.fingerprint ??
      (config.proxyMode === "coolify" || config.proxyMode === "traefik"
        ? "edge-terminated"
        : "development"),
  }
  const { token: _token, ...envelope } = invitation.envelope
  json(response, 200, {
    envelope,
    proof: createHmac("sha256", Redacted.value(config.bootstrapToken))
      .update(relayBootstrapDiscoveryTranscript(transcript))
      .digest("base64url"),
    serverNonce,
    tlsFingerprint: transcript.tlsFingerprint,
  })
  return true
}

function tlsRefreshLoop() {
  if (!activeTls || !("setSecureContext" in server)) {
    return Effect.void
  }
  let nextDelay = activeTls.mode === "external" ? 60_000 : 6 * 60 * 60_000
  const recordFailure = (cause: unknown) =>
    Effect.sync(() => {
      reportRelayError(cause, { operation: "relay.tls.refresh" })
      console.error(
        "Relay TLS refresh failed; retaining the last valid certificate",
        cause
      )
      nextDelay = 60_000
    })
  return Effect.gen(function* () {
    yield* Effect.sleep(nextDelay)
    yield* loadRelayTls(config).pipe(
      Effect.matchEffect({
        onFailure: recordFailure,
        onSuccess: (material) => {
          if (!material) {
            return recordFailure(
              new Error("TLS mode changed while Relay was running")
            )
          }
          return Effect.sync(() => {
            if (material.fingerprint !== activeTls?.fingerprint) {
              server.setSecureContext({
                cert: material.certificatePem,
                key: material.keyPem,
              })
              console.log(
                `Relay TLS certificate reloaded (${material.fingerprint})`
              )
            }
            activeTls = material
            nextDelay = material.mode === "external" ? 60_000 : 6 * 60 * 60_000
          })
        },
      })
    )
  }).pipe(Effect.forever)
}

function shutdownRelay(signal: NodeJS.Signals): Promise<void> {
  return Effect.runPromise(
    Effect.gen(function* () {
      yield* Effect.sync(() => {
        console.log(`Received ${signal}; shutting down relay`)
        healthServer?.close()
        healthServer?.closeAllConnections()
        storageRevocationFiber.interruptUnsafe()
        logDrainFiber.interruptUnsafe()
        kilnWatchFiber.interruptUnsafe()
        tailscaleFirewallFiber.interruptUnsafe()
        capacityMetricsFiber.interruptUnsafe()
        nodeMetricsFiber.interruptUnsafe()
        containerEventsFiber.interruptUnsafe()
        hostInfoFiber.interruptUnsafe()
        workloadSliceFiber.interruptUnsafe()
        operationPruneFiber.interruptUnsafe()
        tlsRefreshFiber.interruptUnsafe()
        joinFiber?.interruptUnsafe()
        platformFiber.interruptUnsafe()
        publicDatabaseFiber.interruptUnsafe()
        certificateFiber.interruptUnsafe()
        backupFiber.interruptUnsafe()
        transferSweepFiber.interruptUnsafe()
        dockerCleanupFiber.interruptUnsafe()
        provisioningFiber.interruptUnsafe()
        scheduleFiber.interruptUnsafe()
        scheduleManager.close()
        lifecycle.close()
        snapshotHub.close()
      })
      yield* Effect.all(
        [
          cleanupOperation("control dials", () => controlDials.close()),
          cleanupOperation("control socket", () => controlSocket.close()),
          cleanupOperation("browser socket", () => browserSocket.close()),
          cleanupOperation("SFTP server", () => sftpServer.close()),
        ],
        { concurrency: 4, discard: true }
      )
      const result = yield* relayOperation(() => closeRelayServer(server)).pipe(
        Effect.catch((cause) =>
          Effect.sync(() => {
            console.error("Relay server shutdown failed", cause)
            return "forced" as const
          })
        )
      )
      if (result === "forced") {
        console.warn(
          "Relay shutdown deadline reached; closed active connections"
        )
      }
      // It left Hearth stopped, perhaps with part of its database replaced.
      if (kilnRestoreFiber) yield* Fiber.await(kilnRestoreFiber)
      // Disposing the runtime also flushes pending telemetry.
      yield* cleanupOperation("Effect runtime", disposeRelayRuntime)
      return yield* Effect.sync(() => process.exit(0))
    })
  )
}

// Once a change has succeeded, a failed sample mustn't prompt a retry.
// The snapshot loop will pick it up on the next pass.
async function refreshAfterChange() {
  await recoverPromise(
    () => snapshotHub.refresh(),
    (cause) =>
      Effect.runPromise(
        Effect.logWarning("The Relay's snapshot didn't refresh", cause)
      )
  )
}

async function relaySnapshot() {
  const [
    node,
    instances,
    storedNames,
    pendingPrimaryPorts,
    pendingLimits,
    provisioningJobs,
    sftpPublication,
    updates,
  ] = await Effect.runPromise(
    Effect.all(
      [
        relayOperation(() => nodeSnapshot(config, docker)),
        relayOperation(() => docker.inspectInstances()),
        relayOperation(() =>
          runRelayEffectUntraced(startup.state.listInstanceNames())
        ),
        relayOperation(() =>
          runRelayEffectUntraced(startup.state.listPendingPrimaryPorts())
        ),
        relayOperation(() =>
          runRelayEffectUntraced(startup.state.listPendingLimits())
        ),
        relayOperation(() =>
          runRelayEffectUntraced(startup.state.listProvisioningJobs())
        ),
        relayOperation(() => docker.relaySftpPublication(sftpServer.port)),
        systemUpdates.updates(),
      ] as const,
      { concurrency: 4 }
    )
  )
  const visibleInstances = applyPendingLimits(
    applyStoredPendingPrimaryPorts(
      applyStoredInstanceNames(instances, storedNames),
      pendingPrimaryPorts
    ),
    pendingLimits
  )
  const retained = Array.from(retainedInstances.values())
  const provisioningById = new Map(
    provisioningJobs.flatMap((job) =>
      job.kind === "server" ? [[job.instanceId, job.placeholder] as const] : []
    )
  )
  const instancesWithProvisioning = visibleInstances.map((instance) => {
    const placeholder = provisioningById.get(instance.id)
    if (!placeholder) return instance
    provisioningById.delete(instance.id)
    return {
      ...instance,
      observedState: placeholder.observedState,
      provisioning: placeholder.provisioning,
      status: placeholder.status,
    }
  })
  const health = workloadHealth.current()
  return {
    ...(health && { health: [...health] }),
    node: { ...node, updates, work: restartWait.work() },
    instances: retainProvisioningInstances(
      [...instancesWithProvisioning, ...provisioningById.values()],
      retained
    ),
    relay: {
      browserOrigin: config.browserOrigin,
      certificates: lifecycle.certificates.pending(),
      id: relayIdentity.id,
      name: relayIdentity.name,
      paused: lanes.paused,
      ...(platformStartup.state
        ? { platform: { management: "relay" as const } }
        : externalPlatform
          ? { platform: { management: "external" as const } }
          : {}),
      proxyMode: config.proxyMode,
      ...(config.gameHost ? { publicHost: config.gameHost } : {}),
      sftp: {
        developmentAuthentication: config.sftpDevAuthentication,
        host: config.advertisedHost,
        hostKeyFingerprint: sftpServer.hostKeyFingerprint,
        port: sftpPublication.port,
        publication: sftpPublication.status,
      },
      tls: activeTls
        ? {
            expiresAt: activeTls.expiresAt,
            fingerprint: activeTls.fingerprint,
            mode: activeTls.mode,
          }
        : null,
    },
  }
}

// A terminal belongs to the paired client and the person it acted for, so
// one Hearth user can't read or type into another's session.
function terminalOwner(
  client: RelayClientGrant,
  request: RelayControlRequest
): string {
  return `${client.id}:${request.subject ?? ""}`
}

// Opens the person's session on a terminal target, or attaches to the one
// they have, finding the container its shell runs in.
async function attachTerminal(
  client: RelayClientGrant,
  request: RelayControlRequest,
  input: RelayTerminalAttach,
  push: PushTerminalOutput
): Promise<RelayTerminalAttached> {
  const owner = terminalOwner(client, request)
  const { target } = input
  switch (target.kind) {
    case "relay":
      return terminals.attach(
        owner,
        hostTerminalTarget(await hostShell.container()),
        input,
        push
      )
    case "platform": {
      await requirePlatformOwner(client.id)
      const container = await runRelayEffect(
        "relay.platform.terminal.target",
        platformManagedContainer(platformReadContext(), target.role)
      )
      if (!container) {
        throw new Error(
          "Kiln doesn't manage that container, so it opens no shell in it"
        )
      }
      return terminals.attach(
        owner,
        containerShell(
          target,
          { id: container.Id, running: container.State.Running },
          "Start it to open its terminal"
        ),
        input,
        push
      )
    }
    // An instance's shell opens in its lane, so freezing it for its deletion
    // waits for an attach under way and refuses later ones.
    case "instance":
      return inLane(
        { label: "terminal.attach", locks: instanceReadLocks(target.id) },
        async () =>
          terminals.attach(
            owner,
            containerShell(
              target,
              await docker.terminalContainer(target.id),
              "Start the server to open its terminal"
            ),
            input,
            push
          )
      )
    case "database":
      return inLane(
        { label: "terminal.attach", locks: databaseReadLocks(target.id) },
        async () => {
          const database = await databases.target(target.id)
          return terminals.attach(
            owner,
            containerShell(
              target,
              database.containerId
                ? {
                    id: database.containerId,
                    running: database.observedState === "running",
                  }
                : null,
              "Start the database to open its terminal"
            ),
            input,
            push
          )
        }
      )
    // A tunnel's shell is in its Tailscale container.
    case "tunnel":
      return inLane(
        { label: "terminal.attach", locks: instanceReadLocks(target.id) },
        async () =>
          terminals.attach(
            owner,
            containerShell(
              target,
              await lifecycle.tunnelTerminalContainer(target.id),
              "Start the tunnel to open its terminal"
            ),
            input,
            push
          )
      )
    case "app":
      return inLane(
        { label: "terminal.attach", locks: appReadLocks(target.id) },
        async () =>
          terminals.attach(
            owner,
            containerShell(
              target,
              await apps.serviceContainer(target.id, target.service),
              `Start ${target.service} to open its terminal`
            ),
            input,
            push
          )
      )
  }
}

// What a terminal takes besides its session: the host's shell is turned on,
// Kiln's own containers are only for the Hearth that installed them, and an
// instance being deleted takes no more input.
async function admitTerminal(
  client: RelayClientGrant,
  target: TerminalTarget,
  options: { typing?: boolean } = {}
): Promise<void> {
  switch (target.kind) {
    case "relay":
      if (!hostShell.enabled) throw new HostAccessDisabledError()
      return
    case "platform":
      if (!options.typing) await requirePlatformOwner(client.id)
      return
    case "instance":
    case "database":
    case "app":
      refuseIfFrozen(target.kind, target.id)
      return
  }
}

// A person changed an App's power, which a start a stopped backup owed from
// before doesn't override.
async function notePowerChange(appId: string): Promise<void> {
  await runRelayEffect(
    "relay.apps.powerRevision",
    startup.state.bumpAppPowerRevision(appId, Date.now())
  )
}

async function executeControlRequest(
  request: RelayControlRequest,
  client: RelayClientGrant,
  signal: AbortSignal,
  requestHearth: (
    operation: RelayControlOperation,
    payload: unknown,
    timeoutMs: number
  ) => Promise<unknown>,
  connectionId: string
): Promise<unknown> {
  if (signal.aborted) throw new Error("Relay request was cancelled")
  const sendBackupTask = (task: RelayBackupTask) => redactRelayBackupTask(task)
  const payload = payloadRecord(request.payload)
  switch (request.operation) {
    case "relay.tunnel.open": {
      const { token } = Schema.decodeUnknownSync(RelayTunnelOpenSchema)(
        request.payload
      )
      // Only to the Hearth this client asked the Relay to dial.
      const dialUrl = await controlDials.urlFor(client.id)
      if (!dialUrl) {
        throw new Error("This Relay doesn't open connections to this Hearth")
      }
      await openControlTunnel({
        dialUrl,
        listener: { host: config.host, port: config.port },
        token,
      })
      return { tls: activeTls !== null }
    }
    case "relay.snapshot": {
      // Hearth reads updates, work and health from the pushed snapshots and
      // keeps them from browsers; this read is passed on as is.
      const { health: _health, node, ...snapshot } = await snapshotHub.read()
      const { updates: _updates, work: _work, ...readable } = node
      return { ...snapshot, node: readable }
    }
    case "relay.system.inspect":
      return runRelayEffect(
        "relay.systemUpdates.inspect",
        systemUpdates.inspect(
          typeof payload.container === "string" && payload.container.trim()
            ? payload.container
            : null
        )
      )
    case "relay.update.apply": {
      if (restarting) throw new Error("This Relay is restarting.")
      const targetValues = Array.isArray(payload.targets)
        ? payload.targets
        : null
      const batched = targetValues !== null
      const operations = await runRelayEffect(
        "relay.systemUpdates.startBatch",
        systemUpdates.startBatch(
          {
            helperImage: requiredString(payload, "helperImage"),
            ...(typeof payload.requestId === "string" &&
            relaySystemUpdateSchema.shape.requestId.safeParse(payload.requestId)
              .success
              ? { requestId: payload.requestId }
              : {}),
            targets: targetValues
              ? targetValues.map(systemUpdateTarget)
              : [systemUpdateTarget(payload)],
            waitMs: requestedWaitMs(payload),
          },
          // An accepted update finishes even if Hearth disconnects, as it
          // does when the same update replaces Hearth: its outcome is in the
          // snapshot every Hearth receives.
          AbortSignal.timeout(relayControlDeadlineMs("relay.update.apply"))
        )
      )
      await Promise.all(
        operations.map((operation) =>
          appendRelayAudit("system.update_started", client.id, request.id, {
            batchId: operation.batchId,
            component: operation.component,
            operationId: operation.id,
            targetContainer: operation.targetContainer,
            version: operation.version,
          })
        )
      )
      return batched ? operations : operations[0]
    }
    case "relay.update.status":
      return runRelayEffect(
        "relay.systemUpdates.status",
        systemUpdates.status(requiredString(payload, "operationId"))
      )
    case "relay.restart": {
      const container = await reserveRelayRestart()
      const begin = () => restartRelayContainer(container)
      const waits = restartAfterWork(
        "restart",
        requestedWaitMs(payload),
        Effect.sync(begin)
      )
      if (!waits) begin()
      return { restarting: true, waits }
    }
    case "relay.restart.wait.end":
      return {
        ended: await runRelayEffect(
          "relay.restart.wait.end",
          restartWait.end(relayWorkWaitBeforeSchema.parse(payload.before))
        ),
      }
    case "relay.host.restart": {
      const begin = rebootHost
      let waits = false
      await reserveRestart(
        "relay.host.restart",
        Effect.suspend(() => {
          waits = restartAfterWork(
            "hostRestart",
            requestedWaitMs(payload),
            begin
          )
          return waits ? Effect.void : begin
        })
      )
      return { restarting: true, waits }
    }
    case "relay.resources.read":
      return { history: docker.relayResourceHistory() }
    // Disk is measured where every disk limit is checked against it.
    case "relay.capacity.read": {
      const filesystem = await statfs(config.rootDirectory)
      return docker.allocations.capacity(filesystem.blocks * filesystem.bsize)
    }
    case "tunnel.list":
      return lifecycle.tunnels()
    case "tunnel.state":
      return lifecycle.tunnelStates()
    case "tunnel.apply": {
      const input = tunnelApplySchema.parse(request.payload)
      const stack = await lifecycle.applyTunnel(input, tunnelPlans.get(request))
      await snapshotHub.refresh()
      return stack
    }
    case "tunnel.dns": {
      const input = tunnelDnsSchema.parse(request.payload)
      return lifecycle.syncTunnelDns(input, tunnelPlans.get(request))
    }
    case "tunnel.remove": {
      const { controlPlaneDeviceRemoved, id, mode } = tunnelRemoveSchema.parse(
        request.payload
      )
      await lifecycle.removeTunnel(
        id,
        mode,
        controlPlaneDeviceRemoved,
        tunnelPlans.get(request)
      )
      if (mode === "commit") {
        await runRelayEffect(
          "tunnel.deleteName",
          startup.state.deleteInstanceName(id)
        )
      }
      await snapshotHub.refresh()
      return { mode, removed: mode === "commit" }
    }
    case "relay.host.filesystem.inspect":
      return inspectFilesystem(config.rootDirectory, hostShell)
    case "relay.host.filesystem.expand": {
      const totalBytes = await expandFilesystem(
        config.rootDirectory,
        hostShell,
        payload.token
      )
      await refreshAfterChange()
      return { totalBytes }
    }
    case "relay.host.read":
      return {
        terminal: hostShell.enabled,
        files: await hostFiles.status(),
        dataDirectory: await lifecycle.hostDataDirectory(),
      }
    case "relay.security.targets":
      return {
        ...(await securityInventory.targets()),
        hostPackagesUpdatedAt: await recoverPromise(
          () => hostPackages.updatedAt(),
          () => null
        ),
      }
    case "relay.security.inventory":
      return securityInventory.inventory(
        relaySecurityInventoryRequestSchema.parse(request.payload)
      )
    case "relay.security.cancel":
      return securityInventory.cancel()
    case "relay.host.packages.read":
      return hostPackages.read(
        relayHostPackagesRequestSchema.parse(request.payload)
      )
    case "relay.host.packages.update":
      return hostPackages.update()
    case "relay.host.files.mount":
      return hostFiles.mount()
    // Every terminal is one person's session on its target, whatever it runs
    // in. Heartbeats and detaching only reach the person's attachments to
    // that target.
    case "terminal.attach": {
      const input = relayTerminalAttachSchema.parse(request.payload)
      // Output goes back to the Hearth connection that attached.
      return attachTerminal(client, request, input, (output, timeoutMs) =>
        requestHearth("hearth.terminal.output", output, timeoutMs)
      )
    }
    case "terminal.heartbeat": {
      const input = relayTerminalHeartbeatSchema.parse(request.payload)
      return terminals.heartbeat(
        terminalOwner(client, request),
        terminalTargetKey(input.target),
        input.attachmentIds
      )
    }
    case "terminal.detach": {
      const input = relayTerminalDetachSchema.parse(request.payload)
      return terminals.detach(
        terminalOwner(client, request),
        terminalTargetKey(input.target),
        input.attachmentId
      )
    }
    case "terminal.restart": {
      const input = relayTerminalRestartSchema.parse(request.payload)
      await admitTerminal(client, input.target)
      return terminals.restart(
        terminalOwner(client, request),
        terminalTargetKey(input.target)
      )
    }
    case "terminal.write": {
      const input = relayTerminalWriteSchema.parse(request.payload)
      // Only a session the person opened takes their input, so this skips
      // the platform check attaching made.
      await admitTerminal(client, input.target, { typing: true })
      return terminals.write(
        terminalOwner(client, request),
        terminalTargetKey(input.target),
        input.sessionId,
        input.data
      )
    }
    case "terminal.claim": {
      const input = relayTerminalClaimSchema.parse(request.payload)
      await admitTerminal(client, input.target)
      return terminals.claim(
        terminalOwner(client, request),
        terminalTargetKey(input.target),
        input.sessionId,
        input.attachmentId,
        input.rows,
        input.cols
      )
    }
    case "relay.desktop.read":
      return desktop.read()
    case "relay.desktop.attach":
      return desktop.attach()
    case "relay.desktop.heartbeat":
      return desktop.heartbeat(
        relayDesktopHeartbeatSchema.parse(request.payload).tickets
      )
    case "relay.desktop.detach":
      desktop.detach(relayDesktopDetachSchema.parse(request.payload).ticket)
      return { detached: true }
    case "relay.web.reach":
      return relayWebReachResultSchema.parse({
        reached: await webReachable(
          relayWebReachInputSchema.parse(request.payload).host
        ),
      })
    case "relay.uptime.check":
      return relayUptimeCheckResultSchema.parse({
        results: await Effect.runPromise(
          checkUptime(relayUptimeCheckInputSchema.parse(request.payload).checks)
        ),
      })
    case "relay.proxy.read": {
      const settings = await lifecycle.proxySettings()
      const input = relayProxyReadInputSchema.parse(request.payload)
      if (!input.includeDiagnostics) {
        return relayProxyBrowserMetadataSchema.parse({
          browserOrigin: config.browserOrigin,
          mode: settings.mode,
        })
      }
      return {
        diagnostics: await lifecycle.proxyDiagnostics(settings),
        settings,
      }
    }
    case "relay.proxy.config.read": {
      const [settings, routes] = await Promise.all([
        lifecycle.proxySettings(),
        runRelayEffect("relay.proxy.routes", startup.state.listWebRoutes()),
      ])
      const bundled = traefikServesWebRoutes({
        ...config,
        proxyMode: settings.mode,
      })
      return relayProxyConfigurationSchema.parse({
        dynamicConfiguration: bundled
          ? traefikDynamicConfiguration(
              config,
              routes,
              settings,
              lifecycle.certificates.gate()
            )
          : null,
        routes: routes.map((route) => {
          const appId = appIdFromRouteOwner(route.instanceId)
          return {
            hostname: route.hostname,
            id: route.id,
            name: route.name,
            owner: appId
              ? {
                  id: appId,
                  kind: "app",
                  service: webRouteService(route),
                }
              : { id: route.instanceId, kind: "server", service: null },
            path: route.path,
            redirect: route.redirect,
            stripPrefix: route.stripPrefix,
            targetPort: route.targetPort,
            upstream: traefikRouteUpstream(config, route),
            www: route.www,
          }
        }),
        staticConfiguration: bundled
          ? traefikStaticConfiguration(settings, config)
          : null,
      })
    }
    case "relay.proxy.write": {
      const settings = relayProxySettingsSchema.parse(request.payload)
      const routes = await runRelayEffect(
        "relay.proxy.routes",
        startup.state.listWebRoutes()
      )
      const proxy = await lifecycle.configureProxy(settings, routes)
      await snapshotHub.refresh()
      return proxy
    }
    case "relay.proxy.trial":
      return relayProxyTrialResultSchema.parse({
        problem: await runProxyTrialStep(
          relayProxyTrialInputSchema.parse(request.payload)
        ),
      })
    case "relay.certificates.check": {
      const { hostname, owner, action } =
        relayCertificateCheckInputSchema.parse(request.payload)
      const name = hostname.toLowerCase()
      // Hearth checks the person may change `owner`'s routes; the Relay
      // refuses a hostname those routes don't serve.
      const checked = await lifecycle.certificates.check({
        hostname: name,
        action,
        owner,
      })
      await applyCertificateCheck(checked, name)
      return relayCertificateCheckResultSchema.parse({
        asked: checked.asked,
        pending:
          lifecycle.certificates
            .pending()
            .find((pending) => pending.hostname === name) ?? null,
        restarted: checked.restart,
      })
    }
    case "relay.certificates.release": {
      const { hostnames, proxiedTarget } =
        relayCertificateReleaseInputSchema.parse(request.payload)
      await lifecycle.certificates.release(
        hostnames,
        proxiedTarget === undefined ||
          (proxiedTarget !== null &&
            certificateTarget(proxiedTarget) ===
              certificateTarget(config.gameHost))
          ? proxiedTarget
          : null
      )
      return {}
    }
    case "relay.volumes.read": {
      const read = relayVolumeReadSchema.parse(request.payload)
      if (read.view === "names") {
        return runRelayEffect("relay.volumes.read", volumes.names(read.id))
      }
      const [listing, filesAvailable] = await Promise.all([
        runRelayEffect("relay.volumes.read", volumes.list(read)),
        hostFiles.ready(),
      ])
      if (read.view === "table") {
        const { measuring, missing, protection, volumes } = listing
        return { filesAvailable, measuring, missing, protection, volumes }
      }
      return { ...listing, filesAvailable }
    }
    case "relay.docker.policy.read":
      return runRelayEffect("relay.docker.policy.read", dockerCleanup.policy())
    case "relay.docker.policy.write":
      return runRelayEffect(
        "relay.docker.policy.write",
        dockerCleanup.savePolicy(
          relayDockerPolicyWriteSchema.parse(request.payload)
        )
      )
    case "relay.docker.storage":
      return runRelayEffect("relay.docker.storage", dockerCleanup.storage())
    case "relay.docker.cleanup": {
      const input = relayDockerCleanupInputSchema.parse(request.payload)
      if (input.mode === "scheduled") {
        return runRelayEffect(
          "relay.docker.cleanup",
          dockerCleanup.pass({ kind: "worker" }, input.selection)
        )
      }
      return runRelayEffect(
        "relay.docker.cleanup",
        dockerCleanup.startCleanup(input)
      )
    }
    case "relay.storage.sync": {
      const parsed = relayStorageSyncSchema.safeParse(request.payload)
      if (!parsed.success) throw new Error("Invalid storage grants")
      // Drain before accepting a fresh snapshot from a re-paired Hearth.
      // This request already holds the storage lane. If cleanup cannot
      // finish, fail closed and retry the whole snapshot on the next sync.
      const active = await runRelayEffect(
        "relay.storage.authorize",
        drainStorageRevocations.pipe(
          Effect.andThen(startup.state.findClientById(client.id))
        )
      )
      if (!active) throw new Error("Hearth link revoked")
      return syncStorage(
        config,
        relayEngine,
        await lifecycle.hostDataDirectory(),
        client.id,
        parsed.data
      )
    }
    case "relay.volumes.create": {
      const input = relayVolumeCreateSchema.parse(request.payload)
      return runRelayEffect(
        "relay.volumes.create",
        volumes.create(input.id, input.name)
      )
    }
    case "relay.volumes.rename": {
      const input = relayVolumeRenameSchema.parse(request.payload)
      await runRelayEffect(
        "relay.volumes.rename",
        volumes.rename(input.id, input.name)
      )
      return { id: input.id, name: input.name }
    }
    case "relay.volumes.delete": {
      const input = relayVolumeDeleteSchema.parse(request.payload)
      await runRelayEffect("relay.volumes.delete", volumes.delete(input.id))
      await resourceFreezes.forget("volume", input.id)
      return { id: input.id }
    }
    case "relay.volumes.references.hold":
      await runRelayEffect(
        "relay.volumes.references.hold",
        volumes.holdAppReferences(client.id, connectionId)
      )
      return { held: true }
    case "relay.volumes.references.import": {
      const input = relayAppVolumesImportSchema.parse(request.payload)
      await runRelayEffect(
        "relay.volumes.references.import",
        volumes.importAppReferences(
          client.id,
          connectionId,
          input.apps,
          input.unresolvedAppIds
        )
      )
      return { apps: input.apps.length }
    }
    case "relay.audit.list":
      return runRelayEffect(
        "relay.control.audit.list",
        startup.state.listAudits(relayAuditQuerySchema.parse(payload))
      )
    case "relay.pairing.create": {
      const role = relayClientRole(payload.role)
      const customActions = relayActionSelection(payload.actions)
      const invitation = await runRelayEffect(
        "relay.control.pairing.create",
        createPairingInvitation({
          config,
          actions: customActions,
          identity: relayIdentity,
          role,
          state: startup.state,
          tls: activeTls,
        })
      )
      console.log(
        `Created pairing invitation ${invitation.envelope.invitationId}; its secret was returned only to the requesting Hearth.`
      )
      await appendRelayAudit("invitation.created", client.id, request.id, {
        invitationId: invitation.envelope.invitationId,
        role,
      })
      return invitation
    }
    case "relay.pairing.list": {
      const invitations = await runRelayEffect(
        "relay.control.pairing.list",
        startup.state.listInvitations(Date.now())
      )
      return invitations.map(
        ({ tokenHash: _tokenHash, ...invitation }) => invitation
      )
    }
    case "relay.pairing.revoke": {
      const invitationId = requiredString(payload, "invitationId")
      const revoked = await runRelayEffect(
        "relay.control.pairing.revoke",
        startup.state.revokeInvitation(invitationId, Date.now())
      )
      if (revoked) {
        await appendRelayAudit("invitation.revoked", client.id, request.id, {
          invitationId,
        })
      }
      return { invitationId, revoked }
    }
    case "relay.clients.list": {
      const clients = await runRelayEffect(
        "relay.control.clients.list",
        startup.state.listClients()
      )
      return clients.map(
        ({ publicKey: _publicKey, ...relayClient }) => relayClient
      )
    }
    case "relay.clients.update": {
      const clientId = requiredString(payload, "clientId")
      const role = relayClientRole(payload.role)
      const name = requiredString(payload, "name").trim()
      if (name.length > 120) throw new Error("Hearth name is too long")
      const sourceCidrs = normalizeSourceCidrs(payload.sourceCidrs ?? [])
      const actions = actionsForRole(
        role,
        relayActionSelection(payload.actions)
      )
      const updated = await runRelayEffect(
        "relay.control.clients.update",
        startup.state.updateClient({
          actions,
          clientId,
          name,
          role,
          sourceCidrs,
        })
      )
      if (updated) {
        await appendRelayAudit("client.policy_changed", client.id, request.id, {
          clientId,
          role,
          sourceCidrs,
        })
        browserSocket.revokeClient(clientId)
        scheduleClientReconnect(clientId)
      }
      return { actions, clientId, role, updated }
    }
    case "relay.pause.write": {
      const paused = payload.paused === true
      await runRelayEffect(
        "relay.control.pause",
        startup.state.setPauseHold(client.id, paused, Date.now())
      )
      await applyPauseHolds()
      return { paused: lanes.paused }
    }
    case "resource.freeze": {
      const freeze = relayResourceFreezeSchema.parse(payload)
      // A volume anything uses isn't frozen: its deletion would be refused.
      if (freeze.kind === "volume") {
        await runRelayEffect(
          "relay.volumes.requireDeletable",
          volumes.requireDeletable(freeze.id)
        )
      }
      await resourceFreezes.freeze(freeze, (record) =>
        quietFrozenResource(freeze, record)
      )
      return { frozen: true }
    }
    case "resource.unfreeze": {
      const freeze = relayResourceFreezeSchema.parse(payload)
      await resourceFreezes.unfreeze(freeze, (undo) =>
        restoreFrozenResource(freeze, undo)
      )
      return { frozen: resourceFreezes.has(freeze.kind, freeze.id) }
    }
    case "relay.clients.revoke": {
      const clientId = requiredString(payload, "clientId")
      const revoked = await runRelayEffect(
        "relay.control.clients.revoke",
        startup.state.revokeClient(clientId, Date.now())
      )
      if (revoked) await applyPauseHolds()
      if (revoked) {
        await appendRelayAudit("client.revoked", client.id, request.id, {
          clientId,
        })
        browserSocket.revokeClient(clientId)
        scheduleClientRevocation(clientId)
        // The durable removal is committed. A busy lane or Docker outage
        // must not turn a successful link revocation into an RPC timeout.
        // The timer reports and retries any outstanding cleanup.
        forkRelayEffect(
          "relay.control.storage.revoke",
          runOperation(lanes, removeStorageGrants, undefined, {
            kind: "worker",
          }).pipe(Effect.ignore)
        )
      }
      return { clientId, revoked }
    }
    case "browser.authorization.revise": {
      const revision = Schema.decodeUnknownSync(
        RelayBrowserAuthorizationReviseSchema
      )(request.payload)
      if (
        revision.items.length > relayBrowserAuthorizationReviseMaxItems ||
        (revision.items.length === 0 &&
          revision.minimumIssuerGeneration === undefined) ||
        (revision.minimumIssuerGeneration !== undefined &&
          (!Number.isSafeInteger(revision.minimumIssuerGeneration) ||
            revision.minimumIssuerGeneration < 0)) ||
        revision.items.some(
          (item) =>
            !Number.isSafeInteger(item.minimumRevision) ||
            item.minimumRevision < 0 ||
            item.subject.length === 0 ||
            item.subject.length > 240 ||
            (item.scope.kind === "instance" &&
              (item.scope.instanceId.length === 0 ||
                item.scope.instanceId.length > 240)) ||
            (item.scope.kind === "login_session" &&
              (item.scope.loginSessionId.length === 0 ||
                item.scope.loginSessionId.length > 240))
        )
      ) {
        throw new Error("Browser authorization revision is invalid")
      }
      const result = await runRelayEffect(
        "relay.browser.authorization.revise",
        startup.state.reviseBrowserAuthorization(
          client.id,
          revision.items,
          revision.minimumIssuerGeneration,
          Date.now()
        )
      )
      browserSocket.reviseAuthorization(
        client.id,
        result.items,
        result.issuerGeneration
      )
      return result
    }
    case "brick.catalog":
      return bricks.catalog()
    case "brick.recipe": {
      const source = requiredString(payload, "source")
      return {
        ...(await bricks.recipe(
          source,
          optionalString(payload, "snapshotSha256")
        )),
        source,
      }
    }
    case "database.list":
      // Hearth's tables ask for specific views; its other reads, for the
      // whole list.
      return "requests" in payload
        ? databases.inventory(
            Schema.decodeUnknownSync(RelayInventoryLookupSchema)(payload)
              .requests,
            signal
          )
        : databases.list()
    case "database.inspect":
      return databases.inspect(
        relayDatabaseInspectRequestSchema.parse(request.payload).databaseId
      )
    case "database.resources.read": {
      const input = relayDatabaseUsageReadSchema.parse(request.payload)
      return workloadResources.usage(
        "database",
        input.databaseId,
        input.history
      )
    }
    case "database.provision.prepare": {
      const { idempotencyKey, ...input } = relayPrepareDatabaseSchema.parse(
        request.payload
      )
      return runRelayEffect(
        "relay.database.provision.prepare",
        provisioningManager.prepare({
          kind: "database",
          idempotencyKey,
          input,
          instanceId: input.id,
          placeholder: databases.placeholder(input),
        })
      )
    }
    case "database.provision.claim": {
      const { databaseId } = relayProvisionDatabaseSchema.parse(request.payload)
      return runRelayEffect(
        "relay.database.provision.claim",
        provisioningManager.claim("database", databaseId)
      )
    }
    case "database.provision.cancel": {
      const { databaseId } = relayProvisionDatabaseSchema.parse(request.payload)
      const cancelled = await runRelayEffect(
        "relay.database.provision.cancel",
        provisioningManager.cancel("database", databaseId)
      )
      return { cancelled, databaseId }
    }
    case "database.delete": {
      const input = relayDeleteDatabaseSchema.parse(request.payload)
      // One still provisioning goes with whatever its create made. A failed
      // create removed what it made, unless the Relay stopped partway.
      const discarded = await runRelayEffect(
        "relay.database.provision.discard",
        provisioningManager.discard("database", input.databaseId, () =>
          recoverPromise(
            () => databases.delete({ ...input, deleteData: true }),
            (cause) => {
              if (!(
                cause instanceof Error && cause.message === "Database not found"
              ))
                throw cause
            }
          )
        )
      )
      if (discarded) {
        // One that never finished has no container for its delete to find,
        // and an App created with it may be connected to it.
        await databases.connections.forgetDatabase(input.databaseId)
        await publicDatabases.forget(input.databaseId)
        await resourceFreezes.forget("database", input.databaseId)
        await deploymentLogs.remove({ id: input.databaseId, kind: "database" })
        return { databaseId: input.databaseId, deleted: true }
      }
      // Hearth removed its DNS records from every node first. One already
      // gone still leaves its networks, so a deletion sent again finishes.
      const member = databaseTailscaleMemberId(input.databaseId)
      const leaveTailscale = () =>
        lifecycle.removeFromTailscale((memberId) => memberId === member)
      // Closed to the internet first, so nothing reaches it as it goes, and
      // a delete cut short after its container leaves nothing public.
      await publicDatabases.forget(input.databaseId)
      const deleted = await recoverPromise(
        () => databases.delete(input),
        async (cause) => {
          if (
            cause instanceof Error &&
            cause.message === "Database not found"
          ) {
            await leaveTailscale()
            await publicDatabases.forget(input.databaseId)
          }
          throw cause
        }
      )
      await leaveTailscale()
      // Again, for its certificate's volume, which its container held.
      await publicDatabases.forget(input.databaseId)
      await resourceFreezes.forget("database", input.databaseId)
      await deploymentLogs.remove({ id: input.databaseId, kind: "database" })
      return deleted
    }
    case "database.wipe":
      return databases.wipe(relayDatabaseWipeSchema.parse(request.payload))
    case "database.credentials.rotate":
      return databases.rotateCredentials(
        relayRotateDatabaseCredentialsSchema.parse(request.payload)
      )
    case "database.network.write": {
      const input = relayDatabaseNetworkSchema.parse(request.payload)
      return Effect.runPromise(
        relayOperation(() => databases.updateNetwork(input)).pipe(
          Effect.ensuring(
            cleanupOperation("database connection snapshot", () =>
              snapshotHub.refresh()
            )
          )
        )
      )
    }
    // It opens once its name has its certificate, on the next pass.
    case "database.public.write": {
      const input = relayDatabasePublicWriteSchema.parse(request.payload)
      const kilnHost = input.public?.hostnames.find((name) =>
        isPlatformHostname(config, name)
      )
      if (kilnHost) {
        throw RelayRefusalError.make({
          code: "invalid_input",
          message: `${kilnHost} is Kiln's own address. Use another name for this database.`,
        })
      }
      await publicDatabases.write(input.databaseId, input.public)
      await refreshAfterChange()
      return {
        databaseId: input.databaseId,
        public: publicDatabases.status({ id: input.databaseId }),
      }
    }
    case "database.network.import":
      return {
        imported: await databaseConnections.importApps(
          relayDatabaseNetworkImportSchema.parse(request.payload).apps
        ),
      }
    case "database.dump.export":
      return databases.exportDump(
        relayDatabaseExportSchema.parse(request.payload)
      )
    case "database.dump.import":
      return databases.importDump(
        relayDatabaseImportSchema.parse(request.payload)
      )
    case "database.data.read": {
      const input = relayDatabaseDataReadSchema.parse(request.payload)
      return runRelayEffect(
        "relay.databases.data.read",
        browseManagedDatabase(
          databases,
          await databases.target(input.databaseId),
          input,
          input.request,
          { canWrite: false, readOnly: true }
        )
      )
    }
    case "app.resources.read": {
      const input = relayWorkloadUsageReadSchema.parse(request.payload)
      return workloadResources.usage("app", input.appId, input.history)
    }
    case "app.list":
      // Hearth's tables ask for specific views; its other reads, for the
      // whole list.
      return "requests" in payload
        ? apps.inventory(
            Schema.decodeUnknownSync(RelayInventoryLookupSchema)(payload)
              .requests,
            signal
          )
        : apps.list()
    case "app.provision.prepare": {
      const { idempotencyKey, ...input } = relayPrepareAppSchema.parse(
        request.payload
      )
      return runRelayEffect(
        "relay.app.provision.prepare",
        provisioningManager.prepare({
          kind: "app",
          idempotencyKey,
          input,
          instanceId: input.id,
          placeholder: apps.placeholder(input),
        })
      )
    }
    case "app.provision.claim": {
      const { appId } = relayProvisionAppSchema.parse(request.payload)
      return runRelayEffect(
        "relay.app.provision.claim",
        provisioningManager.claim("app", appId)
      )
    }
    case "app.provision.cancel": {
      const { appId } = relayProvisionAppSchema.parse(request.payload)
      const cancelled = await runRelayEffect(
        "relay.app.provision.cancel",
        provisioningManager.cancel("app", appId)
      )
      return { appId, cancelled }
    }
    case "app.delete": {
      const input = relayDeleteAppSchema.parse(request.payload)
      await notePowerChange(input.appId)
      // One still provisioning goes with whatever its create made: at most
      // its network and data directory.
      const discarded = await runRelayEffect(
        "relay.app.provision.discard",
        provisioningManager.discard("app", input.appId, () =>
          apps.discard(input.appId)
        )
      )
      if (discarded) {
        await runRelayEffect(
          "relay.apps.volumes.forget",
          volumes.forgetApp(client.id, input.appId)
        )
        await resourceFreezes.forget("app", input.appId)
        return { appId: input.appId, deleted: true }
      }
      const deleted = await apps.delete(input)
      // Hearth removed its services' DNS records from every node first.
      await lifecycle.removeFromTailscale(
        (memberId) => appTailscaleMember(memberId)?.appId === input.appId
      )
      // What its configuration mounted no longer keeps those volumes.
      await runRelayEffect(
        "relay.apps.volumes.forget",
        volumes.forgetApp(client.id, input.appId)
      )
      // Its routes go with it, so their hostnames are free again.
      await withRoutesLock("app.delete.routes", async () => {
        await runRelayEffect(
          "relay.apps.routes.clear",
          startup.state.replaceInstanceRoutes(appRouteOwner(input.appId), [])
        )
        await lifecycle.configureWebRoutes(
          await runRelayEffect(
            "relay.apps.routes.all",
            startup.state.listWebRoutes()
          )
        )
      })
      await resourceFreezes.forget("app", input.appId)
      return deleted
    }
    case "app.deployment.abort": {
      const { appId } = relayAppDeploymentAbortSchema.parse(request.payload)
      apps.abortDeployment(appId)
      return { aborted: true }
    }
    // What each instance's image tag names now, for every kind, each read
    // from where that kind keeps what it runs.
    case "instance.image.check": {
      const input = relayInstanceImageCheckSchema.parse(request.payload)
      const ids = input.instances.map(({ id }) => id)
      switch (input.kind) {
        case "app":
          // An App is asked about the image its config names, or with
          // none about the Brick it runs.
          return apps.checkImages(
            input.instances.map(({ id, image, registryLogins }) => ({
              appId: id,
              image: image ?? null,
              registryLogins,
            })),
            signal
          )
        case "database":
          return databases.checkImages(ids, signal)
        case "instance":
          return docker.checkImages(ids, signal)
      }
    }
    case "app.volumes.keep": {
      const input = relayAppVolumesKeepSchema.parse(request.payload)
      const kept = await runRelayEffect(
        "relay.apps.volumes.keep",
        volumes.composeVolumes(input.appId, input.name, input.keys)
      )
      return [...kept].map(([key, { id }]) => ({ id, key }))
    }
    case "app.volumes.write": {
      const input = relayAppVolumesWriteSchema.parse(request.payload)
      await runRelayEffect(
        "relay.apps.volumes.write",
        volumes.writeAppReferences(client.id, input.appId, input.volumeIds)
      )
      return { appId: input.appId, volumeIds: input.volumeIds }
    }
    case "database.data.write": {
      const input = relayDatabaseDataWriteSchema.parse(request.payload)
      return runRelayEffect(
        "relay.databases.data.write",
        browseManagedDatabase(
          databases,
          await databases.target(input.databaseId),
          input,
          input.request,
          { canWrite: true, readOnly: input.readOnly === true }
        )
      )
    }
    case "backup.task.enqueue":
      return runRelayEffect(
        "relay.backups.enqueue",
        backupManager
          .enqueue(backupTaskInputSchema.parse(request.payload))
          .pipe(Effect.map(sendBackupTask))
      )
    case "backup.task.cancel":
      return runRelayEffect(
        "relay.backups.cancel",
        backupManager
          .cancel(backupTaskCancelRequestSchema.parse(request.payload))
          .pipe(Effect.map((task) => (task ? sendBackupTask(task) : task)))
      )
    case "backup.restore.resolve": {
      const input = backupRestoreResolveSchema.parse(request.payload)
      await runRelayEffect(
        "relay.backups.resolveRestore",
        backupManager.resolveTarRestore(input.taskId, input.action)
      )
      return { resolved: true, taskId: input.taskId }
    }
    case "backup.restore.unfinished":
      return backupManager.unfinishedTarRestores()
    case "backup.task.list": {
      const asked = backupTaskListRequestSchema.parse(request.payload ?? {})
      return runRelayEffect(
        "relay.backups.list",
        backupManager.page(asked).pipe(
          Effect.map(({ changed, current, next }) => ({
            changed: changed.map(sendBackupTask),
            current: current.map(sendBackupTask),
            next,
          }))
        )
      )
    }
    case "transfer.source.prepare":
      return runRelayEffect(
        "relay.transfers.source.prepare",
        transferSources.prepare(
          Schema.decodeUnknownSync(RelayTransferSourcePrepareSchema)(payload)
        )
      )
    case "transfer.source.get":
      return transferSources.get(
        Schema.decodeUnknownSync(RelayTransferReferenceSchema)(payload)
      )
    case "transfer.source.discard":
      return runRelayEffect(
        "relay.transfers.source.discard",
        transferSources
          .discard(
            Schema.decodeUnknownSync(RelayTransferReferenceSchema)(payload)
          )
          .pipe(Effect.map((discarded) => ({ discarded })))
      )
    case "transfer.pull.start":
      return runRelayEffect(
        "relay.transfers.pull.start",
        transferPulls.start(
          Schema.decodeUnknownSync(RelayTransferPullStartSchema)(payload)
        )
      )
    case "transfer.pull.get":
      return transferPulls.get(
        Schema.decodeUnknownSync(RelayTransferReferenceSchema)(payload)
      )
    case "transfer.pull.cancel":
      return runRelayEffect(
        "relay.transfers.pull.cancel",
        transferPulls.cancel(
          Schema.decodeUnknownSync(RelayTransferReferenceSchema)(payload)
        )
      )
    case "transfer.space": {
      const input = Schema.decodeUnknownSync(RelayTransferSpaceRequestSchema)(
        payload
      )
      return runRelayEffect(
        "relay.transfers.space",
        Effect.gen(function* () {
          const target =
            input.rootId === undefined
              ? null
              : yield* Effect.tryPromise(() => transferRoot(input.rootId ?? ""))
          return yield* transferSpace({
            dataDirectory: config.dataDirectory,
            rootBytes: target ? target.bytes : null,
            rootsDirectory: config.rootDirectory,
          })
        })
      )
    }
    case "schedule.apply":
      return scheduleManager.apply(
        relayScheduleProjectionSchema.parse(request.payload)
      )
    case "schedule.run":
      return scheduleManager.runNow({
        revision: requiredPositiveInteger(payload, "revision"),
        scheduleId: requiredString(payload, "scheduleId"),
      })
    case "schedule.remove":
      return scheduleManager.remove({
        revision: requiredPositiveInteger(payload, "revision"),
        scheduleId: requiredString(payload, "scheduleId"),
      })
    case "schedule.overview": {
      const scheduleIds = Array.isArray(payload.scheduleIds)
        ? payload.scheduleIds.map((value) => {
            if (typeof value !== "string") {
              throw new Error("scheduleIds must contain strings")
            }
            return value
          })
        : undefined
      return scheduleManager.overview(scheduleIds, {
        history: payload.history !== false,
      })
    }
    case "schedule.outcomes":
      return scheduleManager.outcomes()
    case "instance.create": {
      if (!config.canProvisionInstances) {
        throw RelayRefusalError.make({
          code: "operation_refused",
          message: "New server provisioning is disabled on this Relay",
        })
      }
      const input = relayCreateInstanceSchema.parse(request.payload)
      const instance = await lifecycle.createInstanceWithId(
        plannedInstanceId(request),
        input
      )
      const name = input.name ?? instance.name
      await Effect.runPromise(
        relayOperation(() =>
          runRelayEffect(
            "relay.instance.createName",
            startup.state.setInstanceName(instance.id, name)
          )
        ).pipe(
          Effect.onError(() =>
            Effect.all(
              [
                cleanupOperation("instance create", () =>
                  lifecycle.deleteInstance(instance.id, true)
                ),
                cleanupOperation("instance name", () =>
                  runRelayEffect(
                    "relay.instance.createName.rollback",
                    startup.state.deleteInstanceName(instance.id)
                  )
                ),
              ],
              { concurrency: 2, discard: true }
            )
          )
        )
      )
      return refreshRelayInstance(instance)
    }
    case "instance.provision.prepare": {
      if (!config.canProvisionInstances) {
        throw RelayRefusalError.make({
          code: "operation_refused",
          message: "New server provisioning is disabled on this Relay",
        })
      }
      const prepared = relayPrepareInstanceSchema.parse(request.payload)
      const { idempotencyKey, instanceId, ...input } = prepared
      const { answers, placeholder } = await lifecycle.prepareInstance(
        instanceId,
        input
      )
      return runRelayEffect(
        "relay.instance.provision.prepare",
        provisioningManager.prepare({
          kind: "server",
          idempotencyKey,
          // With what was looked up for it, so the job installs the version
          // its placeholder shows.
          input: { ...input, variables: answers },
          instanceId,
          placeholder,
        })
      )
    }
    case "instance.provision.claim": {
      const { deploymentId, instanceId } =
        relayClaimInstanceProvisioningSchema.parse(request.payload)
      deploymentLogs.expectInstall(instanceId, deploymentId)
      return runRelayEffect(
        "relay.instance.provision.claim",
        provisioningManager.claim("server", instanceId)
      )
    }
    case "instance.provision.cancel": {
      const { instanceId } = relayProvisionInstanceSchema.parse(request.payload)
      const cancelled = await runRelayEffect(
        "relay.instance.provision.cancel",
        provisioningManager.cancel("server", instanceId)
      )
      return { cancelled, instanceId }
    }
    case "instance.startup.write": {
      const instanceId = requiredString(payload, "instanceId")
      const input = relayUpdateInstanceStartupSchema.parse(payload)
      if (restartWait.reserved && input.deploymentId) {
        throw new Error(deployAfterRestart)
      }
      const existing =
        (await snapshotHub.read()).instances.find(
          (candidate) => candidate.id === instanceId
        ) ?? relayInstanceSchema.parse(await requiredInstance(payload))
      return retainingInstance(existing, async () => {
        // A change of Brick is a deployment Hearth names.
        const instance = await deploymentLogs.run(
          { id: instanceId, kind: "instance" },
          input.deploymentId,
          "Changing the game server's Brick",
          (onPhase) => lifecycle.reconfigureInstance(instanceId, input, onPhase)
        )
        return relayInstanceWithStoredName(instance)
      })
    }
    // Deploying again, for every kind: each as it is set up, an App with
    // the configuration Hearth keeps for it.
    case "instance.deploy": {
      const input = relayDeployInstanceSchema.parse(request.payload)
      // Hearth may not know yet. An App's is taken all the same: Hearth makes
      // it again once the Relay is back, and wouldn't one that was refused.
      if (restartWait.reserved && input.kind !== "app") {
        throw new Error(deployAfterRestart)
      }
      switch (input.kind) {
        case "app": {
          const { id, kind: _kind, ...deploy } = input
          await notePowerChange(id)
          return apps.deploy({ ...deploy, appId: id })
        }
        case "database":
          return deploymentLogs.run(
            { id: input.id, kind: "database" },
            input.deploymentId,
            input.variables?.version !== undefined
              ? `Moving the database to version ${String(input.variables.version)}`
              : input.recipeDefinition
                ? "Updating the database's Brick"
                : "Redeploying the database",
            (onPhase, note) =>
              databases.redeploy(
                input.id,
                onPhase,
                note,
                input.recipe && input.recipeDefinition
                  ? {
                      recipe: input.recipe,
                      recipeDefinition: input.recipeDefinition,
                      variables: input.variables,
                    }
                  : undefined
              ),
            "database"
          )
        case "instance": {
          const existing =
            (await snapshotHub.read()).instances.find(
              (candidate) => candidate.id === input.id
            ) ??
            relayInstanceSchema.parse(
              await requiredInstance({ instanceId: input.id })
            )
          return retainingInstance(existing, async () =>
            relayInstanceWithStoredName(
              await deploymentLogs.run(
                { id: input.id, kind: "instance" },
                input.deploymentId,
                "Redeploying the game server",
                (onPhase) => lifecycle.redeployInstance(input.id, onPhase)
              )
            )
          )
        }
        case "tunnel":
          return deploymentLogs.run(
            { id: input.id, kind: "tunnel" },
            input.deploymentId,
            "Redeploying the tunnel",
            (onPhase, note) =>
              lifecycle.redeployTunnel(input.id, onPhase, note),
            "tunnel"
          )
      }
    }
    // Resource limits, for every kind. Each applies them its own way: a
    // game server from its next restart, a database and an App at once.
    case "instance.limits.write": {
      const input = relayInstanceLimitsWriteSchema.parse(payload)
      switch (input.kind) {
        case "database":
          return databases.setLimits({
            databaseId: input.id,
            limits: input.limits,
          })
        case "app":
          return apps.setLimits({
            appId: input.id,
            serviceLimits: input.serviceLimits,
          })
        case "instance": {
          const instance = await requiredInstance({ instanceId: input.id })
          await lifecycle.setInstanceLimits(instance, input.limits)
          const updated = (await docker.inspectInstances()).find(
            (candidate) => candidate.id === instance.id
          )
          if (!updated) throw new Error("Instance not found")
          return refreshRelayInstance(updated)
        }
      }
    }
    case "instance.rename": {
      const instance = await requiredInstance(payload)
      const name = relayInstanceNameSchema.parse(payload.name)
      await runRelayEffect(
        "relay.instance.rename",
        startup.state.setInstanceName(instance.id, name)
      )
      const snapshot = await snapshotHub.refresh()
      return (
        snapshot.instances.find(
          (candidate) => candidate.id === instance.id
        ) ?? { ...instance, name }
      )
    }
    case "instance.delete": {
      const instanceId = requiredString(payload, "instanceId")
      const provisioningJob = await runRelayEffect(
        "relay.instance.provision.readForDelete",
        startup.state.getProvisioningJob(instanceId)
      )
      if (provisioningJob) {
        const cancelled = await runRelayEffect(
          "relay.instance.provision.cancelForDelete",
          provisioningManager.cancel("server", instanceId)
        )
        if (!cancelled) {
          throw RelayRefusalError.make({
            code: "state_conflict",
            message:
              "Wait for server provisioning to finish before deleting it",
          })
        }
        if (
          provisioningJob.status === "failed" &&
          (await docker.findInstance(instanceId))
        ) {
          await lifecycle.deleteInstance(
            instanceId,
            payload.deleteData === true
          )
        } else {
          await lifecycle.deletePreparedInstance(
            instanceId,
            payload.deleteData === true
          )
        }
        await runRelayEffect(
          "relay.instance.deletePreparedName",
          startup.state.deleteInstanceName(instanceId)
        )
        await docker.setPendingLimits(instanceId, null)
        await resourceFreezes.forget("instance", instanceId)
        await deploymentLogs.remove({ id: instanceId, kind: "instance" })
        return { deleted: true, instanceId }
      }
      await lifecycle.deleteInstance(instanceId, payload.deleteData === true)
      await runRelayEffect(
        "relay.instance.deleteName",
        startup.state.deleteInstanceName(instanceId)
      )
      await runRelayEffect(
        "relay.instance.deletePendingPrimaryPort",
        startup.state.deletePendingPrimaryPort(instanceId)
      )
      await docker.setPendingLimits(instanceId, null)
      // Its routes go with it, so their hostnames are free again.
      await withRoutesLock("instance.delete.routes", async () => {
        await runRelayEffect(
          "relay.network.routes.deleteInstance",
          startup.state.replaceInstanceRoutes(instanceId, [])
        )
        await lifecycle.configureWebRoutes(
          await runRelayEffect(
            "relay.network.routes.afterDelete",
            startup.state.listWebRoutes()
          )
        )
      })
      await resourceFreezes.forget("instance", instanceId)
      await deploymentLogs.remove({ id: instanceId, kind: "instance" })
      return { deleted: true, instanceId }
    }
    // Power for a game server, database or App alike.
    case "instance.action": {
      const input = relayInstanceActionSchema.parse(payload)
      return power.requested(
        input.kind,
        input.kind === "instance"
          ? resolveInstanceReference(input.id)
          : input.id,
        input.action
      )
    }
    case "instance.resources.read": {
      const instanceId = requiredString(payload, "instanceId")
      const instance = (await snapshotHub.read()).instances.find(
        (candidate) => candidate.id === instanceId
      )
      if (!instance) throw new Error("Instance not found")
      return {
        history: docker.resourceHistory(instance.id),
        instance,
      }
    }
    case "instance.files.list":
      return withFileTarget(payload, (target) =>
        runRelayEffect("relay.files.tree", target.filesystem.tree(target.root))
      )
    case "instance.files.directory.list": {
      const input = relayDirectoryPageInputSchema.parse(payload)
      return withFileTarget(input, (target) =>
        runRelayEffect(
          "relay.files.directory",
          target.filesystem.directory(target.root, input)
        )
      )
    }
    case "instance.files.directory.sizes": {
      const input = relayDirectorySizesInputSchema.parse(payload)
      if (isRelayFileRoot(input.instanceId)) {
        // Host directories are too large to size recursively.
        await hostFileRoot(input.instanceId)
        return {
          instanceId: input.instanceId,
          pending: [],
          sizes: {},
        } satisfies RelayDirectorySizes
      }
      return withFileTarget(input, (target) =>
        runRelayEffect(
          "relay.files.directorySizes",
          target.filesystem.directorySizes(target.root, input)
        )
      )
    }
    case "instance.files.search": {
      const input = relayFileSearchPageInputSchema.parse(payload)
      return withFileTarget(input, (target) =>
        runRelayEffect(
          "relay.files.search",
          target.filesystem.search(target.root, input)
        )
      )
    }
    case "instance.files.stat": {
      const input = relayFileStatInputSchema.parse(payload)
      return withFileTarget(input, (target) =>
        runRelayEffect(
          "relay.files.stat",
          target.filesystem.entry(target.root, input.path)
        )
      )
    }
    case "instance.files.read":
      return withFileTarget(payload, (target) =>
        runRelayEffect(
          "relay.files.read",
          target.filesystem.read(target.root, requiredString(payload, "path"))
        )
      )
    case "instance.icon.read": {
      const input = relayIconReadInputSchema.parse(payload)
      if ("instanceId" in input) {
        return withFileTarget(input, (target) =>
          runRelayEffect(
            "relay.icon.read",
            target.filesystem.readIcon(target.root, input.path)
          )
        )
      }
      const container = await apps.serviceContainer(input.appId, input.service)
      if (!container) throw new Error(`Service ${input.service} isn't running`)
      const file = await runRelayEffect(
        "relay.icon.readContainer",
        relayEngine.readContainerFile(
          container.id,
          input.path,
          relayIconMaxBytes
        )
      )
      if (!file) return null
      // Only images, so nothing else in the container can be read this way.
      if (!sniffIconImage(file.bytes)) {
        throw new Error(
          "This file isn't a PNG, JPEG, GIF, WebP, ICO, or SVG image"
        )
      }
      return relayIconReadResultSchema.parse({
        contentBase64: file.bytes.toString("base64"),
        modifiedAt: Math.max(0, Math.trunc(file.modifiedAt)),
        size: file.bytes.byteLength,
      })
    }
    case "instance.files.write": {
      const input = relaySaveFileInputSchema.parse(payload)
      return withFileTarget(payload, (target) =>
        runRelayEffect(
          "relay.files.write",
          target.filesystem.write(
            target.root,
            requiredString(payload, "path"),
            input
          )
        )
      )
    }
    case "instance.files.put": {
      const input = relayFilePutInputSchema.parse(payload)
      const content = Buffer.from(input.contentBase64, "base64")
      return withFileTarget(input, (target) =>
        runRelayEffect(
          "relay.files.put",
          target.filesystem
            .upload(
              target.root,
              input.path,
              (async function* () {
                yield content
              })(),
              () => true,
              input.unlessModifiedSince
            )
            .pipe(
              Effect.map((written) =>
                relayFilePutResultSchema.parse({
                  ...written,
                  conflict: false,
                })
              ),
              // The precondition is checked as the file is committed.
              Effect.catchIf(
                (error) => error.code === "file_changed",
                () =>
                  target.filesystem.fingerprint(target.root, input.path).pipe(
                    Effect.map((current) =>
                      relayFilePutResultSchema.parse({
                        conflict: true,
                        current,
                      })
                    )
                  )
              )
            )
        )
      )
    }
    case "instance.files.upload-url": {
      const input = relayRemoteFileUploadSchema.parse(request.payload)
      return withFileTarget(input, (target) =>
        runRelayEffect(
          "relay.files.uploadUrl",
          withRemoteFileSource(input.url, (source) =>
            target.filesystem
              .upload(target.root, input.path, source)
              .pipe(Effect.map(relayRemoteFileUploadResultSchema.parse))
          )
        )
      )
    }
    case "instance.files.mutate.result": {
      const input = relayFileMutationInputSchema.parse(payload)
      return withFileTarget(payload, (target) =>
        runRelayEffect(
          "relay.files.mutate",
          target.filesystem.mutate(target.root, input)
        )
      )
    }
    case "instance.files.database.read": {
      const input = relayFileDatabaseReadInputSchema.parse(payload)
      return withFileTarget(input, (target) =>
        runRelayEffect(
          "relay.files.database.read",
          target.databaseBrowser.read(target.root, input)
        )
      )
    }
    case "instance.files.database.write": {
      const input = relayFileDatabaseWriteInputSchema.parse(payload)
      return withFileTarget(input, (target) =>
        runRelayEffect(
          "relay.files.database.write",
          target.databaseBrowser.write(target.root, input)
        )
      )
    }
    case "instance.console.history":
      return docker.console(
        await requiredInstance(payload),
        typeof payload.limit === "number" ? payload.limit : 2_000
      )
    case "instance.console.write": {
      const instance = await requiredInstance(payload)
      const input = relayConsoleCommandSchema.parse(payload)
      const { intentionalStop } = await docker.sendCommand(
        instance,
        input.command
      )
      if (intentionalStop) power.changed("instance", instance.id)
      return { accepted: true, command: input.command }
    }
    case "instance.console.complete": {
      const instance = await requiredInstance(payload)
      const input = relayConsoleCompletionInputSchema.parse(payload)
      return docker.completeCommand(instance, input.input, input.cursor)
    }
    case "instance.logs.share": {
      const instance = await requiredInstance(payload)
      const input = relayConsoleShareInputSchema.parse(payload)
      const log = await docker.consoleLog(instance)
      return runRelayEffect(
        "mclogs.upload",
        uploadConsoleLogToMclogs(config.mclogsApiUrl, log, input)
      )
    }
    // Any kind's deployment log. The kind picked the action that let this
    // through, so it picks the folder too.
    case "instance.deployment.read": {
      const { deploymentId, id, kind } =
        relayDeploymentReadSchema.parse(payload)
      return kind === "app"
        ? apps.readDeployment(id, deploymentId)
        : deploymentLogs.read({ id, kind }, deploymentId)
    }
    case "instance.network.ports.reserve": {
      const instance = await requiredInstance(payload)
      const input = relayInstancePortLeaseRequestSchema.parse({
        externalPort: payload.externalPort,
        leaseId: payload.leaseId,
        overridePortRange: payload.overridePortRange,
        protocol: payload.protocol,
      })
      return runRelayEffect(
        "relay.ports.reserve",
        lifecycle.reserveInstancePortEffect(instance.id, input)
      )
    }
    case "instance.network.ports.release": {
      const instance = await requiredInstance(payload)
      const input = relayInstancePortLeaseReleaseSchema.parse({
        leaseId: payload.leaseId,
      })
      await runRelayEffect(
        "relay.ports.release",
        lifecycle.releaseInstancePortEffect(instance.id, input.leaseId)
      )
      return { released: true }
    }
    case "instance.network.ports.write": {
      const instance = await requiredInstance(payload)
      const retainedInstance =
        (await snapshotHub.read()).instances.find(
          (candidate) => candidate.id === instance.id
        ) ?? relayInstanceSchema.parse(instance)
      // `expected` is what a single port's change read, which the save is
      // checked against; the Network page's whole-list save sends null.
      const { expected, ports } = relayInstancePortsWriteSchema.parse(payload)
      const routes = await runRelayEffect(
        "relay.network.ports.routes",
        startup.state.listInstanceRoutes(instance.id)
      )
      return retainingInstance(retainedInstance, async () => {
        const stored = await runRelayEffect(
          "relay.instance.pendingPrimaryPort.forPorts",
          startup.state.getPendingPrimaryPort(instance.id)
        )
        const saved = await lifecycle.updateInstancePorts(
          instance.id,
          ports,
          routes,
          {
            expected,
            pendingPrimaryPort: stored
              ? {
                  id: stored.id,
                  internalPort: stored.internalPort,
                  name: stored.name,
                  protocol: stored.protocol,
                }
              : null,
          }
        )
        // A save that asked for nothing new leaves what's set aside.
        if (saved.changed && saved.instance.pendingPrimaryPort) {
          await runRelayEffect(
            "relay.instance.pendingPrimaryPort.set",
            startup.state.setPendingPrimaryPort(
              instance.id,
              saved.instance.pendingPrimaryPort
            )
          )
        } else if (saved.changed) {
          await runRelayEffect(
            "relay.instance.pendingPrimaryPort.clear",
            startup.state.deletePendingPrimaryPort(instance.id)
          )
        }
        return {
          ...saved,
          instance: await relayInstanceWithStoredName(saved.instance),
        }
      })
    }
    case "instance.network.routes.read":
      return webRouteState(relayInstanceWebRoutesReadSchema.parse(payload))
    case "instance.network.routes.check": {
      const input = relayInstanceWebRoutesReadSchema.parse(payload)
      const owner = await webRouteOwner(input)
      return relayInstanceWebRoutesCheckSchema.parse({
        answers: await lifecycle.checkWebRoutes(
          await runRelayEffect(
            "relay.network.routes.check",
            startup.state.listInstanceRoutes(owner)
          )
        ),
      })
    }
    case "instance.network.primaries.carried": {
      const carried = await runRelayEffect(
        "relay.routes.primaries.carried",
        startup.state.listCarriedPrimaryRoutes()
      )
      return relayCarriedPrimaryRoutesSchema.parse({
        routes: carried.map(({ instanceId, routeId }) => {
          const appId = appIdFromRouteOwner(instanceId)
          return appId
            ? { id: routeId, resourceId: appId, resourceType: "app" }
            : { id: routeId, resourceId: instanceId, resourceType: "instance" }
        }),
      })
    }
    case "instance.network.primaries.forget":
      await runRelayEffect(
        "relay.routes.primaries.forget",
        startup.state.forgetCarriedPrimaryRoutes(
          relayForgetCarriedPrimaryRoutesSchema.parse(payload).routeIds
        )
      )
      return { forgotten: true }
    case "instance.network.databases.remove": {
      const input = relayRemoveDatabaseConnectionSchema.parse(payload)
      const instance = await requiredInstance(payload)
      const member = { id: instance.id, kind: "instance" } as const
      await databaseConnections.set(
        member,
        input.databaseId,
        false,
        input.databaseRelayId
      )
      await databaseConnections.reconcile(member, [
        { container: instance.service },
      ])
      const snapshot = await snapshotHub.refresh()
      return snapshot.instances.find(
        (candidate) => candidate.id === instance.id
      )
    }
    case "instance.network.routes.write": {
      const input = relayInstanceWebRoutesWriteSchema.parse(payload)
      if (input.deferCertificates?.length && !traefikServesWebRoutes(config)) {
        throw RelayRefusalError.make({
          code: "invalid_input",
          message:
            "Deferring certificates requires bundled Traefik on this Relay.",
        })
      }
      const owner = await webRouteOwner(input)
      const configuredRoutes = await runRelayEffect(
        "relay.network.routes.collisionCheck",
        startup.state.listWebRoutes()
      )
      const routes = assignRelayWebRouteIds(
        owner,
        input.routes,
        configuredRoutes
      )
      const kilnHost = routes
        .map((route) => platformHostnameClaim(config, route))
        .find(Boolean)
      if (kilnHost) {
        throw RelayRefusalError.make({
          code: "invalid_input",
          message: `https://${kilnHost} is Kiln's own address. Use another hostname for this route.`,
        })
      }
      const collision = webRouteCollision(owner, routes, configuredRoutes)
      if (collision) {
        throw RelayRefusalError.make({
          code: "invalid_input",
          message: `Another server or app already uses https://${collision}. Hostname and path routes must be unique on a Relay.`,
        })
      }
      const previous = await runRelayEffect(
        "relay.network.routes.previous",
        startup.state.listInstanceRoutes(owner)
      )
      await runRelayEffect(
        "relay.network.routes.replace",
        startup.state.replaceInstanceRoutes(owner, routes)
      )
      lifecycle.certificates.hold(input.holdCertificates ?? [])
      await Effect.runPromise(
        relayOperation(async () => {
          if (input.deferCertificates?.length) {
            await lifecycle.certificates.defer(input.deferCertificates, {
              id: input.id,
              kind: input.kind === "app" ? "app" : "server",
            })
          }
          await lifecycle.configureWebRoutes(
            await runRelayEffect(
              "relay.network.routes.all",
              startup.state.listWebRoutes()
            )
          )
        }).pipe(
          Effect.onError(() =>
            cleanupOperation("web route rollback", async () => {
              await runRelayEffect(
                "relay.network.routes.rollback",
                startup.state.replaceInstanceRoutes(owner, previous)
              )
              await lifecycle.configureWebRoutes(
                await runRelayEffect(
                  "relay.network.routes.rollbackAll",
                  startup.state.listWebRoutes()
                )
              )
            })
          )
        )
      )
      return webRouteState(input)
    }
    case "relay.installation.read":
      await requireFullAccess(client.id, "read this Relay's installation ID")
      return runRelayEffect(
        "relay.installation.read",
        Effect.gen(function* () {
          return {
            fixed: yield* installationFixed(config),
            installationId: config.installationId,
          }
        })
      )
    case "relay.installation.replace": {
      const input = relayInstallationReplaceInputSchema.parse(request.payload)
      await requireFullAccess(client.id, "replace this Relay's installation ID")
      return runRelayEffect(
        "relay.installation.replace",
        replaceInstallationId(config, startup.state, input)
      )
    }
    case "relay.platform.read":
      return kilnStatus(await clientRecord(client.id))
    case "relay.platform.database.read": {
      const input = relayPlatformDatabaseReadSchema.parse(request.payload)
      await requirePlatformReader(client.id, "browse Kiln's database")
      return runRelayEffect(
        "relay.platform.database.read",
        browseManagedDatabase(
          databases,
          await platformDatabaseTarget(input.databaseName),
          input,
          input.request,
          { canWrite: false, readOnly: true }
        )
      )
    }
    // What opens every backup of Kiln, so only its own Hearth's to read. Not
    // a change, so neither the Relay's journal nor Hearth's audit keeps the
    // answer.
    case "relay.platform.recovery.read":
      if (
        !mayReadRecoveryCode(
          config,
          platformPass.state ?? platformStartup.state,
          await clientRecord(client.id)
        )
      ) {
        throw new Error(
          "Only the Hearth that runs beside this Relay can read Kiln's recovery code"
        )
      }
      return runRelayEffect(
        "relay.platform.recovery.read",
        platformRecoveryCode(config, startup.state)
      )
    case "relay.platform.database.write": {
      const input = relayPlatformDatabaseWriteSchema.parse(request.payload)
      await requirePlatformReader(client.id, "change Kiln's database")
      return runRelayEffect(
        "relay.platform.database.write",
        browseManagedDatabase(
          databases,
          await platformDatabaseTarget(input.databaseName),
          input,
          input.request,
          { canWrite: true, readOnly: input.readOnly === true }
        )
      )
    }
    case "relay.platform.action": {
      const input = relayPlatformActionInputSchema.parse(request.payload)
      const record = await clientRecord(client.id)
      if (input.action === "restore") {
        // It replaces what this Hearth is, so only the Hearth itself may ask.
        if (
          !mayReadRecoveryCode(
            config,
            platformPass.state ?? platformStartup.state,
            record
          )
        ) {
          throw new Error(
            "Only the Hearth that runs beside this Relay can restore Kiln"
          )
        }
        if (restartWait.reserved) throw new Error(aboutToRestart)
        // Read first: once it has started, Hearth isn't told it failed.
        const status = await kilnStatus(record)
        await startKilnRestore(input.source, signal)
        await appendRelayAudit("platform.action", client.id, request.id, {
          action: input.action,
        })
        return status
      }
      if (
        !platformStartup.state ||
        !isPlatformOwner(platformPass.state ?? platformStartup.state, record)
      ) {
        throw new Error(
          "Only the Hearth this Relay installed can restart or repair Kiln's services"
        )
      }
      if (input.action === "restart" && input.role === "hearth") {
        await runRelayEffect(
          "relay.platform.checkRestart",
          checkHearthRestart(platformContext)
        )
        // Hearth is the one asking: it restarts once it has its answer,
        // taking its turn in the lanes then.
        forkRelayEffect(
          "relay.platform.restartHearth",
          Effect.sleep("1 second").pipe(
            Effect.andThen(
              lanes.run(
                {
                  label: "platform.restart",
                  locks: [exclusive(laneKeys.platform)],
                },
                restartPlatformService(platformContext, "hearth")
              )
            ),
            Effect.catch((cause) =>
              Effect.sync(() => {
                reportRelayError(cause, {
                  operation: "relay.platform.restartHearth",
                })
              })
            )
          )
        )
      } else {
        const result = await runRelayEffect(
          "relay.platform.action",
          platformAction(platformContext, input)
        )
        if (input.action === "repair") notePlatformPass(result)
      }
      await appendRelayAudit("platform.action", client.id, request.id, {
        action: input.action,
        ...(input.action === "restart" ? { role: input.role } : {}),
      })
      return kilnStatus(record)
    }
    case "relay.settings.write": {
      const input = relaySettingsWriteSchema.parse(request.payload)
      // Settings can hold a credential, and another installation's Hearth
      // isn't this Relay's to take them from.
      if (input.installationId !== config.installationId) {
        throw new Error(
          "Only a Hearth of this Relay's installation can send its settings"
        )
      }
      const address = installationSettings.kept("KILN_URL")
      const answer = await runRelayEffect(
        "relay.settings.write",
        Effect.gen(function* () {
          const taken = yield* installationSettings.take(input)
          // Drivers read this when creating a network. Keep the networks
          // already in use, including any deployment in progress.
          config.networkPool =
            installationSettings.kept("KILN_RELAY_NETWORK_POOL") ??
            DEFAULT_NETWORK_POOL
          config.containerLogLimit =
            installationSettings.kept("KILN_CONTAINER_LOG_LIMIT") ??
            DEFAULT_CONTAINER_LOG_LIMIT
          useContainerLogLimit(config.containerLogLimit)
          const moved = installationSettings.kept("KILN_URL")
          const sender = yield* startup.state.findClientById(client.id)
          if (sender && address && moved) {
            yield* followKilnAddress(startup.state, sender, address, moved)
          }
          return taken
        })
      )
      const moved = installationSettings.kept("KILN_URL")
      if (moved !== address) controlDials.wake()
      // The Relay that runs Kiln moves it as it starts, so it restarts,
      // once Hearth has its answer. One that can't just now says the address
      // waits on its restart, and tries again when it's next sent it.
      const platform = platformPass.state ?? platformStartup.state
      if (!platform || !moved || platform.hearth.url === moved) return answer
      const restart = await recoverPromise(reserveRelayRestart, () => null)
      if (!restart) {
        return { ...answer, restart: [...answer.restart, "KILN_URL"] }
      }
      restartRelayContainer(restart)
      return answer
    }
    case "relay.kiln-watch.read":
      return runRelayEffect(
        "relay.kiln-watch.read",
        kilnWatch.status(relayKilnWatchReadSchema.parse(request.payload))
      )
    case "relay.kiln-watch.write": {
      await runRelayEffect(
        "relay.kiln-watch.write",
        kilnWatch.write(relayKilnWatchWriteSchema.parse(request.payload))
      )
      return {}
    }
    case "relay.kiln-watch.hold": {
      await runRelayEffect(
        "relay.kiln-watch.hold",
        kilnWatch.hold(relayKilnWatchHoldSchema.parse(request.payload))
      )
      return {}
    }
    case "relay.kiln-watch.test":
      return runRelayEffect(
        "relay.kiln-watch.test",
        kilnWatch.test(relayKilnWatchTestSchema.parse(request.payload))
      )
    case "relay.log-drain.read":
      return runRelayEffect("relay.log-drain.read", logDrain.status())
    case "relay.log-drain.write": {
      await runRelayEffect(
        "relay.log-drain.write",
        logDrain.write(relayLogDrainWriteSchema.parse(request.payload))
      )
      return {}
    }
    case "relay.rename": {
      await renameRelay(requiredString(payload, "name"))
      await snapshotHub.refresh()
      await appendRelayAudit("relay.renamed", client.id, request.id, {
        ...(request.parent && {
          hearthOperationId: request.parent.operationId,
        }),
        name: relayIdentity.name,
      })
      return { id: relayIdentity.id, name: relayIdentity.name }
    }
    case "sftp.authorization.resolve":
      throw new Error(`${request.operation} is not available yet`)
  }
}

function kilnStatus(record: Awaited<ReturnType<typeof clientRecord>>) {
  return runRelayEffect(
    "relay.platform.read",
    readRestoreOutcome(startup.state).pipe(
      Effect.flatMap((restored) =>
        platformStatus(platformReadContext(), record, restored)
      )
    )
  )
}

// Checks the backup before anything is stopped, then restores it once Hearth
// has its answer, taking its turn in the lanes.
async function startKilnRestore(
  source: Extract<RelayPlatformActionInput, { action: "restore" }>["source"],
  signal: AbortSignal
): Promise<void> {
  const key = await runRelayEffect(
    "relay.platform.restore.key",
    platformBackupKey(config, startup.state)
  )
  if (!key) throw new Error("This Relay has no key for Kiln's backups")
  const downloaded =
    source.kind === "backup" && source.archive.kind === "remote"
      ? join(config.dataDirectory, "restores", `kiln-${randomUUID()}.kiln`)
      : null
  const discard = downloaded
    ? Effect.promise(() => rm(downloaded, { force: true }))
    : Effect.void
  const { manifest, path } = await Effect.runPromise(
    Effect.tryPromise({
      try: async () => {
        const path =
          source.kind === "undo"
            ? (
                await runRelayEffect(
                  "relay.platform.restore.undo",
                  readRestoreOutcome(startup.state)
                )
              )?.undo
            : await materializeBackupArtifact(
                config,
                {
                  archive: undefined,
                  backupId: source.backupId,
                  source: source.archive,
                },
                downloaded ?? ""
              )
        if (!path) throw new Error("There's nothing to undo")
        const manifest = await recoverPromise(
          () => inspectEncryptedPlatformBackup(key, path),
          () => null
        )
        if (manifest?.installationId !== config.installationId) {
          throw new Error(
            manifest
              ? "That backup belongs to another Kiln"
              : "That backup was made with another recovery code, or it's damaged. Restore it on the Relay's host, where it can ask for the code."
          )
        }
        // Whoever asked has been told it failed.
        if (signal.aborted) throw new Error("Relay request was cancelled")
        return { manifest, path }
      },
      catch: (cause) => cause,
    }).pipe(Effect.tapError(() => discard))
  )
  // A restart may have been asked for since, as while it was downloaded.
  const release = restartWait.admit()
  if (!release) {
    await Effect.runPromise(discard)
    throw new Error(aboutToRestart)
  }
  const { createdAt } = manifest
  kilnRestoreFiber = forkRelayEffect(
    "relay.platform.restoreKiln",
    lanes
      .run(
        {
          label: "platform.restore",
          locks: [exclusive(laneKeys.platform)],
        },
        // Begun once Hearth has its answer.
        Effect.sleep("1 second").pipe(
          Effect.andThen(
            restoreForHearth(
              {
                config,
                engine: relayEngine,
                source: path,
                state: startup.state,
              },
              createdAt
            )
          ),
          Effect.andThen(
            platformStartup.state
              ? reconcilePlatform(platformContext).pipe(
                  Effect.tap((result) =>
                    Effect.sync(() => notePlatformPass(result))
                  )
                )
              : Effect.void
          )
        )
      )
      .pipe(
        Effect.ensuring(Effect.sync(release)),
        Effect.ensuring(discard),
        Effect.catch((cause) =>
          Effect.sync(() => {
            reportRelayError(cause, { operation: "relay.platform.restoreKiln" })
          })
        )
      )
  )
}

function platformReadContext() {
  return {
    blocked: platformPass.blocked,
    config,
    engine: relayEngine,
    issue: platformPass.issue,
  }
}

function clientRecord(clientId: string) {
  return runRelayEffect(
    "relay.platform.client",
    startup.state.findClientById(clientId)
  )
}

// A Relay's installation ID is a full-access Hearth's to read or change.
async function requireFullAccess(
  clientId: string,
  purpose: string
): Promise<void> {
  const record = await clientRecord(clientId)
  if (record?.role !== "full_access") {
    throw new Error(`Only a full-access Hearth can ${purpose}`)
  }
}

// Shells in Kiln's containers: only the Hearth this Relay installed.
async function requirePlatformOwner(clientId: string): Promise<void> {
  const record = await clientRecord(clientId)
  const state = platformPass.state ?? platformStartup.state
  if (!state || !isPlatformOwner(state, record)) {
    throw new Error(
      "Only the Hearth this Relay installed can open shells in Kiln's services"
    )
  }
}

// Hearth's logs and database: the installed Hearth's, or, for services this
// Relay only reports, a full-access Hearth's. Its database also takes the
// login Hearth sends, so another Hearth can't open it without knowing that.
async function requirePlatformReader(
  clientId: string,
  purpose = "read Kiln's logs"
): Promise<void> {
  const record = await clientRecord(clientId)
  const allowed = platformStartup.state
    ? isPlatformOwner(platformPass.state ?? platformStartup.state, record)
    : record?.role === "full_access"
  if (!allowed) {
    throw new Error(`Only the Hearth this Relay installed can ${purpose}`)
  }
}

// Hearth's MySQL container, described for browsing as a managed database is.
async function platformDatabaseTarget(
  databaseName: string
): Promise<BrowsableDatabase> {
  const container = await runRelayEffect(
    "relay.platform.database.target",
    platformTargetContainer(platformReadContext(), "database")
  )
  if (!container) {
    throw new Error("Kiln's database container isn't on this Relay's host")
  }
  return {
    containerId: container.Id,
    databaseName,
    engine: "mysql",
    internalPort: 3306,
    observedState: container.State.Running ? "running" : "stopped",
  }
}

function notePlatformPass(result: PlatformPassResult): void {
  if (result.issue !== platformPass.issue) {
    if (result.issue) console.warn(`Kiln's services: ${result.issue}`)
    else if (platformPass.issue) console.log("Kiln's services are running")
  }
  platformPass = {
    ...result,
    state: result.state ?? platformPass.state,
  }
}

/**
 * Passes over Kiln's services every 30 seconds in platform mode. Otherwise
 * looks once a minute for a Hearth beside this Relay, to report it. A
 * platform-mode pass waits its turn in the lanes, so a paused Relay leaves
 * Kiln's services alone.
 */
function platformLoop() {
  if (!platformStartup.state) {
    return refreshExternalPlatform.pipe(
      Effect.ignore,
      Effect.andThen(Effect.sleep("1 minute")),
      Effect.forever
    )
  }
  return lanes
    .run(
      { label: "platform.reconcile", locks: [exclusive(laneKeys.platform)] },
      reconcilePlatform(platformContext)
    )
    .pipe(
      Effect.tap((result) => Effect.sync(() => notePlatformPass(result))),
      // Kiln's network exists once a pass has run; Traefik retries here, in
      // its own turn, since it changes the routes and reads Kiln's services.
      Effect.andThen(
        runOperation(lanes, repairPlatformEdge, undefined, {
          kind: "timer",
        })
      ),
      Effect.catchIf(
        (cause) => cause instanceof LaneRejectedError,
        () => Effect.void
      ),
      Effect.andThen(Effect.sleep("30 seconds")),
      Effect.forever
    )
}

// Every minute, when one is opened, closed or deleted, or when a waiting
// certificate comes.
function publicDatabaseLoop() {
  // Each step on its own: one database turned away, as one frozen for its
  // deletion, or Traefik failing, leaves the others to go on.
  const step = (label: string, run: Effect.Effect<unknown, unknown>) =>
    run.pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.failCause(cause)
          : Cause.squash(cause) instanceof LaneRejectedError
            ? Effect.void
            : Effect.logWarning(label, cause)
      )
    )
  return Effect.gen(function* () {
    if (JSON.stringify(publicDatabases.names()) !== publicDatabaseNames) {
      yield* step(
        "Traefik couldn't follow public databases' names",
        runOperation(lanes, followPublicDatabaseNames, undefined, {
          kind: "timer",
        })
      )
    }
    for (const id of publicDatabases.ids()) {
      yield* step(
        "Keeping a public database open failed",
        runOperation(lanes, reconcilePublicDatabase, id, { kind: "timer" })
      )
    }
    if (publicDatabases.ids().length > 0) {
      yield* step(
        "The Relay's snapshot didn't refresh",
        promiseEffect(() => snapshotHub.refresh())
      )
    }
  }).pipe(
    Effect.andThen(
      Effect.raceFirst(
        Effect.sleep("1 minute"),
        Effect.promise(() => publicDatabases.woken())
      )
    ),
    Effect.forever
  )
}

// Every 15 seconds, or when a route newly waits: lookups outside the lane,
// changes inside it.
function certificateLoop() {
  return Effect.tryPromise(() => lifecycle.certificates.lookUp()).pipe(
    Effect.flatMap((lookups) =>
      lookups.due
        ? lanes.run(
            {
              label: "web.certificates.refresh",
              locks: [exclusive(laneKeys.routes)],
            },
            Effect.tryPromise(async () =>
              applyCertificateCheck(await lifecycle.certificates.apply(lookups))
            )
          )
        : Effect.void
    ),
    Effect.catch((cause) =>
      cause instanceof LaneRejectedError
        ? Effect.void
        : Effect.logWarning("Checking web route certificates failed", cause)
    ),
    Effect.andThen(
      Effect.raceFirst(
        Effect.sleep("15 seconds"),
        Effect.promise(() => lifecycle.certificates.woken())
      )
    ),
    Effect.forever
  )
}

// Rewrites Traefik's routes when owed and refreshes the snapshot. The caller
// holds the routes lock.
async function applyCertificateCheck(
  result: CertificateCheck,
  hostname?: string
): Promise<void> {
  if (result.rewrite) {
    await traceRelayPromise("relay.certificates.refresh", () =>
      lifecycle.refreshTraefikCertificates()
    )
  }
  if (result.changed || result.rewrite) await snapshotHub.refresh()
  // A public database's certificate may have just come.
  if (result.changed) publicDatabases.nudge()
  // Only for a check by hand. Last, so a restart that fails fails the check
  // and leaves the refusal for the next.
  if (result.restart && hostname) {
    await traceRelayPromise("relay.certificates.restartTraefik", () =>
      lifecycle.restartTraefik()
    )
    lifecycle.certificates.restarted(hostname)
    await lifecycle.refreshTraefikCertificates()
    await snapshotHub.refresh()
  }
}

/**
 * Before Hearth starts, while it hasn't paired yet, makes sure the bootstrap
 * invitation it pairs with hasn't expired: Hearth may start long after the
 * Relay, after a slow image pull or a stop for maintenance. Returns a new
 * invitation's ID, for the pass to record as the installed Hearth's.
 */
function ensurePlatformInvitation(): Effect.Effect<string | null> {
  return Effect.gen(function* () {
    if (!config.bootstrapToken) return null
    const token = Redacted.value(config.bootstrapToken)
    const clients = yield* startup.state.listClients()
    if (clients.length > 0) return null
    const current = initialPairing.invitation
    if (
      initialPairing.kind === "automatic" &&
      current &&
      current.envelope.expiresAt - Date.now() > 5 * 60_000
    ) {
      return null
    }
    if (current) {
      yield* startup.state.revokeInvitation(
        current.envelope.invitationId,
        Date.now()
      )
    }
    const invitation = yield* createPairingInvitation({
      config,
      identity: relayIdentity,
      role: "full_access",
      state: startup.state,
      tls: activeTls,
      token,
    })
    yield* startup.state.setMetadata(
      "networking_initial_invitation",
      JSON.stringify({
        createdAt: Date.now(),
        invitationId: invitation.envelope.invitationId,
        kind: "automatic",
      })
    )
    initialPairing = { invitation, kind: "automatic" }
    return invitation.envelope.invitationId
  }).pipe(
    Effect.catch((cause) =>
      Effect.sync(() => {
        reportRelayError(cause, { operation: "relay.platform.invitation" })
        return null
      })
    )
  )
}

function relayClientRole(value: unknown): RelayClientRole {
  if (value === "full_access" || value === "read_only" || value === "custom") {
    return value
  }
  throw new Error("Relay client role is invalid")
}

function relayActionSelection(value: unknown): ReadonlyArray<RelayAction> {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > relayActions.length) {
    throw new Error("Relay client actions are invalid")
  }
  const selected = new Set(value)
  if ([...selected].some((action) => typeof action !== "string")) {
    throw new Error("Relay client actions are invalid")
  }
  return relayActions.filter((action) => selected.has(action))
}

// Recorded once a change is made, so failing to record it is logged rather
// than telling Hearth the change failed.
async function appendRelayAudit(
  event: string,
  clientId: string | null,
  requestId: string | null,
  details: Readonly<Record<string, unknown>>
): Promise<void> {
  await runRelayEffect(
    `relay.audit.${event}`,
    startup.state
      .appendAudit({
        clientId,
        details,
        event,
        id: randomUUID(),
        occurredAt: Date.now(),
        requestId,
      })
      .pipe(
        Effect.catchCause((cause) =>
          logException(Cause.squash(cause), {
            operation: `relay.audit.${event}`,
          })
        )
      )
  )
}

function scheduleClientReconnect(clientId: string): void {
  Effect.runFork(
    Effect.sleep("25 millis").pipe(
      Effect.andThen(Effect.sync(() => controlSocket.refreshClient(clientId)))
    )
  )
}

function scheduleClientRevocation(clientId: string): void {
  Effect.runFork(
    Effect.sleep("25 millis").pipe(
      Effect.andThen(Effect.sync(() => controlSocket.revokeClient(clientId)))
    )
  )
}

// The ID a game server create planned its locks for, chosen once.
function plannedInstanceId(request: RelayControlRequest): string {
  let id = newInstanceIds.get(request)
  if (id === undefined) {
    id = newInstanceId()
    newInstanceIds.set(request, id)
  }
  return id
}

// The fields a request's locks come from. A malformed payload takes no
// locks; its handler rejects it.
function lockFields(value: unknown): Readonly<Record<string, unknown>> {
  return Predicate.isObject(value) && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function payloadRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Relay request payload must be an object")
  }
  return Object.fromEntries(Object.entries(value))
}

function requiredString(
  value: Readonly<Record<string, unknown>>,
  key: string
): string {
  const field = value[key]
  if (typeof field !== "string" || !field) {
    throw new Error(`${key} is required`)
  }
  return field
}

function optionalString(
  value: Readonly<Record<string, unknown>>,
  key: string
): string | undefined {
  const field = value[key]
  return typeof field === "string" && field ? field : undefined
}

function requiredPositiveInteger(
  value: Readonly<Record<string, unknown>>,
  key: string
): number {
  const field = value[key]
  if (!Number.isSafeInteger(field) || Number(field) <= 0) {
    throw new Error(`${key} must be a positive integer`)
  }
  return Number(field)
}

function systemUpdateTarget(value: unknown): {
  targetContainer: string
  targetImage: string
  version: string
} {
  const target = payloadRecord(value)
  return {
    targetContainer: requiredString(target, "targetContainer"),
    targetImage: requiredString(target, "targetImage"),
    version: requiredString(target, "version"),
  }
}

// What the Relay's state keeps an instance's routes under, once the
// instance is known to be here: a game server's ID, or an App's with its
// prefix.
async function webRouteOwner(of: { id: string; kind: "app" | "instance" }) {
  if (of.kind === "app") {
    await apps.get(of.id)
    return appRouteOwner(of.id)
  }
  return (await requiredInstance({ instanceId: of.id })).id
}

// An instance's routes, and whether Traefik serves them yet. Each kind
// says that its own way: a game server's container carries its routes, and
// an App's services each carry theirs.
async function webRouteState(of: { id: string; kind: "app" | "instance" }) {
  if (of.kind === "app") return appWebRouteState(of.id)
  const instance = await requiredInstance({ instanceId: of.id })
  return lifecycle.webRouteState(
    instance.id,
    await runRelayEffect(
      "relay.network.routes.read",
      startup.state.listInstanceRoutes(instance.id)
    )
  )
}

async function appWebRouteState(appId: string) {
  const [containers, routes] = await Promise.all([
    traceRelayPromise(
      "relay.apps.routes.app",
      () => apps.routeContainers(appId),
      { "relay.app_id": appId }
    ),
    runRelayEffect(
      "relay.apps.routes.read",
      startup.state.listInstanceRoutes(appRouteOwner(appId))
    ),
  ])
  return relayInstanceWebRouteStateSchema.parse({
    ...(await traceRelayPromise(
      "relay.apps.routes.proxy",
      () => lifecycle.appWebRouteState(routes, containers),
      { "relay.app_id": appId, "relay.app.containers": containers.length }
    )),
    routes: routes.map((route) => ({
      ...route,
      service: webRouteService(route),
    })),
  })
}

// A server's files, or an app's data directory (`app:<appId>`), with the
// drivers that serve it.
interface FileTarget {
  databaseBrowser: DatabaseBrowser
  filesystem: FilesystemDriver
  root: FileRoot
}

async function withFileTarget<T>(
  payload: Readonly<Record<string, unknown>>,
  run: (target: FileTarget) => Promise<T>
): Promise<T> {
  const id = requiredString(payload, "instanceId")
  const appId = appIdFromFileRoot(id)
  const appVolume = appVolumeFromFileRoot(id) !== null
  const kind = isRelayFileRoot(id)
    ? "relay"
    : appVolume
      ? "app-volume"
      : appId
        ? "app"
        : "instance"
  // Every file operation first finds its root; a game server's is found by
  // looking up its container.
  const target = await traceRelayPromise(
    "relay.files.target",
    async (): Promise<FileTarget> =>
      kind === "relay"
        ? {
            databaseBrowser: hostDatabaseBrowser,
            filesystem: hostFilesystem,
            root: await hostFileRoot(id),
          }
        : appVolume
          ? {
              databaseBrowser: hostDatabaseBrowser,
              filesystem: hostFilesystem,
              root: await appVolumeFileRoot(id),
            }
          : appId
            ? {
                databaseBrowser: appDatabaseBrowser,
                filesystem: appFilesystem,
                root: await apps.fileRoot(appId),
              }
            : {
                databaseBrowser,
                filesystem,
                root: await requiredFileRoot(id),
              },
    { "kiln.files.root": kind }
  )
  return run(target)
}

async function requiredFileRoot(instanceId: string) {
  const root = await docker.findFileRoot(instanceId)
  if (!root) throw new Error("Instance not found")
  return root
}

// Quiets a resource frozen for its deletion: a game server or App stopped,
// an App kept from starting with Docker, a database's terminal sessions
// ended (it keeps running for its dump, and work a client already sent may
// finish). Runs inside the freeze, which holds the resource whole, and
// again as the Relay starts. What it changes goes to `record` first.
async function quietFrozenResource(
  freeze: RelayResourceFreeze,
  record: (undo: RelayResourceFreezeUndo) => Promise<void>,
  recovering = false
): Promise<void> {
  switch (freeze.kind) {
    case "instance": {
      const instance = await docker.findInstance(freeze.id)
      if (!instance) return
      // Only its full ID: a short one would freeze nothing work names.
      if (instance.id !== freeze.id) {
        throw new Error("Freezing a game server needs its full ID")
      }
      // Startup has no in-memory power intents or schedules yet, and the
      // power coordinator isn't constructed until recovery has finished.
      if (!recovering) power.changed("instance", instance.id)
      const container = await docker.terminalContainer(instance.id)
      await terminals.endInstance(instance.id, container ? [container.id] : [])
      const routes = await runRelayEffect(
        "relay.network.routes.forFreeze",
        startupCore.state.listInstanceRoutes(instance.id)
      )
      await lifecycle.runInstanceAction(instance, "stop", routes)
      return
    }
    case "app": {
      const app = await recoverPromise(
        () => apps.get(freeze.id),
        () => null
      )
      await terminals.endInstance(
        freeze.id,
        app?.containers.flatMap((container) =>
          container.running ? [container.id] : []
        ) ?? []
      )
      return apps.quietForDeletion(freeze.id, (restartPolicies) =>
        record({ restartPolicies })
      )
    }
    case "database": {
      const database = await recoverPromise(
        () => databases.target(freeze.id),
        () => null
      )
      await terminals.endInstance(
        freeze.id,
        database?.containerId ? [database.containerId] : []
      )
      return
    }
    // Nothing mounts it, or it wouldn't have been frozen, and the lanes
    // refuse whatever would start to.
    case "volume":
      return
  }
}

// Puts back what quieting a frozen resource changed, as letting it go
// does. It stays stopped: starting it again is someone's choice.
async function restoreFrozenResource(
  freeze: RelayResourceFreeze,
  undo: RelayResourceFreezeUndo
): Promise<void> {
  if (freeze.kind === "app" && undo.restartPolicies) {
    await apps.restoreRestartPolicies(undo.restartPolicies)
  }
}

// An instance being deleted takes no terminal input: its shell could change
// a database after its final dump, or anything after its last backup.
function refuseIfFrozen(kind: ResourceType, id: string): void {
  if (!resourceFreezes.has(kind, id)) return
  throw new LaneRejectedError({
    message: `This ${kind === "instance" ? "server" : kind === "app" ? "App" : "database"} is being deleted`,
    reason: "refused",
  })
}

async function requiredInstance(payload: Readonly<Record<string, unknown>>) {
  const instanceId = requiredString(payload, "instanceId")
  const instance = await docker.findInstance(instanceId)
  if (!instance) throw new Error("Instance not found")
  return instance
}

async function relayInstanceWithStoredName(instance: RelayInstance) {
  const [names, pendingPrimaryPorts, pendingLimits] = await Effect.runPromise(
    Effect.all(
      [
        relayOperation(() =>
          runRelayEffect(
            "relay.instance.name",
            startup.state.listInstanceNames()
          )
        ),
        relayOperation(() =>
          runRelayEffect(
            "relay.instance.pendingPrimaryPort",
            startup.state.listPendingPrimaryPorts()
          )
        ),
        relayOperation(() =>
          runRelayEffect(
            "relay.instance.pendingLimits",
            startup.state.listPendingLimits()
          )
        ),
      ] as const,
      { concurrency: 3 }
    )
  )
  return (
    applyPendingLimits(
      applyStoredPendingPrimaryPorts(
        applyStoredInstanceNames([instance], names),
        pendingPrimaryPorts
      ),
      pendingLimits
    )[0] ?? instance
  )
}

async function refreshRelayInstance(instance: RelayInstance) {
  const updated = await relayInstanceWithStoredName(instance)
  await snapshotHub.refresh()
  return updated
}

function applyPendingLimits(
  instances: ReadonlyArray<RelayInstance>,
  pendingLimits: ReadonlyMap<string, ResourceLimits>
): Array<RelayInstance> {
  return instances.map((instance) => {
    const limits = pendingLimits.get(instance.id)
    return limits ? { ...instance, pendingLimits: limits } : instance
  })
}

function applyStoredPendingPrimaryPorts(
  instances: ReadonlyArray<RelayInstance>,
  pendingPrimaryPorts: ReadonlyArray<RelayStoredPendingPrimaryPort>
): Array<RelayInstance> {
  const pendingByInstanceId = new Map(
    pendingPrimaryPorts.map(({ instanceId, ...port }) => [instanceId, port])
  )
  return instances.map((instance) => {
    if (instance.ports.some((allocation) => allocation.kind === "primary")) {
      return instance
    }
    const pendingPrimaryPort = pendingByInstanceId.get(instance.id)
    return pendingPrimaryPort ? { ...instance, pendingPrimaryPort } : instance
  })
}

// Keeps `instance` in snapshots while `mutate` recreates it, then refreshes.
// The caller holds the server's lane locks.
function retainingInstance<T>(
  instance: RelayInstance,
  mutate: () => Promise<T>
): Promise<T> {
  return Effect.runPromise(
    Effect.sync(() => retainedInstances.set(instance.id, instance)).pipe(
      Effect.andThen(relayOperation(mutate)),
      Effect.ensuring(
        Effect.sync(() => {
          if (retainedInstances.get(instance.id) === instance) {
            retainedInstances.delete(instance.id)
          }
        }).pipe(
          Effect.andThen(
            cleanupOperation("instance mutation snapshot", () =>
              snapshotHub.refresh()
            )
          )
        )
      )
    )
  )
}

// Clears or rewrites web routes from inside an operation that already holds
// its resource's locks, such as a delete. Never from one that holds the
// routes itself: the lanes don't know it's the same operation, so it would
// wait for itself.
function withRoutesLock<T>(
  label: string,
  mutate: () => Promise<T>
): Promise<T> {
  return Effect.runPromise(
    lanes.runNested(
      { label, locks: [exclusive(laneKeys.routes)] },
      relayOperation(mutate)
    )
  )
}

// Pauses or resumes the lanes to match the Hearths holding the Relay paused.
// Resuming also restarts the backup and provisioning work a pause deferred.
async function applyPauseHolds(): Promise<void> {
  const holds = await runRelayEffect(
    "relay.pauseHolds",
    startup.state.listPauseHolds()
  )
  const paused = holds.length > 0
  if (paused === lanes.paused) return
  lanes.setPaused(paused)
  // A stream takes input, which a paused Relay refuses.
  if (paused) desktop.closeStreams()
  if (!paused) {
    await runRelayEffect(
      "relay.resume",
      Effect.all([backupManager.resume(), provisioningManager.resume()], {
        discard: true,
      })
    )
  }
  await snapshotHub.refresh()
}

// A game server's power action: recreating its container with its current
// routes and ports when it starts, and keeping it in snapshots meanwhile.
async function runInstancePower(
  instanceId: string,
  action: PowerAction
): Promise<RelayInstance> {
  const instance = await docker.findInstance(instanceId)
  if (!instance) throw new Error("Instance not found")
  const retainedInstance =
    (await snapshotHub.read()).instances.find(
      (candidate) => candidate.id === instance.id
    ) ?? relayInstanceSchema.parse(instance)
  return retainingInstance(retainedInstance, async () => {
    const [routes, pendingPrimaryPort] = await Effect.runPromise(
      Effect.all(
        [
          relayOperation(() =>
            runRelayEffect(
              "relay.network.routes.forAction",
              startup.state.listInstanceRoutes(instance.id)
            )
          ),
          relayOperation(() =>
            runRelayEffect(
              "relay.instance.pendingPrimaryPort.forAction",
              startup.state.getPendingPrimaryPort(instance.id)
            )
          ),
        ] as const,
        { concurrency: 2 }
      )
    )
    const updated = await lifecycle.runInstanceAction(
      instance,
      action,
      routes,
      pendingPrimaryPort
    )
    if (
      pendingPrimaryPort &&
      (action === "start" || action === "restart") &&
      updated.ports.some((allocation) => allocation.kind === "primary")
    ) {
      await runRelayEffect(
        "relay.instance.pendingPrimaryPort.applied",
        startup.state.deletePendingPrimaryPort(instance.id)
      )
    }
    return relayInstanceWithStoredName(updated)
  })
}

// Runs `mutate` in its turn in the lanes, for work the Relay starts itself.
function inLane<T>(
  admission: LaneAdmission,
  mutate: () => Promise<T>
): Promise<T> {
  return Effect.runPromise(lanes.run(admission, relayOperation(mutate)))
}

// Requests carry a game server's ID; one that matches nothing locks as
// itself and fails later.
function resolveInstanceReference(reference: string): string {
  return reference
}

function normalizedRequestOperation(request: IncomingMessage): string {
  return normalizedRoute(requestUrl(request)?.pathname ?? "/")
}

function listenRelayServerEffect(
  relayServer: HttpServer,
  port: number,
  host: string
): Effect.Effect<void, Error> {
  return Effect.callback<void, Error>((resume) => {
    const failed = (cause: Error) => {
      resume(Effect.fail(cause))
    }
    relayServer.once("error", failed)
    relayServer.listen(port, host, () => {
      relayServer.off("error", failed)
      resume(Effect.void)
    })
    return Effect.sync(() => {
      relayServer.off("error", failed)
      if (relayServer.listening) relayServer.close()
    })
  })
}

function cleanupOperation(
  name: string,
  run: () => Promise<unknown>
): Effect.Effect<void> {
  return relayOperation(run).pipe(
    Effect.asVoid,
    Effect.catch((cause) =>
      Effect.sync(() => {
        reportRelayError(cause, {
          operation: "relay.cleanup",
          attributes: { "kiln.resource": name },
        })
        console.error(`Relay ${name} cleanup failed`, cause)
      })
    )
  )
}

function relayOperation<TResult>(
  run: () => Promise<TResult>
): Effect.Effect<TResult, Error> {
  return Effect.tryPromise({
    try: run,
    catch: (cause) =>
      cause instanceof Error ? cause : new Error("Relay operation failed"),
  })
}

async function readJson(request: IncomingMessage): Promise<unknown> {
  const chunks: Array<Buffer> = []
  let size = 0
  for await (const chunk of request) {
    const buffer = Buffer.from(chunk as Uint8Array)
    size += buffer.length
    if (size > 2 * 1024 * 1024) throw new Error("Request body is too large")
    chunks.push(buffer)
  }
  const body = Buffer.concat(chunks).toString("utf8")
  return body ? (JSON.parse(body) as unknown) : {}
}

function json(response: ServerResponse, status: number, value: unknown): void {
  if (response.destroyed || response.writableEnded) return
  if (response.headersSent) {
    response.destroy()
    return
  }
  response.writeHead(status, {
    "Cache-Control": "no-store",
    "Content-Type": "application/json; charset=utf-8",
  })
  response.end(JSON.stringify(value))
}
