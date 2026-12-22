import { kilnDocument } from "@/lib/admin-view"
import type { Query, QueryClient } from "@tanstack/react-query"
import { withRenderedAccount } from "@/lib/browser-accounts"

import {
  ensuringPromise,
  recoverPromise,
  tapPromiseError,
} from "@/effect/promise"
import { refreshAccessQueries } from "@/lib/access-refresh"
import { recheckServerWorkspaces } from "@/lib/server-workspace"
import type { RelayInstancesCollection } from "@/lib/collections/relay-instances"
import {
  authStateQueryOptions,
  type RelayConnection,
} from "@/lib/query-options"
import { hearthBuildEvent, isOtherHearthBuild } from "@/lib/hearth-build"
import { refreshHearthRealtimeTopics } from "@/lib/hearth-realtime"
import { hearthUpdateReload } from "@/lib/hearth-update-reload"
import {
  type HearthRealtimeScope,
  hearthRealtimeTopics,
} from "@/lib/hearth-realtime-topics"
import { reconcilePendingPowerSnapshot } from "@/lib/instance-power-state"
import {
  applyRecoveredRelayConnection,
  applyRealtimeEventSafely,
  fleetCacheInUse,
  fleetEventNeedsRecovery,
  recheckPushedState,
  recheckRelayProxyState,
  parseRealtimeEventData,
  type RecheckPushedStateOptions,
  rereadByStreamRecovery,
  resetRealtimeEpoch,
} from "@/lib/realtime-client"
import {
  realtimeHeartbeatIntervalMs,
  realtimeStreamIsStale,
} from "@/lib/realtime-heartbeat"
import {
  realtimeClientEventSchema,
  type RealtimeClientEvent,
} from "@/lib/realtime-events"
import { getFreshRelayConnectionState } from "@/server/relay"
import { notifyRelayBrowserAuthorizationChanged } from "@/lib/relay-browser-credentials"
import { holdStreamAcrossSessionRotation } from "@/lib/session-rotation"

const maximumBufferedEvents = 256
const maximumRememberedEvents = 512
const maximumRecoveryRetryDelayMs = 30_000

export interface RealtimeSyncOptions {
  renderCursor?: { epoch: string; sequence: number } | null
  /**
   * Runs during each access refresh, once the viewer's session and
   * capabilities are reread and before shown reads refetch: revalidate
   * routes here so a page the viewer lost leaves before its reads fail.
   */
  onAccessChange?: () => Promise<void> | void
}

export interface RefreshViewerAccessOptions {
  /**
   * Reopen the realtime stream first, so it projects events through the
   * viewer's new access, as after a session cookie that changes the view.
   */
  reconnectStream?: boolean
}

interface RunningRealtimeSync {
  queryClient: QueryClient
  refreshAccess: (options: RefreshViewerAccessOptions) => Promise<void>
}

let runningSync: RunningRealtimeSync | null = null

// Changes to the same thing share one refresh.
const scopeKey = (scope: HearthRealtimeScope, backup = scope.backupId) =>
  [scope.relayId, scope.instanceId, scope.databaseId, backup]
    .map((id) => id ?? "*")
    .join(":")

const skipStreamRecoveryReads = (query: Query) =>
  rereadByStreamRecovery(query.queryKey)

/**
 * Rereads everything the viewer's access decides, in place, the way an
 * `access.changed` event from the stream does: the fleet authoritatively,
 * Hearth's reads through {@link refreshAccessQueries}, and the Relay
 * credentials this browser holds. Resolves once Hearth's reads are current;
 * rejects if the viewer's own session could not be reread, which the
 * running stream retries on its own.
 */
export function refreshViewerAccess(
  queryClient: QueryClient,
  options: RefreshViewerAccessOptions = {}
): Promise<void> {
  if (runningSync?.queryClient === queryClient) {
    return runningSync.refreshAccess(options)
  }
  notifyRelayBrowserAuthorizationChanged()
  return refreshAccessQueries(queryClient)
}

/**
 * Applies Hearth's realtime stream to the Query and DB caches, recovering
 * with authoritative reads when the stream resets or events cannot apply.
 * Returns a function that closes the stream and clears every timer.
 */
export function startRealtimeSync(
  queryClient: QueryClient,
  instances: RelayInstancesCollection,
  options: RealtimeSyncOptions = {}
): () => void {
  let source: EventSource | null = null
  let closed = false
  let resetRequested = false
  let hearthRefetchRequested = false
  let authorizationRefreshRequested = false
  let observationRecheckRequested = false
  let resetting: Promise<void> | null = null
  let recoveryRetry: ReturnType<typeof setTimeout> | null = null
  let recoveryFailures = 0
  let activeRecoveryHearth = false
  let activeEpoch: string | null = null
  let recoveryFloor = 0
  let checkingAuthentication: Promise<void> | null = null
  let refreshingHearth: Promise<void> | null = null
  let hearthRefreshRetry: ReturnType<typeof setTimeout> | null = null
  let hearthRefreshFailures = 0
  let lastStreamActivityAt = Date.now()
  let streamWatchdog: ReturnType<typeof setInterval> | null = null
  let accessRefresh: Promise<void> = Promise.resolve()
  let queuedAccessRefresh: Promise<void> | null = null
  let reconnectAccess: ((sequence?: number) => void) | null = null
  let recheckAccessOnOpen = false
  let accessRefreshRetry: ReturnType<typeof setTimeout> | null = null
  let accessRefreshFailures = 0
  const pendingHearthRefreshes = new Map<
    string,
    {
      recovery: boolean
      scope?: HearthRealtimeScope
      topic: (typeof hearthRealtimeTopics)[number]
    }
  >()
  let bufferedEvents: Array<
    Exclude<RealtimeClientEvent, { type: "relay.invalidate" | "reset" }>
  > = []
  const rememberedEvents = new Set<string>()
  const rememberedEventOrder: Array<string> = []

  const applyRecoveryConnection = async (
    connection: RelayConnection,
    options?: RecheckPushedStateOptions
  ): Promise<boolean> => {
    if (closed) return false
    const recoveredConnection =
      connection.status === "connected" || connection.status === "unreachable"
        ? {
            ...connection,
            snapshot: reconcilePendingPowerSnapshot(connection.snapshot),
          }
        : connection
    await applyRecoveredRelayConnection(
      queryClient,
      recoveredConnection,
      options
    )
    return true
  }

  const rememberEvent = (
    event: Exclude<RealtimeClientEvent, { type: "relay.invalidate" | "reset" }>
  ): boolean => {
    const key = `${event.epoch}:${event.type}:${event.sequence}`
    if (rememberedEvents.has(key)) return false
    rememberedEvents.add(key)
    rememberedEventOrder.push(key)
    if (rememberedEventOrder.length > maximumRememberedEvents) {
      const oldest = rememberedEventOrder.shift()
      if (oldest) rememberedEvents.delete(oldest)
    }
    return true
  }

  // Recovery rereads Relay state itself just before refreshing Hearth's
  // reads, so its refresh leaves those alone: refreshing them again would
  // cancel each reread and repeat it. Any other request refreshes them.
  const requestHearthRefresh = (
    topics: ReadonlyArray<(typeof hearthRealtimeTopics)[number]>,
    scope?: HearthRealtimeScope,
    recovery = false
  ): Promise<void> => {
    for (const topic of topics) {
      const unscopedKey = `${topic}:*`
      if (!scope) {
        let replacesRequest = false
        for (const [key, pending] of pendingHearthRefreshes) {
          if (!key.startsWith(`${topic}:`)) continue
          replacesRequest ||= !pending.recovery
          pendingHearthRefreshes.delete(key)
        }
        pendingHearthRefreshes.set(unscopedKey, {
          recovery: recovery && !replacesRequest,
          topic,
        })
        continue
      }
      const unscoped = pendingHearthRefreshes.get(unscopedKey)
      if (unscoped) {
        unscoped.recovery = false
        continue
      }
      pendingHearthRefreshes.set(`${topic}:${scopeKey(scope)}`, {
        recovery: false,
        scope,
        topic,
      })
    }
    if (refreshingHearth) return refreshingHearth
    if (hearthRefreshRetry) return Promise.resolve()
    const drainHearthRefreshes = (): Promise<void> => {
      if (closed || pendingHearthRefreshes.size === 0) {
        return Promise.resolve()
      }
      const next = [...pendingHearthRefreshes.values()]
      pendingHearthRefreshes.clear()
      const grouped = new Map<
        string,
        {
          backupIds?: Array<string>
          recovery: boolean
          scope?: HearthRealtimeScope
          topics: Array<(typeof hearthRealtimeTopics)[number]>
        }
      >()
      for (const refresh of next) {
        const backupId = refresh.scope?.backupId
        // Backups that changed together are patched in one refresh, so what
        // else they touch is reread once.
        const key = refresh.scope
          ? scopeKey(refresh.scope, backupId && "each")
          : refresh.recovery
            ? "recovery"
            : "*"
        const group = grouped.get(key) ?? {
          recovery: refresh.recovery,
          ...(refresh.scope ? { scope: refresh.scope } : {}),
          topics: [],
        }
        group.topics.push(refresh.topic)
        if (backupId) (group.backupIds ??= []).push(backupId)
        grouped.set(key, group)
      }
      return recoverPromise(
        () =>
          Promise.all(
            [...grouped.values()].map(
              ({ backupIds, recovery: recovered, scope: nextScope, topics }) =>
                refreshHearthRealtimeTopics(
                  queryClient,
                  topics,
                  nextScope,
                  recovered ? skipStreamRecoveryReads : undefined,
                  backupIds
                )
            )
          ).then(() => {
            hearthRefreshFailures = 0
            return drainHearthRefreshes()
          }),
        (cause) => {
          for (const refresh of next) {
            void requestHearthRefresh([refresh.topic], refresh.scope)
          }
          if (!closed) {
            console.warn("[Kiln realtime] Hearth refresh failed", cause)
            const delay = Math.min(
              1_000 * 2 ** hearthRefreshFailures,
              maximumRecoveryRetryDelayMs
            )
            hearthRefreshFailures += 1
            hearthRefreshRetry = setTimeout(() => {
              hearthRefreshRetry = null
              void requestHearthRefresh([])
            }, delay)
          }
        }
      )
    }
    refreshingHearth = ensuringPromise(drainHearthRefreshes, () => {
      refreshingHearth = null
      if (!closed && !hearthRefreshRetry && pendingHearthRefreshes.size > 0) {
        void requestHearthRefresh([])
      }
    })
    return refreshingHearth
  }

  // Hearth's reads refresh as soon as access changes, beside the fleet's
  // recovery rather than after it: they never wait on a Relay. One request
  // made while a refresh runs queues one more, since that refresh may have
  // read before the change.
  const requestAccessRefresh = (): Promise<void> => {
    if (accessRefreshRetry) {
      clearTimeout(accessRefreshRetry)
      accessRefreshRetry = null
    }
    if (queuedAccessRefresh) return queuedAccessRefresh
    const previous = accessRefresh
    const refresh: Promise<void> = tapPromiseError(
      async () => {
        await previous
        if (queuedAccessRefresh === refresh) queuedAccessRefresh = null
        if (closed) return
        await refreshAccessQueries(queryClient, {
          beforeRefetch: options.onAccessChange,
          skip: skipStreamRecoveryReads,
        })
        accessRefreshFailures = 0
      },
      (cause) => {
        if (queuedAccessRefresh === refresh) queuedAccessRefresh = null
        if (closed || accessRefreshRetry) return
        console.warn("[Kiln realtime] Access refresh failed", cause)
        const delay = Math.min(
          1_000 * 2 ** accessRefreshFailures,
          maximumRecoveryRetryDelayMs
        )
        accessRefreshFailures += 1
        accessRefreshRetry = setTimeout(() => {
          accessRefreshRetry = null
          void requestAccessRefresh()
        }, delay)
      }
    )
    queuedAccessRefresh = refresh
    // The next refresh waits for this one, failed or not.
    accessRefresh = recoverPromise(
      () => refresh,
      () => undefined
    )
    return refresh
  }

  const requestReset = (
    sequence = 0,
    refetchHearth = false,
    refreshAuthorization = false,
    recheckObservations = true
  ) => {
    if (recoveryRetry) {
      clearTimeout(recoveryRetry)
      recoveryRetry = null
    }
    recoveryFloor = Math.max(recoveryFloor, sequence)
    resetRequested = true
    // An access refresh rereads every Hearth read the topics would.
    if (refreshAuthorization) void requestAccessRefresh()
    hearthRefetchRequested ||= refetchHearth && !refreshAuthorization
    authorizationRefreshRequested ||= refreshAuthorization
    observationRecheckRequested ||= recheckObservations
    if (resetting) return
    resetting = ensuringPromise(
      () =>
        recoverPromise(
          async () => {
            while (!closed && resetRequested) {
              resetRequested = false
              const shouldRefetchHearth = hearthRefetchRequested
              const shouldRefreshAuthorization = authorizationRefreshRequested
              const observations = observationRecheckRequested
              hearthRefetchRequested = false
              authorizationRefreshRequested = false
              observationRecheckRequested = false
              if (shouldRefreshAuthorization) {
                notifyRelayBrowserAuthorizationChanged()
              }
              activeRecoveryHearth = shouldRefetchHearth
              const recoveryEpoch = activeEpoch
              if (closed) return
              // With nothing on this page reading the fleet, nothing can be
              // stale: its first reader fetches it fresh. Skip the fleet
              // request and recheck the pushed state that is mounted.
              const connection = fleetCacheInUse(queryClient, instances)
                ? await getFreshRelayConnectionState()
                : null
              if (recoveryEpoch !== activeEpoch) continue
              if (resetRequested) {
                hearthRefetchRequested ||= shouldRefetchHearth
                authorizationRefreshRequested ||= shouldRefreshAuthorization
                observationRecheckRequested ||= observations
                activeRecoveryHearth = false
                continue
              }
              if (connection) {
                if (
                  !(await applyRecoveryConnection(connection, { observations }))
                )
                  return
              } else {
                if (closed) return
                recheckPushedState(queryClient, { observations })
              }
              // Game server pages read their own server, not the fleet. A
              // failed reread fails recovery, so it is retried.
              await recheckServerWorkspaces(queryClient)
              recheckRelayProxyState(queryClient)
              recoveryFailures = 0
              if (resetRequested) {
                hearthRefetchRequested ||= shouldRefetchHearth
                authorizationRefreshRequested ||= shouldRefreshAuthorization
                observationRecheckRequested ||= observations
                activeRecoveryHearth = false
                continue
              }
              if (shouldRefetchHearth) {
                await requestHearthRefresh(
                  hearthRealtimeTopics,
                  undefined,
                  observations
                )
              }
              activeRecoveryHearth = false
              // A page may have started reading the fleet while this
              // recovery skipped it. Read it authoritatively before replay
              // so that first read cannot overwrite the replayed changes.
              if (!connection && fleetCacheInUse(queryClient, instances)) {
                resetRequested = true
                observationRecheckRequested ||= observations
                continue
              }
              // A newer reset supersedes events captured while this snapshot
              // was loading. Otherwise replay later deltas after the
              // authoritative snapshot so a slow response cannot overwrite
              // fresh state.
              if (resetRequested) continue
              const replay = bufferedEvents.filter(
                (event) =>
                  event.epoch === activeEpoch && event.sequence > recoveryFloor
              )
              bufferedEvents = []
              for (const event of replay) {
                if (!applyEventOrRecover(event)) break
              }
            }
          },
          (cause) => {
            if (!closed) {
              hearthRefetchRequested ||= activeRecoveryHearth
              activeRecoveryHearth = false
              console.warn("[Kiln realtime] Relay recovery failed", cause)
              const delay = Math.min(
                1_000 * 2 ** recoveryFailures,
                maximumRecoveryRetryDelayMs
              )
              recoveryFailures += 1
              recoveryRetry = setTimeout(() => {
                recoveryRetry = null
                requestReset()
              }, delay)
            }
          }
        ),
      () => {
        resetting = null
        if (!closed && resetRequested) requestReset()
      }
    )
  }

  const applyEventOrRecover = (
    event: Exclude<RealtimeClientEvent, { type: "relay.invalidate" | "reset" }>
  ): boolean =>
    applyRealtimeEventSafely(
      {
        event,
        instances,
        queryClient,
        refreshTopics: requestHearthRefresh,
      },
      (cause) => {
        console.warn("[Kiln realtime] Could not apply event", cause)
        requestReset(event.sequence, true)
      }
    )

  const handleEvent = (message: Event) => {
    if (!(message instanceof MessageEvent) || closed) return
    lastStreamActivityAt = Date.now()
    const parsed = realtimeClientEventSchema.safeParse(
      parseRealtimeEventData(message.data)
    )
    if (!parsed.success) {
      requestReset(0, true)
      return
    }
    const event = parsed.data
    const initialEpoch = activeEpoch === null
    const epoch = resetRealtimeEpoch({
      currentEpoch: activeEpoch,
      nextEpoch: event.epoch,
      recoveryFloor,
    })
    const epochChanged = epoch.changed
    if (epochChanged) {
      activeEpoch = epoch.epoch
      recoveryFloor = epoch.recoveryFloor
      recoveryFailures = 0
      resetRequested = false
      hearthRefetchRequested = false
      authorizationRefreshRequested = false
      observationRecheckRequested = false
      bufferedEvents = []
      rememberedEvents.clear()
      rememberedEventOrder.length = 0
    }
    if (event.type === "reset") {
      if (event.clear) {
        void applyRecoveryConnection({
          message: "No Relay has been configured yet.",
          relay: null,
          status: "unconfigured",
        })
      }
      // A grant might have changed while the stream was offline. The
      // first reset on reconnect also needs to rerun the route guards.
      const reauthorize = recheckAccessOnOpen || event.authorization === true
      recheckAccessOnOpen = false
      if (reconnectAccess) {
        reconnectAccess(event.sequence)
        return
      }
      // The opening reset consumes one sequence number. If it immediately
      // follows the server render, no change was published during the gap.
      // Still recover the fleet, but keep the Relay reachability and the
      // game server and Relay observations this page read after rendering:
      // rereading them would cancel and repeat each one. Every reconnect,
      // gap or restart takes the usual refresh path, as does a page opened
      // without SSR.
      const cursor = options.renderCursor
      const uninterrupted =
        initialEpoch &&
        !reauthorize &&
        !event.clear &&
        cursor?.epoch === event.epoch &&
        cursor.sequence + 1 === event.sequence
      requestReset(
        event.sequence,
        (event.hearth && !uninterrupted) || (epochChanged && !initialEpoch),
        reauthorize,
        !uninterrupted
      )
      return
    }
    if (event.type === "relay.invalidate") {
      if (event.topics) {
        void requestHearthRefresh(event.topics, event.scope)
      }
      requestReset(event.sequence)
      return
    }
    if (event.sequence <= recoveryFloor) return
    if (!rememberEvent(event)) return
    // A fleet read in flight would overwrite this change when it lands.
    // Recover with an authoritative read, then replay the change and any
    // events that share its sequence.
    const fleetLoading =
      !resetting &&
      !resetRequested &&
      fleetEventNeedsRecovery(queryClient, instances, event)
    if (epochChanged || resetting || resetRequested || fleetLoading) {
      if (bufferedEvents.length >= maximumBufferedEvents) {
        bufferedEvents = []
        requestReset(event.sequence, true)
        return
      }
      bufferedEvents.push(event)
      if (epochChanged) requestReset(0, !initialEpoch)
      else if (fleetLoading) requestReset()
      return
    }
    applyEventOrRecover(event)
  }
  const handleActivity = () => {
    if (!closed) lastStreamActivityAt = Date.now()
  }
  // Hearth was updated while this page was open: its code, and the chunks it
  // would load next, belong to the Hearth that was replaced.
  const handleHearthBuild = (event: MessageEvent) => {
    handleActivity()
    if (!closed && isOtherHearthBuild(event.data)) hearthUpdateReload.start()
  }
  const handleError = () => {
    recheckAccessOnOpen = true
    reconnectAccess?.()
    if (closed || checkingAuthentication) return
    checkingAuthentication = ensuringPromise(
      () =>
        recoverPromise(
          () =>
            queryClient
              .fetchQuery({ ...authStateQueryOptions(), staleTime: 0 })
              .then((auth) => {
                if (auth.user || closed) return
                closed = true
                disconnectSource()
              }),
          () => undefined
        ),
      () => {
        checkingAuthentication = null
      }
    )
  }
  const disconnectSource = () => {
    reconnectAccess?.()
    const activeSource = source
    if (!activeSource) return
    recheckAccessOnOpen = true
    source = null
    activeSource.removeEventListener("kiln", handleEvent)
    activeSource.removeEventListener(hearthBuildEvent, handleHearthBuild)
    activeSource.removeEventListener("open", handleActivity)
    activeSource.removeEventListener("ping", handleActivity)
    activeSource.removeEventListener("error", handleError)
    activeSource.close()
  }
  const connectSource = () => {
    if (closed) return
    const nextSource = new EventSource(
      withRenderedAccount(
        kilnDocument ? "/api/realtime?kilnWorkspace=kiln" : "/api/realtime"
      )
    )
    source = nextSource
    lastStreamActivityAt = Date.now()
    nextSource.addEventListener("kiln", handleEvent)
    nextSource.addEventListener(hearthBuildEvent, handleHearthBuild)
    nextSource.addEventListener("open", handleActivity)
    nextSource.addEventListener("ping", handleActivity)
    nextSource.addEventListener("error", handleError)
  }
  const releaseSource = holdStreamAcrossSessionRotation({
    open: connectSource,
    close: disconnectSource,
  })
  const refreshAccess = (sequence = 0) => {
    const refresh = requestAccessRefresh()
    requestReset(sequence, false, true)
    return refresh
  }
  const sync: RunningRealtimeSync = {
    queryClient,
    refreshAccess: ({ reconnectStream = false }) => {
      if (!reconnectStream || !source) return refreshAccess()
      disconnectSource()
      connectSource()
      // Each connection begins with a reset. Upgrade that reset to an
      // access change so it cannot cancel and repeat the new view's reads.
      // A stalled connection must never hold up a change of view.
      return new Promise<void>((resolve) => {
        const resume = (sequence = 0) => {
          clearTimeout(timer)
          reconnectAccess = null
          resolve(refreshAccess(sequence))
        }
        const timer = setTimeout(resume, 1_000)
        reconnectAccess = resume
      })
    },
  }
  runningSync = sync
  streamWatchdog = setInterval(() => {
    if (
      closed ||
      !source ||
      !realtimeStreamIsStale(lastStreamActivityAt, Date.now())
    ) {
      return
    }
    console.warn("[Kiln realtime] Stream heartbeat timed out; reconnecting")
    disconnectSource()
    connectSource()
  }, realtimeHeartbeatIntervalMs)
  return () => {
    closed = true
    if (runningSync === sync) runningSync = null
    if (recoveryRetry) clearTimeout(recoveryRetry)
    if (hearthRefreshRetry) clearTimeout(hearthRefreshRetry)
    if (accessRefreshRetry) clearTimeout(accessRefreshRetry)
    if (streamWatchdog) clearInterval(streamWatchdog)
    releaseSource()
  }
}
