import * as React from "react"
import { updateWaitingPhase } from "@workspace/contracts/relay-instance"
import {
  keepPreviousData,
  queryOptions,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query"
import {
  defaultRangeExtractor,
  useVirtualizer,
  type Range,
} from "@tanstack/react-virtual"
import { Effect, Option, Result } from "effect"
import {
  ArrowRight,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  CloudDownload,
  ExternalLink,
  GitPullRequest,
  LoaderCircle,
  RefreshCw,
  ScrollText,
  Search,
  ServerCog,
  ShieldCheck,
  TriangleAlert,
  X,
} from "lucide-react"

import { Button } from "@workspace/ui/components/button"
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogTitle,
} from "@workspace/ui/components/dialog"
import {
  HoverCard,
  HoverCardContent,
  HoverCardTrigger,
} from "@workspace/ui/components/hover-card"
import { Input } from "@workspace/ui/components/input"
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@workspace/ui/components/popover"
import { Skeleton } from "@workspace/ui/components/skeleton"
import { dismissToast, showToast } from "@workspace/ui/components/sonner"
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@workspace/ui/components/tooltip"

import { RelayKindIcon } from "@/components/instance-kind-icon"
import { WorkspaceIcon } from "@/components/workspaces/workspace-icon"
import {
  cutOffWarning,
  describeWork,
  RelayWorkNotice,
  relaysAreBusy,
  useRelaysWork,
} from "@/components/relay/relay-work-notice"
import {
  HearthReloadCountdown,
  useHearthUpdateReload,
} from "@/components/hearth-update-reload"
import type { PublicKilnRelease } from "@/effect/github-releases"
import type { InfraUpdateDialogView } from "@/components/infra-update-dialog-provider"
import { messageFrom } from "@/lib/error-message"
import { useKilnGitRepository } from "@/lib/git-repository"
import {
  changelogTimeline,
  type ChangelogMarker,
  type ChangelogTimelineItem,
} from "@/lib/changelog-timeline"
import { flattenCursorPages } from "@/lib/cursor-page"
import {
  eligibilityPending,
  latestReleasesQueryOptions,
  queryKeys,
  releaseHistoryInfiniteQueryOptions,
  updateEligibilityQueryOptions,
  updateOverviewQueryOptions,
} from "@/lib/query-options"
import { useUpdaterMilestone } from "@/lib/updater-timing"
import { RelativeTime } from "@/components/relative-time"
import { replaceRelayUpdateVersion } from "@/lib/system-update-cache"
import {
  clearRelaysAfterHearth,
  readRelaysAfterHearth,
  saveRelaysAfterHearth,
} from "@/lib/system-update-after-hearth"
import {
  compareLatestReleaseVersion,
  findKilnRelease,
  isKilnReleaseVersion,
} from "@/lib/release-version"
import {
  beginSystemUpdateBatch,
  canStartSystemUpdate,
  inactiveSystemUpdateBatch,
  isHearthUpdateLocked,
  recordHearthUpdateCompletion,
  recordSystemUpdateFailure,
  recordSystemUpdateUnconfirmed,
  systemUpdateCompletionDisposition,
  type SystemUpdateBatchState,
} from "@/lib/system-update-batch"
import {
  createSystemUpdateActivityStore,
  type SystemUpdateActivityStore,
} from "@/lib/system-update-activity-store"
import {
  systemUpdateProgress,
  systemUpdateSteps,
} from "@/lib/system-update-progress"
import type { ReleaseChangeGroup } from "@/lib/release-notes"
import type { OwningWorkspace } from "@/lib/workspaces"
import {
  applicationConnectionToastId,
  applicationReconnectedToastId,
  canRefetchSystemUpdateOverview,
  clearSystemUpdateActive,
  markSystemUpdateActive,
  relayDisconnectToastId,
  relayReconnectToastId,
  setSystemUpdateOverviewRefetchBlocked,
} from "@/lib/system-update-presence"
import {
  observeReportedUpdate,
  unfollowedRunningUpdates,
  type ReportedUpdateObservation,
  type SystemUpdateReport,
} from "@/lib/system-update-reports"
import type {
  LatestKilnReleases,
  UpdateEligibility,
  UpdateIndicator,
  UpdateOverview,
} from "@/server/updates"
import {
  checkForKilnReleases,
  getSystemUpdates,
  getSystemUpdateStatus,
  startSystemUpdates,
} from "@/server/updates"
import { endRelayWait } from "@/server/relay-work"

type UpdateTarget = {
  // Its Relay hasn't said yet whether it can update.
  checking: boolean
  component: "hearth" | "relay"
  currentVersion: string | null
  eligible: boolean
  key: string
  name: string
  // The workspace that owns the Relay; null for the Panel, and Relays in an
  // administrator's own.
  owner: OwningWorkspace | null
  // Whether the viewer is in that workspace.
  ownedByViewer: boolean
  reachable: boolean
  reason: string | null
  relayId: string | null
  // A Relay can't update until Hearth runs the release it would update to.
  waitsForHearth: boolean
}

type ActiveUpdate = {
  component: "hearth" | "relay"
  name: string
  operationId: string
  phase?: string
  previousVersion: string | null
  relayId: string
  targetVersion: string | null
  targetKey: string
  versionName?: string
}

type PendingUpdate = {
  latestVersion: string
  latestVersionName: string
  /** Without waiting for the deployments running on its Relays. */
  now: boolean
  targets: ReadonlyArray<UpdateTarget>
}

type HearthUpdateCompletion = {
  version: string
  versionName: string
}

type UpdateFailure = {
  message: string
  target: UpdateTarget | ActiveUpdate
}

// How an update ended, or null when its Relay has no record of it.
type SystemUpdateOutcome = {
  error: string | null
  status: "failed" | "running" | "succeeded"
  version: string
} | null

type ActiveUpdatePollerController = {
  complete: (update: ActiveUpdate, operation: SystemUpdateOutcome) => void
  setReconnecting: (operationId: string, reconnecting: boolean) => void
}

const inactiveUpdateBatch = inactiveSystemUpdateBatch<
  UpdateFailure,
  HearthUpdateCompletion
>()

type UpdateDialogViewStore = ReturnType<typeof createUpdateDialogViewStore>

const updateFailureStorageKey = "kiln.system-update-failures"
// How long the reloaded updater waits for held-back Relays to reconnect to
// the new Hearth, and how often it looks.
const relaysAfterHearthWaitMs = 3 * 60_000
const relaysAfterHearthPollMs = 5_000
const systemUpdateToastId = "system-update"
const checkNoticeDuration = 5_000
const minimumUpdateCheckDuration = 750
const completedUpdateDisplayDuration = 1_500
const mockRelayPhaseDuration = 325
const mockHearthPhaseDuration = 850
const mockHearthDialogDelay = 1_800
const shortReleaseDateFormatter = new Intl.DateTimeFormat("en-US", {
  day: "numeric",
  month: "short",
  timeZone: "UTC",
})
const lastCheckedFormatter = new Intl.DateTimeFormat("en-US", {
  dateStyle: "medium",
  timeStyle: "short",
})

// The reports of the Relays running the updates the browser follows. They
// come from Hearth's copy of each Relay's snapshot, so reading them doesn't
// reach a Relay that's replacing itself.
function systemUpdateReportsQueryOptions(relayIds: ReadonlyArray<string>) {
  return queryOptions({
    queryKey: ["updates", "reports", ...relayIds],
    queryFn: () =>
      getSystemUpdates({ data: { relayIds: reportRelayIds(relayIds) } }),
    // Updates already followed keep their state while another Relay's is
    // read for the first time.
    placeholderData: keepPreviousData,
    refetchInterval: 2_000,
    retry: false,
    notifyOnChangeProps: [
      "data",
      "dataUpdatedAt",
      "isError",
      "isPlaceholderData",
    ],
  })
}

// The Relays to read reports for, named in the request's URL, so many are
// read as all of them.
function reportRelayIds(relayIds: ReadonlyArray<string>): Array<string> | null {
  return relayIds.length <= 50 ? [...relayIds] : null
}

// Follows an update by asking its Relay, which reads the update's own
// record: for Relays from before updates were reported, and for an update a
// newer one replaced in its Relay's report.
function legacyActiveUpdateQueryOptions(active: ActiveUpdate) {
  return queryOptions({
    queryKey: ["updates", "operation", active.relayId, active.operationId],
    queryFn: () =>
      getSystemUpdateStatus({
        data: {
          operationId: active.operationId,
          relayId: active.relayId,
        },
      }),
    refetchInterval: (query) =>
      query.state.data?.status === "failed" ||
      query.state.data?.status === "succeeded"
        ? false
        : 2_000,
    retry: 2,
    retryDelay: 2_000,
    notifyOnChangeProps: ["data", "isError", "isRefetchError", "isSuccess"],
  })
}

export const InfraUpdatesDialog = React.memo(function InfraUpdatesDialog({
  initialRelayId,
  open,
  onOpenChange,
  onRetryTarget,
  requestId,
  view,
}: {
  initialRelayId: string | null
  open: boolean
  onOpenChange: (open: boolean) => void
  onRetryTarget: (relayId: string | null) => void
  requestId: number
  view: InfraUpdateDialogView
}) {
  const gitRepository = useKilnGitRepository()
  const githubIssuesUrl = `${gitRepository}/issues/new/choose`
  const queryClient = useQueryClient()
  useUpdaterMilestone("dialog", open)
  const [pending, setPending] = React.useState<PendingUpdate | null>(null)
  const [active, setActive] = React.useState<Array<ActiveUpdate>>([])
  const [activityStore] = React.useState(createSystemUpdateActivityStore)
  const [hearthCompletion, setHearthCompletion] =
    React.useState<HearthUpdateCompletion | null>(null)
  const activeRef = React.useRef<ReadonlyArray<ActiveUpdate>>([])
  const batch =
    React.useRef<SystemUpdateBatchState<UpdateFailure, HearthUpdateCompletion>>(
      inactiveUpdateBatch
    )
  const completedOperations = React.useRef(new Set<string>())
  const progressToast = React.useRef<ReturnType<
    typeof createUpdateProgressToast
  > | null>(null)
  const reconnectingOperations = React.useRef(new Set<string>())
  const mockTimers = React.useRef<Array<number>>([])
  const completedUpdateTimers = React.useRef(new Set<number>())
  const completedUpdatesRef = React.useRef<ReadonlyArray<ActiveUpdate>>([])
  const heldHearthUpdateRef = React.useRef<ActiveUpdate | null>(null)
  const mockActiveRef = React.useRef<ReadonlyArray<ActiveUpdate>>([])
  const preparingUpdatesRef = React.useRef<ReadonlyArray<ActiveUpdate>>([])
  const viewStoreRef = React.useRef<UpdateDialogViewStore | null>(null)
  if (viewStoreRef.current === null) {
    viewStoreRef.current = createUpdateDialogViewStore()
  }
  const viewStore = viewStoreRef.current
  const publishDisplayedActive = React.useCallback(() => {
    activityStore.setActivities([
      ...activeRef.current,
      ...(heldHearthUpdateRef.current ? [heldHearthUpdateRef.current] : []),
      ...mockActiveRef.current,
      ...completedUpdatesRef.current,
      ...preparingUpdatesRef.current,
    ])
  }, [activityStore])
  const replaceActive = React.useCallback(
    (next: ReadonlyArray<ActiveUpdate>) => {
      const stored = [...next]
      activeRef.current = stored
      publishDisplayedActive()
      setActive(stored)
    },
    [publishDisplayedActive]
  )

  const holdCompletedUpdate = React.useCallback(
    (update: ActiveUpdate) => {
      activityStore.setPhase(update.operationId, "completed")
      completedUpdatesRef.current = [
        ...completedUpdatesRef.current.filter(
          (completed) => completed.operationId !== update.operationId
        ),
        { ...update, phase: "completed" },
      ]
      publishDisplayedActive()

      const timer = window.setTimeout(() => {
        completedUpdatesRef.current = completedUpdatesRef.current.filter(
          (completed) => completed.operationId !== update.operationId
        )
        completedUpdateTimers.current.delete(timer)
        publishDisplayedActive()
      }, completedUpdateDisplayDuration)
      completedUpdateTimers.current.add(timer)
    },
    [activityStore, publishDisplayedActive]
  )

  React.useEffect(
    () => () => {
      for (const timer of completedUpdateTimers.current) {
        window.clearTimeout(timer)
      }
      completedUpdateTimers.current.clear()
    },
    []
  )

  React.useEffect(() => {
    if (requestId === 0) return
    if (view === "changelog") viewStore.openChangelog(null)
    else viewStore.showOverview()
  }, [requestId, view, viewStore])

  // Follows updates this browser didn't start just now, which the Relays
  // report running. Only Hearth's reports say an update runs: nothing the
  // browser kept from before is shown.
  const followUpdates = React.useCallback(
    (updates: ReadonlyArray<ActiveUpdate>) => {
      const unfollowed = updates.filter(
        (update) =>
          !completedOperations.current.has(update.operationId) &&
          !activeRef.current.some(
            (active) => active.operationId === update.operationId
          )
      )
      const first = unfollowed[0]
      if (!first) return
      setSystemUpdateOverviewRefetchBlocked(true)
      void queryClient.cancelQueries({
        exact: true,
        queryKey: queryKeys.updates,
      })
      for (const update of unfollowed) {
        activityStore.setPhase(update.operationId, update.phase ?? "Preparing")
        registerUpdatePresence(update)
      }
      preparingUpdatesRef.current = preparingUpdatesRef.current.filter(
        (preparing) =>
          !unfollowed.some((update) => update.targetKey === preparing.targetKey)
      )
      const versionName =
        first.versionName ?? friendlyVersionName(first.targetVersion)
      batch.current = beginSystemUpdateBatch(batch.current, versionName)
      progressToast.current ??= createUpdateProgressToast(versionName)
      progressToast.current.show(reconnectingOperations.current.size > 0)
      replaceActive([...activeRef.current, ...unfollowed])
    },
    [activityStore, queryClient, replaceActive]
  )

  // Opening the updater finds the updates running that this browser doesn't
  // follow, so they're shown updating instead of offered again.
  React.useEffect(() => {
    if (!open) return
    let current = true
    void Effect.runPromise(
      Effect.tryPromise(() =>
        getSystemUpdates({ data: { relayIds: null } })
      ).pipe(Effect.option)
    ).then((reports) => {
      if (!current || Option.isNone(reports)) return
      const overview = queryClient.getQueryData<UpdateOverview>(
        queryKeys.updates
      )
      followUpdates(
        unfollowedRunningUpdates(
          reports.value,
          (operationId) =>
            completedOperations.current.has(operationId) ||
            activeRef.current.some(
              (active) => active.operationId === operationId
            )
        ).map(({ report, update }) =>
          reportedActiveUpdate(report, update, overview)
        )
      )
    })
    return () => {
      current = false
    }
  }, [followUpdates, open, queryClient])

  const registerStartedUpdate = React.useCallback(
    (update: ActiveUpdate) => {
      preparingUpdatesRef.current = preparingUpdatesRef.current.filter(
        (preparing) => preparing.targetKey !== update.targetKey
      )
      // Opening the updater may have found it in the Relay's report first,
      // and it may even have finished before this reply arrived.
      if (
        completedOperations.current.has(update.operationId) ||
        activeRef.current.some(
          (active) => active.operationId === update.operationId
        )
      ) {
        publishDisplayedActive()
        return
      }
      activityStore.setPhase(update.operationId, update.phase ?? "Preparing")
      registerUpdatePresence(update)
      replaceActive([...activeRef.current, update])
    },
    [activityStore, publishDisplayedActive, replaceActive]
  )
  const updateMutation = useMutation({
    mutationFn: (update: PendingUpdate) => {
      const { afterHearth, now } = updatePhases(update.targets)
      if (afterHearth.length > 0) {
        saveRelaysAfterHearth(
          update.latestVersion,
          afterHearth.flatMap(({ relayId }) => relayId ?? [])
        )
      }
      return startUpdates(
        now,
        update.latestVersion,
        update.latestVersionName,
        update.now,
        registerStartedUpdate
      )
    },
    onMutate: async (update) => {
      setSystemUpdateOverviewRefetchBlocked(true)
      const cancelOverviewQuery = queryClient.cancelQueries({
        exact: true,
        queryKey: queryKeys.updates,
      })
      const preparingUpdates = updatePhases(update.targets).now.flatMap(
        (target) =>
          isTargetUpdating(activeRef.current, target)
            ? []
            : [
                {
                  component: target.component,
                  name: target.name,
                  operationId: `preparing:${target.key}`,
                  phase: "Preparing",
                  previousVersion: target.currentVersion,
                  relayId: target.relayId ?? "preparing",
                  targetVersion: update.latestVersion,
                  targetKey: target.key,
                  versionName: update.latestVersionName,
                } satisfies ActiveUpdate,
              ]
      )
      for (const target of update.targets) {
        activityStore.setTargetFailure(target.key, null)
      }
      for (const preparing of preparingUpdates) {
        activityStore.setPhase(preparing.operationId, "Preparing")
      }
      preparingUpdatesRef.current = preparingUpdates
      publishDisplayedActive()
      batch.current = beginSystemUpdateBatch(
        batch.current,
        update.latestVersionName
      )
      progressToast.current ??= createUpdateProgressToast(
        update.latestVersionName
      )
      progressToast.current.show(false)
      await cancelOverviewQuery
    },
    onSuccess: ({ failures }) => {
      for (const failure of failures) {
        if (failure.target.component === "hearth") clearRelaysAfterHearth()
        activityStore.setTargetFailure(failure.target.key, failure.message)
        batch.current = recordSystemUpdateFailure(batch.current, failure)
      }
    },
    onSettled: () => {
      preparingUpdatesRef.current = []
      publishDisplayedActive()
    },
  })

  const handleOperationReconnectingChange = React.useCallback(
    (operationId: string, reconnecting: boolean) => {
      const wasReconnecting = reconnectingOperations.current.size > 0
      if (reconnecting) reconnectingOperations.current.add(operationId)
      else reconnectingOperations.current.delete(operationId)
      const isReconnecting = reconnectingOperations.current.size > 0
      if (wasReconnecting === isReconnecting) return
      if (!batch.current.active || activeRef.current.length === 0) return
      progressToast.current?.show(
        isReconnecting,
        open ? undefined : () => onRetryTarget(null)
      )
    },
    [onRetryTarget, open]
  )

  const handleOperationComplete = React.useCallback(
    (completed: ActiveUpdate, operation: SystemUpdateOutcome) => {
      if (operation?.status === "running") return
      if (completedOperations.current.has(completed.operationId)) return
      completedOperations.current.add(completed.operationId)

      const remainingActive = activeRef.current.filter(
        (item) => item.operationId !== completed.operationId
      )
      // Its Relay has no record of it, so how it ended isn't known: it's
      // neither failed nor succeeded, and the overview shows its version.
      if (operation === null || operation === undefined) {
        replaceActive(remainingActive)
        clearSystemUpdateActive(completed)
        batch.current = recordSystemUpdateUnconfirmed(batch.current, {
          message: "Its Relay has no record of how the update ended.",
          target: completed,
        })
        return
      }

      if (operation.status === "failed") {
        if (completed.component === "hearth") clearRelaysAfterHearth()
        replaceActive(remainingActive)
        const disposition = systemUpdateCompletionDisposition(
          completed.component,
          "failed"
        )
        if (disposition.clearPresence) clearSystemUpdateActive(completed)
        const message =
          operation.error ??
          "The update failed. The previous container was restored."
        activityStore.setTargetFailure(completed.targetKey, message)
        batch.current = recordSystemUpdateFailure(batch.current, {
          message,
          target: completed,
        })
        return
      }
      const disposition = systemUpdateCompletionDisposition(
        completed.component,
        "succeeded"
      )
      const lockUntilReload =
        disposition.lockUntilReload && isViewedHearthUpdate(completed)
      if (!lockUntilReload) clearSystemUpdateActive(completed)
      resetUpdateFailureCount(completed.targetKey)
      activityStore.setTargetFailure(completed.targetKey, null)
      const completedVersion = completed.targetVersion ?? operation.version
      // Hearth records the version it replaced on its next check; the
      // changelog marks it right away.
      if (completed.previousVersion) {
        const { previousVersion, targetKey } = completed
        queryClient.setQueryData<UpdateOverview>(
          queryKeys.updates,
          (overview) =>
            overview
              ? {
                  ...overview,
                  previousVersions: {
                    ...overview.previousVersions,
                    [targetKey]: previousVersion,
                  },
                }
              : overview
        )
      }
      if (completed.component === "relay" && completed.relayId) {
        queryClient.setQueryData<UpdateOverview>(
          queryKeys.updates,
          (overview) =>
            overview
              ? {
                  ...overview,
                  relays: replaceRelayUpdateVersion(
                    overview.relays,
                    completed.relayId,
                    completedVersion
                  ),
                }
              : overview
        )
      }
      if (lockUntilReload) {
        const completion = {
          version: completedVersion,
          versionName:
            completed.versionName ?? friendlyVersionName(completedVersion),
        }
        batch.current = recordHearthUpdateCompletion(batch.current, completion)
        if (isHearthUpdateLocked(batch.current)) {
          activityStore.setPhase(completed.operationId, "awaitingReload")
          heldHearthUpdateRef.current = {
            ...completed,
            phase: "awaitingReload",
            targetVersion: completedVersion,
            versionName: completion.versionName,
          }
          activityStore.setHearthReloadRequired(true)
          setPending(null)
          publishDisplayedActive()
          // Reload as soon as Hearth is ready: the Relays' updates carry on
          // without this page, and the reloaded one follows them.
          progressToast.current?.dismiss()
          setHearthCompletion(completion)
        }
      } else {
        holdCompletedUpdate({
          ...completed,
          targetVersion: completedVersion,
          versionName:
            completed.versionName ?? friendlyVersionName(completedVersion),
        })
      }
      replaceActive(remainingActive)
    },
    [
      activityStore,
      holdCompletedUpdate,
      publishDisplayedActive,
      queryClient,
      replaceActive,
    ]
  )

  React.useEffect(() => {
    if (!batch.current.active) return
    if (activeRef.current.length > 0 || updateMutation.isPending) {
      progressToast.current?.show(
        reconnectingOperations.current.size > 0,
        open ? undefined : () => onRetryTarget(null)
      )
      return
    }

    const completedBatch = batch.current
    progressToast.current?.dismiss()
    progressToast.current = null
    batch.current = inactiveSystemUpdateBatch<
      UpdateFailure,
      HearthUpdateCompletion
    >()
    setSystemUpdateOverviewRefetchBlocked(false)
    void Promise.all([
      queryClient.invalidateQueries({ queryKey: queryKeys.updates }),
      queryClient.invalidateQueries({ queryKey: queryKeys.relays }),
    ])
    const failures = completedBatch.failures
    const hearth = completedBatch.hearthCompletion

    if (failures.length > 0) {
      showSystemUpdateFailureToast(failures, onRetryTarget, githubIssuesUrl)
    } else if (completedBatch.unconfirmed.length > 0) {
      showSystemUpdateUnconfirmedToast(
        completedBatch.unconfirmed,
        onRetryTarget
      )
    } else if (hearth === null) {
      showSystemUpdateSuccessToast(
        completedBatch.versionName ?? "the latest version"
      )
    }

    if (hearth) setHearthCompletion(hearth)
  }, [
    active.length,
    githubIssuesUrl,
    onRetryTarget,
    open,
    queryClient,
    updateMutation.isPending,
  ])

  const clearMockTimers = React.useCallback(() => {
    for (const timer of mockTimers.current) window.clearTimeout(timer)
    mockTimers.current = []
  }, [])

  React.useEffect(() => clearMockTimers, [clearMockTimers])

  const updateMutationPendingRef = React.useRef(updateMutation.isPending)
  React.useEffect(() => {
    updateMutationPendingRef.current = updateMutation.isPending
  }, [updateMutation.isPending])

  const handleUpdate = React.useCallback(
    (
      targets: ReadonlyArray<UpdateTarget>,
      latestVersion: string,
      latestVersionName?: string
    ) => {
      if (
        !canStartSystemUpdate({
          hearthReloadRequired: heldHearthUpdateRef.current !== null,
          mutationPending: updateMutationPendingRef.current,
        })
      ) {
        return
      }
      setPending({
        latestVersion,
        latestVersionName:
          latestVersionName ?? friendlyVersionName(latestVersion),
        now: false,
        targets,
      })
    },
    []
  )

  const handleMockUpdate = React.useCallback(
    (
      targets: ReadonlyArray<UpdateTarget>,
      latestVersion: string,
      latestVersionName: string,
      failRelays: boolean
    ) => {
      if (
        targets.length === 0 ||
        updateMutationPendingRef.current ||
        batch.current.active ||
        activeRef.current.length > 0 ||
        heldHearthUpdateRef.current !== null ||
        mockActiveRef.current.length > 0
      ) {
        return
      }
      clearMockTimers()
      const updates = targets.map((target, index) => ({
        component: target.component,
        name: target.name,
        operationId: `mock:${index}`,
        phase: "Preparing",
        previousVersion: target.currentVersion,
        relayId: target.relayId ?? "mock-relay",
        targetVersion: latestVersion,
        targetKey: target.key,
        versionName: latestVersionName,
      })) satisfies Array<ActiveUpdate>
      const phases = [
        updateWaitingPhase,
        "replace.inspectContainer",
        "replace.tagTarget",
        "replace.stopCurrent",
        "replace.renameCurrent",
        "replace.createTarget",
        "replace.connectNetwork",
        "replace.startTarget",
        "reconnecting",
        "replace.waitUntilHealthy",
        "replace.removeBackup",
      ]

      for (const update of updates) {
        activityStore.setPhase(update.operationId, "Preparing")
        activityStore.setTargetFailure(update.targetKey, null)
      }
      mockActiveRef.current = updates
      publishDisplayedActive()
      // Hearth knows nothing of a mock update, so the sidebar's button in
      // this tab is told directly.
      queryClient.setQueryData<UpdateIndicator>(
        queryKeys.updateIndicator,
        "updating"
      )
      const mockProgress = createUpdateProgressToast(latestVersionName)
      mockProgress.show(false)
      const viewedHearth = updates.find(isViewedHearthUpdate)
      const toastTimelineUpdate = viewedHearth ?? updates[0]
      for (const update of updates) {
        const phaseDuration = isViewedHearthUpdate(update)
          ? mockHearthPhaseDuration
          : mockRelayPhaseDuration
        if (failRelays && update.component === "relay") {
          const failedPhases = phases.slice(
            0,
            phases.indexOf("replace.waitUntilHealthy") + 1
          )
          failedPhases.forEach((phase, index) => {
            mockTimers.current.push(
              window.setTimeout(
                () => activityStore.setPhase(update.operationId, phase),
                phaseDuration * (index + 1)
              )
            )
          })
          mockTimers.current.push(
            window.setTimeout(
              () => {
                activityStore.setTargetFailure(
                  update.targetKey,
                  "Health check timed out. The previous container was restored."
                )
                mockActiveRef.current = mockActiveRef.current.filter(
                  (activeUpdate) =>
                    activeUpdate.operationId !== update.operationId
                )
                publishDisplayedActive()
              },
              phaseDuration * (failedPhases.length + 3)
            )
          )
          continue
        }
        phases.forEach((phase, index) => {
          const timer = window.setTimeout(
            () => {
              const completed = index === phases.length - 1
              activityStore.setPhase(
                update.operationId,
                completed
                  ? isViewedHearthUpdate(update)
                    ? "awaitingReload"
                    : "completed"
                  : phase
              )
              if (
                update.operationId === toastTimelineUpdate?.operationId &&
                (phase === "reconnecting" ||
                  phases[index - 1] === "reconnecting")
              ) {
                mockProgress.show(phase === "reconnecting")
              }
            },
            phaseDuration * (index + 1)
          )
          mockTimers.current.push(timer)
        })

        if (!isViewedHearthUpdate(update)) {
          const releaseTimer = window.setTimeout(
            () => {
              mockActiveRef.current = mockActiveRef.current.filter(
                (activeUpdate) =>
                  activeUpdate.operationId !== update.operationId
              )
              publishDisplayedActive()
            },
            phaseDuration * phases.length + completedUpdateDisplayDuration
          )
          mockTimers.current.push(releaseTimer)
        }
      }

      const longestUpdateDuration = Math.max(
        ...updates.map(
          (update) =>
            (isViewedHearthUpdate(update)
              ? mockHearthPhaseDuration
              : mockRelayPhaseDuration) * phases.length
        )
      )
      const completionTimer = window.setTimeout(
        () => {
          if (failRelays) {
            void queryClient.invalidateQueries({
              exact: true,
              queryKey: queryKeys.updateIndicator,
            })
          } else {
            queryClient.setQueryData<UpdateIndicator>(
              queryKeys.updateIndicator,
              null
            )
          }
          mockProgress.dismiss()
          if (viewedHearth) {
            activityStore.setHearthReloadRequired(true)
            setHearthCompletion({
              version: latestVersion,
              versionName: latestVersionName,
            })
          } else if (!failRelays) {
            showSystemUpdateSuccessToast(latestVersionName)
          }
        },
        viewedHearth
          ? mockHearthPhaseDuration * phases.length + mockHearthDialogDelay
          : longestUpdateDuration
      )
      mockTimers.current.push(completionTimer)

      const cleanupTimer = window.setTimeout(
        () => {
          mockTimers.current = []
        },
        Math.max(
          longestUpdateDuration + completedUpdateDisplayDuration,
          viewedHearth
            ? mockHearthPhaseDuration * phases.length + mockHearthDialogDelay
            : 0
        ) + 50
      )
      mockTimers.current.push(cleanupTimer)
    },
    [activityStore, clearMockTimers, publishDisplayedActive, queryClient]
  )

  const confirmationError =
    updateMutation.error instanceof Error ? updateMutation.error.message : null
  const confirmation = React.useMemo<UpdateConfirmationState>(
    () => ({
      error: confirmationError,
      starting: updateMutation.isPending,
      update: pending,
    }),
    [confirmationError, pending, updateMutation.isPending]
  )
  const mutateUpdate = updateMutation.mutate
  const mutateUpdateAsync = updateMutation.mutateAsync
  const resetUpdate = updateMutation.reset

  // After Hearth's update reloads the page, the Relays it held back update,
  // now that Hearth runs their release. They reconnect to the new Hearth for
  // a while after it starts, so each is waited for until it can update.
  React.useEffect(() => {
    const saved = readRelaysAfterHearth()
    if (!saved) return
    let current = true
    const pending = new Set(saved.relayIds)
    const deadline = Date.now() + relaysAfterHearthWaitMs
    void Effect.runPromise(
      Effect.gen(function* () {
        while (current && pending.size > 0 && Date.now() < deadline) {
          // One request at a time: the updater follows a single request,
          // and finishes its batch once that one settles. Waiting here
          // keeps to the deadline, and the next look is fresh.
          if (updateMutationPendingRef.current) {
            yield* Effect.sleep(1_000)
            continue
          }
          const result = yield* Effect.tryPromise(() =>
            queryClient.fetchQuery({
              ...updateOverviewQueryOptions(),
              staleTime: 0,
            })
          ).pipe(Effect.option)
          if (!current) return
          // Hearth may not run their release yet, as when this page was
          // reloaded before its update finished: they're kept for later.
          if (Option.isNone(result) || result.value.relaysWaitForHearth) {
            yield* Effect.sleep(relaysAfterHearthPollMs)
            continue
          }
          const overview = result.value
          const latest = overview.releases[0]
          if (!latest || latest.version !== saved.version) {
            clearRelaysAfterHearth()
            return
          }
          const eligibility = yield* Effect.tryPromise(() =>
            queryClient.fetchQuery({
              ...updateEligibilityQueryOptions(),
              staleTime: 0,
            })
          ).pipe(Effect.option)
          if (!current) return
          if (Option.isNone(eligibility)) {
            yield* Effect.sleep(relaysAfterHearthPollMs)
            continue
          }
          const listed = new Set(overview.relays.map(({ relayId }) => relayId))
          const targets: Array<UpdateTarget> = []
          for (const target of updateTargets(overview, eligibility.value)) {
            if (target.relayId === null || !pending.has(target.relayId)) {
              continue
            }
            if (targetHasUpdate(target, overview.releases)) {
              targets.push(target)
            } else if (
              compareLatestReleaseVersion(
                target.currentVersion,
                overview.releases
              ) === 0
            ) {
              pending.delete(target.relayId)
            }
          }
          // Removed meanwhile.
          for (const relayId of pending) {
            if (!listed.has(relayId)) pending.delete(relayId)
          }
          if (targets.length > 0) {
            yield* Effect.tryPromise(() =>
              mutateUpdateAsync({
                latestVersion: latest.version,
                latestVersionName: latest.name,
                // Going ahead at once was about what ran back then, not
                // what these Relays began since.
                now: false,
                targets,
              })
            ).pipe(Effect.ignore)
            for (const { relayId } of targets) {
              if (relayId) pending.delete(relayId)
            }
          }
          if (pending.size === 0) clearRelaysAfterHearth()
          else {
            saveRelaysAfterHearth(saved.version, [...pending], saved.savedAt)
          }
          if (pending.size > 0) yield* Effect.sleep(relaysAfterHearthPollMs)
        }
      })
    )
    return () => {
      current = false
    }
  }, [mutateUpdateAsync, queryClient])
  const pendingRef = React.useRef(pending)
  React.useEffect(() => {
    pendingRef.current = pending
  }, [pending])
  const confirmPendingUpdate = React.useCallback(
    (now: boolean) => {
      const update = pendingRef.current
      if (
        update &&
        canStartSystemUpdate({
          hearthReloadRequired: activityStore.getHearthReloadRequiredSnapshot(),
          mutationPending: updateMutationPendingRef.current,
        })
      ) {
        setPending(null)
        mutateUpdate({ ...update, now })
      }
    },
    [activityStore, mutateUpdate]
  )
  const cancelPendingUpdate = React.useCallback(() => {
    if (updateMutationPendingRef.current) return
    resetUpdate()
    setPending(null)
  }, [resetUpdate])

  const pollerController = React.useMemo<ActiveUpdatePollerController>(
    () => ({
      complete: handleOperationComplete,
      setReconnecting: handleOperationReconnectingChange,
    }),
    [handleOperationComplete, handleOperationReconnectingChange]
  )

  const hearthReloadRequired = useHearthReloadRequired(activityStore)
  useHearthUpdateReload(hearthCompletion !== null, open && hearthReloadRequired)

  return (
    <>
      <ActiveUpdatePollers
        active={active}
        activityStore={activityStore}
        controller={pollerController}
      />
      <UpdaterDialog
        activityStore={activityStore}
        confirmation={confirmation}
        focusedRelayId={initialRelayId}
        open={open}
        store={viewStore}
        onCancelUpdate={cancelPendingUpdate}
        onConfirmUpdate={confirmPendingUpdate}
        onMockUpdate={handleMockUpdate}
        onOpenChange={onOpenChange}
        onUpdate={handleUpdate}
      />
    </>
  )
})

type UpdateConfirmationState = {
  error: string | null
  starting: boolean
  update: PendingUpdate | null
}

type MockUpdateHandler = (
  targets: ReadonlyArray<UpdateTarget>,
  latestVersion: string,
  latestVersionName: string,
  failRelays: boolean
) => void

type UpdateHandler = (
  targets: ReadonlyArray<UpdateTarget>,
  latestVersion: string,
  latestVersionName?: string
) => void

const UpdaterDialog = React.memo(function UpdaterDialog({
  activityStore,
  confirmation,
  focusedRelayId,
  open,
  store,
  onCancelUpdate,
  onConfirmUpdate,
  onMockUpdate,
  onOpenChange,
  onUpdate,
}: {
  activityStore: SystemUpdateActivityStore
  confirmation: UpdateConfirmationState
  focusedRelayId: string | null
  open: boolean
  store: UpdateDialogViewStore
  onCancelUpdate: () => void
  onConfirmUpdate: (now: boolean) => void
  onMockUpdate: MockUpdateHandler
  onOpenChange: (open: boolean) => void
  onUpdate: UpdateHandler
}) {
  const closeButtonRef = React.useRef<HTMLButtonElement>(null)
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {/* Opaque and unblurred: a backdrop blur behind the changelog made
          it scroll slowly in Firefox and Arc. */}
      <DialogContent
        aria-describedby={undefined}
        initialFocus={closeButtonRef}
        className="h-[min(40rem,calc(100dvh-2rem))] max-h-none grid-cols-[minmax(0,1fr)] grid-rows-[auto_minmax(0,1fr)_auto] gap-0 overflow-hidden bg-popover p-0 backdrop-blur-none sm:max-w-3xl"
        showCloseButton={false}
      >
        <UpdateDialogData
          activityStore={activityStore}
          closeButtonRef={closeButtonRef}
          confirmation={confirmation}
          focusedRelayId={focusedRelayId}
          open={open}
          store={store}
          onCancelUpdate={onCancelUpdate}
          onConfirmUpdate={onConfirmUpdate}
          onMockUpdate={onMockUpdate}
          onUpdate={onUpdate}
        />
      </DialogContent>
    </Dialog>
  )
})

const ActiveUpdatePollers = React.memo(function ActiveUpdatePollers({
  active,
  activityStore,
  controller,
}: {
  active: ReadonlyArray<ActiveUpdate>
  activityStore: SystemUpdateActivityStore
  controller: ActiveUpdatePollerController
}) {
  const relayIds = React.useMemo(
    () => Array.from(new Set(active.map(({ relayId }) => relayId))).sort(),
    [active]
  )
  const reportsQuery = useQuery({
    ...systemUpdateReportsQueryOptions(relayIds),
    enabled: relayIds.length > 0,
  })
  // Updates their Relay reported without for `notStartedAfterMs`.
  const [unreported, setUnreported] = React.useState<ReadonlySet<string>>(
    () => new Set()
  )
  const markUnreported = React.useCallback((operationId: string) => {
    setUnreported((current) => new Set(current).add(operationId))
  }, [])
  // Nothing is known until the first read answers.
  if (reportsQuery.data === undefined && !reportsQuery.isError) return null
  const reports = reportsQuery.isError ? null : (reportsQuery.data ?? null)
  return active.map((update) => {
    const observation = observeReportedUpdate(reports, update)
    return observation.kind === "unsupported" ||
      unreported.has(update.operationId) ? (
      <LegacyActiveUpdatePoller
        activityStore={activityStore}
        controller={controller}
        key={update.operationId}
        update={update}
      />
    ) : (
      <ReportedActiveUpdate
        activityStore={activityStore}
        controller={controller}
        error={observation.kind === "finished" ? observation.error : null}
        key={update.operationId}
        kind={observation.kind}
        // Only an absent update needs each read, to tell how long it's
        // been. The previous Relays' read shown while these are first read
        // isn't one.
        observedAt={
          observation.kind === "absent" && !reportsQuery.isPlaceholderData
            ? reportsQuery.dataUpdatedAt
            : 0
        }
        phase={observation.kind === "running" ? observation.phase : null}
        status={observation.kind === "finished" ? observation.status : null}
        update={update}
        version={observation.kind === "finished" ? observation.version : null}
        onUnreported={markUnreported}
      />
    )
  })
})

/**
 * Follows one update through its Relay's reports. One the Relay keeps
 * reporting without for `notStartedAfterMs` may have been replaced by a
 * newer one, so its Relay is asked for it instead (`onUnreported`).
 */
const ReportedActiveUpdate = React.memo(function ReportedActiveUpdate({
  activityStore,
  controller,
  error,
  kind,
  observedAt,
  phase,
  status,
  update,
  version,
  onUnreported,
}: {
  activityStore: SystemUpdateActivityStore
  controller: ActiveUpdatePollerController
  error: string | null
  kind: Exclude<ReportedUpdateObservation["kind"], "unsupported">
  // When the read that found it absent arrived, or 0 for no read.
  observedAt: number
  phase: string | null
  status: "failed" | "succeeded" | null
  update: ActiveUpdate
  version: string | null
  onUnreported: (operationId: string) => void
}) {
  const completed = React.useRef(false)
  // When the reports first lacked it. Only reads count, so a tab whose
  // polling paused in the background doesn't run out the time.
  const absentSince = React.useRef<number | null>(null)
  const reconnecting = kind === "away"
  const shownPhase = reconnecting ? "reconnecting" : phase

  React.useEffect(() => {
    if (shownPhase) activityStore.setPhase(update.operationId, shownPhase)
  }, [activityStore, shownPhase, update.operationId])

  React.useEffect(() => {
    controller.setReconnecting(update.operationId, reconnecting)
    return () => controller.setReconnecting(update.operationId, false)
  }, [controller, reconnecting, update.operationId])

  React.useEffect(() => {
    if (completed.current) return
    if (status !== null && version !== null) {
      completed.current = true
      controller.complete(update, { error, status, version })
      return
    }
    if (kind !== "absent") {
      absentSince.current = null
      return
    }
    if (observedAt === 0) return
    absentSince.current ??= observedAt
    if (observedAt - absentSince.current >= notStartedAfterMs) {
      completed.current = true
      onUnreported(update.operationId)
    }
  }, [
    controller,
    error,
    kind,
    observedAt,
    onUnreported,
    status,
    update,
    version,
  ])

  return null
})

const LegacyActiveUpdatePoller = React.memo(function LegacyActiveUpdatePoller({
  activityStore,
  controller,
  update,
}: {
  activityStore: SystemUpdateActivityStore
  controller: ActiveUpdatePollerController
  update: ActiveUpdate
}) {
  const operationQuery = useQuery(legacyActiveUpdateQueryOptions(update))
  const completed = React.useRef(false)
  const reconnecting = operationQuery.isError || operationQuery.isRefetchError
  const phase = reconnecting ? "reconnecting" : operationQuery.data?.phase

  React.useEffect(() => {
    if (phase) activityStore.setPhase(update.operationId, phase)
  }, [activityStore, phase, update.operationId])

  React.useEffect(() => {
    controller.setReconnecting(update.operationId, reconnecting)
    return () => controller.setReconnecting(update.operationId, false)
  }, [controller, reconnecting, update.operationId])

  React.useEffect(() => {
    if (!operationQuery.isSuccess || completed.current) return
    if (operationQuery.data?.status === "running") return
    completed.current = true
    controller.complete(update, operationQuery.data)
  }, [controller, operationQuery.data, operationQuery.isSuccess, update])

  return null
})

const UpdateDialogData = React.memo(function UpdateDialogData({
  activityStore,
  closeButtonRef,
  confirmation,
  focusedRelayId,
  open,
  store,
  onCancelUpdate,
  onConfirmUpdate,
  onMockUpdate,
  onUpdate,
}: {
  activityStore: SystemUpdateActivityStore
  closeButtonRef: React.RefObject<HTMLButtonElement | null>
  confirmation: UpdateConfirmationState
  focusedRelayId: string | null
  open: boolean
  store: UpdateDialogViewStore
  onCancelUpdate: () => void
  onConfirmUpdate: (now: boolean) => void
  onMockUpdate: MockUpdateHandler
  onUpdate: UpdateHandler
}) {
  const busy = React.useSyncExternalStore(
    activityStore.subscribeActivities,
    activityStore.getBusySnapshot,
    activityStore.getBusySnapshot
  )
  const queryClient = useQueryClient()
  const overviewQuery = useQuery({
    ...updateOverviewQueryOptions(),
    enabled: () => open && !busy && canRefetchSystemUpdateOverview(),
    notifyOnChangeProps: ["data", "error", "isError", "isPending"],
  })
  // The overview's rows show at once; whether each can update, and newer
  // releases from GitHub, fill in as they arrive.
  const eligibilityQuery = useQuery({
    ...updateEligibilityQueryOptions(),
    enabled: () => open && !busy && canRefetchSystemUpdateOverview(),
    notifyOnChangeProps: ["data", "isError"],
  })
  const releasesQuery = useQuery({
    ...latestReleasesQueryOptions(),
    enabled: () => open && !busy && canRefetchSystemUpdateOverview(),
    notifyOnChangeProps: ["data", "isError", "isPending"],
  })
  const [overview, eligibility] = React.useMemo(() => {
    const merged = withLatestReleases(overviewQuery.data, releasesQuery.data)
    return import.meta.env.DEV
      ? withDevMockRelays(merged, eligibilityQuery.data)
      : ([merged, eligibilityQuery.data] as const)
  }, [eligibilityQuery.data, overviewQuery.data, releasesQuery.data])
  // A failed eligibility read leaves the targets it didn't answer for
  // unavailable rather than checking forever.
  const eligibilityFailed = eligibilityQuery.isError
  const targets = React.useMemo(
    () =>
      overview ? updateTargets(overview, eligibility, eligibilityFailed) : [],
    [eligibility, eligibilityFailed, overview]
  )
  // A Relay the overview lists that the eligibility read didn't cover, as
  // one paired since, is asked about once.
  const uncovered = React.useMemo(() => {
    if (!overview || !eligibility) return ""
    const covered = new Set(eligibility.relays.map(({ relayId }) => relayId))
    return overview.relays
      .filter((relay) => relay.reachable && !covered.has(relay.relayId))
      .map(({ relayId }) => relayId)
      .join(",")
  }, [eligibility, overview])
  const askedUncovered = React.useRef("")
  const refetchEligibilityFor = eligibilityQuery.refetch
  React.useEffect(() => {
    if (!uncovered || askedUncovered.current === uncovered) return
    askedUncovered.current = uncovered
    void refetchEligibilityFor()
  }, [refetchEligibilityFor, uncovered])
  const releases = overview?.releases ?? noReleases
  const latestTag = releasesQuery.data?.releases[0]?.tag
  // The changelog reads Hearth's copy without asking GitHub, so a newer
  // release the check found reloads it.
  React.useEffect(() => {
    if (latestTag === undefined) return
    const history = queryClient.getQueryData(
      releaseHistoryInfiniteQueryOptions().queryKey
    )
    const newest = history?.pages[0]?.releases
    // A page still loading may have been read before the check saved the
    // release, so it's cancelled and read again: invalidating alone would
    // reuse a first read still in flight.
    if (!newest?.some((release) => release.tag === latestTag)) {
      const filters = { exact: true, queryKey: queryKeys.releaseHistory }
      void queryClient
        .cancelQueries(filters)
        .then(() => queryClient.invalidateQueries(filters))
    }
  }, [latestTag, queryClient])
  // The sidebar's update button reads what Hearth has, so whatever the check
  // found shows there too.
  React.useEffect(() => {
    if (latestTag === undefined) return
    void queryClient.invalidateQueries({
      exact: true,
      queryKey: queryKeys.updateIndicator,
    })
  }, [latestTag, queryClient])
  useUpdaterMilestone("targets", overview !== undefined)
  useUpdaterMilestone(
    "actions",
    overview !== undefined &&
      ((eligibility !== undefined && !eligibilityPending(eligibility)) ||
        eligibilityFailed)
  )
  const refetchOverview = overviewQuery.refetch
  const refetchEligibility = eligibilityQuery.refetch
  const refetchReleases = releasesQuery.refetch
  // Asks GitHub again now, as the check button does: the automatic check
  // shares Hearth's answer for a few minutes.
  const retryCheck = React.useCallback(() => {
    void Effect.runPromise(
      Effect.tryPromise(() => checkForKilnReleases()).pipe(
        Effect.ignore,
        Effect.andThen(
          Effect.promise(() =>
            Promise.all([
              refetchOverview(),
              refetchEligibility(),
              refetchReleases(),
            ])
          )
        )
      )
    )
  }, [refetchEligibility, refetchOverview, refetchReleases])
  // Whether the dialog shows the releases GitHub had when Hearth last asked.
  const releasesStale =
    releasesQuery.isError || releasesQuery.data?.failed === true

  return (
    <>
      <UpdaterLatestTiming
        enabled={open && !busy}
        shown={overview !== undefined}
      />
      <UpdaterHeader closeButtonRef={closeButtonRef} store={store} />
      <UpdateDialogBody
        activityStore={activityStore}
        errorMessage={
          overviewQuery.error instanceof Error
            ? overviewQuery.error.message
            : "Update information is unavailable."
        }
        failed={overviewQuery.isError && overview === undefined && !busy}
        focusedRelayId={focusedRelayId}
        overview={overview}
        pending={overviewQuery.isPending && !busy}
        releasesPending={releasesQuery.isPending}
        store={store}
        targets={targets}
        onRetry={overviewQuery.refetch}
        onUpdate={onUpdate}
      />
      <UpdaterFooter
        activityStore={activityStore}
        checkFailed={
          (overviewQuery.isError || eligibilityFailed || releasesStale) &&
          overview !== undefined
        }
        confirmation={confirmation}
        open={open}
        releases={releases}
        targets={targets}
        onCancelUpdate={onCancelUpdate}
        onConfirmUpdate={onConfirmUpdate}
        onMockUpdate={onMockUpdate}
        onRetryCheck={retryCheck}
        onUpdate={onUpdate}
      />
    </>
  )
})

const noReleases: ReadonlyArray<PublicKilnRelease> = []

// Times when the open's check for the newest release painted its answer.
// Its own observer, so the dialog doesn't render as the check starts and
// ends.
const UpdaterLatestTiming = React.memo(function UpdaterLatestTiming({
  enabled,
  shown,
}: {
  enabled: boolean
  shown: boolean
}) {
  const { isFetching } = useQuery({
    ...latestReleasesQueryOptions(),
    enabled: () => enabled && canRefetchSystemUpdateOverview(),
    notifyOnChangeProps: ["isFetching"],
  })
  useUpdaterMilestone("latest", shown && !isFetching)
  return null
})

// The releases the overview was read with, or the check's when it ran
// later: an overview read after a check already has its releases.
function withLatestReleases(
  overview: UpdateOverview | undefined,
  latest: LatestKilnReleases | undefined
): UpdateOverview | undefined {
  if (!overview || !latest) return overview
  if ((latest.checkedAt ?? 0) <= (overview.releasesCheckedAt ?? 0)) {
    return overview
  }
  return {
    ...overview,
    relaysWaitForHearth: latest.relaysWaitForHearth,
    releases: latest.releases,
    releasesCheckedAt: latest.checkedAt,
  }
}

const UpdaterHeader = React.memo(function UpdaterHeader({
  closeButtonRef,
  store,
}: {
  closeButtonRef: React.RefObject<HTMLButtonElement | null>
  store: UpdateDialogViewStore
}) {
  return (
    <div className="flex h-14 items-center justify-between gap-3 border-b pr-3 pl-5">
      <DialogTitle className="flex items-center gap-2.5 text-lg">
        <CloudDownload className="size-4 text-primary-ink" />
        Kiln Updater
      </DialogTitle>
      <div className="flex shrink-0 items-center gap-0.5">
        <UpdaterChangelogButton store={store} />
        <DialogClose
          render={
            <Button
              aria-label="Close"
              className="text-muted-foreground hover:text-foreground"
              ref={closeButtonRef}
              size="icon-sm"
              type="button"
              variant="ghost"
            />
          }
        >
          <X />
        </DialogClose>
      </div>
    </div>
  )
})

const UpdaterChangelogButton = React.memo(function UpdaterChangelogButton({
  store,
}: {
  store: UpdateDialogViewStore
}) {
  const queryClient = useQueryClient()
  const view = React.useSyncExternalStore(
    store.subscribeView,
    store.getViewSnapshot,
    store.getViewSnapshot
  )
  const active = view === "changelog"
  const prefetch = () =>
    void queryClient.prefetchInfiniteQuery(releaseHistoryInfiniteQueryOptions())

  return (
    <Button
      aria-pressed={active}
      className={`mr-1.5 shadow-none ${
        active
          ? "border-primary/45 bg-primary/10 text-foreground hover:bg-primary/15"
          : "bg-card"
      }`}
      size="sm"
      type="button"
      variant="outline"
      onClick={() =>
        active ? store.showOverview() : store.openChangelog(null)
      }
      onFocus={prefetch}
      onPointerEnter={prefetch}
    >
      <ScrollText />
      Changelog
    </Button>
  )
})

// The check button and when Hearth last asked GitHub, or for a few seconds
// after a check that didn't get an answer, why not.
const UpdaterCheck = React.memo(function UpdaterCheck({
  activityStore,
  open,
}: {
  activityStore: SystemUpdateActivityStore
  open: boolean
}) {
  const [notice, setNotice] = React.useState<string | null>(null)
  const noticeTimer = React.useRef<number | null>(null)
  const showNotice = React.useCallback((message: string) => {
    if (noticeTimer.current !== null) window.clearTimeout(noticeTimer.current)
    setNotice(message)
    noticeTimer.current = window.setTimeout(() => {
      noticeTimer.current = null
      setNotice(null)
    }, checkNoticeDuration)
  }, [])
  React.useEffect(
    () => () => {
      if (noticeTimer.current !== null) window.clearTimeout(noticeTimer.current)
    },
    []
  )
  return (
    <>
      <UpdaterCheckButton
        activityStore={activityStore}
        open={open}
        onNotice={showNotice}
      />
      {notice ? (
        <span className="truncate text-amber-200 light:text-amber-800">
          {notice}
        </span>
      ) : (
        <LastCheckedLabel activityStore={activityStore} open={open} />
      )}
    </>
  )
})

const UpdaterCheckButton = React.memo(function UpdaterCheckButton({
  activityStore,
  open,
  onNotice,
}: {
  activityStore: SystemUpdateActivityStore
  open: boolean
  onNotice: (message: string) => void
}) {
  const updating = React.useSyncExternalStore(
    activityStore.subscribeActivities,
    activityStore.getBusySnapshot,
    activityStore.getBusySnapshot
  )
  const releasesQuery = useQuery({
    ...latestReleasesQueryOptions(),
    enabled: () => open && !updating && canRefetchSystemUpdateOverview(),
    notifyOnChangeProps: ["isFetching"],
  })
  const queryClient = useQueryClient()
  // Hearth asks GitHub itself only every few minutes, so checking asks it
  // now, then reads everything the updater shows again, as reopening the
  // page would: the releases, the targets, whether each can update, and the
  // changelog.
  const checkMutation = useMutation({
    mutationFn: async () => {
      const { failed } = await checkForKilnReleases()
      // An update that started meanwhile holds the overview still.
      if (canRefetchSystemUpdateOverview()) {
        await Promise.all([
          queryClient.invalidateQueries({ queryKey: queryKeys.updates }),
          queryClient.invalidateQueries({
            exact: true,
            queryKey: queryKeys.releaseHistory,
          }),
        ])
      }
      if (failed) onNotice("Couldn’t reach GitHub")
    },
    onError: () => onNotice("Couldn’t check for updates"),
  })
  // Spins while Hearth asks GitHub, on opening or for this button; reading
  // the overview again doesn't.
  const checking = useMinimumDuration(
    releasesQuery.isFetching || checkMutation.isPending,
    minimumUpdateCheckDuration
  )
  const check = checkMutation.mutate

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          aria-busy={checking}
          aria-label={checking ? "Checking for updates" : "Check for updates"}
          className="text-muted-foreground hover:text-foreground"
          disabled={checking || updating}
          size="icon-sm"
          type="button"
          variant="ghost"
          onClick={() => check()}
        >
          <RefreshCw className={checking ? "animate-spin" : ""} />
        </Button>
      </TooltipTrigger>
      <TooltipContent>Check for updates</TooltipContent>
    </Tooltip>
  )
})

function useMinimumDuration(active: boolean, minimumDuration: number) {
  const [visible, setVisible] = React.useState(active)
  const startedAtRef = React.useRef<number | null>(null)

  React.useEffect(() => {
    if (active) {
      if (startedAtRef.current === null) {
        startedAtRef.current = performance.now()
      }
      setVisible(true)
      return
    }
    const startedAt = startedAtRef.current
    if (startedAt === null) {
      setVisible(false)
      return
    }
    const timeoutId = window.setTimeout(
      () => {
        startedAtRef.current = null
        setVisible(false)
      },
      Math.max(0, minimumDuration - (performance.now() - startedAt))
    )
    return () => window.clearTimeout(timeoutId)
  }, [active, minimumDuration])

  return visible
}

const UpdateDialogBody = React.memo(function UpdateDialogBody({
  activityStore,
  errorMessage,
  failed,
  focusedRelayId,
  overview,
  pending,
  releasesPending,
  store,
  targets,
  onRetry,
  onUpdate,
}: {
  activityStore: SystemUpdateActivityStore
  errorMessage: string
  failed: boolean
  focusedRelayId: string | null
  overview: UpdateOverview | undefined
  pending: boolean
  // Hearth has no releases yet and is asking GitHub for them.
  releasesPending: boolean
  store: UpdateDialogViewStore
  targets: Array<UpdateTarget>
  onRetry: () => void
  onUpdate: UpdateHandler
}) {
  const view = React.useSyncExternalStore(
    store.subscribeView,
    store.getViewSnapshot,
    store.getViewSnapshot
  )

  if (pending) {
    return (
      <div className="min-h-0 overflow-hidden">
        <UpdateListSkeleton />
      </div>
    )
  }
  if (failed) {
    return (
      <div className="min-h-0 overflow-y-auto">
        <UpdateDialogError message={errorMessage} onRetry={onRetry} />
      </div>
    )
  }
  if (!overview) {
    return (
      <div className="min-h-0 overflow-y-auto overscroll-contain">
        <ActiveUpdatesFallback activityStore={activityStore} />
      </div>
    )
  }

  const overviewVisible = view === "overview"
  return (
    <div className="relative min-h-0">
      <div
        aria-hidden={!overviewVisible}
        className={`absolute inset-0 overflow-x-hidden overflow-y-auto overscroll-contain ${
          overviewVisible ? "" : "invisible"
        }`}
        inert={!overviewVisible}
      >
        <UpdateTargetList
          activityStore={activityStore}
          focusedRelayId={focusedRelayId}
          releases={overview.releases}
          releasesPending={releasesPending}
          targets={targets}
          onChangelog={store.openChangelog}
          onUpdate={onUpdate}
        />
      </div>
      {overviewVisible ? null : (
        <UpdateChangelogPage
          overview={overview}
          store={store}
          targets={targets}
        />
      )}
    </div>
  )
})

const UpdateTargetList = React.memo(function UpdateTargetList({
  activityStore,
  focusedRelayId,
  releases,
  releasesPending,
  targets,
  onChangelog,
  onUpdate,
}: {
  activityStore: SystemUpdateActivityStore
  focusedRelayId: string | null
  releases: ReadonlyArray<PublicKilnRelease>
  releasesPending: boolean
  targets: Array<UpdateTarget>
  onChangelog: (targetKey: string) => void
  onUpdate: UpdateHandler
}) {
  const relays = React.useMemo(
    () => targets.filter((target) => target.component === "relay"),
    [targets]
  )
  const groups = useActionGroups(relays, releases)
  // Up to date and Unavailable start folded so the Relays that need an
  // update stand out; with none to update, Up to date opens instead. The
  // group holding a Relay opened from its page always starts open.
  const [collapsed, setCollapsed] = React.useState(() => {
    const folded = new Set<UpdateGroup>(["unavailable"])
    if (groups.some(({ group }) => group === "available")) folded.add("current")
    for (const { group, targets: groupTargets } of groups) {
      if (groupTargets.some((target) => target.relayId === focusedRelayId)) {
        folded.delete(group)
      }
    }
    return folded
  })
  const toggleGroup = React.useCallback((group: UpdateGroup) => {
    setCollapsed((current) => {
      const next = new Set(current)
      if (next.has(group)) next.delete(group)
      else next.add(group)
      return next
    })
  }, [])
  // Without a release, the targets still show, with nothing to update to.
  const latestVersion = releases[0]?.version ?? ""
  const hearthTarget = targets.find((target) => target.component === "hearth")

  return (
    <div className="pb-2">
      {latestVersion ? null : (
        <p className="type-support flex h-11 items-center gap-2 px-5 text-muted-foreground">
          {releasesPending ? (
            <>
              <LoaderCircle className="size-4 animate-spin" />
              Checking for updates…
            </>
          ) : (
            "No public Kiln releases are available yet."
          )}
        </p>
      )}
      {hearthTarget ? (
        <UpdateTargetRow
          activityStore={activityStore}
          first={latestVersion !== ""}
          focused={false}
          latestVersion={latestVersion}
          releases={releases}
          target={hearthTarget}
          onChangelog={onChangelog}
          onUpdate={onUpdate}
        />
      ) : null}
      {groups.map(({ group, targets: groupTargets }, index) => (
        <React.Fragment key={group}>
          <UpdateGroupHeader
            collapsed={collapsed.has(group)}
            count={groupTargets.length}
            first={!hearthTarget && index === 0 && latestVersion !== ""}
            group={group}
            onToggle={toggleGroup}
          />
          {collapsed.has(group)
            ? null
            : groupTargets.map((target) => (
                <UpdateTargetRow
                  activityStore={activityStore}
                  focused={target.relayId === focusedRelayId}
                  key={target.key}
                  latestVersion={latestVersion}
                  releases={releases}
                  target={target}
                  onChangelog={onChangelog}
                  onUpdate={onUpdate}
                />
              ))}
        </React.Fragment>
      ))}
      {relays.length === 0 ? (
        <p className="type-support border-t border-border/60 px-5 py-5 text-muted-foreground">
          No Relays are paired with this Panel.
        </p>
      ) : null}
      <div className="border-t border-border/60" />
    </div>
  )
})

function UpdateGroupHeader({
  collapsed,
  count,
  first,
  group,
  onToggle,
}: {
  collapsed: boolean
  count: number
  first: boolean
  group: UpdateGroup
  onToggle: (group: UpdateGroup) => void
}) {
  return (
    <button
      aria-expanded={!collapsed}
      className={`flex h-9 w-full items-center gap-2 px-5 text-left text-muted-foreground transition-colors hover:bg-accent/15 hover:text-foreground ${
        first ? "" : "border-t border-border/60"
      }`}
      type="button"
      onClick={() => onToggle(group)}
    >
      <ChevronRight
        aria-hidden="true"
        className={`size-3.5 shrink-0 transition-transform ${
          collapsed ? "" : "rotate-90"
        }`}
      />
      <span className="type-technical-label text-[0.6875rem]">
        {updateGroupLabel[group]}
      </span>
      <span className="type-meta font-mono">{count}</span>
    </button>
  )
}

type UpdateGroup = "available" | "current" | "unavailable"

const updateGroupLabel: Readonly<Record<UpdateGroup, string>> = {
  available: "Update available",
  current: "Up to date",
  unavailable: "Unavailable",
}

const updateGroups: ReadonlyArray<UpdateGroup> = [
  "available",
  "current",
  "unavailable",
]

// Offline ranks after can't-update, inside the Unavailable group.
function targetActionRank(
  target: UpdateTarget,
  releases: ReadonlyArray<PublicKilnRelease>
): number {
  if (!target.reachable) return 3
  // Placed by its version until its Relay says whether it can update.
  if (target.checking) {
    const comparison = compareLatestReleaseVersion(
      target.currentVersion,
      releases
    )
    return comparison === 1 ? 0 : comparison === 0 ? 1 : 2
  }
  if (targetHasUpdate(target, releases)) return 0
  return target.eligible ||
    compareLatestReleaseVersion(target.currentVersion, releases) === 0
    ? 1
    : 2
}

function rankGroup(rank: number): UpdateGroup {
  return rank === 0 ? "available" : rank === 1 ? "current" : "unavailable"
}

/**
 * Relays grouped by what they need, your own first in each group. Groups are
 * fixed while the dialog is open: a Relay that finishes updating stays where
 * it was instead of jumping to Up to date. New Relays join by their state,
 * one placed while its Relay was still being asked is placed again once it
 * has answered, and all are placed again when a newer release is found.
 */
function useActionGroups(
  relays: ReadonlyArray<UpdateTarget>,
  releases: ReadonlyArray<PublicKilnRelease>
): Array<{ group: UpdateGroup; targets: Array<UpdateTarget> }> {
  const ranksRef = React.useRef<{
    latest: string | undefined
    ranks: Map<string, { checking: boolean; rank: number }>
  } | null>(null)
  const latest = releases[0]?.version
  const relayKeys = relays
    .map((relay) => `${relay.key}:${relay.checking ? 1 : 0}`)
    .join("\n")
  // Only a change in which Relays exist, one answering, or a newer release
  // found regroups; versions alone don't.
  const ranks = React.useMemo(() => {
    const kept = ranksRef.current
    const previous = kept && kept.latest === latest ? kept.ranks : null
    const next = new Map(
      relays.map((relay) => {
        const kept = previous?.get(relay.key)
        return [
          relay.key,
          kept && (!kept.checking || relay.checking)
            ? kept
            : {
                checking: relay.checking,
                rank: targetActionRank(relay, releases),
              },
        ]
      })
    )
    ranksRef.current = { latest, ranks: next }
    return next
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [latest, relayKeys])
  return React.useMemo(() => {
    const rankOf = (relay: UpdateTarget) => ranks.get(relay.key)?.rank ?? 3
    return updateGroups.flatMap((group) => {
      const targets = relays
        .filter((relay) => rankGroup(rankOf(relay)) === group)
        .sort(
          (left, right) =>
            Number(right.ownedByViewer) - Number(left.ownedByViewer) ||
            rankOf(left) - rankOf(right) ||
            left.name.localeCompare(right.name)
        )
      return targets.length > 0 ? [{ group, targets }] : []
    })
  }, [ranks, relays])
}

type UpdateTargetRowProps = {
  activityStore: SystemUpdateActivityStore
  // The top row sits right under the header, which draws its own border.
  first?: boolean
  focused: boolean
  latestVersion: string
  releases: ReadonlyArray<PublicKilnRelease>
  target: UpdateTarget
  onChangelog: (targetKey: string) => void
  onUpdate: UpdateHandler
}

// Every state of a row (idle, updating, done, failed, unavailable) renders
// into the same fixed lines so nothing around it moves.
const updateRowClassName =
  "relative grid h-[3.875rem] grid-cols-[2rem_minmax(0,1fr)_auto] items-center gap-3 border-t border-border/60 pr-4 pl-5"

const UpdateTargetRow = React.memo(function UpdateTargetRow({
  activityStore,
  first = false,
  focused,
  latestVersion,
  releases,
  target,
  onChangelog,
  onUpdate,
}: UpdateTargetRowProps) {
  const rowRef = React.useRef<HTMLDivElement>(null)

  React.useEffect(() => {
    if (focused) rowRef.current?.scrollIntoView({ block: "nearest" })
  }, [focused])

  return (
    <div
      ref={rowRef}
      className={`${updateRowClassName} ${first ? "border-t-0" : ""} ${
        focused
          ? "bg-accent/35 before:absolute before:inset-y-0 before:left-0 before:w-0.5 before:bg-primary"
          : "hover:bg-accent/15"
      }`}
    >
      <UpdateTargetIcon target={target} />
      <div className="min-w-0">
        <div className="flex h-5 min-w-0 items-center gap-2">
          <h3 className="type-card-title min-w-0 shrink truncate">
            {target.name}
          </h3>
          {target.owner ? <UpdateTargetOwner workspace={target.owner} /> : null}
        </div>
        <div
          aria-live="polite"
          className="mt-[3px] flex h-[1.125rem] min-w-0 items-center gap-2"
        >
          <UpdateTargetStatus
            activityStore={activityStore}
            latestVersion={latestVersion}
            releases={releases}
            target={target}
          />
        </div>
      </div>
      <div className="flex items-center gap-1">
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              aria-label={`Changes for ${target.name}`}
              className="text-muted-foreground hover:text-foreground"
              size="icon-sm"
              type="button"
              variant="ghost"
              onClick={() => onChangelog(target.key)}
            >
              <ScrollText />
            </Button>
          </TooltipTrigger>
          <TooltipContent>Changes</TooltipContent>
        </Tooltip>
        <UpdateTargetAction
          activityStore={activityStore}
          latestVersion={latestVersion}
          releases={releases}
          target={target}
          onUpdate={onUpdate}
        />
      </div>
    </div>
  )
}, areUpdateTargetRowPropsEqual)

function UpdateTargetOwner({ workspace }: { workspace: OwningWorkspace }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span className="type-meta flex max-w-44 min-w-0 shrink-0 cursor-default items-center gap-1 text-muted-foreground">
          <span className="grid size-4 shrink-0 place-items-center overflow-hidden rounded-sm">
            <WorkspaceIcon workspace={workspace} />
          </span>
          <span className="truncate">{workspace.name}</span>
        </span>
      </TooltipTrigger>
      <TooltipContent>Owned by the workspace {workspace.name}</TooltipContent>
    </Tooltip>
  )
}

type TargetUpdateState = "done" | "failed" | "idle" | "running" | "waiting"

function useTargetUpdateState(
  activityStore: SystemUpdateActivityStore,
  targetKey: string
): TargetUpdateState {
  const subscribe = React.useCallback(
    (listener: () => void) => {
      let unsubscribePhase = () => {}
      const subscribePhase = () => {
        unsubscribePhase()
        const activity = activityStore.getTargetActivitySnapshot(targetKey)
        unsubscribePhase = activity
          ? activityStore.subscribePhase(activity.operationId, listener)
          : () => {}
      }
      subscribePhase()
      const unsubscribeActivity = activityStore.subscribeTargetActivity(
        targetKey,
        () => {
          subscribePhase()
          listener()
        }
      )
      const unsubscribeFailure = activityStore.subscribeTargetFailure(
        targetKey,
        listener
      )
      return () => {
        unsubscribeActivity()
        unsubscribeFailure()
        unsubscribePhase()
      }
    },
    [activityStore, targetKey]
  )
  const getSnapshot = React.useCallback((): TargetUpdateState => {
    const activity = activityStore.getTargetActivitySnapshot(targetKey)
    if (activity) {
      const phase =
        activityStore.getPhaseSnapshot(activity.operationId) ?? activity.phase
      if (phase === updateWaitingPhase) return "waiting"
      const progress = systemUpdateProgress(phase, false)
      return progress.step >= systemUpdateSteps.length ? "done" : "running"
    }
    return activityStore.getTargetFailureSnapshot(targetKey) ? "failed" : "idle"
  }, [activityStore, targetKey])
  return React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

function useTargetActivity(
  activityStore: SystemUpdateActivityStore,
  targetKey: string
) {
  const subscribe = React.useCallback(
    (listener: () => void) =>
      activityStore.subscribeTargetActivity(targetKey, listener),
    [activityStore, targetKey]
  )
  const getSnapshot = React.useCallback(
    () => activityStore.getTargetActivitySnapshot(targetKey),
    [activityStore, targetKey]
  )
  return React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

function useTargetFailure(
  activityStore: SystemUpdateActivityStore,
  targetKey: string
) {
  const subscribe = React.useCallback(
    (listener: () => void) =>
      activityStore.subscribeTargetFailure(targetKey, listener),
    [activityStore, targetKey]
  )
  const getSnapshot = React.useCallback(
    () => activityStore.getTargetFailureSnapshot(targetKey),
    [activityStore, targetKey]
  )
  return React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

function useHearthReloadRequired(activityStore: SystemUpdateActivityStore) {
  return React.useSyncExternalStore(
    activityStore.subscribeHearthReloadRequired,
    activityStore.getHearthReloadRequiredSnapshot,
    activityStore.getHearthReloadRequiredSnapshot
  )
}

function UpdateTargetIcon({ target }: { target: UpdateTarget }) {
  const Icon = target.component === "hearth" ? ServerCog : RelayKindIcon
  return (
    <span
      className={`grid size-8 shrink-0 place-items-center border ${
        target.component === "hearth"
          ? "border-primary/25 bg-primary/[0.07] text-primary-ink"
          : "bg-background/55 text-muted-foreground"
      }`}
    >
      <Icon className="size-4" />
    </span>
  )
}

type StatusTone = "failed" | "info" | "muted" | "warning"

const statusToneClassName: Readonly<Record<StatusTone, string>> = {
  failed: "text-red-300 light:text-red-700",
  info: "text-sky-200 light:text-sky-800",
  muted: "text-muted-foreground",
  warning: "text-amber-200 light:text-amber-800",
}

function StatusText({
  children,
  tone,
}: {
  children: string
  tone: StatusTone
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span
          className={`type-meta min-w-0 truncate ${statusToneClassName[tone]}`}
        >
          {children}
        </span>
      </TooltipTrigger>
      <TooltipContent className="max-w-sm">{children}</TooltipContent>
    </Tooltip>
  )
}

const UpdateTargetStatus = React.memo(function UpdateTargetStatus({
  activityStore,
  latestVersion,
  releases,
  target,
}: {
  activityStore: SystemUpdateActivityStore
  latestVersion: string
  releases: ReadonlyArray<PublicKilnRelease>
  target: UpdateTarget
}) {
  const activity = useTargetActivity(activityStore, target.key)
  const failure = useTargetFailure(activityStore, target.key)

  if (activity) {
    return (
      <UpdateTargetProgress
        activityStore={activityStore}
        initialPhase={activity.phase}
        operationId={activity.operationId}
        relayId={activity.relayId}
      />
    )
  }
  if (failure) return <StatusText tone="failed">{failure}</StatusText>
  const current = fullVersionLabel(releases, target.currentVersion)
  const next =
    current && targetHasUpdate(target, releases)
      ? shortenAfter(current, fullVersionLabel(releases, latestVersion))
      : null
  const note = targetNote(target, releases)
  return (
    <>
      {current ? (
        <span className="type-meta flex shrink-0 items-center gap-1.5 font-mono whitespace-nowrap text-muted-foreground">
          {current}
          {next ? (
            <>
              <ArrowRight aria-label="to" className="size-3" />
              <span className="text-foreground">{next}</span>
            </>
          ) : null}
        </span>
      ) : null}
      {note ? (
        <>
          {current ? (
            <span
              aria-hidden="true"
              className="type-meta text-muted-foreground"
            >
              ·
            </span>
          ) : null}
          <StatusText tone={note.tone}>{note.text}</StatusText>
        </>
      ) : null}
    </>
  )
})

const UpdateTargetProgress = React.memo(function UpdateTargetProgress({
  activityStore,
  initialPhase,
  operationId,
  relayId,
}: {
  activityStore: SystemUpdateActivityStore
  initialPhase: string | undefined
  operationId: string
  relayId: string
}) {
  const subscribe = React.useCallback(
    (listener: () => void) =>
      activityStore.subscribePhase(operationId, listener),
    [activityStore, operationId]
  )
  const getSnapshot = React.useCallback(
    () => activityStore.getPhaseSnapshot(operationId) ?? initialPhase,
    [activityStore, initialPhase, operationId]
  )
  const phase = React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
  const progress = systemUpdateProgress(phase, false)

  if (progress.step >= systemUpdateSteps.length) {
    return (
      <StatusText tone="muted">
        {phase === "awaitingReload" ? "Waiting for reload" : "Up to date"}
      </StatusText>
    )
  }
  return (
    <>
      <span
        aria-label={`${progress.label}: ${progress.percent}%`}
        aria-valuemax={100}
        aria-valuemin={0}
        aria-valuenow={progress.percent}
        className="grid w-24 shrink-0 grid-cols-5 gap-0.5"
        role="progressbar"
      >
        {systemUpdateSteps.map((step, index) => (
          <span
            className={`h-1 ${
              index <= progress.step ? "bg-primary" : "bg-muted"
            }`}
            key={step}
          />
        ))}
      </span>
      <span className="type-meta min-w-0 truncate text-muted-foreground">
        {phase === updateWaitingPhase ? (
          <WaitingForWork operationId={operationId} relayId={relayId} />
        ) : (
          progress.label
        )}
      </span>
    </>
  )
})

// A mock update names a real Relay, which has nothing to do with it.
const isMockUpdate = (operationId: string) => operationId.startsWith("mock:")

// What a waiting update would cut off by going ahead now, as far as Kiln can
// tell: null for nothing, and undefined until it's asked.
function useWaitedWork(operationId: string | undefined, relayId = "") {
  const mock = operationId === undefined || isMockUpdate(operationId)
  const work = useRelaysWork(mock ? [] : [relayId])
  if (mock) return null
  return work && !work.unread && !relaysAreBusy(work) ? null : work
}

function WaitingForWork({
  operationId,
  relayId,
}: {
  operationId: string
  relayId: string
}) {
  const work = useWaitedWork(operationId, relayId)
  return <>Waiting for {work ? describeWork(work) : "running work"}</>
}

const UpdateTargetAction = React.memo(function UpdateTargetAction({
  activityStore,
  latestVersion,
  releases,
  target,
  onUpdate,
}: {
  activityStore: SystemUpdateActivityStore
  latestVersion: string
  releases: ReadonlyArray<PublicKilnRelease>
  target: UpdateTarget
  onUpdate: UpdateHandler
}) {
  const state = useTargetUpdateState(activityStore, target.key)
  const hearthReloadRequired = useHearthReloadRequired(activityStore)
  const latestName =
    findKilnRelease(releases, latestVersion)?.name ??
    friendlyVersionName(latestVersion)
  const update = () => onUpdate([target], latestVersion, latestName)
  const latest =
    compareLatestReleaseVersion(target.currentVersion, releases) === 0

  if (state === "waiting") {
    return (
      <EndUpdateWait activityStore={activityStore} targetKey={target.key} />
    )
  }
  if (state === "running") {
    return (
      <Button
        className="w-24 border-primary/25 bg-primary/10 text-primary-ink disabled:opacity-100"
        disabled
        size="sm"
        type="button"
      >
        <LoaderCircle className="animate-spin" />
        Updating
      </Button>
    )
  }
  if (state === "done") {
    return (
      <Button
        className="w-24 text-emerald-200 disabled:opacity-100 light:text-emerald-800"
        disabled
        size="sm"
        type="button"
        variant="ghost"
      >
        <Check />
        Updated
      </Button>
    )
  }
  if (target.checking && state !== "failed") {
    return (
      <Button className="w-24" disabled size="sm" type="button" variant="ghost">
        {latest ? (
          "Up to date"
        ) : (
          <>
            <LoaderCircle className="animate-spin" />
            Checking
          </>
        )}
      </Button>
    )
  }
  if (
    target.waitsForHearth &&
    (state === "failed" || targetHasUpdate(target, releases))
  ) {
    return (
      <Button className="w-24" disabled size="sm" type="button" variant="ghost">
        Waiting
      </Button>
    )
  }
  if (
    state === "failed" ||
    targetHasUpdate(target, releases) ||
    (target.eligible && latest)
  ) {
    return (
      <Button
        className="w-24"
        disabled={hearthReloadRequired}
        size="sm"
        type="button"
        variant={
          state === "failed" || targetHasUpdate(target, releases)
            ? "default"
            : "outline"
        }
        onClick={update}
      >
        {state === "failed"
          ? "Retry"
          : targetHasUpdate(target, releases)
            ? "Update"
            : "Reinstall"}
      </Button>
    )
  }
  return (
    <Button className="w-24" disabled size="sm" type="button" variant="ghost">
      {latest ? "Up to date" : "Unavailable"}
    </Button>
  )
})

// The update waits for what its Relay is doing; this has it go ahead. A
// restore can't be made again, so cutting one off, or what may be one, is
// asked about first.
function EndUpdateWait({
  activityStore,
  targetKey,
}: {
  activityStore: SystemUpdateActivityStore
  targetKey: string
}) {
  const activity = useTargetActivity(activityStore, targetKey)
  const work = useWaitedWork(activity?.operationId, activity?.relayId)
  const warning = work ? cutOffWarning(work) : null
  const end = useMutation({
    mutationFn: async () => {
      if (activity && !isMockUpdate(activity.operationId)) {
        await endRelayWait({
          data: { before: "update", relayId: activity.relayId },
        })
      }
    },
    onError: (cause) =>
      showToast({
        type: "error",
        message: messageFrom(cause, "Could not start the update now."),
      }),
  })
  // Until its Relay reports it under way, asking again would do nothing.
  const pending = end.isPending || end.isSuccess
  if (work && warning && !pending) {
    return (
      <Popover>
        <PopoverTrigger asChild>
          <Button className="w-24" size="sm" type="button" variant="outline">
            Update now
          </Button>
        </PopoverTrigger>
        <PopoverContent align="end" className="grid w-72 gap-3 p-3">
          <p className="type-support text-muted-foreground">
            <span className="font-medium text-foreground">
              Updating now cuts off {describeWork(work)}.
            </span>{" "}
            {warning}
          </p>
          <Button
            size="sm"
            type="button"
            variant="destructive"
            onClick={() => end.mutate()}
          >
            Update now
          </Button>
        </PopoverContent>
      </Popover>
    )
  }
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          className="w-24"
          disabled={pending || work === undefined}
          size="sm"
          type="button"
          variant="outline"
          onClick={() => end.mutate()}
        >
          {pending ? <LoaderCircle className="animate-spin" /> : null}
          Update now
        </Button>
      </TooltipTrigger>
      <TooltipContent>
        Cuts off {work ? describeWork(work) : "what’s still running"}
      </TooltipContent>
    </Tooltip>
  )
}

const UpdaterFooter = React.memo(function UpdaterFooter({
  activityStore,
  checkFailed,
  confirmation,
  open,
  releases,
  targets,
  onCancelUpdate,
  onConfirmUpdate,
  onMockUpdate,
  onRetryCheck,
  onUpdate,
}: {
  activityStore: SystemUpdateActivityStore
  checkFailed: boolean
  confirmation: UpdateConfirmationState
  open: boolean
  releases: ReadonlyArray<PublicKilnRelease>
  targets: Array<UpdateTarget>
  onCancelUpdate: () => void
  onConfirmUpdate: (now: boolean) => void
  onMockUpdate: MockUpdateHandler
  onRetryCheck: () => void
  onUpdate: UpdateHandler
}) {
  const busy = React.useSyncExternalStore(
    activityStore.subscribeActivities,
    activityStore.getBusySnapshot,
    activityStore.getBusySnapshot
  )
  const hearthReloadRequired = useHearthReloadRequired(activityStore)
  const latestRelease = releases[0] ?? null
  const latestName = latestRelease
    ? compactReleaseName(latestRelease.name)
    : "the latest version"

  if (hearthReloadRequired) {
    return (
      <UpdaterFooterBar>
        <span className="truncate">
          Reload Kiln to start using {latestName}.
        </span>
        <span className="flex shrink-0 items-center gap-3">
          <HearthReloadCountdown />
          <Button type="button" onClick={() => window.location.reload()}>
            <RefreshCw />
            Reload now
          </Button>
        </span>
      </UpdaterFooterBar>
    )
  }

  if (confirmation.update) {
    return (
      <UpdateConfirmationBar
        error={confirmation.error}
        starting={confirmation.starting}
        update={confirmation.update}
        onCancel={onCancelUpdate}
        onConfirm={onConfirmUpdate}
      />
    )
  }

  if (busy) {
    return (
      <UpdaterFooterBar>
        <span className="flex min-w-0 items-center gap-2">
          <ShieldCheck className="size-4 shrink-0 text-primary-ink" />
          <span className="truncate">
            Safe to close. Updates keep running in the background.
          </span>
        </span>
        <DialogClose render={<Button type="button" variant="outline" />}>
          Close
        </DialogClose>
      </UpdaterFooterBar>
    )
  }

  // Relays waiting for Hearth go with it when it updates too.
  const hearthUpdates = targets.some(
    (target) =>
      target.component === "hearth" && targetHasUpdate(target, releases)
  )
  const availableTargets = latestRelease
    ? targets.filter(
        (target) =>
          targetHasUpdate(target, releases) &&
          (!target.waitsForHearth || hearthUpdates)
      )
    : []
  return (
    <UpdaterFooterBar tone={checkFailed ? "warning" : "default"}>
      {checkFailed ? (
        <span className="flex min-w-0 items-center gap-2">
          <TriangleAlert className="size-4 shrink-0 text-amber-300 light:text-amber-700" />
          <span className="truncate">
            <span className="text-amber-200 light:text-amber-800">
              Couldn’t check for updates.
            </span>{" "}
            Showing earlier results.
          </span>
        </span>
      ) : (
        <span className="-ml-2 flex min-w-0 items-center gap-1">
          <UpdaterCheck activityStore={activityStore} open={open} />
        </span>
      )}
      <span className="flex shrink-0 items-center gap-1.5">
        {checkFailed ? (
          <Button type="button" variant="ghost" onClick={onRetryCheck}>
            <RefreshCw />
            Retry
          </Button>
        ) : null}
        {import.meta.env.DEV && latestRelease ? (
          <>
            <Button
              className="hidden sm:inline-flex"
              disabled={targets.length === 0}
              type="button"
              variant="ghost"
              onClick={() =>
                onMockUpdate(
                  targets,
                  latestRelease.version,
                  latestRelease.name,
                  false
                )
              }
            >
              Mock
            </Button>
            <Button
              className="hidden sm:inline-flex"
              disabled={targets.length === 0}
              type="button"
              variant="ghost"
              onClick={() =>
                onMockUpdate(
                  targets,
                  latestRelease.version,
                  latestRelease.name,
                  true
                )
              }
            >
              Mock failure
            </Button>
          </>
        ) : null}
        {checkFailed || import.meta.env.DEV ? (
          <span
            aria-hidden="true"
            className={`mx-1.5 h-6 w-px bg-border ${checkFailed ? "" : "hidden sm:block"}`}
          />
        ) : null}
        <Button
          disabled={availableTargets.length === 0}
          type="button"
          onClick={() => {
            if (latestRelease) {
              onUpdate(
                availableTargets,
                latestRelease.version,
                latestRelease.name
              )
            }
          }}
        >
          <CloudDownload />
          {availableTargets.length > 0
            ? `Update all (${availableTargets.length})`
            : "Update all"}
        </Button>
      </span>
    </UpdaterFooterBar>
  )
})

// Its own component, so following what its Relays do renders only this.
function UpdateConfirmationBar({
  error,
  starting,
  update,
  onCancel,
  onConfirm,
}: {
  error: string | null
  starting: boolean
  update: PendingUpdate
  onCancel: () => void
  onConfirm: (now: boolean) => void
}) {
  const { targets } = update
  const label =
    targets.length === 1
      ? (targets[0]?.name ?? "1 component")
      : `${targets.length} components`
  // Updating Hearth alone leaves every Relay's deployments running, and the
  // Relays it holds back wait for theirs once it's their turn.
  const relayIds = updatePhases(targets).now.flatMap(
    ({ component, relayId }) =>
      component === "relay" && relayId ? [relayId] : []
  )
  const work = useRelaysWork(relayIds)
  const busyWork = work && relaysAreBusy(work) ? work : null
  const noticed = busyWork !== null || work?.unread === true
  const question = (
    <span className="flex min-w-0 items-center gap-2">
      <ShieldCheck className="size-4 shrink-0 text-primary-ink" />
      <span className="truncate">
        <span className="font-medium text-foreground">
          Update {label} to {compactReleaseName(update.latestVersionName)}?
        </span>{" "}
        {error ? (
          <span className="text-destructive">{error}</span>
        ) : targets.length === 1 &&
          targets[0]?.owner &&
          !targets[0].ownedByViewer ? (
          `Owned by ${targets[0].owner.name}. Game servers keep running.`
        ) : (
          "Game servers keep running."
        )}
      </span>
    </span>
  )
  return (
    <div>
      {noticed ? (
        <div className="type-support grid gap-2 border-t border-primary/30 bg-primary/[0.07] px-5 py-3 text-muted-foreground">
          {/* A third button leaves the question no room beside them. */}
          {question}
          <RelayWorkNotice action="update" relayIds={relayIds} work={work} />
        </div>
      ) : null}
      <UpdaterFooterBar tone="primary">
        {noticed ? <span /> : question}
        <span className="flex shrink-0 items-center gap-1.5">
          <Button
            disabled={starting}
            type="button"
            variant="ghost"
            onClick={onCancel}
          >
            Cancel
          </Button>
          {busyWork ? (
            <Button
              disabled={starting}
              type="button"
              variant="outline"
              onClick={() => onConfirm(true)}
            >
              Update now
            </Button>
          ) : null}
          <Button
            autoFocus
            disabled={starting}
            type="button"
            onClick={() => onConfirm(false)}
          >
            {starting ? (
              <LoaderCircle className="animate-spin" />
            ) : (
              <CloudDownload />
            )}
            {busyWork ? "Wait and update" : "Confirm"}
          </Button>
        </span>
      </UpdaterFooterBar>
    </div>
  )
}

type FooterTone = "default" | "primary" | "warning"

const footerToneClassName: Readonly<Record<FooterTone, string>> = {
  default: "border-border bg-background/35",
  primary: "border-primary/30 bg-primary/[0.07]",
  warning: "border-amber-300/25 bg-amber-300/[0.05]",
}

function UpdaterFooterBar({
  children,
  tone = "default",
}: {
  children: React.ReactNode
  tone?: FooterTone
}) {
  return (
    <div
      className={`type-support flex h-13 items-center justify-between gap-3 border-t pr-3 pl-5 text-muted-foreground ${footerToneClassName[tone]}`}
    >
      {children}
    </div>
  )
}

const LastCheckedLabel = React.memo(function LastCheckedLabel({
  activityStore,
  open,
}: {
  activityStore: SystemUpdateActivityStore
  open: boolean
}) {
  const updating = React.useSyncExternalStore(
    activityStore.subscribeActivities,
    activityStore.getBusySnapshot,
    activityStore.getBusySnapshot
  )
  const enabled = () => open && !updating && canRefetchSystemUpdateOverview()
  // When Hearth last asked GitHub, which is what a check refreshes: by the
  // overview, or by the check the dialog ran after it.
  const { data: overviewCheckedAt } = useQuery({
    ...updateOverviewQueryOptions(),
    enabled,
    select: selectReleasesCheckedAt,
    notifyOnChangeProps: ["data"],
  })
  const { data: latestCheckedAt, isFetching: checking } = useQuery({
    ...latestReleasesQueryOptions(),
    enabled,
    select: selectLatestCheckedAt,
    notifyOnChangeProps: ["data", "isFetching"],
  })
  const checkedAt = Math.max(overviewCheckedAt ?? 0, latestCheckedAt ?? 0)
  return (
    <span className="truncate">
      {checking
        ? "Checking for updates…"
        : checkedAt
          ? `Checked ${lastCheckedFormatter.format(new Date(checkedAt))}`
          : null}
    </span>
  )
})

function selectReleasesCheckedAt(overview: UpdateOverview): number | null {
  return overview.releasesCheckedAt
}

function selectLatestCheckedAt(latest: LatestKilnReleases): number | null {
  return latest.checkedAt
}

// Rows have fixed heights so the virtualizer never measures, and nothing
// shifts while older releases load in below.
const changelogRowHeight: Readonly<
  Record<ChangelogTimelineItem["kind"], number>
> = {
  change: 30,
  day: 32,
  earlier: 44,
  quiet: 30,
  version: 52,
}
const changelogEndHeight = 64
// Pages to load on open looking for the oldest version a component runs.
const changelogMarkerPageLimit = 6

const changeGroupLabel: Readonly<Record<ReleaseChangeGroup, string>> = {
  fixed: "Fixed",
  improved: "Improved",
  new: "New",
  other: "Other",
}

const changeGroupClassName: Readonly<Record<ReleaseChangeGroup, string>> = {
  fixed: "text-amber-200/90 light:text-amber-800/90",
  improved: "text-sky-200/90 light:text-sky-800/90",
  new: "text-emerald-200/90 light:text-emerald-800/90",
  other: "text-muted-foreground",
}

const UpdateChangelogPage = React.memo(function UpdateChangelogPage({
  overview,
  store,
  targets,
}: {
  overview: UpdateOverview
  store: UpdateDialogViewStore
  targets: Array<UpdateTarget>
}) {
  const gitRepository = useKilnGitRepository()
  const historyQuery = useInfiniteQuery({
    ...releaseHistoryInfiniteQueryOptions(),
    notifyOnChangeProps: [
      "data",
      "hasNextPage",
      "isError",
      "isFetchingNextPage",
      "isPending",
    ],
  })
  const {
    data,
    fetchNextPage,
    hasNextPage,
    isError,
    isFetchingNextPage,
    isPending,
    refetch,
  } = historyQuery
  const releases = React.useMemo(
    () =>
      flattenCursorPages(
        (data?.pages ?? []).map((page) => ({
          items: page.releases,
          nextCursor: page.nextCursor,
        })),
        (release) => release.tag
      ),
    [data]
  )
  const markers = React.useMemo(
    () =>
      changelogMarkers(targets, overview.previousVersions, overview.releases),
    [overview.previousVersions, overview.releases, targets]
  )
  const timeline = React.useMemo(
    () => changelogTimeline(releases, markers),
    [markers, releases]
  )
  const pageCount = data?.pages.length ?? 0

  // Keep loading while a component's version is older than what's loaded,
  // so its line shows without scrolling down to it first.
  React.useEffect(() => {
    if (
      timeline.missingMarkers > 0 &&
      hasNextPage &&
      !isFetchingNextPage &&
      // A failed page waits for Retry instead of being fetched again.
      !isError &&
      pageCount < changelogMarkerPageLimit
    ) {
      void fetchNextPage()
    }
  }, [
    fetchNextPage,
    hasNextPage,
    isError,
    isFetchingNextPage,
    pageCount,
    timeline.missingMarkers,
  ])

  // A release the overview found that history doesn't have yet.
  const latestTag = overview.releases[0]?.tag
  const refreshedForTag = React.useRef<string | null>(null)
  React.useEffect(() => {
    if (
      !latestTag ||
      releases.length === 0 ||
      refreshedForTag.current === latestTag ||
      releases.some((release) => release.tag === latestTag)
    ) {
      return
    }
    refreshedForTag.current = latestTag
    void refetch()
  }, [latestTag, refetch, releases])

  const { items } = timeline
  // The feed owns the virtualizer, so scrolling re-renders only the feed.
  const jumpRef = React.useRef<((index: number) => void) | null>(null)
  const jumpTo = React.useCallback(
    (index: number) => jumpRef.current?.(index),
    []
  )
  // The newest line each kind of marker sits on.
  const legendIndexes = React.useMemo(() => {
    const firstWith = (state: ChangelogMarker["state"]) => {
      const index = items.findIndex(
        (item) =>
          item.kind === "version" &&
          item.markers.some((marker) => marker.state === state)
      )
      return index < 0 ? undefined : index
    }
    return { current: firstWith("current"), previous: firstWith("previous") }
  }, [items])
  const jumpEntries = React.useMemo(
    () =>
      targets.map((target): ChangelogJumpEntry => {
        const marker = markers.find(
          (item) => item.key === `${target.key}:current`
        )
        const release = marker
          ? releases.find(
              (item) =>
                item.version === marker.version ||
                item.aliases.includes(marker.version)
            )
          : undefined
        return {
          component: target.component,
          index: timeline.markerIndexes.get(`${target.key}:current`),
          key: target.key,
          name: target.name,
          versionLabel: release ? compactReleaseName(release.name) : null,
        }
      }),
    [markers, releases, targets, timeline.markerIndexes]
  )

  return (
    <div className="absolute inset-0 flex flex-col">
      <div className="flex h-12 shrink-0 items-center gap-2 border-b pr-3 pl-3">
        {/* Narrow screens keep icons and swatches, so every control fits. */}
        <Button
          aria-label="Back"
          className="shrink-0 bg-card px-2 shadow-none sm:px-3"
          size="sm"
          type="button"
          variant="outline"
          onClick={store.showOverview}
        >
          <ChevronLeft />
          <span className="hidden sm:inline">Back</span>
        </Button>
        <h3 className="type-card-title ml-1 min-w-0 flex-1 truncate">
          <span className="hidden sm:inline">Changelog</span>
        </h3>
        <ChangelogLegendButton
          index={items.length > 0 ? 0 : undefined}
          swatch="size-2 bg-primary"
          onJump={jumpTo}
        >
          Latest
        </ChangelogLegendButton>
        <ChangelogLegendButton
          index={legendIndexes.current}
          swatch="size-2 bg-sky-300"
          onJump={jumpTo}
        >
          Current
        </ChangelogLegendButton>
        <ChangelogLegendButton
          index={legendIndexes.previous}
          swatch="size-2 border border-muted-foreground"
          onJump={jumpTo}
        >
          Previous
        </ChangelogLegendButton>
        {jumpEntries.length === 1 && jumpEntries[0] ? (
          <ChangelogJumpButton entry={jumpEntries[0]} onJump={jumpTo} />
        ) : jumpEntries.length > 1 ? (
          <ChangelogJumpMenu entries={jumpEntries} onJump={jumpTo} />
        ) : null}
        <Button
          asChild
          className="shrink-0 text-muted-foreground"
          size="sm"
          variant="ghost"
        >
          <a
            aria-label="Releases on GitHub"
            href={`${gitRepository}/releases`}
            rel="noreferrer"
            target="_blank"
          >
            <span className="hidden sm:inline">GitHub</span>
            <ExternalLink />
          </a>
        </Button>
      </div>
      <ChangelogFeed
        error={isError}
        fetchNextPage={fetchNextPage}
        gitRepository={gitRepository}
        hasNextPage={hasNextPage}
        isFetchingNextPage={isFetchingNextPage}
        jumpRef={jumpRef}
        markerIndexes={timeline.markerIndexes}
        items={items}
        pageCount={pageCount}
        pending={isPending}
        store={store}
      />
    </div>
  )
})

// Start loading the next page while this many rows are still below the
// viewport, so scrolling rarely reaches the loading row.
const changelogPrefetchRows = 120

const ChangelogFeed = React.memo(function ChangelogFeed({
  error,
  fetchNextPage,
  gitRepository,
  hasNextPage,
  isFetchingNextPage,
  items,
  jumpRef,
  markerIndexes,
  pageCount,
  pending,
  store,
}: {
  error: boolean
  fetchNextPage: () => Promise<unknown>
  gitRepository: string
  hasNextPage: boolean
  isFetchingNextPage: boolean
  items: ReadonlyArray<ChangelogTimelineItem>
  jumpRef: React.Ref<(index: number) => void>
  markerIndexes: ReadonlyMap<string, number>
  pageCount: number
  pending: boolean
  store: UpdateDialogViewStore
}) {
  const scrollRef = React.useRef<HTMLDivElement>(null)
  // Row offsets, and where each version line's section ends: the next line
  // or the end row. A line sticks within its section, so the next line
  // pushes it away instead of sliding over it.
  const layout = React.useMemo(() => {
    const starts: Array<number> = []
    const headers: Array<number> = []
    let offset = 0
    items.forEach((item, index) => {
      starts.push(offset)
      offset += changelogRowHeight[item.kind]
      if (isChangelogHeader(item)) headers.push(index)
    })
    starts.push(offset)
    const sectionEnds = new Map<number, number>()
    headers.forEach((index, position) => {
      sectionEnds.set(index, starts[headers[position + 1] ?? items.length] ?? 0)
    })
    return { headers, sectionEnds, starts }
  }, [items])
  const rangeExtractor = React.useCallback(
    (range: Range) => {
      // The line above the visible rows stays rendered so it can stick.
      let pinned: number | undefined
      for (const index of layout.headers) {
        if (index > range.startIndex) break
        pinned = index
      }
      const indexes = defaultRangeExtractor(range)
      return pinned === undefined || indexes.includes(pinned)
        ? indexes
        : [pinned, ...indexes]
    },
    [layout]
  )
  const virtualizer = useVirtualizer({
    count: items.length + 1,
    estimateSize: (index) => {
      const item = items[index]
      return item ? changelogRowHeight[item.kind] : changelogEndHeight
    },
    getItemKey: (index) => items[index]?.key ?? "end",
    getScrollElement: () => scrollRef.current,
    overscan: 12,
    rangeExtractor,
    useFlushSync: false,
  })
  const virtualItems = virtualizer.getVirtualItems()
  const lastVisibleIndex = virtualItems.at(-1)?.index ?? 0

  React.useImperativeHandle(
    jumpRef,
    () => (index: number) =>
      virtualizer.scrollToIndex(index, { align: "start" }),
    [virtualizer]
  )

  React.useEffect(() => {
    if (
      lastVisibleIndex >= items.length - changelogPrefetchRows &&
      hasNextPage &&
      !isFetchingNextPage &&
      !error
    ) {
      void fetchNextPage()
    }
  }, [
    error,
    fetchNextPage,
    hasNextPage,
    isFetchingNextPage,
    items.length,
    lastVisibleIndex,
  ])

  // Opened from a component's row: start at its version line.
  const jumpedRef = React.useRef(false)
  React.useLayoutEffect(() => {
    if (jumpedRef.current) return
    const jumpTarget = store.getJumpTarget()
    if (!jumpTarget) {
      jumpedRef.current = true
      return
    }
    const index = markerIndexes.get(`${jumpTarget}:current`)
    if (index === undefined) {
      if (!pending && (!hasNextPage || pageCount >= changelogMarkerPageLimit))
        jumpedRef.current = true
      return
    }
    jumpedRef.current = true
    virtualizer.scrollToIndex(index, { align: "start" })
  }, [hasNextPage, markerIndexes, pageCount, pending, store, virtualizer])

  const retry = React.useCallback(() => void fetchNextPage(), [fetchNextPage])

  return (
    <div
      ref={scrollRef}
      aria-busy={pending}
      aria-label="Changelog"
      className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-contain contain-strict"
      role="feed"
    >
      {pending ? (
        <ChangelogSkeleton />
      ) : (
        <div
          className="relative w-full"
          style={{ height: `${virtualizer.getTotalSize()}px` }}
        >
          {virtualItems.map((virtualItem) => {
            const item = items[virtualItem.index]
            if (!item) {
              return (
                <div
                  className="absolute inset-x-0 top-0"
                  data-index={virtualItem.index}
                  key={virtualItem.key}
                  style={{
                    height: `${virtualItem.size}px`,
                    transform: `translateY(${virtualItem.start}px)`,
                  }}
                >
                  <ChangelogEnd
                    error={error}
                    loading={hasNextPage || isFetchingNextPage}
                    onRetry={retry}
                  />
                </div>
              )
            }
            const row = (
              <ChangelogRow
                first={virtualItem.index === 0}
                gitRepository={gitRepository}
                item={item}
              />
            )
            if (!isChangelogHeader(item)) {
              return (
                <div
                  className="absolute inset-x-0 top-0"
                  data-index={virtualItem.index}
                  key={virtualItem.key}
                  style={{
                    height: `${virtualItem.size}px`,
                    transform: `translateY(${virtualItem.start}px)`,
                  }}
                >
                  {row}
                </div>
              )
            }
            const sectionEnd =
              layout.sectionEnds.get(virtualItem.index) ?? virtualItem.end
            return (
              <div
                className="pointer-events-none absolute inset-x-0 z-10"
                data-index={virtualItem.index}
                key={virtualItem.key}
                style={{
                  height: `${sectionEnd - virtualItem.start}px`,
                  top: `${virtualItem.start}px`,
                }}
              >
                <div
                  className="pointer-events-auto sticky top-0"
                  style={{ height: `${virtualItem.size}px` }}
                >
                  {row}
                </div>
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
})

function isChangelogHeader(item: ChangelogTimelineItem): boolean {
  return item.kind === "version" || item.kind === "earlier"
}

// Doubles as the legend for the timeline's dots, and jumps to the newest
// line of its kind.
function ChangelogLegendButton({
  children,
  index,
  swatch,
  onJump,
}: {
  children: React.ReactNode
  index: number | undefined
  swatch: string
  onJump: (index: number) => void
}) {
  return (
    <Button
      aria-label={typeof children === "string" ? children : undefined}
      className="shrink-0 px-2 text-muted-foreground hover:text-foreground"
      disabled={index === undefined}
      size="sm"
      type="button"
      variant="ghost"
      onClick={() => {
        if (index !== undefined) onJump(index)
      }}
    >
      <span aria-hidden="true" className={swatch} />
      <span className="hidden sm:inline">{children}</span>
    </Button>
  )
}

type ChangelogJumpEntry = {
  component: "hearth" | "relay"
  // The row of its version line, once that release is loaded.
  index: number | undefined
  key: string
  name: string
  versionLabel: string | null
}

const ChangelogJumpButton = React.memo(function ChangelogJumpButton({
  entry,
  onJump,
}: {
  entry: ChangelogJumpEntry
  onJump: (index: number) => void
}) {
  const { index } = entry
  return (
    <Button
      className="max-w-44 shrink-0 text-muted-foreground hover:text-foreground"
      disabled={index === undefined}
      size="sm"
      type="button"
      variant="ghost"
      onClick={() => {
        if (index !== undefined) onJump(index)
      }}
    >
      {entry.component === "hearth" ? <ServerCog /> : <RelayKindIcon />}
      <span className="truncate">{entry.name}</span>
    </Button>
  )
})

const ChangelogJumpMenu = React.memo(function ChangelogJumpMenu({
  entries,
  onJump,
}: {
  entries: ReadonlyArray<ChangelogJumpEntry>
  onJump: (index: number) => void
}) {
  const [open, setOpen] = React.useState(false)

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          className="shrink-0 bg-card shadow-none"
          size="sm"
          type="button"
          variant="outline"
        >
          Jump to
          <ChevronDown className="text-muted-foreground" />
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        className="w-[min(22rem,calc(100vw-2rem))] overflow-hidden p-0"
      >
        <ChangelogJumpList
          entries={entries}
          onJump={(index) => {
            setOpen(false)
            onJump(index)
          }}
        />
      </PopoverContent>
    </Popover>
  )
})

function ChangelogJumpList({
  entries,
  onJump,
}: {
  entries: ReadonlyArray<ChangelogJumpEntry>
  onJump: (index: number) => void
}) {
  const listId = React.useId()
  const [search, setSearch] = React.useState("")
  const [activeIndex, setActiveIndex] = React.useState(0)
  const query = search.trim().toLocaleLowerCase()
  const visible = React.useMemo(
    () =>
      query
        ? entries.filter(
            (entry) =>
              entry.name.toLocaleLowerCase().includes(query) ||
              entry.versionLabel?.toLocaleLowerCase().includes(query)
          )
        : entries,
    [entries, query]
  )
  const active = visible[Math.min(activeIndex, visible.length - 1)]
  const listRef = React.useRef<HTMLDivElement>(null)

  React.useEffect(() => {
    if (!active) return
    listRef.current
      ?.querySelector(`[data-key="${CSS.escape(active.key)}"]`)
      ?.scrollIntoView({ block: "nearest" })
  }, [active])

  const choose = (entry: ChangelogJumpEntry | undefined) => {
    if (entry?.index !== undefined) onJump(entry.index)
  }

  return (
    <>
      <div className="border-b border-border/70 p-2">
        <div className="relative">
          <Search
            aria-hidden="true"
            className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground"
          />
          <Input
            aria-activedescendant={
              active ? `${listId}-${active.key}` : undefined
            }
            aria-autocomplete="list"
            aria-controls={listId}
            aria-expanded="true"
            aria-label="Search Panel and Relays"
            autoFocus
            className="h-8 bg-input/14 pr-2 pl-8 text-sm"
            placeholder="Search Panel and Relays"
            role="combobox"
            type="search"
            value={search}
            onChange={(event) => {
              setSearch(event.currentTarget.value)
              setActiveIndex(0)
            }}
            onKeyDown={(event) => {
              if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                event.preventDefault()
                const step = event.key === "ArrowDown" ? 1 : -1
                setActiveIndex((index) =>
                  visible.length === 0
                    ? 0
                    : (Math.min(index, visible.length - 1) +
                        step +
                        visible.length) %
                      visible.length
                )
                return
              }
              if (event.key === "Enter") {
                event.preventDefault()
                choose(active)
              }
            }}
          />
        </div>
      </div>
      {visible.length > 0 ? (
        <div
          aria-label="Panel and Relays"
          className="max-h-72 overflow-y-auto overscroll-contain p-1.5"
          id={listId}
          ref={listRef}
          role="listbox"
        >
          {visible.map((entry) => {
            const unavailable = entry.index === undefined
            return (
              <div
                aria-disabled={unavailable || undefined}
                aria-selected={entry === active}
                className={`flex h-8 cursor-default items-center gap-2 px-2 text-sm ${
                  entry === active ? "bg-accent text-foreground" : ""
                } ${unavailable ? "text-muted-foreground" : ""}`}
                data-key={entry.key}
                id={`${listId}-${entry.key}`}
                key={entry.key}
                role="option"
                onClick={() => choose(entry)}
                onPointerMove={() => setActiveIndex(visible.indexOf(entry))}
              >
                {entry.component === "hearth" ? (
                  <ServerCog className="size-3.5 shrink-0 text-muted-foreground" />
                ) : (
                  <RelayKindIcon className="size-3.5 shrink-0" />
                )}
                <span className="min-w-0 flex-1 truncate">{entry.name}</span>
                <span className="type-meta shrink-0 font-mono text-muted-foreground">
                  {entry.versionLabel ?? "Not a release"}
                </span>
              </div>
            )
          })}
        </div>
      ) : (
        <p className="type-support px-3 py-4 text-muted-foreground">
          Nothing matches “{search.trim()}”.
        </p>
      )}
    </>
  )
}

// The timeline's line runs through the gutter of every row.
const changelogGutterLine =
  "before:absolute before:inset-y-0 before:left-[1.4375rem] before:w-px before:-translate-x-1/2 before:bg-muted-foreground/30"

const ChangelogRow = React.memo(function ChangelogRow({
  first,
  gitRepository,
  item,
}: {
  first: boolean
  gitRepository: string
  item: ChangelogTimelineItem
}) {
  if (item.kind === "version") {
    return <ChangelogVersionLine first={first} item={item} />
  }
  if (item.kind === "earlier") {
    return (
      <div
        className={`relative flex h-full items-center border-y border-border/60 bg-popover pr-4 pl-12 ${changelogGutterLine}`}
      >
        <span className="type-technical-label text-[0.6875rem] text-muted-foreground">
          Earlier releases
        </span>
      </div>
    )
  }
  if (item.kind === "day") {
    return (
      <div
        className={`relative flex h-full items-end pr-4 pb-1 pl-12 ${changelogGutterLine}`}
      >
        <span
          aria-hidden="true"
          className="absolute bottom-[0.6rem] left-[1.4375rem] h-px w-2 bg-muted-foreground/30"
        />
        <span className="type-meta font-mono text-muted-foreground">
          {item.label}
        </span>
      </div>
    )
  }
  if (item.kind === "quiet") {
    return (
      <div
        className={`type-meta relative flex h-full items-center pr-4 pl-12 text-muted-foreground ${changelogGutterLine}`}
      >
        {item.hiddenCount > 0
          ? `Maintenance only · ${item.hiddenCount} ${item.hiddenCount === 1 ? "change" : "changes"}`
          : "No changes listed"}
      </div>
    )
  }
  const { change, release } = item
  return (
    <div
      className={`relative grid h-full grid-cols-[4.25rem_minmax(0,1fr)_auto] items-center gap-3 pr-4 pl-12 hover:bg-accent/25 ${changelogGutterLine}`}
      title={`${compactReleaseName(release.name)} · ${formatShortReleaseDate(release.publishedAt)}`}
    >
      <span className={`type-meta ${changeGroupClassName[change.group]}`}>
        {changeGroupLabel[change.group]}
      </span>
      <span className="type-support flex min-w-0 items-baseline gap-2">
        <span className="truncate text-foreground">
          {change.group === "other"
            ? linkedMarkdownText(change.title)
            : change.title}
        </span>
        {change.scope ? (
          <span className="type-meta shrink-0 font-mono text-muted-foreground">
            {change.scope}
          </span>
        ) : null}
      </span>
      {change.pullRequest ? (
        <a
          aria-label={`Pull request #${change.pullRequest}`}
          className="type-meta inline-flex items-center gap-1 font-mono text-muted-foreground transition-colors hover:text-primary-ink"
          href={`${gitRepository}/pull/${change.pullRequest}`}
          rel="noreferrer"
          target="_blank"
        >
          <GitPullRequest aria-hidden="true" className="size-3.5" />
          {change.pullRequest}
        </a>
      ) : (
        <span />
      )}
    </div>
  )
})

const ChangelogVersionLine = React.memo(function ChangelogVersionLine({
  first,
  item,
}: {
  first: boolean
  item: Extract<ChangelogTimelineItem, { kind: "version" }>
}) {
  const { latest, markers, release } = item
  const current = markers.some((marker) => marker.state === "current")
  const publishedAt = release.publishedAt
    ? Date.parse(release.publishedAt)
    : null
  return (
    <div
      className={`relative flex h-full items-center gap-3 bg-popover pr-4 pl-12 before:absolute before:left-[1.4375rem] before:w-px before:-translate-x-1/2 before:bg-muted-foreground/30 ${
        first
          ? "border-b border-border/60 before:top-1/2 before:bottom-0"
          : "border-y border-border/60 before:inset-y-0"
      }`}
    >
      <span
        aria-hidden="true"
        className={`absolute top-1/2 left-[1.4375rem] size-3 -translate-x-1/2 -translate-y-1/2 ${
          latest
            ? "bg-primary"
            : current
              ? "bg-sky-300"
              : "border border-muted-foreground bg-popover"
        }`}
      />
      <div className="flex min-w-0 flex-1 items-baseline gap-2.5 whitespace-nowrap">
        <h3 className="truncate text-base leading-tight font-semibold">
          {compactReleaseName(release.name)}
        </h3>
        <ChangelogMarkerIcons
          markers={markers.filter((marker) => marker.state === "current")}
          state="current"
        />
        <ChangelogMarkerIcons
          markers={markers.filter((marker) => marker.state === "previous")}
          state="previous"
        />
      </div>
      <div className="flex shrink-0 items-center gap-1">
        {publishedAt === null ? null : (
          <RelativeTime
            className="type-support text-muted-foreground"
            timestamp={publishedAt}
          />
        )}
        <Button
          asChild
          className="text-muted-foreground"
          size="icon-sm"
          variant="ghost"
        >
          <a
            aria-label={`${release.name} on GitHub`}
            href={release.url}
            rel="noreferrer"
            target="_blank"
          >
            <ExternalLink />
          </a>
        </Button>
      </div>
    </div>
  )
})

// Who runs (or ran) this version: a Panel icon and a Relay icon with a count
// of the others. Current and previous get separate sets, each listing its
// members on hover, scrolling past a dozen or so.
function ChangelogMarkerIcons({
  markers,
  state,
}: {
  markers: ReadonlyArray<ChangelogMarker>
  state: ChangelogMarker["state"]
}) {
  if (markers.length === 0) return null
  const panel = markers.some((marker) => marker.component === "hearth")
  const relays = markers.filter((marker) => marker.component === "relay")
  const label = state === "current" ? "Current" : "Previous"

  return (
    <HoverCard closeDelay={100} openDelay={150}>
      <HoverCardTrigger asChild>
        <span
          aria-label={`${label}: ${markers.map((marker) => marker.name).join(", ")}`}
          className={`flex shrink-0 cursor-default items-center gap-2 self-center text-[0.8125rem] ${
            state === "current" ? "text-sky-200" : "text-muted-foreground"
          }`}
          role="img"
        >
          {panel ? <ServerCog className="size-4" /> : null}
          {relays.length > 0 ? (
            <span className="inline-flex items-center gap-0.5">
              <RelayKindIcon className="size-4" />
              {relays.length > 1 ? `+${relays.length - 1}` : null}
            </span>
          ) : null}
        </span>
      </HoverCardTrigger>
      <HoverCardContent align="start" className="w-64 p-0">
        <div className="max-h-60 overflow-y-auto overscroll-contain py-1.5">
          <ChangelogMarkerList label={label} markers={markers} />
        </div>
      </HoverCardContent>
    </HoverCard>
  )
}

function ChangelogMarkerList({
  label,
  markers,
}: {
  label: string
  markers: ReadonlyArray<ChangelogMarker>
}) {
  if (markers.length === 0) return null
  return (
    <div className="px-1.5 py-1">
      <p className="type-technical-label px-1.5 pb-1 text-[0.6875rem] text-muted-foreground">
        {label} · {markers.length}
      </p>
      {markers.map((marker) => (
        <p
          className="flex h-7 items-center gap-2 px-1.5 text-sm"
          key={marker.key}
        >
          {marker.component === "hearth" ? (
            <ServerCog className="size-3.5 shrink-0 text-muted-foreground" />
          ) : (
            <RelayKindIcon className="size-3.5 shrink-0" />
          )}
          <span className="truncate">{marker.name}</span>
        </p>
      ))}
    </div>
  )
}

function ChangelogEnd({
  error,
  loading,
  onRetry,
}: {
  error: boolean
  loading: boolean
  onRetry: () => void
}) {
  return (
    <div className="type-meta relative flex h-full items-center gap-2 pr-4 pl-12 text-muted-foreground before:absolute before:top-0 before:bottom-1/2 before:left-[1.4375rem] before:w-px before:-translate-x-1/2 before:bg-muted-foreground/30">
      <span
        aria-hidden="true"
        className="absolute top-1/2 left-[1.4375rem] size-2 -translate-x-1/2 -translate-y-1/2 border border-muted-foreground bg-popover"
      />
      {error ? (
        <>
          <span>Couldn’t load older releases.</span>
          <Button size="sm" type="button" variant="ghost" onClick={onRetry}>
            Retry
          </Button>
        </>
      ) : loading ? (
        <>
          <LoaderCircle className="size-3.5 animate-spin" />
          Loading older releases
        </>
      ) : (
        "The first Kiln release"
      )}
    </div>
  )
}

function ChangelogSkeleton() {
  return (
    <div aria-hidden="true">
      <div className="flex h-[52px] items-center border-b border-border/60 pl-12">
        <Skeleton className="h-3 w-40" />
      </div>
      {Array.from({ length: 9 }, (_, index) => (
        <div className="flex h-[30px] items-center gap-3 pl-12" key={index}>
          <Skeleton className="h-2.5 w-12" />
          <Skeleton
            className="h-2.5"
            style={{ width: `${40 + ((index * 17) % 35)}%` }}
          />
        </div>
      ))}
    </div>
  )
}

// Development only: `localStorage.setItem("kiln.dev.mockRelays", "12")` adds
// that many fake Relays on recent releases, many sharing one, to try the
// updater with a large fleet.
function withDevMockRelays(
  overview: UpdateOverview | undefined,
  eligibility: UpdateEligibility | undefined
): readonly [UpdateOverview | undefined, UpdateEligibility | undefined] {
  const count = Number(
    Result.getOrElse(
      Result.try(() => window.localStorage.getItem("kiln.dev.mockRelays")),
      () => null
    ) ?? 0
  )
  if (!overview || !Number.isInteger(count) || count <= 0) {
    return [overview, eligibility] as const
  }
  const { releases } = overview
  const versionAt = (index: number) =>
    releases[Math.min(index, releases.length - 1)]?.version ?? null
  const previousVersions = { ...overview.previousVersions }
  const relays = Array.from({ length: count }, (_, index) => {
    const relayId = `dev-mock-relay-${index + 1}`
    const owner = ["Notch", "jeb_", "Dinnerbone"][index % 3] ?? ""
    // Most share one nightly; the rest trail behind.
    const current = versionAt(index < count * 0.6 ? 2 : index % 2 ? 5 : 12)
    const previous = versionAt(index % 3 === 0 ? 5 : 20)
    if (previous) previousVersions[`relay:${relayId}`] = previous
    // A third can update, a third can't, and a third are offline. Updating
    // one for real fails; the footer's Mock buttons simulate it instead.
    const offline = index % 3 === 2
    return {
      currentVersion: current,
      name: `relay-${["eu", "us", "ap"][index % 3]}-${String(index + 1).padStart(2, "0")}`,
      ownedByViewer: index % 4 === 0,
      reachable: !offline,
      reason: offline ? "Development mock Relay" : null,
      relayId,
      // The development user is an admin, so its own Relays name nobody.
      workspace:
        index % 4 === 0
          ? null
          : {
              id: `dev-mock-workspace-${index % 3}`,
              name: owner,
              owner: { id: `dev-mock-user-${index % 3}`, name: owner },
            },
    }
  })
  const mockEligibility = relays.map((relay, index) => ({
    eligible: index % 3 === 1,
    pending: false as const,
    reachable: relay.reachable,
    reason: index % 3 === 1 ? null : "Development mock Relay",
    relayId: relay.relayId,
  }))
  return [
    { ...overview, previousVersions, relays: [...overview.relays, ...relays] },
    eligibility && {
      ...eligibility,
      relays: [...eligibility.relays, ...mockEligibility],
    },
  ] as const
}

function changelogMarkers(
  targets: ReadonlyArray<UpdateTarget>,
  previousVersions: Readonly<Record<string, string>>,
  releases: ReadonlyArray<PublicKilnRelease>
): Array<ChangelogMarker> {
  return targets.flatMap((target, index): Array<ChangelogMarker> => {
    let current = target.currentVersion
    let previous: string | null = previousVersions[target.key] ?? null
    // Development builds aren't releases. Place them on recent ones so the
    // timeline has something to show.
    if (import.meta.env.DEV && !findKilnRelease(releases, current)) {
      current = releases[2 + index * 4]?.version ?? null
      previous = releases[9 + index * 6]?.version ?? null
    }
    const base = {
      component: target.component,
      name: target.name,
    }
    return [
      ...(current
        ? [
            {
              ...base,
              key: `${target.key}:current`,
              state: "current" as const,
              version: current,
            },
          ]
        : []),
      ...(previous && previous !== current
        ? [
            {
              ...base,
              key: `${target.key}:previous`,
              state: "previous" as const,
              version: previous,
            },
          ]
        : []),
    ]
  })
}

function UpdateListSkeleton() {
  return (
    <div aria-busy="true" aria-label="Checking for updates">
      <UpdateRowSkeleton first />
      <p className="flex h-9 items-end border-t border-border/60 px-5 pb-2">
        <Skeleton className="h-2.5 w-24" />
      </p>
      <UpdateRowSkeleton />
      <UpdateRowSkeleton />
    </div>
  )
}

function UpdateRowSkeleton({ first = false }: { first?: boolean }) {
  return (
    <div className={`${updateRowClassName} ${first ? "border-t-0" : ""}`}>
      <Skeleton className="size-8" />
      <div className="min-w-0">
        <div className="flex h-5 items-center">
          <Skeleton className="h-3 w-32" />
        </div>
        <div className="mt-[3px] flex h-[1.125rem] items-center gap-2">
          <Skeleton className="h-[1.125rem] w-16" />
          <Skeleton className="h-2.5 w-28" />
        </div>
      </div>
      <Skeleton className="h-7 w-24" />
    </div>
  )
}

const ActiveUpdatesFallback = React.memo(function ActiveUpdatesFallback({
  activityStore,
}: {
  activityStore: SystemUpdateActivityStore
}) {
  const active = React.useSyncExternalStore(
    activityStore.subscribeActivities,
    activityStore.getActivitiesSnapshot,
    activityStore.getActivitiesSnapshot
  )
  if (active.length === 0) return null

  return (
    <div className="pt-2">
      {active.map((update) => (
        <div className={updateRowClassName} key={update.operationId}>
          <span className="grid size-8 shrink-0 place-items-center border bg-background/55">
            <LoaderCircle className="size-4 animate-spin text-primary-ink" />
          </span>
          <div className="min-w-0">
            <div className="flex h-5 min-w-0 items-center">
              <h3 className="type-card-title truncate">{update.name}</h3>
            </div>
            <div className="mt-[3px] flex h-[1.125rem] min-w-0 items-center gap-2">
              <UpdateTargetProgress
                activityStore={activityStore}
                initialPhase={update.phase}
                operationId={update.operationId}
                relayId={update.relayId}
              />
            </div>
          </div>
          <span aria-hidden="true" className="w-24" />
        </div>
      ))}
    </div>
  )
})

function UpdateDialogError({
  message,
  onRetry,
}: {
  message: string
  onRetry: () => void
}) {
  return (
    <div className="grid h-full min-h-80 place-items-center p-6 text-center">
      <div className="max-w-sm">
        <TriangleAlert className="mx-auto size-6 text-amber-300 light:text-amber-700" />
        <p className="mt-3 text-sm font-semibold">
          Update information is unavailable
        </p>
        <p className="mt-1 text-xs leading-5 text-muted-foreground">
          {message}
        </p>
        <Button className="mt-4" size="sm" type="button" onClick={onRetry}>
          Try again
        </Button>
      </div>
    </div>
  )
}

// Each target from the overview, with whether it can update once its Relay
// has said; until then it's `checking`. When Hearth couldn't be asked
// (`failed`), the targets it didn't answer for are unavailable instead.
function updateTargets(
  overview: UpdateOverview,
  eligibility: UpdateEligibility | undefined,
  failed = false
): Array<UpdateTarget> {
  const unanswered = failed
    ? "Couldn't check whether this can update. Try again."
    : null
  const hearthChecking =
    !failed && (eligibility === undefined || eligibility.hearthPending)
  const hearthTarget = eligibility?.hearth ?? null
  const hearth: UpdateTarget = {
    checking: hearthChecking,
    component: "hearth",
    currentVersion: hearthTarget?.currentVersion ?? overview.currentVersion,
    eligible: hearthTarget?.eligible ?? false,
    key: "hearth",
    name: "Panel",
    owner: null,
    ownedByViewer: false,
    reachable: true,
    reason: hearthChecking
      ? null
      : (hearthTarget?.reason ??
        (hearthTarget
          ? null
          : eligibility && !eligibility.hearthPending
            ? "Pair a Relay running on Hearth's Docker host to enable updates."
            : unanswered)),
    relayId: hearthTarget?.relayId ?? null,
    waitsForHearth: false,
  }
  const inspected = new Map(
    eligibility?.relays.flatMap((relay) =>
      relay.pending ? [] : [[relay.relayId, relay] as const]
    )
  )
  return [
    ...(overview.canUpdateHearth ? [hearth] : []),
    ...overview.relays.map((relay): UpdateTarget => {
      const inspection = inspected.get(relay.relayId)
      const reachable = relay.reachable && (inspection?.reachable ?? true)
      const checking = reachable && !inspection && !failed
      return {
        checking,
        component: "relay",
        currentVersion: relay.currentVersion,
        eligible: inspection?.eligible ?? false,
        key: relayTargetKey(relay.relayId),
        name: relay.name,
        owner: relay.workspace,
        ownedByViewer: relay.ownedByViewer,
        reachable,
        reason:
          inspection?.reason ??
          relay.reason ??
          (reachable && !inspection ? unanswered : null),
        relayId: relay.relayId,
        waitsForHearth: overview.relaysWaitForHearth,
      }
    }),
  ]
}

// An update a Relay reports, as the updater follows it.
function reportedActiveUpdate(
  report: SystemUpdateReport,
  update: SystemUpdateReport["updates"][number],
  overview: UpdateOverview | undefined
): ActiveUpdate {
  const targetKey =
    update.component === "hearth" ? "hearth" : relayTargetKey(report.relayId)
  const target = overview
    ? updateTargets(overview, undefined).find(({ key }) => key === targetKey)
    : undefined
  return {
    component: update.component,
    name:
      target?.name ?? (update.component === "hearth" ? "Panel" : report.name),
    operationId: update.id,
    phase: update.phase,
    previousVersion: target?.currentVersion ?? null,
    relayId: report.relayId,
    targetVersion: update.version,
    targetKey,
    versionName:
      overview?.releases.find(({ version }) => version === update.version)
        ?.name ?? friendlyVersionName(update.version),
  }
}

// Relays update to the release Hearth runs, so an update with Hearth starts
// with it and the Relay that updates it, whose updater keeps its version if
// Hearth's fails. The rest wait for the new Hearth.
function updatePhases(targets: ReadonlyArray<UpdateTarget>): {
  afterHearth: Array<UpdateTarget>
  now: Array<UpdateTarget>
} {
  const hearth = targets.find(({ component }) => component === "hearth")
  const now = targets.filter(
    (target) =>
      !hearth ||
      !target.waitsForHearth ||
      target.component === "hearth" ||
      target.relayId === hearth.relayId
  )
  return {
    afterHearth: targets.filter((target) => !now.includes(target)),
    now,
  }
}

function isViewedHearthUpdate(
  update: Pick<ActiveUpdate, "component" | "targetKey">
): boolean {
  return update.component === "hearth" && update.targetKey === "hearth"
}

async function startUpdates(
  targets: ReadonlyArray<UpdateTarget>,
  latestVersion: string,
  latestVersionName: string,
  now: boolean,
  onStarted: (update: ActiveUpdate) => void
): Promise<{
  failures: Array<{ message: string; target: UpdateTarget }>
}> {
  const requestId = crypto.randomUUID()
  const start = (target: UpdateTarget, operationId: string, relayId: string) =>
    onStarted({
      component: target.component,
      name: target.name,
      operationId,
      previousVersion: target.currentVersion,
      relayId,
      targetVersion: latestVersion,
      targetKey: target.key,
      versionName: latestVersionName,
    })
  return Effect.runPromise(
    Effect.gen(function* () {
      const failures: Array<{ message: string; target: UpdateTarget }> = []
      // Targets whose updates may have started without this browser hearing.
      const uncertain: Array<{ message: string; target: UpdateTarget }> = []
      const result = yield* Effect.tryPromise(() =>
        startSystemUpdates({
          data: {
            now,
            requestId,
            targets: targets.map(({ component, relayId }) => ({
              component,
              relayId,
            })),
            version: latestVersion,
          },
        })
      ).pipe(Effect.result)
      if (Result.isFailure(result)) {
        const cause = result.failure.cause
        const message =
          cause instanceof Error ? cause.message : "Update could not start."
        for (const target of targets) uncertain.push({ message, target })
      } else {
        for (const failure of result.success.failures) {
          const target = targets.find(
            (candidate) =>
              candidate.component === failure.component &&
              (candidate.component === "hearth" ||
                candidate.relayId === failure.relayId)
          )
          if (!target) continue
          const entry = { message: failure.message, target }
          if (failure.outcomeUnknown) uncertain.push(entry)
          else failures.push(entry)
        }
        for (const started of result.success.started) {
          const target = targets.find(
            (candidate) =>
              candidate.component === started.operation.component &&
              (candidate.component === "hearth" ||
                candidate.relayId === started.relayId)
          )
          if (target) start(target, started.operation.id, started.relayId)
        }
      }
      if (uncertain.length > 0) {
        const found = yield* findStartedUpdates(
          requestId,
          uncertain.map(({ target }) => target),
          start
        )
        for (const { message, target } of uncertain) {
          if (!found.has(target.key)) failures.push({ message, target })
        }
      }
      return { failures }
    })
  )
}

// How long to look for updates a lost reply started, and how long a Relay
// must report without one before it counts as not started. Hearth may still
// be starting it, or be replaced by an update and come back.
const startRecoveryWindowMs = 5 * 60_000
const notStartedAfterMs = 20_000

/**
 * Finds the updates a request started from what the Relays report, for
 * targets whose reply was lost: each Relay names the request in the updates
 * it accepted. Each is started as soon as it's found; returns the keys of
 * the targets found.
 */
const findStartedUpdates = Effect.fnUntraced(function* (
  requestId: string,
  targets: ReadonlyArray<UpdateTarget>,
  onFound: (target: UpdateTarget, operationId: string, relayId: string) => void
) {
  const found = new Set<string>()
  const unresolved = new Map(targets.map((target) => [target.key, target]))
  const reportingWithout = new Map<string, number>()
  const deadline = Date.now() + startRecoveryWindowMs
  // Hearth's own Relay is unknown when the browser wasn't shown one.
  const relayIds = targets.every(({ relayId }) => relayId)
    ? reportRelayIds(
        Array.from(new Set(targets.flatMap(({ relayId }) => relayId ?? [])))
      )
    : null
  while (unresolved.size > 0 && Date.now() < deadline) {
    const reports = yield* Effect.tryPromise(() =>
      getSystemUpdates({ data: { relayIds } })
    ).pipe(Effect.option)
    if (Option.isSome(reports)) {
      for (const target of unresolved.values()) {
        const report = reports.value.find(
          (candidate) => candidate.relayId === target.relayId
        )
        const update = report?.updates.find(
          (candidate) =>
            candidate.component === target.component &&
            candidate.requestId === requestId
        )
        if (report && update) {
          found.add(target.key)
          onFound(target, update.id, report.relayId)
        }
        if (update || !report || report.state === "unsupported") {
          unresolved.delete(target.key)
        } else if (report.state === "unavailable") {
          reportingWithout.delete(target.key)
        } else {
          const since = reportingWithout.get(target.key) ?? Date.now()
          reportingWithout.set(target.key, since)
          if (Date.now() - since >= notStartedAfterMs) {
            unresolved.delete(target.key)
          }
        }
      }
    }
    if (unresolved.size > 0) yield* Effect.sleep("2 seconds")
  }
  return found
})

function registerUpdatePresence(update: ActiveUpdate): void {
  markSystemUpdateActive(update)
  dismissConnectionToasts(update)
}

// A dismissal lasts for this batch, including reconnects and dialog changes.
function createUpdateProgressToast(versionName: string) {
  dismissToast(systemUpdateToastId)
  // Reusing an ID while the previous toast animates out would close this one too.
  let id: number | string | undefined
  let dismissed = false
  return {
    dismiss() {
      dismissed = true
      if (id !== undefined) dismissToast(id)
    },
    show(reconnecting: boolean, onOpen?: () => void) {
      if (dismissed) return
      id = showToast({
        // Sonner hides the close button on loading toasts.
        icon: <LoaderCircle className="size-4 animate-spin text-primary-ink" />,
        className: "[--kiln-toast-accent:var(--primary-ink)]!",
        message: `Updating Kiln to ${versionName}`,
        id,
        description: reconnecting ? "Reconnecting…" : undefined,
        duration: Infinity,
        onDismiss: () => {
          dismissed = true
        },
        action: onOpen ? { label: "View updates", onClick: onOpen } : undefined,
      })
    },
  }
}

function showSystemUpdateSuccessToast(versionName: string): void {
  showToast({
    type: "success",
    message: `Kiln updated to ${versionName}`,
    id: systemUpdateToastId,
    duration: 5_000,
    closeButton: true,
    dismissible: true,
  })
}

function friendlyVersionName(version: string | null): string {
  return version ? `v${version}` : "the latest version"
}

function showSystemUpdateFailureToast(
  failures: ReadonlyArray<{
    message: string
    target: UpdateTarget | ActiveUpdate
  }>,
  onRetryTarget: (relayId: string | null) => void,
  githubIssuesUrl: string
): void {
  const first = failures[0]
  if (!first) return
  const targetKey =
    "targetKey" in first.target ? first.target.targetKey : first.target.key
  const failureCount = incrementUpdateFailureCount(targetKey)
  showToast({
    type: "error",
    message:
      failures.length === 1 ? "Kiln update failed" : "Some updates failed",
    id: systemUpdateToastId,
    description:
      failures.length === 1
        ? `${first.target.name}: ${first.message}`
        : failures.map(({ target }) => target.name).join(", "),
    duration: Infinity,
    action: {
      label: "Open updater",
      onClick: () =>
        onRetryTarget(
          first.target.component === "hearth" ? null : first.target.relayId
        ),
    },
    cancel:
      failureCount > 1
        ? {
            label: "Report issue",
            onClick: () =>
              window.open(githubIssuesUrl, "_blank", "noopener,noreferrer"),
          }
        : undefined,
  })
}

function showSystemUpdateUnconfirmedToast(
  updates: ReadonlyArray<UpdateFailure>,
  onRetryTarget: (relayId: string | null) => void
): void {
  const first = updates[0]
  if (!first) return
  showToast({
    type: "warning",
    message: "Kiln couldn't confirm the update",
    id: systemUpdateToastId,
    description:
      updates.length === 1
        ? `${first.target.name}: ${first.message} Check its version in the updater.`
        : `${updates.map(({ target }) => target.name).join(", ")}: their Relays have no record of how the updates ended. Check their versions in the updater.`,
    duration: Infinity,
    action: {
      label: "Open updater",
      onClick: () =>
        onRetryTarget(
          first.target.component === "hearth" ? null : first.target.relayId
        ),
    },
  })
}

function dismissConnectionToasts(
  update: Pick<ActiveUpdate, "component" | "relayId">
): void {
  if (update.component === "hearth") {
    dismissToast(applicationConnectionToastId)
    dismissToast(applicationReconnectedToastId)
    return
  }
  dismissToast(relayDisconnectToastId(update.relayId))
  dismissToast(relayReconnectToastId(update.relayId))
}

function createUpdateDialogViewStore() {
  let view: InfraUpdateDialogView = "overview"
  // The component whose version line the changelog opens on, or null for
  // the top.
  let jumpTarget: string | null = null
  const listeners = new Set<() => void>()

  const setView = (next: InfraUpdateDialogView) => {
    if (next === view) return
    view = next
    listeners.forEach((listener) => listener())
  }

  return {
    getJumpTarget: () => jumpTarget,
    getViewSnapshot: () => view,
    openChangelog: (targetKey: string | null) => {
      jumpTarget = targetKey
      setView("changelog")
    },
    showOverview: () => setView("overview"),
    subscribeView: (listener: () => void) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
}

function areUpdateTargetRowPropsEqual(
  previous: UpdateTargetRowProps,
  next: UpdateTargetRowProps
): boolean {
  return (
    previous.first === next.first &&
    previous.focused === next.focused &&
    previous.activityStore === next.activityStore &&
    previous.latestVersion === next.latestVersion &&
    previous.releases === next.releases &&
    previous.onChangelog === next.onChangelog &&
    previous.onUpdate === next.onUpdate &&
    areUpdateTargetsEqual(previous.target, next.target)
  )
}

function areUpdateTargetsEqual(
  previous: UpdateTarget,
  next: UpdateTarget
): boolean {
  return (
    previous.checking === next.checking &&
    previous.component === next.component &&
    previous.currentVersion === next.currentVersion &&
    previous.eligible === next.eligible &&
    previous.key === next.key &&
    previous.name === next.name &&
    previous.owner === next.owner &&
    previous.ownedByViewer === next.ownedByViewer &&
    previous.reachable === next.reachable &&
    previous.reason === next.reason &&
    previous.relayId === next.relayId &&
    previous.waitsForHearth === next.waitsForHearth
  )
}

function isTargetUpdating(
  active: ReadonlyArray<ActiveUpdate>,
  target: UpdateTarget
): boolean {
  return active.some(
    (item) =>
      item.component === target.component &&
      (target.component === "hearth" || item.relayId === target.relayId)
  )
}

function targetHasUpdate(
  target: UpdateTarget,
  releases: ReadonlyArray<PublicKilnRelease>
): boolean {
  if (releases.length === 0) return false
  const comparison = compareLatestReleaseVersion(
    target.currentVersion,
    releases
  )
  return target.eligible && (target.currentVersion === null || comparison === 1)
}

// What the version alone doesn't say. The group says whether it's behind.
function targetNote(
  target: UpdateTarget,
  releases: ReadonlyArray<PublicKilnRelease>
): { text: string; tone: StatusTone } | null {
  if (!target.reachable) {
    return {
      text: target.reason ? `Offline · ${target.reason}` : "Offline",
      tone: "muted",
    }
  }
  const comparison = compareLatestReleaseVersion(
    target.currentVersion,
    releases
  )
  if (comparison === 0) return null
  if (comparison === -1) {
    return { text: "Newer than the latest release", tone: "info" }
  }
  if (target.checking) return { text: "Checking…", tone: "muted" }
  if (target.waitsForHearth && target.eligible) {
    return { text: "Updates after the Panel", tone: "muted" }
  }
  if (!target.eligible) {
    return {
      text: target.reason ?? "This container can’t be updated from Kiln.",
      tone: "muted",
    }
  }
  if (target.currentVersion === null) {
    return { text: "Version unknown", tone: "warning" }
  }
  return comparison === 1 ? null : { text: "Custom build", tone: "info" }
}

// "v0.1.0 Nightly #269", or the raw version for builds GitHub doesn't list.
function fullVersionLabel(
  releases: ReadonlyArray<PublicKilnRelease>,
  version: string | null
): string | null {
  if (!version) return null
  const release = findKilnRelease(releases, version)
  if (release) return release.name
  return isKilnReleaseVersion(version) ? `v${version}` : version
}

// Drops the words a target shares with where it comes from:
// "v0.1.0 Nightly #269" → "v0.1.0 Nightly #274" reads as "→ #274".
function shortenAfter(from: string, to: string | null): string | null {
  if (!to) return null
  const fromWords = from.split(" ")
  const toWords = to.split(" ")
  let shared = 0
  while (
    shared < toWords.length - 1 &&
    fromWords[shared] !== undefined &&
    fromWords[shared] === toWords[shared]
  ) {
    shared += 1
  }
  return toWords.slice(shared).join(" ")
}

function compactReleaseName(name: string): string {
  return name.replace(/^v\d+\.\d+\.\d+\s+(?=Nightly\b)/u, "")
}

function incrementUpdateFailureCount(targetKey: string): number {
  const failures = readStorageRecord<number>(updateFailureStorageKey)
  const previousCount = failures[targetKey]
  const count =
    (typeof previousCount === "number" && Number.isFinite(previousCount)
      ? previousCount
      : 0) + 1
  failures[targetKey] = count
  window.localStorage.setItem(updateFailureStorageKey, JSON.stringify(failures))
  return count
}

function resetUpdateFailureCount(targetKey: string): void {
  const failures = readStorageRecord<number>(updateFailureStorageKey)
  if (!(targetKey in failures)) return
  delete failures[targetKey]
  if (Object.keys(failures).length === 0) {
    window.localStorage.removeItem(updateFailureStorageKey)
    return
  }
  window.localStorage.setItem(updateFailureStorageKey, JSON.stringify(failures))
}

function readStorageRecord<Value>(key: string): Record<string, Value> {
  return Result.getOrElse(
    Result.try(() => {
      const stored = window.localStorage.getItem(key)
      if (!stored) return {}
      const parsed: unknown = JSON.parse(stored)
      return typeof parsed === "object" &&
        parsed !== null &&
        !Array.isArray(parsed)
        ? (parsed as Record<string, Value>)
        : {}
    }),
    () => ({})
  )
}

function relayTargetKey(relayId: string): string {
  return `relay:${relayId}`
}

function formatShortReleaseDate(publishedAt: string | null): string {
  if (!publishedAt) return "Recently"
  const date = new Date(publishedAt)
  return Number.isFinite(date.getTime())
    ? shortReleaseDateFormatter.format(date)
    : "Recently"
}

function linkedMarkdownText(text: string): React.ReactNode {
  const linkPattern =
    /!?\[([^\]]*)\]\((https?:\/\/[^)\s]+)(?:\s+"[^"]*")?\)|(https?:\/\/[^\s<]+)|(?<![\w@])@([A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?)/gu
  const content: Array<React.ReactNode> = []
  let cursor = 0

  for (const match of text.matchAll(linkPattern)) {
    const index = match.index
    const markdownLabel = match[1]
    const markdownUrl = match[2]
    const bareUrl = match[3]
    const githubUsername = match[4]
    if (index > cursor) {
      content.push(stripInlineMarkdown(text.slice(cursor, index)))
    }

    if (githubUsername) {
      content.push(
        <a
          className="text-primary-ink underline decoration-primary-ink/35 underline-offset-2 transition-colors hover:decoration-primary-ink"
          href={`https://github.com/${githubUsername}`}
          key={`${index}:github:${githubUsername}`}
          rel="noreferrer"
          target="_blank"
        >
          @{githubUsername}
        </a>
      )
      cursor = index + match[0].length
      continue
    }

    const rawUrl = markdownUrl ?? bareUrl
    if (!rawUrl) continue
    const url = bareUrl ? trimBareUrl(rawUrl) : rawUrl
    const label =
      githubPullRequestLabel(url) ??
      (markdownLabel ? stripInlineMarkdown(markdownLabel) : url)
    content.push(
      <a
        className="text-primary-ink underline decoration-primary-ink/35 underline-offset-2 transition-colors hover:decoration-primary-ink"
        href={url}
        key={`${index}:${url}`}
        rel="noreferrer"
        target="_blank"
      >
        {label}
      </a>
    )
    cursor =
      index + match[0].length - (bareUrl ? rawUrl.length - url.length : 0)
  }

  if (cursor < text.length) {
    content.push(stripInlineMarkdown(text.slice(cursor)))
  }
  return content.length > 0 ? content : stripInlineMarkdown(text)
}

function githubPullRequestLabel(url: string): string | null {
  const match = url.match(
    /^https:\/\/github\.com\/[^/\s]+\/[^/\s]+\/pull\/(\d+)\/?$/u
  )
  return match?.[1] ? `#${match[1]}` : null
}

function stripInlineMarkdown(text: string): string {
  return text
    .replace(/!\[([^\]]*)\]\([^)]*\)/gu, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/gu, "$1")
    .replace(/<\/?[^>]+>/gu, "")
    .replace(/[*_~`]+/gu, "")
}

function trimBareUrl(url: string): string {
  return url.replace(/[),.;:!?]+$/u, "")
}
