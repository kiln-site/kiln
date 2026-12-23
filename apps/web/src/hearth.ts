import type { IncomingMessage } from "node:http"
import type { Duplex } from "node:stream"

import { createStartHandler } from "@tanstack/react-start/server"
import { createServerEntry } from "@tanstack/react-start/server-entry"
import { Effect, Schedule } from "effect"

import { hearthStreamHandler } from "./app-server-handler"
import {
  loadInstallationId,
  reportInstallationCreated,
} from "./effect/installation"
import {
  disposeAppRuntime,
  forkAppEffect,
  forkAppWorker,
  reportAppError,
  runAppEffect,
} from "./effect/runtime"
import { forkPromise } from "./effect/promise"
import { resumeInvitationDelivery } from "./lib/access-invitation-delivery"
import { scheduleBackupCopyProcessing } from "./lib/backup-copy"
import { checkAuthSchema } from "./lib/auth"
import { stopWarmCacheRefreshes } from "./lib/cache"
import { wakePendingAuthorizationDelivery } from "./lib/authorization-delivery"
import { scheduleInstancePostProvisionProcessing } from "./lib/instance-post-provision"
import { stopPollingWorkers } from "./lib/polling-worker"
import { startKilnUpdateNotifications } from "./lib/kiln-update-notifications"
import {
  startInstanceDirectorySync,
  stopInstanceDirectorySync,
} from "./lib/instance-directory-sync"
import {
  startGitHubSyncPolling,
  stopGitHubSyncPolling,
} from "./lib/github-sync.server"
import {
  startAppDeploymentPolling,
  stopAppDeploymentPolling,
} from "./lib/app-deployments.server"
import { startGitHubWebhooks } from "./lib/github-webhooks.server"
import { resumeTunnelDeletion } from "./lib/tunnel-deletion.server"
import { reconcileResourceDeletions } from "./lib/resource-deletion.server"
import {
  startIconDetection,
  stopIconDetection,
} from "./lib/icon-detection.server"
import {
  failedBackupsSource,
  failedDeploymentsSource,
  instanceHealthSource,
  unreachableAppsSource,
} from "./alerts/instance-sources.server"
import {
  failedKilnBackupsSource,
  failedUpdatesSource,
  lowHostResourcesSource,
  offlineRelaysSource,
  stuckBackupDeletesSource,
} from "./alerts/kiln-sources.server"
import { failedSchedulesSource } from "./alerts/schedule-sources.server"
import {
  holdKilnWatch,
  startKilnWatch,
  unreachableKilnSource,
} from "./server/kiln-watch.server"
import { startLogDrain } from "./server/log-drain.server"
import { startUptimeChecks } from "./uptime/worker.server"
import { startHeartbeat } from "./alerts/heartbeat.server"
import { startAlertDeliveries } from "./alerts/channels/worker.server"
import { startAlerts } from "./alerts/worker.server"
import { startDiskLimitWarnings } from "./lib/disk-limit-warnings.server"
import { startNotificationPushes } from "./lib/notification-pushes.server"
import { startDnsWorker } from "./lib/dns-worker.server"
import {
  interruptHearthSchedules,
  startHearthSchedules,
} from "./server/hearth-schedules.server"
import { startSystemSchedules } from "./server/system-schedules.server"
import { startOperationsEngine } from "./operations/startup"
import {
  startBackupMaintenance,
  stopBackupMaintenance,
} from "./lib/backup-maintenance.server"
import {
  initializeRelayFromEnvironment,
  maintainPersistedRelayConnections,
} from "./lib/relay-registry"
import {
  relayConnectionEntries,
  relayConnectionsCapacity,
} from "./lib/relay-connection"
import { handleRelayControlUpgrade } from "./lib/relay-control-dial.server"
import {
  desktopSessionUsage,
  handleDesktopUpgrade,
} from "./lib/relay-desktop.server"
import {
  startSecurityScans,
  stopSecurityScans,
} from "./lib/security-scans.server"
import { startHearthMetrics, stopHearthMetrics } from "./lib/hearth-metrics"
import {
  startInstallationUsage,
  stopInstallationUsage,
} from "./lib/installation-usage.server"
import { startRelayMetrics, stopRelayMetrics } from "./lib/relay-metrics"
import { relayPassthroughUsages } from "./lib/relay-passthrough-limits.server"
import { realtimeSubscriptions } from "./lib/realtime-source.server"
import { requestRateLimitKeys } from "./lib/request-rate-limit"
import { withSecurityHeaders } from "./lib/security-headers"
import { brickIconsCached } from "./lib/brick-catalog-source.server"
import { waitingRelayTunnels } from "./lib/relay-tunnel.server"
import { stopScheduleDeliveries } from "./server/schedule-deployment.server"

// Hearth itself, loaded by `server.ts` once the database is migrated and
// Kiln's settings are read from it.
await checkAuthSchema()
// Before the app runtime starts, so telemetry carries the ID, and before
// Relays connect, since Hearth sends it to them.
await loadInstallationId()
// On the runtime, which starts telemetry first, so the report is exported.
forkPromise(
  () => runAppEffect("installation.reportCreated", reportInstallationCreated()),
  (cause) => {
    reportAppError(cause, { operation: "installation.created.report" })
  }
)
startInstanceDirectorySync()
startGitHubSyncPolling()
startAppDeploymentPolling()
startIconDetection()
startSecurityScans()
startRelayMetrics(relayConnectionsCapacity, relayPassthroughUsages)
startInstallationUsage()
startHearthMetrics(() => {
  const relays = relayConnectionEntries()
  const desktop = desktopSessionUsage()
  return {
    realtimeSubscriptions: realtimeSubscriptions(),
    desktopSockets: desktop.sockets,
    stores: {
      relay_connections: relays.connections,
      relay_snapshot_instances: relays.snapshotInstances,
      relay_updates: relays.updates,
      relay_tunnels_waiting: waitingRelayTunnels(),
      desktop_sessions: desktop.sessions,
      rate_limit_keys: requestRateLimitKeys(),
      brick_icons: brickIconsCached(),
    },
  }
})

const pairRelayFromEnvironment = Effect.tryPromise({
  try: initializeRelayFromEnvironment,
  catch: (cause) => cause,
}).pipe(
  Effect.tap((relay) =>
    Effect.sync(() => {
      if (relay) console.log(`Automatically paired Relay ${relay.name}`)
    })
  ),
  Effect.tap(() =>
    Effect.tryPromise({
      try: maintainPersistedRelayConnections,
      catch: (cause) => cause,
    }).pipe(
      Effect.catch((cause) =>
        Effect.sync(() => {
          reportAppError(cause, { operation: "relay.connection.maintain" })
        })
      ),
      Effect.forkDetach
    )
  )
)

await Effect.runPromise(
  pairRelayFromEnvironment.pipe(
    Effect.catch((cause) =>
      Effect.sync(() => {
        reportAppError(cause, { operation: "relay.bootstrap" })
        console.warn("Automatic Relay pairing did not complete:", cause)
      }).pipe(
        // The Relay may still be starting, as when one that installed Kiln
        // restarts beside it. Keep trying for half an hour.
        Effect.andThen(
          pairRelayFromEnvironment.pipe(
            Effect.retry({
              schedule: Schedule.spaced("15 seconds"),
              times: 120,
            }),
            Effect.delay("15 seconds"),
            Effect.catch((retryCause) =>
              Effect.sync(() => {
                reportAppError(retryCause, { operation: "relay.bootstrap" })
                console.warn(
                  "Automatic Relay pairing gave up; pair the Relay from the Relays page:",
                  retryCause
                )
              })
            ),
            Effect.forkDetach
          )
        )
      )
    )
  )
)

// Invitations the old delivery worker hadn't sent go through the lanes.
forkAppEffect(
  "invitations.resumeDelivery",
  resumeInvitationDelivery().pipe(
    Effect.retry(Schedule.spaced("30 seconds")),
    Effect.ignore
  )
)
scheduleBackupCopyProcessing()
scheduleInstancePostProvisionProcessing()
// Deletions a previous Hearth, or the final-delete worker before it, left
// running carry on, each as the operation it was, and any attempt recorded
// but never admitted is admitted: now, then every half minute.
forkAppWorker(
  reconcileResourceDeletions().pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("Resource deletions weren't reconciled", cause)
    ),
    Effect.repeat(Schedule.spaced("30 seconds")),
    Effect.asVoid
  )
)
forkAppEffect(
  "TailscaleCleanup.resume",
  resumeTunnelDeletion().pipe(
    Effect.retry(Schedule.spaced("30 seconds")),
    Effect.ignore
  )
)
startKilnUpdateNotifications()
startDiskLimitWarnings()
startAlerts([
  instanceHealthSource,
  failedDeploymentsSource,
  failedBackupsSource,
  unreachableAppsSource,
  failedSchedulesSource,
  offlineRelaysSource,
  lowHostResourcesSource,
  failedUpdatesSource,
  failedKilnBackupsSource,
  stuckBackupDeletesSource,
  unreachableKilnSource,
])
startHeartbeat()
startAlertDeliveries()
startUptimeChecks()
startLogDrain()
startKilnWatch()
startNotificationPushes()
startBackupMaintenance()
startDnsWorker()
await runAppEffect("schedules.startup", interruptHearthSchedules())
startOperationsEngine()
startGitHubWebhooks()
startHearthSchedules()
startSystemSchedules()
// After the lanes close for startup, so what it queues waits behind the
// operations a previous Hearth left running.
forkPromise(wakePendingAuthorizationDelivery, (cause) => {
  reportAppError(cause, { operation: "authorization.delivery.recover" })
})

const handleStartRequest = createStartHandler(hearthStreamHandler)

/**
 * Takes a WebSocket upgrade the fetch handler can't: a Relay opening its
 * control connection to Hearth, or a desktop page's stream. False for any
 * other.
 */
export function handleUpgrade(
  request: IncomingMessage,
  socket: Duplex,
  head: Buffer
): boolean {
  return (
    handleRelayControlUpgrade(request, socket, head) ||
    handleDesktopUpgrade(request, socket, head)
  )
}

/** What's done while Hearth still serves, once it's told to stop. */
export const prepareShutdown = holdKilnWatch

let shutdownPromise: Promise<void> | undefined

export function shutdownHearth(): Promise<void> {
  // Disposing the runtime also flushes pending telemetry.
  shutdownPromise ??= Promise.all([
    stopInstanceDirectorySync(),
    stopGitHubSyncPolling(),
    stopAppDeploymentPolling(),
    stopIconDetection(),
    stopBackupMaintenance(),
    stopPollingWorkers(),
    stopSecurityScans(),
    stopRelayMetrics(),
    stopHearthMetrics(),
    stopInstallationUsage(),
    stopScheduleDeliveries(),
  ])
    .then(() => Effect.runPromise(stopWarmCacheRefreshes))
    .then(disposeAppRuntime)
  return shutdownPromise
}

export default createServerEntry({
  async fetch(request: Request) {
    return withSecurityHeaders(request, await handleStartRequest(request))
  },
})
