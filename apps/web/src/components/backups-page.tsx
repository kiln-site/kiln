import * as React from "react"
import {
  useInfiniteQuery,
  useMutation,
  useQueries,
  useQuery,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query"
import { Link } from "@tanstack/react-router"
import {
  ArchiveX,
  CircleAlert,
  Copy,
  Download,
  LoaderCircle,
  Link2,
  RotateCcw,
  SlidersHorizontal,
  Trash2,
  X,
} from "lucide-react"
import { backupStorageProviderName } from "@workspace/contracts/backup-failures"
import type { BackupTargetKind } from "@workspace/contracts/backup-targets"
import { backupDownloadFormats } from "@workspace/contracts/backups"
import {
  type InstanceKind,
  scopeType,
} from "@workspace/contracts/instance-kind"
import { appBackupVolumes } from "@workspace/contracts/relay-volumes"
import { Button } from "@workspace/ui/components/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@workspace/ui/components/dialog"
import { Input } from "@workspace/ui/components/input"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@workspace/ui/components/select"
import { showToast } from "@workspace/ui/components/sonner"
import { Switch } from "@workspace/ui/components/switch"
import type { BackupTarget } from "@workspace/contracts"
import { resourceMembers } from "@/lib/tags"
import { emptyLimits } from "@/lib/backup-limits"
import { tagRetentionText } from "@/lib/tag-effects"
import { useTags, tagPickerItem } from "@/components/tags"
import { KilnRestoreDialog } from "@/components/backups/kiln-restore-dialog"
import { ResourceRestoreDialog } from "@/components/backups/resource-backup-dialogs"
import {
  RestoreDestinationSelect,
  useRestoreDestination,
  type RestoreDestination,
} from "@/components/backups/restore-destination"
import { UnfinishedRestores } from "@/components/backups/unfinished-restores"
import { BackupTargetSettings } from "@/components/backups/target-settings"
import {
  useKilnBackupHost,
  type KilnBackupHost,
} from "@/components/kiln/kiln-presentation"
import { ServerScopePicker } from "@/components/server-scope-picker"
import type { ServerPickerOption } from "@/components/server-scope-picker"

// The runs page also scopes to an App: what it owns or uses.
type BackupScopeKind = Exclude<InstanceKind, "tunnel">
type BackupScopeOption = ServerPickerOption<BackupScopeKind>
import { backupHasReportedDeleteArtifactProgress } from "@/lib/backup-progress-presentation"
import {
  readFileDownloadPreferences,
  shouldPreviewBackupDownload,
} from "@/lib/file-download-preferences"
import {
  createBackupDeleteFeedbackStore,
  createBackupDialogStore,
  createBackupNameStore,
  createBackupSelectionStore,
  backupIsInBucket,
  createBackupStatusFilterStore,
  type Backup,
  type BackupAvailabilityDestination,
  type BackupDeleteFeedbackStore,
  type BackupDialogStore,
  type BackupFilters,
  type BackupNameStore,
  type BackupSearchStore,
  type BackupSelectionStore,
  type BackupStatusFilterStore,
  type BackupTargetIdentity,
} from "@/components/backups/state"
import { BackupBulkActions, BackupTable } from "@/components/backups/table"
import { DataTableWorkspace } from "@/components/data-table-workspace"
import {
  backupCanBeRemoved,
  backupTargetName,
  targetKey,
} from "@/components/backups/table-row"
import {
  targetPickerGroups,
  type BackupVolumeListing,
} from "@/lib/target-picker-groups"
import { formatBytes } from "@/lib/format-bytes"
import { BackupToolbar } from "@/components/backups/toolbar"
import { grantHasPermission } from "@/lib/permissions"
import { grantsAllowBackup } from "@/lib/backup-target-permissions"
import {
  accessCapabilitiesQueryOptions,
  appBackupsQueryOptions,
  appDirectoryQueryOptions,
  instanceGroupsQueryOptions,
  backupRunsInfiniteQueryOptions,
  backupStorageQueryOptions,
  selectBackupRelays,
  backupPolicyQueryOptions,
  tagRetentionQueryOptions,
  managedDatabaseDirectoryQueryOptions,
  relaysQueryOptions,
  serverDirectoryQueryOptions,
  relaySnapshotQueryOptions,
  relayVolumesQueryOptions,
} from "@/lib/query-options"
import {
  createBackupRun,
  deleteBackup,
  getBackupDownloadUrl,
  getBackupExportState,
  restoreDatabaseBackup,
  restoreInstanceBackup,
  syncBackupRuns,
} from "@/server/backups"
import type { getAccessCapabilities } from "@/server/access"
import { type getBackupStorage } from "@/server/backup-storage"
import {
  BackupConfigurationDialog,
  type BackupConfiguration,
  type BackupConfigurationTarget,
} from "@/components/backup-configuration-dialog"
import type { PickerGroup } from "@/components/target-picker"
import type { getAppDirectory } from "@/server/apps"
import type { getInstanceGroups } from "@/server/instance-groups"
import type { getManagedDatabaseDirectory } from "@/server/databases"
import type { getRelaySnapshot } from "@/server/relay"
import {
  replaceDataTableRows,
  useCursorDataTableSource,
} from "@/lib/data-table-source"
import {
  backupRunsSelection,
  enabledBackupRelays,
  initialBackupOrder,
} from "@/lib/backup-runs-selection"
import type {
  BackupRunsQuery,
  BackupRunSort,
  BackupRunSortDirection,
} from "@/lib/backup-runs"
import { rereadBackupRuns } from "@/lib/backup-runs-cache"
import { refreshChangedBackupRuns } from "@/lib/hearth-realtime"
import { forkPromise } from "@/effect/promise"
import { reportBrowserError } from "@/lib/browser-telemetry"
type BackupStorage = Awaited<ReturnType<typeof getBackupStorage>>[number]
type CreateTarget = BackupConfigurationTarget

const completedDeleteFeedbackMs = 1_000
const backupDataTableRowKey = (backup: Backup) => backup.id
const emptyCompletedBackupFeedback: ReadonlyMap<string, Backup> = new Map()

function selectBackupScope(
  snapshot: Awaited<ReturnType<typeof getRelaySnapshot>>
) {
  return {
    servers: snapshot.instances.map(({ id, name, relayId, relayName }) => ({
      id,
      name,
      relayId,
      relayName,
    })),
  }
}

function useBackupDirectory() {
  const { data: servers } = useSuspenseQuery(serverDirectoryQueryOptions())
  const { data: relays } = useSuspenseQuery({
    ...relaysQueryOptions(),
    select: enabledBackupRelays,
  })
  const { data: databases } = useSuspenseQuery(
    managedDatabaseDirectoryQueryOptions()
  )
  const { data: apps } = useSuspenseQuery(appDirectoryQueryOptions())
  return React.useMemo(
    () => ({ apps, databases, servers, relays }),
    [apps, databases, servers, relays]
  )
}

function completedDeleteFeedback(backup: Backup): Backup {
  return {
    ...backup,
    artifacts: backup.artifacts.map((artifact) => ({
      ...artifact,
      error: null,
      status: "deleted",
    })),
    taskCurrentArtifactId: null,
    taskError: null,
    taskPhase: null,
    taskStatus: "succeeded",
  }
}

function backupWithDeleteIntent(backup: Backup): Backup {
  const firstArtifact = backup.artifacts.find(
    (artifact) => artifact.status !== "deleted"
  )
  return {
    ...backup,
    artifacts: backup.artifacts.map((artifact) =>
      artifact.id === firstArtifact?.id
        ? { ...artifact, error: null, status: "deleting" }
        : artifact
    ),
    status: "deleting",
    taskCurrentArtifactId: firstArtifact?.id ?? null,
    taskError: null,
    taskKind: "delete",
    taskPhase: null,
    taskStatus: "queued",
  }
}

// A delete that left the backup in place, such as one whose artifact could
// not be removed, has still finished once its own task settles.
function deleteSettledSinceMark(backup: Backup, marked: Backup | undefined) {
  return (
    marked !== undefined &&
    backup.taskKind === "delete" &&
    backup.taskId !== marked.taskId &&
    (backup.taskStatus === "succeeded" ||
      backup.taskStatus === "failed" ||
      backup.taskStatus === "cancelled")
  )
}

function useBackupsWithDeleteFeedback(
  backups: Array<Backup>,
  deleteFeedbackStore: BackupDeleteFeedbackStore
): Array<Backup> {
  const deleting = React.useSyncExternalStore(
    deleteFeedbackStore.subscribe,
    deleteFeedbackStore.getSnapshot,
    deleteFeedbackStore.getServerSnapshot
  )
  const previousBackupsRef = React.useRef(backups)
  const [completedFeedback, setCompletedFeedback] = React.useState<
    ReadonlyMap<string, Backup>
  >(emptyCompletedBackupFeedback)
  const completedFeedbackRef = React.useRef(completedFeedback)
  const removalTimers = React.useRef(new Map<string, number>())

  React.useLayoutEffect(() => {
    const incomingIds = new Set(backups.map((backup) => backup.id))
    let nextFeedback = completedFeedbackRef.current
    const updateFeedback = () => {
      if (nextFeedback === completedFeedbackRef.current) {
        nextFeedback = new Map(nextFeedback)
      }
      return nextFeedback as Map<string, Backup>
    }
    for (const backup of backups) {
      const timer = removalTimers.current.get(backup.id)
      if (timer !== undefined) {
        window.clearTimeout(timer)
        removalTimers.current.delete(backup.id)
      }
      if (nextFeedback.has(backup.id)) updateFeedback().delete(backup.id)
    }
    for (const current of previousBackupsRef.current) {
      if (incomingIds.has(current.id)) continue
      if (current.status !== "deleting" && !deleting.has(current.id)) continue
      if (!nextFeedback.has(current.id)) {
        updateFeedback().set(current.id, completedDeleteFeedback(current))
      }
      if (removalTimers.current.has(current.id)) continue
      const timer = window.setTimeout(() => {
        removalTimers.current.delete(current.id)
        const remaining = new Map(completedFeedbackRef.current)
        remaining.delete(current.id)
        completedFeedbackRef.current = remaining
        setCompletedFeedback(remaining)
        deleteFeedbackStore.remove([current.id])
      }, completedDeleteFeedbackMs)
      removalTimers.current.set(current.id, timer)
    }
    previousBackupsRef.current = backups
    if (nextFeedback !== completedFeedbackRef.current) {
      completedFeedbackRef.current = nextFeedback
      setCompletedFeedback(nextFeedback)
    }
  }, [backups, deleteFeedbackStore, deleting])

  React.useEffect(
    () => () => {
      for (const timer of removalTimers.current.values()) {
        window.clearTimeout(timer)
      }
      removalTimers.current.clear()
    },
    []
  )

  React.useEffect(() => {
    const finished = backups.flatMap((backup) =>
      deleteSettledSinceMark(backup, deleting.get(backup.id)) ? [backup.id] : []
    )
    if (finished.length > 0) deleteFeedbackStore.remove(finished)
  }, [backups, deleteFeedbackStore, deleting])

  return React.useMemo(() => {
    const incomingIds = new Set(backups.map((backup) => backup.id))
    return [
      ...backups.map((backup) => {
        const marked = deleting.get(backup.id)
        return marked && !deleteSettledSinceMark(backup, marked)
          ? backupHasReportedDeleteArtifactProgress(backup)
            ? backup
            : backupWithDeleteIntent(backup)
          : backup
      }),
      ...[...completedFeedback.values()].filter(
        (backup) => !incomingIds.has(backup.id)
      ),
    ]
  }, [backups, completedFeedback, deleting])
}

export const BackupsPage = React.memo(function BackupsPage({
  filters,
  onFiltersChange,
  searchStore,
}: {
  filters: BackupFilters
  onFiltersChange: (change: Partial<BackupFilters>) => void
  searchStore: BackupSearchStore
}) {
  const { data: storage } = useSuspenseQuery(backupStorageQueryOptions())
  const directory = useBackupDirectory()
  const { apps, databases, servers, relays } = directory
  const { data: capabilities } = useSuspenseQuery(
    accessCapabilitiesQueryOptions()
  )
  const [dialogStore] = React.useState(createBackupDialogStore)
  const [deleteFeedbackStore] = React.useState(createBackupDeleteFeedbackStore)
  const [selectionStore] = React.useState(createBackupSelectionStore)
  const [nameStore] = React.useState(createBackupNameStore)
  const [statusFilterStore] = React.useState(() =>
    createBackupStatusFilterStore(filters.status)
  )
  const resources = {
    app: apps,
    database: databases,
    relay: relays,
    server: servers,
  }[filters.kind ?? "server"]
  const selection = React.useMemo(
    () => backupRunsSelection(filters, resources),
    [filters, resources]
  )
  const availableTargetKeys = React.useMemo(() => {
    const keys = new Set<string>()
    for (const server of servers) {
      keys.add(targetKey("instance", server.relayId, server.id))
    }
    for (const database of databases) {
      keys.add(targetKey("database", database.relayId, database.id))
    }
    for (const app of apps) keys.add(targetKey("app", app.relayId, app.id))
    return keys
  }, [apps, databases, servers])
  const targetInstances = React.useMemo(() => {
    const instances = new Map<string, BackupTargetIdentity>()
    for (const server of servers) {
      instances.set(targetKey("instance", server.relayId, server.id), {
        id: server.id,
        name: server.name,
        relayId: server.relayId,
        brickId: server.brickId,
        implementation: server.implementation,
        kind: "server",
      })
    }
    for (const database of databases) {
      instances.set(targetKey("database", database.relayId, database.id), {
        id: database.id,
        kind: "database",
        name: database.name,
        relayId: database.relayId,
      })
    }
    for (const app of apps) {
      instances.set(targetKey("app", app.relayId, app.id), {
        id: app.id,
        kind: "app",
        name: app.name,
        relayId: app.relayId,
      })
    }
    for (const relay of relays) {
      instances.set(targetKey("platform", relay.relayId, "kiln"), {
        id: relay.relayId,
        kind: "relay",
        name: "Kiln",
        platform: true,
        relayId: relay.relayId,
      })
    }
    return instances
  }, [apps, databases, relays, servers])
  const availableRelayIds = React.useMemo(
    () =>
      new Set(
        [...relays, ...servers, ...databases].map((item) => item.relayId)
      ),
    [databases, relays, servers]
  )
  const availabilityDestinations = React.useMemo(
    (): Array<BackupAvailabilityDestination> => [
      {
        enabled: true,
        id: null,
        name: "Local",
        ownerUserId: null,
        provider: null,
      },
      ...storage.map((destination) => ({
        enabled: destination.enabled && !destination.deleting,
        id: destination.id,
        name: destination.name,
        ownerUserId: destination.ownerUserId,
        provider: backupStorageProviderName(destination.endpoint),
      })),
    ],
    [storage]
  )
  React.useLayoutEffect(() => {
    statusFilterStore.set(filters.status)
  }, [filters.status, statusFilterStore])
  const canCreateAny = React.useMemo(
    () =>
      (capabilities.isPlatformAdmin && relays.length > 0) ||
      servers.some((server) =>
        hasBackupResourcePermission(
          capabilities,
          server.relayId,
          "instance",
          server.id
        )
      ) ||
      (filters.kind === "app" &&
        Boolean(
          filters.volume &&
          filters.relay &&
          hasBackupResourcePermission(
            capabilities,
            filters.relay,
            "volume",
            filters.volume
          )
        )) ||
      // An App is backed up as its volumes, which its Relay's grants cover.
      apps.some((app) =>
        hasBackupResourcePermission(capabilities, app.relayId, "volume", app.id)
      ) ||
      databases.some(
        (database) =>
          database.supportsImportExport &&
          hasBackupResourcePermission(
            capabilities,
            database.relayId,
            "database",
            database.id
          )
      ),
    [
      apps,
      capabilities,
      databases,
      filters.kind,
      filters.relay,
      filters.volume,
      relays.length,
      servers,
    ]
  )
  const canCreateBackup = React.useCallback(
    (backup: Backup) =>
      backup.targetKind === "platform"
        ? capabilities.isPlatformAdmin
        : hasBackupResourcePermission(
            capabilities,
            backup.relayId,
            backup.targetKind,
            backup.targetId
          ),
    [capabilities]
  )
  const canDownloadBackup = React.useCallback(
    (backup: Backup) =>
      backup.targetKind === "platform"
        ? capabilities.isPlatformAdmin
        : hasBackupResourcePermission(
            capabilities,
            backup.relayId,
            backup.targetKind,
            backup.targetId,
            "backup.download"
          ),
    [capabilities]
  )

  const toolbar = {
    canCreate: canCreateAny,
    dialogStore,
    searchStore,
    statusFilterStore,
  }
  return (
    <div className="mx-auto flex h-full min-h-[34rem] w-full max-w-[90rem] flex-col px-3 pb-3 sm:px-5 sm:pb-5">
      <BackupScopeControls
        directory={directory}
        capabilities={capabilities}
        deleteFeedbackStore={deleteFeedbackStore}
        dialogStore={dialogStore}
        filters={filters}
        onFiltersChange={onFiltersChange}
        storage={storage}
      />
      <UnfinishedRestores />

      <DataTableWorkspace
        before={<BackupRunsSyncKick />}
        toolbar={
          filters.kind === "app" && filters.server && filters.relay ? (
            <ScopedBackupToolbar
              {...toolbar}
              filters={filters}
              onFiltersChange={onFiltersChange}
            />
          ) : (
            <BackupToolbar {...toolbar} />
          )
        }
      >
        <BackupDataSurface
          availableRelayIds={availableRelayIds}
          availableTargetKeys={availableTargetKeys}
          canCreate={canCreateBackup}
          canDownload={canDownloadBackup}
          currentUserId={capabilities.user.id}
          deleteFeedbackStore={deleteFeedbackStore}
          destinations={availabilityDestinations}
          dialogStore={dialogStore}
          targetInstances={targetInstances}
          nameStore={nameStore}
          searchStore={searchStore}
          relays={relays}
          selection={selection}
          selectionStore={selectionStore}
          statusFilterStore={statusFilterStore}
        />
      </DataTableWorkspace>
    </div>
  )
})

// New Backup waits for a scoped volume. Until it's found, the dialog would
// preselect the App and back up the whole App instead; a volume confirmed
// deleted falls back to the App on purpose. Only this subscribes to the
// volume lookup, so its data doesn't rerender the page.
const ScopedBackupToolbar = React.memo(function ScopedBackupToolbar({
  filters,
  onFiltersChange,
  ...props
}: Omit<
  React.ComponentProps<typeof BackupToolbar>,
  "createDisabledReason" | "volumeControl"
> & {
  filters: BackupFilters
  onFiltersChange: (change: Partial<BackupFilters>) => void
}) {
  const { deleted, loading, volume } = useBackupScopeVolumes(filters)
  const id = filters.volume
  const reason =
    !id || volume || deleted
      ? null
      : loading
        ? "Finding the volume…"
        : "The volume can’t be found right now."
  return (
    <BackupToolbar
      {...props}
      createDisabledReason={reason}
      volumeControl={
        id ? (
          <Button
            variant="secondary"
            type="button"
            aria-label="Clear volume filter"
            onClick={() => onFiltersChange({ volume: undefined })}
          >
            Volume {volume?.name ?? id.slice(0, 8)}
            {deleted
              ? " (deleted)"
              : !volume
                ? loading
                  ? " (loading…)"
                  : " (unavailable)"
                : ""}
            <X />
          </Button>
        ) : null
      }
    />
  )
})

const selectVolumeNames = (data: {
  volumes: ReadonlyArray<{ id: string | null; name: string }>
}) =>
  data.volumes.flatMap((volume) =>
    volume.id === null ? [] : [{ id: volume.id, name: volume.name }]
  )

// Only ask Relays represented by volume backups in the loaded pages.
// Keep these updates inside the table, away from the scope picker and toolbar.
function useVolumeNames(
  rows: ReadonlyArray<Backup>,
  instances: ReadonlyMap<string, BackupTargetIdentity>,
  relays: ReturnType<typeof useBackupDirectory>["relays"]
) {
  const wanted = React.useMemo(() => {
    const ids = new Set(
      rows.flatMap((row) => (row.targetKind === "volume" ? [row.relayId] : []))
    )
    return relays.filter((relay) => ids.has(relay.relayId))
  }, [relays, rows])
  const named = useQueries({
    combine: (results) =>
      Object.fromEntries(
        results.flatMap((result, index) =>
          (result.data ?? []).map(({ id, name }) => [
            targetKey("volume", wanted[index]!.relayId, id),
            { id, name, relayId: wanted[index]!.relayId },
          ])
        )
      ),
    queries: wanted.map(({ relayId }) => ({
      ...relayVolumesQueryOptions(relayId),
      refetchInterval: false as const,
      select: selectVolumeNames,
      staleTime: 5 * 60_000,
    })),
  })
  return React.useMemo(() => {
    if (!wanted.length) return instances
    const targets = new Map(instances)
    for (const [key, volume] of Object.entries(named))
      targets.set(key, { ...volume, kind: "server" })
    return targets
  }, [instances, named, wanted.length])
}

type VolumeListings = Readonly<Record<string, BackupVolumeListing>>

// Each Relay's volumes, for whoever may read them: what a backup can be made
// of. Shares what the page already asked to name its backups' volumes.
function useVolumeListings(
  relays: ReadonlyArray<{ relayId: string }>,
  capabilities: Awaited<ReturnType<typeof getAccessCapabilities>>
) {
  return useQueries({
    combine: (results): { volumes: VolumeListings; loading: boolean } => ({
      loading: results.some((result) => result.isLoading),
      volumes: Object.fromEntries(
        results.flatMap((result, index) =>
          result.data ? [[relays[index]!.relayId, result.data]] : []
        )
      ),
    }),
    queries: relays.map(({ relayId }) => ({
      ...relayVolumesQueryOptions(relayId),
      enabled:
        capabilities.isPlatformAdmin ||
        capabilities.grants.some(
          (grant) =>
            grant.relayId === relayId &&
            grant.resourceType === "relay" &&
            grantHasPermission(grant, "relay.read")
        ),
      // Asked again while the Relay doesn't yet know which volumes every
      // App names, which another Hearth's telling it settles without this
      // one hearing of it; an App's row waits on that.
      refetchInterval: (query: {
        state: { data?: { protection: { ready: boolean } } | undefined }
      }) => (query.state.data?.protection.ready === false ? 10_000 : false),
      staleTime: 5 * 60_000,
    })),
  })
}

type ScopedVolume = { id: string; name: string }
const noScopedVolumes: ReadonlyArray<ScopedVolume> = []

// App-owned volume identities are readable with app.read. Only a successful
// inventory can establish deletion; an offline Relay or denied read cannot.
function useBackupScopeVolumes(filters: BackupFilters) {
  const id = filters.kind === "app" ? filters.volume : undefined
  const { data: capabilities } = useQuery(accessCapabilitiesQueryOptions())
  const canReadRelay =
    capabilities?.isPlatformAdmin ||
    capabilities?.grants.some(
      (grant) =>
        grant.relayId === filters.relay &&
        grant.resourceType === "relay" &&
        grantHasPermission(grant, "relay.read")
    )
  const scopedApp =
    filters.kind === "app" && filters.relay ? filters.server : undefined
  // The App says which volumes it uses to someone who can't list its
  // Relay's; whoever can is told by that list.
  const app = useQuery({
    ...appBackupsQueryOptions(filters.relay ?? "", filters.server ?? ""),
    enabled: Boolean(scopedApp && (id || (capabilities && !canReadRelay))),
    refetchInterval: false,
    staleTime: 5 * 60_000,
  })
  const relay = useQuery({
    ...relayVolumesQueryOptions(filters.relay ?? ""),
    enabled: Boolean(filters.kind === "app" && filters.relay && canReadRelay),
    refetchInterval: false,
    staleTime: 5 * 60_000,
  })
  const volume = React.useMemo(() => {
    const found = relay.data?.volumes.find((volume) => volume.id === id)
    // A volume the App uses is one of its backup's targets, known to
    // someone who can't read its Relay's volumes.
    const used = app.data?.available
      ? app.data.targets.find(
          (target) => target.kind === "volume" && target.id === id
        )
      : undefined
    return (
      found ?? (used ? { id: used.id, name: used.name ?? used.id } : undefined)
    )
  }, [app.data, relay.data, id])
  // The volumes the App the page is scoped to uses.
  const appVolumes = React.useMemo((): ReadonlyArray<ScopedVolume> => {
    if (!scopedApp) return noScopedVolumes
    if (relay.data) {
      return appBackupVolumes(scopedApp, relay.data.volumes).map(
        ({ id, name }) => ({ id, name })
      )
    }
    return app.data?.available
      ? app.data.targets.map((target) => ({
          id: target.id,
          name: target.name ?? target.id,
        }))
      : noScopedVolumes
  }, [app.data, relay.data, scopedApp])
  const known = relay.isSuccess
  return {
    appVolumes,
    volume,
    deleted: Boolean(id && known && !volume),
    loading: Boolean(id && (relay.isLoading || app.isLoading)),
  }
}

const BackupScopeControls = React.memo(function BackupScopeControls({
  directory,
  capabilities,
  deleteFeedbackStore,
  dialogStore,
  filters,
  onFiltersChange,
  storage,
}: {
  directory: ReturnType<typeof useBackupDirectory>
  capabilities: Awaited<ReturnType<typeof getAccessCapabilities>>
  deleteFeedbackStore: BackupDeleteFeedbackStore
  dialogStore: BackupDialogStore
  filters: BackupFilters
  onFiltersChange: (change: Partial<BackupFilters>) => void
  storage: Array<BackupStorage>
}) {
  const { apps, databases, servers } = directory
  const kiln = useKilnBackupHost(capabilities.isPlatformAdmin)
  const scopeOptions = React.useMemo(
    () =>
      backupScopeOptions({
        apps,
        databases,
        kiln: capabilities.isPlatformAdmin ? kiln : null,
        servers,
      }),
    [apps, servers, capabilities.isPlatformAdmin, databases, kiln]
  )
  const selectedServer = React.useMemo(
    () =>
      scopeOptions.find(
        (option) =>
          option.id === filters.server &&
          option.relayId === filters.relay &&
          (option.kind ?? "server") === (filters.kind ?? "server")
      ) ?? null,
    [filters.kind, filters.relay, filters.server, scopeOptions]
  )
  const canManageSelectedTarget =
    selectedServer &&
    (selectedServer.kind === "relay"
      ? capabilities.isPlatformAdmin
      : (selectedServer.kind !== "database" ||
          databases.some(
            (db) =>
              db.id === selectedServer.id &&
              db.relayId === selectedServer.relayId &&
              db.supportsImportExport
          )) &&
        hasBackupResourcePermission(
          capabilities,
          selectedServer.relayId,
          selectedServer.kind === "app"
            ? "volume"
            : scopeType(selectedServer.kind ?? "server"),
          selectedServer.id
        ))
  const selectServer = React.useCallback(
    (server: BackupScopeOption | null) => {
      onFiltersChange({
        volume: undefined,
        kind: server?.kind,
        relay: server?.relayId,
        server: server?.id,
      })
    },
    [onFiltersChange]
  )
  const selectKind = React.useCallback(
    (kind: NonNullable<BackupFilters["kind"]>) => {
      onFiltersChange({
        kind,
        relay: undefined,
        server: undefined,
        volume: undefined,
      })
    },
    [onFiltersChange]
  )

  return (
    <>
      <ServerScopePicker<BackupScopeKind>
        allLabel="All instances"
        ariaLabel="Accessible instances"
        changeLabel="Change instance"
        chooseLabel="Choose instance"
        emptyMessage="No accessible instances found."
        selectedKind={filters.kind && !filters.server ? filters.kind : null}
        selectedServer={selectedServer}
        servers={scopeOptions}
        onSelectKind={selectKind}
        manageSettingsControl={
          canManageSelectedTarget && selectedServer ? (
            <Button asChild size="icon-sm" variant="outline">
              <Link
                aria-label="Manage selected backup settings"
                to="/backups/settings"
                search={{
                  kind: selectedServer.kind,
                  relay: selectedServer.relayId,
                  server: selectedServer.id,
                }}
              >
                <SlidersHorizontal />
              </Link>
            </Button>
          ) : (
            <Button
              aria-label="Manage selected backup settings"
              disabled
              size="icon-sm"
              type="button"
              variant="outline"
            >
              <SlidersHorizontal />
            </Button>
          )
        }
        manageSettingsTooltip={
          canManageSelectedTarget
            ? "Backup settings"
            : "Choose an instance to manage its backup settings"
        }
        onSelect={selectServer}
      />
      <BackupDialogHost
        deleteFeedbackStore={deleteFeedbackStore}
        dialogStore={dialogStore}
        directory={directory}
        capabilities={capabilities}
        filters={filters}
        selectedServer={selectedServer}
        kiln={kiln}
        storage={storage}
      />
    </>
  )
})

// Asks the Relays what changed since their last report. Hearth pushes each
// change it finds to this list, so nothing needs rereading here afterwards.
const BackupRunsSyncKick = React.memo(function BackupRunsSyncKick() {
  React.useEffect(() => {
    const controller = new AbortController()
    // Let Strict Mode tear down its probe effect before dispatching the POST.
    const startTimeout = window.setTimeout(() => {
      forkPromise(
        () => syncBackupRuns({ signal: controller.signal }),
        (cause) =>
          captureBackupRunsBackgroundError(
            "mountSync",
            controller.signal,
            cause
          )
      )
    })
    return () => {
      window.clearTimeout(startTimeout)
      controller.abort()
    }
  }, [])
  return null
})

const BackupDataSurface = React.memo(function BackupDataSurface({
  availableRelayIds,
  availableTargetKeys,
  canCreate,
  canDownload,
  currentUserId,
  deleteFeedbackStore,
  destinations,
  dialogStore,
  targetInstances,
  nameStore,
  searchStore,
  relays,
  selection,
  selectionStore,
  statusFilterStore,
}: {
  availableRelayIds: ReadonlySet<string>
  availableTargetKeys: ReadonlySet<string>
  canCreate: (backup: Backup) => boolean
  canDownload: (backup: Backup) => boolean
  currentUserId: string
  deleteFeedbackStore: BackupDeleteFeedbackStore
  destinations: ReadonlyArray<BackupAvailabilityDestination>
  dialogStore: BackupDialogStore
  targetInstances: ReadonlyMap<string, BackupTargetIdentity>
  nameStore: BackupNameStore
  searchStore: BackupSearchStore
  relays: ReturnType<typeof useBackupDirectory>["relays"]
  selection: Pick<BackupRunsQuery, "app" | "scope">
  selectionStore: BackupSelectionStore
  statusFilterStore: BackupStatusFilterStore
}) {
  const search = React.useSyncExternalStore(
    searchStore.subscribe,
    searchStore.getNormalizedSnapshot,
    searchStore.getNormalizedServerSnapshot
  )
  const status = React.useSyncExternalStore(
    statusFilterStore.subscribe,
    statusFilterStore.getSnapshot,
    statusFilterStore.getServerSnapshot
  )
  const [debouncedSearch, setDebouncedSearch] = React.useState(search)
  const [sorting, setSorting] = React.useState<{
    direction: BackupRunSortDirection
    sort: BackupRunSort
  }>(initialBackupOrder)
  React.useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedSearch(search), 250)
    return () => window.clearTimeout(timer)
  }, [search])
  const queryInput = React.useMemo(
    () => ({
      ...selection,
      ...sorting,
      search: debouncedSearch,
      status: status ?? null,
    }),
    [selection, debouncedSearch, sorting, status]
  )
  const queryClient = useQueryClient()
  const queryOptions = React.useMemo(
    () => backupRunsInfiniteQueryOptions(queryInput),
    [queryInput]
  )
  const query = useInfiniteQuery(queryOptions)
  const resetKey = JSON.stringify(queryInput)
  const source = useCursorDataTableSource({
    getRowKey: backupDataTableRowKey,
    query,
    resetKey,
  })
  React.useEffect(() => {
    // A list that changed while it wasn't shown. Without rows, the query
    // reads it by itself.
    const cached = queryClient.getQueryState(queryOptions.queryKey)
    if (!cached?.isInvalidated || cached.data === undefined) return
    const controller = new AbortController()
    forkPromise(
      () => rereadBackupRuns(queryClient, queryInput, controller.signal),
      (cause) =>
        captureBackupRunsBackgroundError(
          "staleRefresh",
          controller.signal,
          cause
        )
    )
    return () => controller.abort()
  }, [queryClient, queryInput, queryOptions])
  const visibleBackups = useBackupsWithDeleteFeedback(
    source.rows,
    deleteFeedbackStore
  )
  const namedTargets = useVolumeNames(visibleBackups, targetInstances, relays)
  const visibleSource = React.useMemo(
    () => replaceDataTableRows(source, visibleBackups),
    [source, visibleBackups]
  )
  const changeSort = React.useCallback(
    (sort: BackupRunSort, direction: BackupRunSortDirection) => {
      setSorting((current) =>
        current.sort === sort && current.direction === direction
          ? current
          : { direction, sort }
      )
    },
    []
  )
  React.useLayoutEffect(() => {
    nameStore.sync(
      visibleBackups.map((backup) => [backup.id, backup.name] as const)
    )
    selectionStore.retain(
      new Set(
        visibleBackups.flatMap((backup) =>
          backupCanBeRemoved(backup) ? [backup.id] : []
        )
      )
    )
  }, [nameStore, selectionStore, visibleBackups])

  React.useLayoutEffect(() => {
    selectionStore.clear()
  }, [resetKey, selectionStore])

  return (
    <>
      <BackupTable
        availableRelayIds={availableRelayIds}
        availableTargetKeys={availableTargetKeys}
        canCreate={canCreate}
        canDownload={canDownload}
        currentUserId={currentUserId}
        destinations={destinations}
        dialogStore={dialogStore}
        targetInstances={namedTargets}
        nameStore={nameStore}
        onSortChange={changeSort}
        scopeFiltered={Boolean(selection.scope || selection.app)}
        searchStore={searchStore}
        selectionStore={selectionStore}
        sort={sorting.sort}
        sortDirection={sorting.direction}
        source={visibleSource}
        statusFilterStore={statusFilterStore}
      />
      <BackupBulkActions
        backups={visibleBackups}
        deleteFeedbackStore={deleteFeedbackStore}
        nameStore={nameStore}
        selectionStore={selectionStore}
      />
    </>
  )
})

function captureBackupRunsBackgroundError(
  operation: "mountSync" | "staleRefresh",
  signal: AbortSignal,
  cause: unknown
): void {
  if (signal.aborted) return
  reportBrowserError(cause, { operation: `backups.${operation}` })
}

type BackupDialogProps = {
  directory: ReturnType<typeof useBackupDirectory>
  capabilities: Awaited<ReturnType<typeof getAccessCapabilities>>
  filters: BackupFilters
  selectedServer: BackupScopeOption | null
  kiln: KilnBackupHost | null
  storage: Array<BackupStorage>
}

const BackupDialogHost = React.memo(function BackupDialogHost({
  deleteFeedbackStore,
  dialogStore,
  ...props
}: BackupDialogProps & {
  deleteFeedbackStore: BackupDeleteFeedbackStore
  dialogStore: BackupDialogStore
}) {
  const dialog = React.useSyncExternalStore(
    dialogStore.subscribe,
    dialogStore.getSnapshot,
    dialogStore.getServerSnapshot
  )
  const close = React.useCallback(
    (open: boolean) => {
      if (!open) dialogStore.close()
    },
    [dialogStore]
  )

  if (dialog.kind === "closed") return null
  if (dialog.kind === "create") {
    return <BackupCreation {...props} onOpenChange={close} />
  }
  if (dialog.kind === "restore" && dialog.backup.targetKind === "platform") {
    return (
      <KilnRestoreDialog backup={dialog.backup} open onOpenChange={close} />
    )
  }
  if (dialog.kind === "restore") {
    return (
      <BackupRestore
        backup={dialog.backup}
        directory={props.directory}
        capabilities={props.capabilities}
        onOpenChange={close}
      />
    )
  }
  if (dialog.kind === "download") {
    return (
      <DownloadBackupDialog
        backup={dialog.backup}
        open
        storageNames={
          new Map(
            props.storage.map((destination) => [
              destination.id,
              destination.name,
            ])
          )
        }
        onOpenChange={close}
      />
    )
  }
  return (
    <DeleteBackupDialog
      backup={dialog.backup}
      deleteFeedbackStore={deleteFeedbackStore}
      open
      onOpenChange={close}
    />
  )
})

function DownloadBackupDialog({
  backup,
  onOpenChange,
  open,
  storageNames,
}: {
  backup: Backup
  onOpenChange: (open: boolean) => void
  open: boolean
  storageNames: ReadonlyMap<string, string>
}) {
  const availableArtifacts = backup.artifacts.filter(
    (artifact) => artifact.status === "available"
  )
  const [artifactId, setArtifactId] = React.useState(
    () =>
      availableArtifacts.find((artifact) => artifact.storageId === null)?.id ??
      availableArtifacts[0]?.id ??
      ""
  )
  // An incremental backup is put together as the file it's downloaded as.
  const formats =
    backup.artifactKind === "restic_snapshot"
      ? backupDownloadFormats(backup.targetKind)
      : null
  const [format, setFormat] = React.useState(formats?.[0])
  const [expiryValue, setExpiryValue] = React.useState("15")
  const [expiryUnit, setExpiryUnit] = React.useState<"hours" | "minutes">(
    "minutes"
  )
  const [shared, setShared] = React.useState<{
    expiresAt: string
    url: string
  } | null>(null)
  const artifact = availableArtifacts.find(
    (candidate) => candidate.id === artifactId
  )
  const expiresInSeconds = Math.min(
    7 * 24 * 60 * 60,
    Math.max(
      60,
      Math.round(
        Number(expiryValue || 0) * (expiryUnit === "hours" ? 3600 : 60)
      )
    )
  )
  const signDownload = useMutation({
    mutationFn: async (mode: "download" | "link") => {
      let afterExport = false
      for (;;) {
        const result = await getBackupDownloadUrl({
          data: {
            afterExport,
            artifactId,
            backupId: backup.id,
            format,
            expiresInSeconds: mode === "download" ? 300 : expiresInSeconds,
            preview: shouldPreviewBackupDownload(
              mode,
              readFileDownloadPreferences().previewBackupDownloads
            ),
          },
        })
        if ("url" in result) return result
        // A snapshot's export is being prepared: ask for the download again
        // once it's ready, or gone and needs preparing again.
        for (;;) {
          await new Promise((resolve) => setTimeout(resolve, 1_000))
          const { state } = await getBackupExportState({
            data: { backupId: backup.id, format: format ?? "zip" },
          })
          if (state === "failed") throw new Error("The snapshot export failed")
          if (state !== "preparing") {
            afterExport = state === "ready"
            break
          }
        }
      }
    },
    onSuccess: (result, mode) => {
      if (!("url" in result)) return
      if (mode === "link") {
        setShared(result)
        return
      }
      const anchor = document.createElement("a")
      anchor.href = result.url
      anchor.rel = "noopener"
      anchor.click()
    },
    onError: (error) =>
      showToast({
        message: `Download failed: ${error.message}`,
        type: "error",
      }),
  })

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>Download {backup.name}</DialogTitle>
          <DialogDescription>
            Choose an available copy, then download it or create a temporary
            signed URL.
            {backup.artifactKind === "restic_snapshot"
              ? " An incremental backup is put together into one file first."
              : ""}
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-4">
          {signDownload.isPending &&
          backup.artifactKind === "restic_snapshot" ? (
            <p className="text-xs text-muted-foreground">Preparing export…</p>
          ) : null}
          <label className="block">
            <span className="mb-2 block text-xs font-medium">Source</span>
            <Select
              value={artifactId}
              onValueChange={(value) => {
                setArtifactId(value)
                setShared(null)
              }}
            >
              <SelectTrigger
                aria-label="Backup download source"
                className="h-10 w-full px-3 [&_[data-slot=select-value]]:min-w-0 [&_[data-slot=select-value]]:truncate"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent className="w-max min-w-(--radix-select-trigger-width)">
                {availableArtifacts.map((candidate) => (
                  <SelectItem key={candidate.id} value={candidate.id}>
                    {candidate.storageId
                      ? `${storageNames.get(candidate.storageId) ?? "S3"} · S3`
                      : "Local Relay"}
                    {candidate.bytes === null
                      ? ""
                      : ` · ${formatBytes(candidate.bytes)}`}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </label>

          {formats && format ? (
            <label className="block">
              <span className="mb-2 block text-xs font-medium">Format</span>
              <Select
                value={format}
                onValueChange={(value) => {
                  setFormat(formats.find((candidate) => candidate === value))
                  setShared(null)
                }}
              >
                <SelectTrigger
                  aria-label="Backup download format"
                  className="h-10 w-full px-3"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {formats.map((candidate) => (
                    <SelectItem key={candidate} value={candidate}>
                      .{candidate}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </label>
          ) : null}

          <div className="grid grid-cols-2 gap-3 rounded-lg border bg-muted/15 p-3">
            <div>
              <p className="type-technical-label text-muted-foreground">
                Destination
              </p>
              <p className="mt-1 truncate text-sm font-medium">
                {artifact?.storageId
                  ? (storageNames.get(artifact.storageId) ?? "S3")
                  : "Local Relay"}
              </p>
            </div>
            <div>
              <p className="type-technical-label text-muted-foreground">Size</p>
              <p className="mt-1 font-mono text-sm font-medium">
                {artifact?.bytes === null || artifact?.bytes === undefined
                  ? "—"
                  : formatBytes(artifact.bytes)}
              </p>
            </div>
          </div>

          <div className="rounded-lg border p-3">
            <div className="flex items-center gap-2">
              <Link2 className="size-4 text-muted-foreground" />
              <p className="text-xs font-medium">Temporary URL</p>
            </div>
            <div className="mt-3 flex gap-2">
              <Input
                aria-label="Temporary URL duration"
                className="min-w-0 flex-1"
                min={1}
                type="number"
                value={expiryValue}
                onChange={(event) => {
                  setExpiryValue(event.currentTarget.value)
                  setShared(null)
                }}
              />
              <Select
                value={expiryUnit}
                onValueChange={(value) => {
                  setExpiryUnit(value === "hours" ? "hours" : "minutes")
                  setShared(null)
                }}
              >
                <SelectTrigger
                  aria-label="Temporary URL duration unit"
                  className="h-8 shrink-0 px-3 whitespace-nowrap"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="minutes">Minutes</SelectItem>
                  <SelectItem value="hours">Hours</SelectItem>
                </SelectContent>
              </Select>
              <Button
                disabled={!artifact || signDownload.isPending}
                type="button"
                variant="outline"
                onClick={() => signDownload.mutate("link")}
              >
                {signDownload.isPending ? (
                  <LoaderCircle className="animate-spin" />
                ) : (
                  <Link2 />
                )}
                Get URL
              </Button>
            </div>
            <p className="type-meta mt-2 text-muted-foreground">
              Links can remain valid from 1 minute up to 7 days.
            </p>
            {shared ? (
              <div className="mt-3 flex gap-2">
                <Input
                  aria-label="Generated temporary backup URL"
                  className="type-code"
                  readOnly
                  value={shared.url}
                />
                <Button
                  aria-label="Copy temporary URL"
                  size="icon"
                  type="button"
                  variant="outline"
                  onClick={() => {
                    void navigator.clipboard.writeText(shared.url).then(() =>
                      showToast({
                        message: "Temporary URL copied",
                        type: "success",
                      })
                    )
                  }}
                >
                  <Copy />
                </Button>
              </div>
            ) : null}
          </div>
        </div>
        <DialogFooter>
          <Button
            type="button"
            variant="ghost"
            onClick={() => onOpenChange(false)}
          >
            Close
          </Button>
          <Button
            disabled={!artifact || signDownload.isPending}
            type="button"
            onClick={() => signDownload.mutate("download")}
          >
            {signDownload.isPending ? (
              <LoaderCircle className="animate-spin" />
            ) : (
              <Download />
            )}
            Download
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

// Group membership, target permissions and fleet-wide volume inventories
// are only needed while someone is choosing what to back up.
function BackupCreation({
  directory,
  capabilities,
  selectedServer,
  filters,
  kiln,
  storage,
  onOpenChange,
}: BackupDialogProps & {
  onOpenChange: (open: boolean) => void
}) {
  const { apps, databases, servers, relays } = directory
  const { appVolumes, volume: scopedVolume } = useBackupScopeVolumes(filters)
  // What the page is scoped to: the volume it's filtered to, or each volume
  // of its App.
  const scopedVolumes = React.useMemo(
    () =>
      scopedVolume?.id
        ? [{ id: scopedVolume.id, name: scopedVolume.name }]
        : appVolumes,
    [appVolumes, scopedVolume]
  )
  const { volumes, loading } = useVolumeListings(relays, capabilities)
  const createTargets = React.useMemo(
    () =>
      availableCreateTargets({
        apps,
        scopedRelayId: filters.relay,
        scopedVolumes,
        volumes,
        capabilities,
        databases,
        kiln,
        relays,
        servers,
      }),
    [
      apps,
      servers,
      capabilities,
      databases,
      kiln,
      filters.relay,
      relays,
      scopedVolumes,
      volumes,
    ]
  )
  // Apps, and groups of instances, as rows that stand for what they keep.
  const { data: instanceGroups } = useQuery(instanceGroupsQueryOptions())
  const { tags } = useTags()
  const createGroups = React.useMemo(
    () =>
      targetPickerGroups({
        // A backup keeps what an App keeps: each volume it uses.
        app: "volumes",
        apps,
        groups: [
          ...tags.map((t) => ({
            id: t.id,
            hidden: t.hidden,
            members: resourceMembers(t),
            name: t.name,
            kind: "tag" as const,
          })),
          ...(instanceGroups ?? noInstanceGroups),
        ],
        keyOf: targetKey,
        targets: createTargets,
        volumes,
      }),
    [apps, createTargets, instanceGroups, volumes, tags]
  )
  // What a new backup starts on: what the page is looking at. An App isn't
  // backed up, its volumes are: the one the page is filtered to, or each of
  // them.
  const createSelection = React.useMemo(():
    | ReadonlyArray<string>
    | undefined => {
    // The form auto-selects a sole target. Until the inventories arrive,
    // a single choice may just be the first one to load.
    if (!selectedServer) return loading ? [] : undefined
    if (selectedServer.kind !== "app") {
      return [selectedBackupCreateTargetKey(selectedServer)]
    }
    // The one volume the page is filtered to was asked for by name.
    if (scopedVolume?.id) {
      return [targetKey("volume", selectedServer.relayId, scopedVolume.id)]
    }
    // An App starts as its row would tick: all its volumes, or none while
    // its row can't be chosen, as with one missing or its Relay's volumes
    // not listed yet. Some of them, ticked already, would pass for all.
    return createGroups.flatMap((row) =>
      row.kind === "app" &&
      row.id === selectedServer.id &&
      row.relayId === selectedServer.relayId
        ? row.members
        : []
    )
  }, [createGroups, loading, scopedVolume, selectedServer])

  return (
    <CreateBackupDialog
      groups={createGroups}
      initialTargetKeys={createSelection}
      open
      storage={storage}
      targets={createTargets}
      onOpenChange={onOpenChange}
    />
  )
}

function BackupRestore({
  backup,
  directory,
  capabilities,
  onOpenChange,
}: Pick<BackupDialogProps, "directory" | "capabilities"> & {
  backup: Backup
  onOpenChange: (open: boolean) => void
}) {
  const { apps, databases, servers, relays } = directory
  // The game servers and databases a person may restore into, which a
  // backup whose own is gone can go to; creating one there isn't needed
  // unless the restore takes a safety backup, which Hearth checks.
  const restoreTargets = React.useMemo(
    (): Array<RestoreTarget> => [
      ...servers.flatMap((server) =>
        hasBackupResourcePermission(
          capabilities,
          server.relayId,
          "instance",
          server.id,
          "backup.restore"
        )
          ? [{ ...server, kind: "instance" as const }]
          : []
      ),
      ...databases.flatMap((database) =>
        database.supportsImportExport &&
        hasBackupResourcePermission(
          capabilities,
          database.relayId,
          "database",
          database.id,
          "backup.restore"
        )
          ? [
              {
                id: database.id,
                kind: "database" as const,
                name: database.name,
                relayId: database.relayId,
                relayName: database.relayName,
              },
            ]
          : []
      ),
    ],
    [servers, capabilities, databases]
  )
  const targetNames = React.useMemo(() => {
    const names = new Map<string, string>()
    for (const server of servers) {
      names.set(targetKey("instance", server.relayId, server.id), server.name)
    }
    for (const database of databases) {
      names.set(
        targetKey("database", database.relayId, database.id),
        database.name
      )
    }
    for (const app of apps) {
      names.set(targetKey("app", app.relayId, app.id), app.name)
    }
    return names
  }, [apps, servers, databases])

  return backup.targetKind === "volume" ? (
    <ResourceRestoreDialog
      backup={backup}
      open
      relays={relays}
      targetName={backupTargetName(backup, targetNames)}
      onOpenChange={onOpenChange}
    />
  ) : (
    <RestoreBackupDialog
      backup={backup}
      destinations={restoreDestinations(backup, restoreTargets, targetNames)}
      open
      onOpenChange={onOpenChange}
    />
  )
}

function CreateBackupDialog({
  groups,
  initialTargetKeys,
  onOpenChange,
  open,
  storage,
  targets,
}: {
  groups: ReadonlyArray<PickerGroup>
  initialTargetKeys: ReadonlyArray<string> | undefined
  onOpenChange: (open: boolean) => void
  open: boolean
  storage: Array<BackupStorage>
  targets: Array<CreateTarget>
}) {
  const queryClient = useQueryClient()
  const create = useMutation({
    mutationFn: async (configuration: BackupConfiguration) => {
      const keys = new Set(configuration.targetKeys)
      const chosen = targets.filter((target) => keys.has(target.key))
      if (chosen.length === 0) throw new Error("Choose what to back up")
      // Each chosen is a backup of its own; together they are one run.
      return createBackupRun({
        data: {
          consistency: configuration.consistency,
          mode: configuration.mode,
          name: configuration.name,
          storageIds: configuration.destinationKeys.map((destination) =>
            destination === "local" ? null : destination
          ),
          targets: chosen.flatMap((target) =>
            target.kind === "app" ||
            target.kind === "relay" ||
            target.kind === "all"
              ? []
              : [{ id: target.id, kind: target.kind, relayId: target.relayId }]
          ),
        },
      })
    },
    onSuccess: async (result, configuration) => {
      await refreshChangedBackupRuns(queryClient, result.backupIds)
      showToast({
        message: result.relayAccepted
          ? `${configuration.name} queued`
          : `${configuration.name} saved and will resume when Relay reconnects`,
        type: result.relayAccepted ? "success" : "warning",
      })
      onOpenChange(false)
    },
  })

  return (
    <BackupConfigurationDialog
      description="Choose what to back up and where to keep it. The Relay queues the backup durably."
      error={create.error?.message}
      groups={groups}
      initialTargetKeys={initialTargetKeys}
      onOpenChange={onOpenChange}
      onSubmit={(configuration) => create.mutate(configuration)}
      open={open}
      pending={create.isPending}
      storage={storage}
      submitLabel={create.isPending ? "Creating backup…" : "Create backup"}
      targets={targets}
      title="Create backup"
    />
  )
}

export const BackupSettingsPage = React.memo(function BackupSettingsPage({
  filters,
  onFiltersChange,
}: {
  filters: BackupFilters
  onFiltersChange: (change: Partial<BackupFilters>) => void
}) {
  const { data: backupScope } = useSuspenseQuery({
    ...relaySnapshotQueryOptions(),
    notifyOnChangeProps: ["data"],
    select: selectBackupScope,
  })
  const { data: databases } = useSuspenseQuery(
    managedDatabaseDirectoryQueryOptions()
  )
  const { data: capabilities } = useSuspenseQuery(
    accessCapabilitiesQueryOptions()
  )
  const { data: apps } = useSuspenseQuery(appDirectoryQueryOptions())
  const { data: relays } = useSuspenseQuery({
    ...relaySnapshotQueryOptions(),
    notifyOnChangeProps: ["data"],
    select: selectBackupRelays,
  })
  const kiln = useKilnBackupHost(capabilities.isPlatformAdmin)
  const configurableOptions = React.useMemo(() => {
    const targets = availableCreateTargets({
      apps,
      capabilities,
      databases,
      kiln,
      servers: backupScope.servers,
    })
    const targetKeys = new Set(targets.map((target) => target.key))
    // Volumes are the Relay's: its backup grants cover every one of them,
    // and so the volumes of each App on it.
    const allowed = (relayId: string) =>
      capabilities.isPlatformAdmin ||
      grantsAllowBackup(
        capabilities.grants,
        { id: "0".repeat(40), kind: "volume", relayId },
        "backup.create"
      )
    return [
      ...backupScopeOptions({
        apps: apps.filter((app) => allowed(app.relayId)),
        databases,
        kiln: capabilities.isPlatformAdmin ? kiln : null,
        servers: backupScope.servers,
      }).filter(
        (option) =>
          option.kind === "app" ||
          targetKeys.has(selectedBackupCreateTargetKey(option))
      ),
      // A Relay's Kiln volumes, which its backup permissions cover.
      ...relays.flatMap((relay) =>
        allowed(relay.relayId) ? [kilnVolumesScopeOption(relay)] : []
      ),
    ]
  }, [apps, backupScope.servers, capabilities, databases, kiln, relays])
  const { tags } = useTags()
  const admin = capabilities.isPlatformAdmin
  const policies = useQuery({
    ...tagRetentionQueryOptions(),
    enabled: admin,
  })
  const tag = admin ? tags.find((t) => t.id === filters.tag) : undefined
  const tagItems = React.useMemo(
    () =>
      tags.map((t) => {
        const policy = policies.data?.[t.id]
        return tagPickerItem(
          t,
          policy ? tagRetentionText(policy) : "No retention rule"
        )
      }),
    [tags, policies.data]
  )
  const tagScope = React.useMemo(() => {
    if (!admin) return undefined
    return {
      items: tagItems,
      selected: tag,
      onSelect: (id: string) =>
        onFiltersChange({
          tag: id,
          kind: undefined,
          relay: undefined,
          server: undefined,
          volume: undefined,
        }),
    }
  }, [admin, onFiltersChange, tag, tagItems])
  const selectedTarget = React.useMemo(
    () =>
      configurableOptions.find(
        (option) =>
          option.id === filters.server &&
          option.relayId === filters.relay &&
          (option.kind ?? "server") === (filters.kind ?? "server")
      ) ?? null,
    [configurableOptions, filters.kind, filters.relay, filters.server]
  )
  const selectTarget = React.useCallback(
    (target: BackupScopeOption | null) => {
      onFiltersChange({
        volume: undefined,
        tag: undefined,
        kind: target?.kind,
        relay: target?.relayId,
        server: target?.id,
      })
    },
    [onFiltersChange]
  )

  return (
    <div className="mx-auto w-full max-w-[90rem] px-3 pb-10 sm:px-5">
      <ServerScopePicker<BackupScopeKind>
        tags={tagScope}
        allLabel={admin ? "No scope selected" : "No instance selected"}
        allowAll={false}
        ariaLabel="Configurable backup targets"
        changeLabel={admin ? "Change scope" : "Change instance"}
        chooseLabel={admin ? "Choose instance or tag" : "Choose instance"}
        emptyMessage="No configurable backup targets found."
        selectedServer={tag ? null : selectedTarget}
        servers={configurableOptions}
        onSelect={selectTarget}
      />
      {tag ? (
        policies.data ? (
          <BackupTargetSettings
            key={tag.id}
            name={tag.name}
            tagId={tag.id}
            isPlatformAdmin
            policy={
              policies.data[tag.id] ?? { ...emptyLimits, minimumDays: null }
            }
          />
        ) : (
          <p className="p-5 text-sm">
            {policies.error?.message ?? "Loading retention…"}
          </p>
        )
      ) : selectedTarget ? (
        <BackupSettingsSurface
          isPlatformAdmin={capabilities.isPlatformAdmin}
          target={selectedTarget}
        />
      ) : (
        <section className="rounded-xl border border-dashed bg-card/30 px-5 py-12 text-center [contain:paint]">
          <span className="mx-auto grid size-10 place-items-center rounded-lg border bg-background text-muted-foreground">
            <SlidersHorizontal className="size-4" />
          </span>
          <h2 className="mt-4 font-heading text-base font-semibold">
            {admin
              ? "Choose an instance or tag to configure"
              : "Choose an instance to configure"}
          </h2>
        </section>
      )}
    </div>
  )
})

function BackupSettingsSurface({
  isPlatformAdmin,
  target,
}: {
  isPlatformAdmin: boolean
  target: BackupScopeOption
}) {
  if (target.kind === "app") {
    return (
      <AppTargetsSettings
        appId={target.id}
        isPlatformAdmin={isPlatformAdmin}
        relayId={target.relayId}
      />
    )
  }
  if (target.kind === "relay" && target.id === KILN_VOLUMES_OPTION_ID) {
    return (
      <KilnVolumesSettings
        isPlatformAdmin={isPlatformAdmin}
        relayId={target.relayId}
      />
    )
  }
  return (
    <TargetSettings
      isPlatformAdmin={isPlatformAdmin}
      name={target.name}
      relayId={target.relayId}
      target={backupPolicyTarget(target)}
    />
  )
}

// One target's settings, once its policy loads; titled when it's one of
// several, as an App's volumes are.
function TargetSettings({
  isPlatformAdmin,
  name,
  relayId,
  target,
  titled = false,
}: {
  isPlatformAdmin: boolean
  name: string
  relayId: string
  target: BackupTarget
  titled?: boolean
}) {
  const policy = useQuery(backupPolicyQueryOptions(relayId, target))

  return (
    <section className="[contain:paint]">
      {titled ? (
        <h2 className="mb-3 font-heading text-sm font-semibold">{name}</h2>
      ) : null}
      {policy.data ? (
        <BackupTargetSettings
          key={`${relayId}:${target.kind}:${target.id}`}
          isPlatformAdmin={isPlatformAdmin}
          name={name}
          policy={policy.data}
          relayId={relayId}
          target={target}
        />
      ) : policy.error ? (
        <p className="p-5 text-xs text-destructive">{policy.error.message}</p>
      ) : (
        <div className="grid h-40 place-items-center text-muted-foreground">
          <LoaderCircle className="size-5 animate-spin" />
        </div>
      )}
    </section>
  )
}

// Each volume an App uses, with settings of its own.
// A volume's settings are the volume's: someone who may not see its backups
// is told so, in place of them.
function AppTargetsSettings({
  appId,
  isPlatformAdmin,
  relayId,
}: {
  appId: string
  isPlatformAdmin: boolean
  relayId: string
}) {
  const targets = useQuery(appBackupsQueryOptions(relayId, appId))
  if (!targets.data) {
    return targets.error ? (
      <p className="p-5 text-xs text-destructive">{targets.error.message}</p>
    ) : (
      <div className="grid h-40 place-items-center text-muted-foreground">
        <LoaderCircle className="size-5 animate-spin" />
      </div>
    )
  }
  return (
    <div className="grid gap-6">
      {targets.data.targets.map((target) => {
        const name = `Volume ${target.name}`
        return target.readable ? (
          <TargetSettings
            key={`${target.kind}:${target.id}`}
            isPlatformAdmin={isPlatformAdmin}
            name={name}
            relayId={relayId}
            target={{ id: target.id, kind: target.kind }}
            titled
          />
        ) : (
          <section key={`${target.kind}:${target.id}`}>
            <h2 className="mb-3 font-heading text-sm font-semibold">{name}</h2>
            <p className="rounded-xl border border-dashed p-5 text-center text-xs text-muted-foreground">
              Backed up with this App. Its backups and their settings take
              backup permission on its Relay.
            </p>
          </section>
        )
      })}
    </div>
  )
}

// A Relay's Kiln volumes, each with settings of its own.
function KilnVolumesSettings({
  isPlatformAdmin,
  relayId,
}: {
  isPlatformAdmin: boolean
  relayId: string
}) {
  const volumes = useQuery(relayVolumesQueryOptions(relayId))
  const kilnVolumes = React.useMemo(
    () =>
      (volumes.data?.volumes ?? []).flatMap((volume) =>
        volume.kind === "kiln" && volume.id !== null
          ? [{ id: volume.id, name: volume.name }]
          : []
      ),
    [volumes.data]
  )
  if (!volumes.data) {
    return volumes.error ? (
      <p className="p-5 text-xs text-destructive">{volumes.error.message}</p>
    ) : (
      <div className="grid h-40 place-items-center text-muted-foreground">
        <LoaderCircle className="size-5 animate-spin" />
      </div>
    )
  }
  if (kilnVolumes.length === 0) {
    return (
      <p className="rounded-xl border border-dashed p-5 text-center text-xs text-muted-foreground">
        This Relay has no Kiln volumes.
      </p>
    )
  }
  return (
    <div className="grid gap-6">
      {kilnVolumes.map((volume) => (
        <TargetSettings
          key={volume.id}
          isPlatformAdmin={isPlatformAdmin}
          name={`Volume ${volume.name}`}
          relayId={relayId}
          target={{ id: volume.id, kind: "volume" }}
          titled
        />
      ))}
    </div>
  )
}

// The settings page's entry for a Relay's Kiln volumes, beside Kiln's own.
const KILN_VOLUMES_OPTION_ID = "kiln-volumes"

function kilnVolumesScopeOption(relay: {
  relayId: string
  relayName: string
}): BackupScopeOption {
  return {
    description: `Kiln volumes · ${relay.relayName}`,
    id: KILN_VOLUMES_OPTION_ID,
    kind: "relay",
    meta: relay.relayId,
    name: `Kiln volumes on ${relay.relayName}`,
    relayId: relay.relayId,
    relayName: relay.relayName,
  }
}

// The game servers or databases a backup can be restored into.
interface RestoreTarget {
  id: string
  kind: "database" | "instance"
  name: string
  relayId: string
  relayName: string
}

// Its own while it exists, then the others of its kind the person may restore
// into, those on its Relay first; another Relay's only for one kept in a
// bucket, which it reads it from. Hearth checks again.
function restoreDestinations(
  backup: Backup,
  targets: ReadonlyArray<RestoreTarget>,
  targetNames: ReadonlyMap<string, string>
): Array<RestoreDestination> {
  const ownName = targetNames.get(
    targetKey(backup.targetKind, backup.relayId, backup.targetId)
  )
  const inBucket = backupIsInBucket(backup)
  const others = targets
    .filter(
      (target) =>
        target.kind === backup.targetKind &&
        target.id !== backup.targetId &&
        (target.relayId === backup.relayId || inBucket)
    )
    .map(({ id, name, relayId, relayName }): RestoreDestination => ({
      id,
      name,
      relayId,
      ...(relayId === backup.relayId ? {} : { relayName }),
    }))
    .sort(
      (left, right) =>
        Number(left.relayName !== undefined) -
        Number(right.relayName !== undefined)
    )
  return ownName === undefined
    ? others
    : [
        { id: backup.targetId, name: ownName, relayId: backup.relayId },
        ...others,
      ]
}

function RestoreBackupDialog({
  backup,
  destinations,
  onOpenChange,
  open,
}: {
  backup: Backup
  destinations: ReadonlyArray<RestoreDestination>
  onOpenChange: (open: boolean) => void
  open: boolean
}) {
  const queryClient = useQueryClient()
  const [safetyBackup, setSafetyBackup] = React.useState(true)
  const { destination, elsewhere, ownExists, setDestination } =
    useRestoreDestination(backup.targetId, destinations)
  const targetName = destination?.name ?? "backup"
  const kindLabel =
    backup.targetKind === "database" ? "databases" : "game servers"
  const restore = useMutation({
    mutationFn: () => {
      const data = {
        backupId: backup.id,
        safetyBackup,
        ...(elsewhere && destination
          ? { relayId: destination.relayId, targetId: destination.id }
          : {}),
      }
      return backup.targetKind === "database"
        ? restoreDatabaseBackup({ data })
        : restoreInstanceBackup({ data })
    },
    onSuccess: async (result) => {
      await refreshChangedBackupRuns(queryClient, [
        backup.id,
        ...(result.safetyBackupId ? [result.safetyBackupId] : []),
      ])
      showToast({
        message: result.relayAccepted
          ? `Restore of ${targetName} queued`
          : `Restore saved and will resume when Relay reconnects`,
        type: result.relayAccepted ? "success" : "warning",
      })
      onOpenChange(false)
    },
  })

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Restore {targetName}</DialogTitle>
          <DialogDescription>
            This replaces the target with “{backup.name}”. Game servers must be
            stopped; managed databases remain running for logical import.
          </DialogDescription>
        </DialogHeader>
        {!ownExists || destinations.length > 1 ? (
          <RestoreDestinationSelect
            destinations={destinations}
            disabled={restore.isPending}
            kindLabel={kindLabel}
            ownId={backup.targetId}
            value={destination?.id ?? null}
            onChange={setDestination}
          />
        ) : null}
        <label className="flex items-center justify-between gap-4 rounded-lg border border-border/70 bg-background/35 p-3">
          <span>
            <span className="block text-xs font-semibold">Safety backup</span>
            <span className="type-meta mt-1 block text-muted-foreground">
              Take a new full backup on this Relay immediately before restoring.
            </span>
          </span>
          <Switch
            aria-label="Take a safety backup before restore"
            checked={safetyBackup}
            onCheckedChange={setSafetyBackup}
          />
        </label>
        {restore.error ? (
          <p className="text-xs text-destructive">{restore.error.message}</p>
        ) : null}
        <DialogFooter>
          <Button
            variant="ghost"
            type="button"
            onClick={() => onOpenChange(false)}
          >
            Cancel
          </Button>
          <Button
            disabled={restore.isPending || !destination}
            type="button"
            onClick={() => restore.mutate()}
          >
            {restore.isPending ? (
              <LoaderCircle className="animate-spin" />
            ) : (
              <RotateCcw />
            )}
            Restore backup
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function DeleteBackupDialog({
  backup,
  deleteFeedbackStore,
  onOpenChange,
  open,
}: {
  backup: Backup
  deleteFeedbackStore: BackupDeleteFeedbackStore
  onOpenChange: (open: boolean) => void
  open: boolean
}) {
  const queryClient = useQueryClient()
  const remove = useMutation({
    onMutate: () => {
      deleteFeedbackStore.mark([backup])
    },
    mutationFn: () =>
      deleteBackup({
        data: {
          backupId: backup.id,
          mode: backup.relayPresent ? "delete" : "forget",
        },
      }),
    onError: async () => {
      deleteFeedbackStore.remove([backup.id])
      await refreshChangedBackupRuns(queryClient, [backup.id])
    },
    onSuccess: async (result) => {
      await refreshChangedBackupRuns(queryClient, [backup.id])
      showToast({
        message: result.forgotten
          ? `${backup.name} forgotten`
          : result.relayAccepted
            ? `${backup.name} queued for deletion`
            : `Deletion saved and will resume when Relay reconnects`,
        type: result.forgotten || result.relayAccepted ? "success" : "warning",
      })
      onOpenChange(false)
    },
  })

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>
            {backup.relayPresent ? "Delete backup?" : "Forget backup?"}
          </DialogTitle>
          <DialogDescription>
            {!backup.relayPresent
              ? `The Relay for “${backup.name}” no longer belongs to Hearth.`
              : backup.status === "queued" || backup.status === "running"
                ? `“${backup.name}” is still being made. It will be stopped, then removed with anything it stored.`
                : `“${backup.name}” and its stored artifact will be permanently removed.`}
          </DialogDescription>
        </DialogHeader>
        {!backup.relayPresent ? (
          <div className="flex gap-2.5 rounded-lg border border-primary/25 bg-primary/[0.06] px-3 py-2.5 text-xs leading-5">
            <CircleAlert className="mt-0.5 size-4 shrink-0 text-primary-ink" />
            <p>
              Forgetting removes this backup’s history from Hearth. Any stored
              files are left untouched.
            </p>
          </div>
        ) : null}
        {remove.error ? (
          <p className="text-xs text-destructive">{remove.error.message}</p>
        ) : null}
        <DialogFooter>
          <Button
            variant="ghost"
            type="button"
            onClick={() => onOpenChange(false)}
          >
            Cancel
          </Button>
          <Button
            disabled={remove.isPending}
            type="button"
            variant="destructive"
            onClick={() => remove.mutate()}
          >
            {remove.isPending ? (
              <LoaderCircle className="animate-spin" />
            ) : backup.relayPresent ? (
              <Trash2 />
            ) : (
              <ArchiveX />
            )}
            {backup.relayPresent ? "Delete backup" : "Forget backup"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function backupScopeOptions({
  apps,
  databases,
  kiln,
  servers,
}: {
  apps: Awaited<ReturnType<typeof getAppDirectory>>
  databases: Awaited<ReturnType<typeof getManagedDatabaseDirectory>>
  kiln: KilnBackupHost | null
  servers: ReturnType<typeof selectBackupScope>["servers"]
}): Array<BackupScopeOption> {
  const options: Array<BackupScopeOption> = []
  for (const server of servers) {
    options.push({
      description: `Game Server · ${server.relayName} · ${server.id}`,
      id: server.id,
      kind: "server",
      name: server.name,
      relayId: server.relayId,
      relayName: server.relayName,
    })
  }
  for (const database of databases) {
    options.push({
      description: `Database · ${database.relayName} · ${database.id}`,
      id: database.id,
      kind: "database",
      name: database.name,
      relayId: database.relayId,
      relayName: database.relayName,
    })
  }
  for (const app of apps) {
    options.push({
      description: `App · ${app.relayName} · the volumes it uses`,
      id: app.id,
      kind: "app",
      name: app.name,
      relayId: app.relayId,
      relayName: app.relayName,
    })
  }
  if (kiln) options.push(kilnScopeOption(kiln))
  return options
}

// Kiln, backed up on the Relay beside it.
function kilnScopeOption(kiln: KilnBackupHost): ServerPickerOption {
  return {
    description: `Kiln · ${kiln.relayName}`,
    id: kiln.relayId,
    kind: "relay",
    name: "Kiln",
    platform: true,
    relayId: kiln.relayId,
    relayName: kiln.relayName,
  }
}

// A game server, a database or Kiln: an App's settings are its volumes'.
function backupPolicyTarget(target: BackupScopeOption): BackupTarget {
  return {
    id: target.id,
    kind:
      target.kind === "database"
        ? "database"
        : target.kind === "relay"
          ? "platform"
          : "instance",
  }
}

function selectedBackupCreateTargetKey(selected: BackupScopeOption): string {
  const kind = selected.kind ?? "server"
  if (kind === "database") {
    return targetKey("database", selected.relayId, selected.id)
  }
  if (kind === "relay") {
    return targetKey("platform", selected.relayId, "kiln")
  }
  return targetKey(
    kind === "app" ? "app" : "instance",
    selected.relayId,
    selected.id
  )
}

const noVolumeListings: VolumeListings = {}
type InstanceGroups = Awaited<ReturnType<typeof getInstanceGroups>>
const noInstanceGroups: InstanceGroups = []

const noRelays: ReadonlyArray<{ relayId: string; relayName: string }> = []

function availableCreateTargets({
  apps,
  scopedRelayId,
  scopedVolumes = noScopedVolumes,
  volumes = noVolumeListings,
  capabilities,
  databases,
  kiln,
  relays = noRelays,
  servers,
}: {
  apps: Awaited<ReturnType<typeof getAppDirectory>>
  /**
   * The volumes the page is scoped to, on `scopedRelayId`: its App's, or the
   * one it's filtered to. Listed first, and known to someone who may back
   * them up yet can't list their Relay's volumes.
   */
  scopedVolumes?: ReadonlyArray<ScopedVolume>
  scopedRelayId?: string | undefined
  /** Each Relay's volumes, where they could be listed. */
  volumes?: VolumeListings
  relays?: ReadonlyArray<{ relayId: string; relayName: string }>
  capabilities: Awaited<ReturnType<typeof getAccessCapabilities>>
  databases: Awaited<ReturnType<typeof getManagedDatabaseDirectory>>
  kiln: KilnBackupHost | null
  servers: ReturnType<typeof selectBackupScope>["servers"]
}): Array<CreateTarget> {
  const targets: Array<CreateTarget> = []
  // Who uses each volume is settled once every Hearth has told the Relay.
  const settled = (relayId: string) =>
    volumes[relayId]?.protection.ready ? volumes[relayId] : undefined
  const appNames = new Map(
    apps.map((app) => [`${app.relayId}/${app.id}`, app.name])
  )
  // An App is no target: what a backup keeps is each volume, so each is
  // listed, and found by the name or ID of an App that uses it.
  const offered = new Set<string>()
  const offer = (
    relay: { relayId: string; relayName: string },
    one: ScopedVolume,
    listed: import("@workspace/contracts").RelayVolume | undefined
  ) => {
    const key = targetKey("volume", relay.relayId, one.id)
    if (
      offered.has(key) ||
      !hasBackupResourcePermission(
        capabilities,
        relay.relayId,
        "volume",
        one.id
      )
    ) {
      return
    }
    offered.add(key)
    const users = listed?.users.map((user) => ({
      id: user.appId,
      name: appNames.get(`${relay.relayId}/${user.appId}`) ?? user.appId,
    }))
    // Said only once it's settled: "not used" must never be a guess.
    const usedBy = settled(relay.relayId) ? users : undefined
    targets.push({
      ...(usedBy
        ? {
            description:
              usedBy.length > 0
                ? `Used by ${usedBy.map((user) => user.name).join(", ")}`
                : "Not used by an App",
          }
        : {}),
      id: one.id,
      key,
      kind: "volume",
      name: one.name,
      relayId: relay.relayId,
      relayName: relay.relayName,
      searchText: (users ?? [])
        .map((user) => `${user.id} ${user.name}`)
        .join(" "),
      consistencyChoice: {
        // An App-scoped reader may not list Relay consumers. Unknown
        // consumers leave Stopped enabled; the server checks all of them
        // before dispatch.
        stoppedUnavailable:
          capabilities.isPlatformAdmin ||
          !usedBy ||
          usedBy.every((user) =>
            capabilities.grants.some(
              (grant) =>
                grant.relayId === relay.relayId &&
                grantHasPermission(grant, "instance.power.stop") &&
                (grant.resourceType === "relay" ||
                  (grant.resourceType === "app" &&
                    grant.resourceId === user.id))
            )
          )
            ? null
            : "Stopping it takes permission to stop every App that uses it",
      },
    })
  }
  const scopedRelay = scopedRelayId
    ? (relays.find((relay) => relay.relayId === scopedRelayId) ?? {
        relayId: scopedRelayId,
        relayName:
          apps.find((app) => app.relayId === scopedRelayId)?.relayName ??
          scopedRelayId,
      })
    : undefined
  for (const one of scopedRelay ? scopedVolumes : []) {
    offer(
      scopedRelay!,
      one,
      volumes[scopedRelay!.relayId]?.volumes.find(
        (listed) => listed.id === one.id
      )
    )
  }
  for (const relay of relays) {
    for (const listed of volumes[relay.relayId]?.volumes ?? []) {
      if (listed.id !== null && listed.kind === "kiln")
        offer(relay, { id: listed.id, name: listed.name }, listed)
    }
  }
  for (const server of servers) {
    if (
      hasBackupResourcePermission(
        capabilities,
        server.relayId,
        "instance",
        server.id
      )
    ) {
      targets.push({
        id: server.id,
        key: targetKey("instance", server.relayId, server.id),
        kind: "instance",
        name: server.name,
        relayId: server.relayId,
        relayName: server.relayName,
      })
    }
  }
  for (const database of databases) {
    if (!database.supportsImportExport) continue
    if (
      hasBackupResourcePermission(
        capabilities,
        database.relayId,
        "database",
        database.id
      )
    ) {
      targets.push({
        id: database.id,
        key: targetKey("database", database.relayId, database.id),
        kind: "database",
        name: database.name,
        relayId: database.relayId,
        relayName: database.relayName,
      })
    }
  }
  if (capabilities.isPlatformAdmin && kiln) {
    targets.push({
      id: kiln.relayId,
      key: targetKey("platform", kiln.relayId, "kiln"),
      kind: "platform",
      name: "Kiln",
      relayId: kiln.relayId,
      relayName: kiln.relayName,
    })
  }
  return targets
}

function hasBackupResourcePermission(
  capabilities: Awaited<ReturnType<typeof getAccessCapabilities>>,
  relayId: string,
  resourceType: Exclude<BackupTargetKind, "platform">,
  resourceId: string,
  permission:
    | "backup.create"
    | "backup.download"
    | "backup.restore" = "backup.create"
): boolean {
  if (capabilities.isPlatformAdmin) return true
  return grantsAllowBackup(
    capabilities.grants,
    { id: resourceId, kind: resourceType, relayId },
    permission
  )
}
