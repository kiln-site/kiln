import { AppDestinations } from "@/components/app/destinations"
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
  ArrowLeft,
  CircleAlert,
  Cloud,
  Copy,
  Download,
  HardDrive,
  KeyRound,
  LoaderCircle,
  Link2,
  Pencil,
  Plus,
  RotateCcw,
  SlidersHorizontal,
  Trash2,
  X,
} from "lucide-react"
import {
  appBackupVolumes,
  backupDownloadFormats,
  backupStorageProviderName,
  type BackupTargetKind,
  type InstanceKind,
} from "@workspace/contracts"
import { Badge } from "@workspace/ui/components/badge"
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
import { BackupPasswordDialog } from "@/components/backups/backup-password-dialog"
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
  BackupActionButton,
  targetKey,
} from "@/components/backups/table-row"
import {
  targetPickerGroups,
  type BackupVolumeListing,
} from "@/lib/target-picker-groups"
import { formatBytes } from "@/lib/format-bytes"
import { BackupToolbar } from "@/components/backups/toolbar"
import { notALoginField } from "@/lib/not-a-login-field"
import { grantHasPermission } from "@/lib/permissions"
import { grantsAllowBackup } from "@/lib/backup-target-permissions"
import {
  accessCapabilitiesQueryOptions,
  appBackupsQueryOptions,
  appDirectoryQueryOptions,
  instanceGroupsQueryOptions,
  backupRunsInfiniteQueryOptions,
  backupStorageQueryOptions,
  backupPolicyQueryOptions,
  managedDatabaseDirectoryQueryOptions,
  queryKeys,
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
import {
  deleteBackupStorage,
  saveBackupStorage,
  type getBackupStorage,
} from "@/server/backup-storage"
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
import type {
  BackupRunScope,
  BackupRunSort,
  BackupRunSortDirection,
} from "@/lib/backup-runs"
import {
  refreshActiveBackupRunsFirstPages,
  resetActiveBackupRunsToFirstPage,
  resetBackupRunsToFirstPage,
} from "@/lib/backup-runs-cache"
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

function selectBackupTopology(
  snapshot: Awaited<ReturnType<typeof getRelaySnapshot>>
) {
  return {
    nodes: snapshot.nodes.map(({ relayId }) => ({ relayId })),
    servers: snapshot.instances.map(
      ({ brickId, brickSource, id, implementation, name, relayId }) => ({
        brickId,
        brickSource,
        id,
        implementation,
        name,
        relayId,
      })
    ),
  }
}

function selectBackupDatabaseTopology(
  databases: Awaited<ReturnType<typeof getManagedDatabaseDirectory>>
) {
  return databases.map(({ id, name, relayId, supportsImportExport }) => ({
    id,
    name,
    relayId,
    supportsImportExport,
  }))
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
  const { data: topology } = useSuspenseQuery({
    ...relaySnapshotQueryOptions(),
    notifyOnChangeProps: ["data"],
    select: selectBackupTopology,
  })
  const { data: databases } = useSuspenseQuery({
    ...managedDatabaseDirectoryQueryOptions(),
    select: selectBackupDatabaseTopology,
  })
  const { data: capabilities } = useSuspenseQuery(
    accessCapabilitiesQueryOptions()
  )
  const { data: apps } = useSuspenseQuery(appDirectoryQueryOptions())
  const [dialogStore] = React.useState(createBackupDialogStore)
  const [deleteFeedbackStore] = React.useState(createBackupDeleteFeedbackStore)
  const [selectionStore] = React.useState(createBackupSelectionStore)
  const [nameStore] = React.useState(createBackupNameStore)
  const [statusFilterStore] = React.useState(() =>
    createBackupStatusFilterStore(filters.status)
  )
  const selectedServer = React.useMemo((): BackupScopeOption | null => {
    if (!filters.relay || !filters.server) return null
    const kind = filters.kind ?? "server"
    const exists =
      kind === "database"
        ? databases.some(
            (item) =>
              item.id === filters.server && item.relayId === filters.relay
          )
        : kind === "app"
          ? apps.some(
              (item) =>
                item.id === filters.server && item.relayId === filters.relay
            )
          : kind === "relay"
            ? topology.nodes.some((item) => item.relayId === filters.relay)
            : topology.servers.some(
                (item) =>
                  item.id === filters.server && item.relayId === filters.relay
              )
    return exists
      ? {
          id: filters.server,
          kind,
          name: filters.server,
          relayId: filters.relay,
          relayName: filters.relay,
        }
      : null
  }, [apps, databases, filters.kind, filters.relay, filters.server, topology])
  const selectedKind = filters.kind && !filters.server ? filters.kind : null
  const availableTargetKeys = React.useMemo(() => {
    const keys = new Set<string>()
    for (const server of topology.servers) {
      keys.add(targetKey("instance", server.relayId, server.id))
    }
    for (const database of databases) {
      keys.add(targetKey("database", database.relayId, database.id))
    }
    for (const app of apps) keys.add(targetKey("app", app.relayId, app.id))
    return keys
  }, [apps, databases, topology.servers])
  const volumeNames = useVolumeNames(topology.nodes, capabilities)
  const targetInstances = React.useMemo(() => {
    const instances = new Map<string, BackupTargetIdentity>()
    // A volume is shown by its name, as everything else is.
    for (const [key, volume] of volumeNames) {
      instances.set(key, { ...volume, kind: "server" })
    }
    for (const server of topology.servers) {
      instances.set(targetKey("instance", server.relayId, server.id), {
        ...server,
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
    for (const relay of topology.nodes) {
      instances.set(targetKey("platform", relay.relayId, "kiln"), {
        id: relay.relayId,
        kind: "relay",
        name: "Kiln",
        platform: true,
        relayId: relay.relayId,
      })
    }
    return instances
  }, [apps, databases, topology.nodes, topology.servers, volumeNames])
  const availableRelayIds = React.useMemo(
    () =>
      new Set(
        [...topology.nodes, ...topology.servers, ...databases].map(
          (item) => item.relayId
        )
      ),
    [databases, topology.nodes, topology.servers]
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
      (capabilities.isPlatformAdmin && topology.nodes.length > 0) ||
      topology.servers.some((server) =>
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
      topology.nodes.length,
      topology.servers,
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

  return (
    <div className="mx-auto flex h-full min-h-[34rem] w-full max-w-[90rem] flex-col px-3 pb-3 sm:px-5 sm:pb-5">
      <BackupScopeControls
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
          <ScopedBackupToolbar
            filters={filters}
            volumeControl={
              <BackupVolumeFilter
                filters={filters}
                onFiltersChange={onFiltersChange}
              />
            }
            canCreate={canCreateAny}
            dialogStore={dialogStore}
            searchStore={searchStore}
            statusFilterStore={statusFilterStore}
          />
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
          volume={filters.kind === "app" ? filters.volume : undefined}
          selectedKind={selectedKind}
          selectedServer={selectedServer}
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
  ...props
}: Omit<React.ComponentProps<typeof BackupToolbar>, "createDisabledReason"> & {
  filters: BackupFilters
}) {
  const { deleted, loading, volume } = useBackupScopeVolumes(filters)
  const scoped = filters.kind === "app" && Boolean(filters.volume)
  const reason =
    !scoped || volume || deleted
      ? null
      : loading
        ? "Finding the volume…"
        : "The volume can’t be found right now."
  return <BackupToolbar {...props} createDisabledReason={reason} />
})

const selectVolumeNames = (data: {
  volumes: ReadonlyArray<{ id: string | null; name: string }>
}) =>
  data.volumes.flatMap((volume) =>
    volume.id === null ? [] : [{ id: volume.id, name: volume.name }]
  )

// A volume is named on its Relay, so a backup of one shows that name while
// its Relay can be asked, and the volume's ID otherwise. Asked once for each
// Relay a person may read, and kept a while: names seldom change.
function useVolumeNames(
  relays: ReadonlyArray<{ relayId: string }>,
  capabilities: Awaited<ReturnType<typeof getAccessCapabilities>>
) {
  const named = useQueries({
    combine: (results) =>
      Object.fromEntries(
        results.flatMap((result, index) =>
          (result.data ?? []).map(({ id, name }) => [
            targetKey("volume", relays[index]!.relayId, id),
            { id, name, relayId: relays[index]!.relayId },
          ])
        )
      ),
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
      refetchInterval: false as const,
      select: selectVolumeNames,
      staleTime: 5 * 60_000,
    })),
  })
  return React.useMemo(
    () =>
      new Map<string, { id: string; name: string; relayId: string }>(
        Object.entries(named)
      ),
    [named]
  )
}

type VolumeListings = Readonly<Record<string, BackupVolumeListing>>

// Each Relay's volumes, for whoever may read them: what a backup can be made
// of. Shares what the page already asked to name its backups' volumes.
function useVolumeListings(
  relays: ReadonlyArray<{ relayId: string }>,
  capabilities: Awaited<ReturnType<typeof getAccessCapabilities>>
): VolumeListings {
  return useQueries({
    combine: (results) =>
      Object.fromEntries(
        results.flatMap((result, index) =>
          result.data ? [[relays[index]!.relayId, result.data]] : []
        )
      ),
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

const BackupVolumeFilter = React.memo(function BackupVolumeFilter({
  filters,
  onFiltersChange,
}: {
  filters: BackupFilters
  onFiltersChange: (change: Partial<BackupFilters>) => void
}) {
  const volume =
    filters.kind === "app" && filters.server && filters.relay
      ? filters.volume
      : undefined
  const resolved = useBackupScopeVolumes(filters)
  if (!volume) return null
  const found = resolved.volume
  return (
    <Button
      variant="secondary"
      type="button"
      aria-label="Clear volume filter"
      onClick={() => onFiltersChange({ volume: undefined })}
    >
      Volume {found?.name ?? volume.slice(0, 8)}
      {resolved.deleted
        ? " (deleted)"
        : !found
          ? resolved.loading
            ? " (loading…)"
            : " (unavailable)"
          : ""}
      <X />
    </Button>
  )
})

const BackupScopeControls = React.memo(function BackupScopeControls({
  deleteFeedbackStore,
  dialogStore,
  filters,
  onFiltersChange,
  storage,
}: {
  deleteFeedbackStore: BackupDeleteFeedbackStore
  dialogStore: BackupDialogStore
  filters: BackupFilters
  onFiltersChange: (change: Partial<BackupFilters>) => void
  storage: Array<BackupStorage>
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
  const kiln = useKilnBackupHost(capabilities.isPlatformAdmin)
  const scopeOptions = React.useMemo(
    () =>
      backupScopeOptions({
        apps,
        databases,
        kiln: capabilities.isPlatformAdmin ? kiln : null,
        servers: backupScope.servers,
      }),
    [apps, backupScope.servers, capabilities.isPlatformAdmin, databases, kiln]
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
  const { data: relays } = useSuspenseQuery({
    ...relaySnapshotQueryOptions(),
    notifyOnChangeProps: ["data"],
    select: selectBackupRelays,
  })
  const volumes = useVolumeListings(relays, capabilities)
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
        servers: backupScope.servers,
      }),
    [
      apps,
      backupScope.servers,
      capabilities,
      databases,
      kiln,
      filters.relay,
      relays,
      scopedVolumes,
      volumes,
    ]
  )
  // The game servers and databases a person may restore into, which a
  // backup whose own is gone can go to; creating one there isn't needed
  // unless the restore takes a safety backup, which Hearth checks.
  const restoreTargets = React.useMemo(
    (): Array<RestoreTarget> => [
      ...backupScope.servers.flatMap((server) =>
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
    [backupScope.servers, capabilities, databases]
  )
  const targetNames = React.useMemo(() => {
    const names = new Map<string, string>()
    for (const server of backupScope.servers) {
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
  }, [apps, backupScope.servers, databases])
  const storageNames = React.useMemo(
    () =>
      new Map(storage.map((destination) => [destination.id, destination.name])),
    [storage]
  )
  // Apps, and groups of instances, as rows that stand for what they keep.
  const { data: instanceGroups } = useQuery(instanceGroupsQueryOptions())
  const createGroups = React.useMemo(
    () =>
      targetPickerGroups({
        // A backup keeps what an App keeps: each volume it uses.
        app: "volumes",
        apps,
        groups: instanceGroups ?? noInstanceGroups,
        keyOf: targetKey,
        targets: createTargets,
        volumes,
      }),
    [apps, createTargets, instanceGroups, volumes]
  )
  // What a new backup starts on: what the page is looking at. An App isn't
  // backed up, its volumes are: the one the page is filtered to, or each of
  // them.
  const createSelection = React.useMemo(():
    | ReadonlyArray<string>
    | undefined => {
    // Looking at nothing in particular, nothing is asked for.
    if (!selectedServer) return undefined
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
  }, [createGroups, scopedVolume, selectedServer])
  const canManageSelectedTarget = Boolean(
    selectedServer &&
    (selectedServer.kind === "app"
      ? hasBackupResourcePermission(
          capabilities,
          selectedServer.relayId,
          "volume",
          selectedServer.id
        )
      : createTargets.some(
          (target) =>
            target.key === selectedBackupCreateTargetKey(selectedServer)
        ))
  )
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
        groups={createGroups}
        createSelection={createSelection}
        storage={storage}
        storageNames={storageNames}
        relays={relays}
        restoreTargets={restoreTargets}
        targetNames={targetNames}
        targets={createTargets}
      />
    </>
  )
})

const BackupRunsSyncKick = React.memo(function BackupRunsSyncKick() {
  const queryClient = useQueryClient()
  React.useEffect(() => {
    const controller = new AbortController()
    // Let Strict Mode tear down its probe effect before dispatching the POST.
    const startTimeout = window.setTimeout(() => {
      forkPromise(
        async () => {
          await syncBackupRuns({ signal: controller.signal })
          await refreshActiveBackupRunsFirstPages(
            queryClient,
            controller.signal
          )
        },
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
  }, [queryClient])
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
  selectedKind,
  volume,
  selectedServer,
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
  volume?: string
  selectedKind: BackupFilters["kind"] | null
  selectedServer: BackupScopeOption | null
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
  }>({ direction: "desc", sort: "createdAt" })
  React.useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedSearch(search), 250)
    return () => window.clearTimeout(timer)
  }, [search])
  const app = React.useMemo(
    () =>
      selectedServer?.kind === "app" && !volume
        ? { appId: selectedServer.id, relayId: selectedServer.relayId }
        : null,
    [selectedServer, volume]
  )
  const scope = React.useMemo((): BackupRunScope | null => {
    // An App's backups are those of what it owns or uses (`app`).
    if (selectedServer?.kind === "app")
      return volume
        ? { kind: "volume", relayId: selectedServer.relayId, targetId: volume }
        : null
    if (selectedServer) {
      return {
        kind: backupRunTargetKind(selectedServer.kind),
        relayId: selectedServer.relayId,
        targetId: selectedServer.id,
      }
    }
    return selectedKind ? { kind: backupRunTargetKind(selectedKind) } : null
  }, [selectedKind, selectedServer, volume])
  const queryInput = React.useMemo(
    () => ({
      app,
      cursor: null,
      direction: sorting.direction,
      scope,
      search: debouncedSearch,
      sort: sorting.sort,
      status: status ?? null,
    }),
    [app, debouncedSearch, scope, sorting.direction, sorting.sort, status]
  )
  const queryClient = useQueryClient()
  const queryOptions = React.useMemo(
    () => backupRunsInfiniteQueryOptions(queryInput),
    [queryInput]
  )
  const refreshStaleCacheOnMount =
    queryClient.getQueryState(queryOptions.queryKey)?.isInvalidated ?? false
  const query = useInfiniteQuery(queryOptions)
  const source = useCursorDataTableSource({
    getRowKey: backupDataTableRowKey,
    query,
    resetKey: JSON.stringify(queryInput),
  })
  React.useEffect(() => {
    if (!refreshStaleCacheOnMount) return
    const controller = new AbortController()
    forkPromise(
      () =>
        resetBackupRunsToFirstPage(queryClient, queryInput, controller.signal),
      (cause) =>
        captureBackupRunsBackgroundError(
          "staleRefresh",
          controller.signal,
          cause
        )
    )
    return () => controller.abort()
  }, [queryClient, queryInput, refreshStaleCacheOnMount])
  const visibleBackups = useBackupsWithDeleteFeedback(
    source.rows,
    deleteFeedbackStore
  )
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
  }, [queryInput, selectionStore])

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
        targetInstances={targetInstances}
        nameStore={nameStore}
        onSortChange={changeSort}
        scopeFiltered={scope !== null}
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

const BackupDialogHost = React.memo(function BackupDialogHost({
  createSelection,
  deleteFeedbackStore,
  dialogStore,
  groups,
  relays,
  restoreTargets,
  storage,
  storageNames,
  targetNames,
  targets,
}: {
  deleteFeedbackStore: BackupDeleteFeedbackStore
  dialogStore: BackupDialogStore
  /** What a new backup starts on; nothing in particular when undefined. */
  createSelection: ReadonlyArray<string> | undefined
  groups: ReadonlyArray<PickerGroup>
  relays: ReadonlyArray<{ relayId: string; relayName: string }>
  restoreTargets: ReadonlyArray<RestoreTarget>
  storage: Array<BackupStorage>
  storageNames: ReadonlyMap<string, string>
  targetNames: ReadonlyMap<string, string>
  targets: Array<CreateTarget>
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
    return (
      <CreateBackupDialog
        groups={groups}
        initialTargetKeys={createSelection}
        open
        storage={storage}
        targets={targets}
        onOpenChange={close}
      />
    )
  }
  if (dialog.kind === "restore" && dialog.backup.targetKind === "platform") {
    return (
      <KilnRestoreDialog backup={dialog.backup} open onOpenChange={close} />
    )
  }
  if (dialog.kind === "restore" && dialog.backup.targetKind === "volume") {
    return (
      <ResourceRestoreDialog
        backup={dialog.backup}
        open
        relays={relays}
        targetName={backupTargetName(dialog.backup, targetNames)}
        onOpenChange={close}
      />
    )
  }
  if (dialog.kind === "restore") {
    return (
      <RestoreBackupDialog
        backup={dialog.backup}
        destinations={restoreDestinations(
          dialog.backup,
          restoreTargets,
          targetNames
        )}
        open
        onOpenChange={close}
      />
    )
  }
  if (dialog.kind === "download") {
    return (
      <DownloadBackupDialog
        backup={dialog.backup}
        open
        storageNames={storageNames}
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
            target.kind === "app"
              ? []
              : [{ id: target.id, kind: target.kind, relayId: target.relayId }]
          ),
        },
      })
    },
    onSuccess: async (result, configuration) => {
      await resetActiveBackupRunsToFirstPage(queryClient)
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
        allLabel="No instance selected"
        allowAll={false}
        ariaLabel="Configurable backup targets"
        changeLabel="Change instance"
        chooseLabel="Choose instance"
        emptyMessage="No configurable backup targets found."
        selectedServer={selectedTarget}
        servers={configurableOptions}
        onSelect={selectTarget}
      />
      {selectedTarget ? (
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
            Choose an instance to configure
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

function selectBackupRelays(
  snapshot: Awaited<ReturnType<typeof getRelaySnapshot>>
) {
  return snapshot.nodes.map(({ relayId, relayName }) => ({
    relayId,
    relayName,
  }))
}

export const BackupDestinationsPage = React.memo(
  function BackupDestinationsPage() {
    const { data: relays } = useSuspenseQuery({
      ...relaySnapshotQueryOptions(),
      select: selectBackupRelays,
    })
    const { data: storage } = useSuspenseQuery(backupStorageQueryOptions())
    const { data: capabilities } = useSuspenseQuery(
      accessCapabilitiesQueryOptions()
    )
    const currentUserId = capabilities.user.id
    const isPlatformAdmin = capabilities.isPlatformAdmin
    const [editor, setEditor] = React.useState<BackupStorage | "new" | null>(
      null
    )
    const [deleteCandidate, setDeleteCandidate] =
      React.useState<BackupStorage | null>(null)
    const [passwordFor, setPasswordFor] = React.useState<string | null>(null)
    const passwordDestination = storage.find(({ id }) => id === passwordFor)

    return (
      <div className="mx-auto w-full max-w-[90rem] px-3 pb-10 sm:px-5">
        <section className="min-w-0 overflow-hidden rounded-xl border bg-card/45 [contain:paint]">
          {editor ? (
            <BackupStorageEditor
              existing={editor === "new" ? null : editor}
              isPlatformAdmin={isPlatformAdmin}
              onAdded={setPasswordFor}
              onBack={() => setEditor(null)}
            />
          ) : (
            <>
              <div className="flex min-w-0 items-start justify-between gap-4 border-b px-5 py-4">
                <div className="min-w-0">
                  <h2 className="font-heading text-base font-semibold tracking-tight">
                    Backup destinations
                  </h2>
                  <p className="type-support mt-1 text-muted-foreground">
                    Relay-local storage is always available. Add S3-compatible
                    destinations for off-node copies and signed downloads.
                  </p>
                </div>
                <Button
                  className="shrink-0"
                  type="button"
                  onClick={() => setEditor("new")}
                >
                  <Plus />
                  <span className="hidden sm:inline">Add S3 destination</span>
                  <span className="sm:hidden">Add</span>
                </Button>
              </div>
              <div className="min-w-0 space-y-2 p-5">
                <div className="flex items-center gap-3 rounded-lg border border-border/70 bg-background/35 p-3">
                  <span className="grid size-9 shrink-0 place-items-center rounded-md border border-border/70 bg-background text-muted-foreground">
                    <HardDrive className="size-4" />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block text-xs font-semibold">
                      Local Relay storage
                    </span>
                    <span className="type-meta mt-0.5 block text-muted-foreground">
                      Stored on the Relay that owns the resource
                    </span>
                  </span>
                  <Badge variant="outline">Built in</Badge>
                </div>
                {storage.map((destination) => {
                  const canManage =
                    isPlatformAdmin || destination.ownerUserId === currentUserId
                  // Its bucket's owner's, or Kiln's administrators'.
                  const ownsPassword =
                    destination.ownerUserId === null
                      ? isPlatformAdmin
                      : destination.ownerUserId === currentUserId
                  const retryDelete = destination.deleting
                  return (
                    <div
                      key={destination.id}
                      className="flex items-center gap-3 rounded-lg border border-border/70 bg-background/35 p-3"
                    >
                      <span className="grid size-9 shrink-0 place-items-center rounded-md border border-border/70 bg-background text-muted-foreground">
                        <Cloud className="size-4" />
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="flex flex-wrap items-center gap-2">
                          <span className="truncate text-xs font-semibold">
                            {destination.name}
                          </span>
                          <Badge variant="outline">
                            {destination.ownerUserId === null
                              ? "Platform"
                              : "Personal"}
                          </Badge>
                          {destination.deleting ? (
                            <Badge variant="outline">Deleting</Badge>
                          ) : !destination.enabled ? (
                            <Badge variant="outline">Disabled</Badge>
                          ) : null}
                        </span>
                        <span className="type-meta mt-1 block truncate font-mono text-muted-foreground">
                          {destination.endpoint} / {destination.bucket}
                          {destination.objectPrefix
                            ? ` / ${destination.objectPrefix}`
                            : ""}
                        </span>
                        {destination.lastError ? (
                          <span className="type-meta mt-1 block text-destructive">
                            {destination.lastError}
                          </span>
                        ) : null}
                      </span>
                      {canManage ? (
                        <div className="flex shrink-0 items-center gap-1">
                          {ownsPassword ? (
                            <BackupActionButton
                              disabled={false}
                              icon={KeyRound}
                              label={`Backup password for ${destination.name}`}
                              tooltip="Backup password"
                              onClick={() => setPasswordFor(destination.id)}
                            />
                          ) : null}
                          <BackupActionButton
                            disabled={false}
                            icon={Pencil}
                            label={`Edit ${destination.name}`}
                            tooltip={
                              destination.deleting
                                ? "Update credentials to retry delete"
                                : "Edit destination"
                            }
                            onClick={() => setEditor(destination)}
                          />
                          <BackupActionButton
                            disabled={false}
                            icon={Trash2}
                            label={
                              retryDelete
                                ? `Retry deleting ${destination.name}`
                                : `Delete ${destination.name}`
                            }
                            tooltip={
                              retryDelete
                                ? "Retry destination delete"
                                : "Delete destination"
                            }
                            onClick={() => setDeleteCandidate(destination)}
                          />
                        </div>
                      ) : null}
                    </div>
                  )
                })}
              </div>
            </>
          )}
        </section>
        {!editor && (
          <AppDestinations
            relays={relays}
            sources={storage}
            privateNetwork={capabilities.canManageBackupStorage}
          />
        )}
        {deleteCandidate ? (
          <DeleteBackupStorageDialog
            destination={deleteCandidate}
            open
            onOpenChange={(nextOpen) => {
              if (!nextOpen) setDeleteCandidate(null)
            }}
          />
        ) : null}
        {passwordDestination ? (
          <BackupPasswordDialog
            destination={passwordDestination}
            onClose={() => setPasswordFor(null)}
          />
        ) : null}
      </div>
    )
  }
)

function BackupStorageEditor({
  existing,
  isPlatformAdmin,
  onAdded,
  onBack,
}: {
  existing: BackupStorage | null
  isPlatformAdmin: boolean
  onAdded: (id: string) => void
  onBack: () => void
}) {
  const queryClient = useQueryClient()
  const [name, setName] = React.useState(existing?.name ?? "")
  const [endpoint, setEndpoint] = React.useState(existing?.endpoint ?? "")
  const [region, setRegion] = React.useState(existing?.region ?? "")
  const [bucket, setBucket] = React.useState(existing?.bucket ?? "")
  const [objectPrefix, setObjectPrefix] = React.useState(
    existing?.objectPrefix ?? ""
  )
  const [accessKeyId, setAccessKeyId] = React.useState("")
  const [secretAccessKey, setSecretAccessKey] = React.useState("")
  const [forcePathStyle, setForcePathStyle] = React.useState(
    existing?.forcePathStyle ?? false
  )
  const [allowPrivateNetwork, setAllowPrivateNetwork] = React.useState(
    existing?.allowPrivateNetwork ?? false
  )
  const [enabled, setEnabled] = React.useState(existing?.enabled ?? true)
  const [platform, setPlatform] = React.useState(existing?.ownerUserId === null)
  const locationLocked = Boolean(existing?.deleting)
  const save = useMutation({
    mutationFn: () =>
      saveBackupStorage({
        data: {
          ...(accessKeyId.trim() ? { accessKeyId: accessKeyId.trim() } : {}),
          allowPrivateNetwork,
          bucket: bucket.trim(),
          enabled,
          endpoint: endpoint.trim(),
          forcePathStyle,
          ...(existing ? { id: existing.id } : {}),
          name: name.trim(),
          objectPrefix: objectPrefix.trim(),
          platform,
          region: region.trim(),
          ...(secretAccessKey ? { secretAccessKey } : {}),
        },
      }),
    onSuccess: async ({ id }) => {
      await queryClient.invalidateQueries({
        queryKey: queryKeys.backups.storage,
      })
      showToast({
        message: `${name.trim()} verified and saved`,
        type: "success",
      })
      onBack()
      if (!existing) onAdded(id)
    },
  })
  const accessKeyProvided = Boolean(accessKeyId.trim())
  const secretKeyProvided = Boolean(secretAccessKey)
  const credentialsReady =
    accessKeyProvided === secretKeyProvided &&
    (existing !== null || (accessKeyProvided && secretKeyProvided))
  const canSave =
    Boolean(name.trim()) &&
    Boolean(endpoint.trim()) &&
    Boolean(region.trim()) &&
    Boolean(bucket.trim()) &&
    credentialsReady

  return (
    <>
      <div className="border-b px-5 py-4">
        <div className="mb-1 flex items-center gap-2">
          <Button
            aria-label="Back to backup destinations"
            size="icon-sm"
            type="button"
            variant="ghost"
            onClick={onBack}
          >
            <ArrowLeft />
          </Button>
          <h2 className="font-heading text-base font-semibold tracking-tight">
            {existing ? `Edit ${existing.name}` : "Add S3 destination"}
          </h2>
        </div>
        <p className="type-support text-muted-foreground">
          {locationLocked
            ? "This destination is still deleting. Update credentials, save, then retry the prefix purge. Location fields stay locked."
            : "Credentials are encrypted by Hearth and verified before they are saved. Existing secrets are never sent back to the browser."}
        </p>
      </div>
      <div className="grid gap-4 p-5 sm:grid-cols-2">
        <StorageTextField
          label="Name"
          notALogin
          value={name}
          onChange={setName}
        />
        <StorageTextField
          disabled={locationLocked}
          label="Region"
          placeholder="us-east-1"
          value={region}
          onChange={setRegion}
        />
        <div className="sm:col-span-2">
          <StorageTextField
            disabled={locationLocked}
            label="Endpoint"
            placeholder="https://s3.example.com"
            value={endpoint}
            onChange={setEndpoint}
          />
        </div>
        <StorageTextField
          disabled={locationLocked}
          label="Bucket"
          value={bucket}
          onChange={setBucket}
        />
        <StorageTextField
          disabled={locationLocked}
          label="Object prefix"
          placeholder="kiln/backups"
          value={objectPrefix}
          onChange={setObjectPrefix}
        />
        <StorageTextField
          label="Access key ID"
          notALogin
          placeholder={existing ? "Leave blank to keep current key" : ""}
          value={accessKeyId}
          onChange={setAccessKeyId}
        />
        <StorageTextField
          label="Secret access key"
          notALogin
          placeholder={existing ? "Leave blank to keep current key" : ""}
          type="password"
          value={secretAccessKey}
          onChange={setSecretAccessKey}
        />
      </div>
      <div className="grid gap-2 px-5 pb-5 sm:grid-cols-2">
        <StorageSwitch
          checked={enabled}
          description="Allow new backups to select this destination."
          label="Enabled"
          onCheckedChange={setEnabled}
        />
        <StorageSwitch
          checked={forcePathStyle}
          description="Use endpoint/bucket/object addressing."
          disabled={locationLocked}
          label="Path-style URLs"
          onCheckedChange={setForcePathStyle}
        />
        {isPlatformAdmin ? (
          <StorageSwitch
            checked={allowPrivateNetwork}
            description="Permit private or loopback S3 endpoints."
            label="Private network"
            onCheckedChange={setAllowPrivateNetwork}
          />
        ) : null}
        {isPlatformAdmin ? (
          <StorageSwitch
            checked={platform}
            description="Available to every user and platform backup."
            disabled={existing !== null}
            label="Platform destination"
            onCheckedChange={setPlatform}
          />
        ) : null}
      </div>
      {save.error ? (
        <p className="px-5 pb-5 text-xs text-destructive">
          {save.error.message}
        </p>
      ) : null}
      <div className="flex flex-col-reverse gap-2 border-t bg-background/35 px-5 py-4 sm:flex-row sm:justify-end">
        <Button variant="ghost" type="button" onClick={onBack}>
          Cancel
        </Button>
        <Button
          disabled={!canSave || save.isPending}
          type="button"
          onClick={() => save.mutate()}
        >
          {save.isPending ? (
            <LoaderCircle className="animate-spin" />
          ) : (
            <Cloud />
          )}
          Verify and save
        </Button>
      </div>
    </>
  )
}

function StorageTextField({
  disabled = false,
  label,
  notALogin = false,
  onChange,
  placeholder,
  type = "text",
  value,
}: {
  disabled?: boolean
  label: string
  /** Keep password managers out of a name or credential that isn't a login. */
  notALogin?: boolean
  onChange: (value: string) => void
  placeholder?: string
  type?: React.HTMLInputTypeAttribute
  value: string
}) {
  return (
    <label className="block">
      <span className="mb-2 block text-xs font-medium">{label}</span>
      <Input
        aria-label={label}
        {...(notALogin ? notALoginField : null)}
        disabled={disabled}
        placeholder={placeholder}
        type={type}
        value={value}
        onChange={(event) => onChange(event.currentTarget.value)}
      />
    </label>
  )
}

function StorageSwitch({
  checked,
  description,
  disabled = false,
  label,
  onCheckedChange,
}: {
  checked: boolean
  description: string
  disabled?: boolean
  label: string
  onCheckedChange: (checked: boolean) => void
}) {
  return (
    <label className="flex items-center justify-between gap-3 rounded-lg border border-border/70 bg-background/35 p-3">
      <span>
        <span className="block text-xs font-semibold">{label}</span>
        <span className="type-meta mt-0.5 block text-muted-foreground">
          {description}
        </span>
      </span>
      <Switch
        aria-label={label}
        checked={checked}
        disabled={disabled}
        onCheckedChange={onCheckedChange}
      />
    </label>
  )
}

function DeleteBackupStorageDialog({
  destination,
  onOpenChange,
  open,
}: {
  destination: BackupStorage
  onOpenChange: (open: boolean) => void
  open: boolean
}) {
  const queryClient = useQueryClient()
  const retry = destination.deleting
  const remove = useMutation({
    mutationFn: () => deleteBackupStorage({ data: { id: destination.id } }),
    onSettled: async () => {
      await queryClient.invalidateQueries({
        queryKey: queryKeys.backups.storage,
      })
    },
    onSuccess: () => {
      showToast({
        message: `${destination.name} deleted`,
        type: "success",
      })
      onOpenChange(false)
    },
  })

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>
            {retry ? "Retry destination delete?" : "Delete destination?"}
          </DialogTitle>
          <DialogDescription>
            {retry
              ? `“${destination.name}” is still marked deleting. Retry purges remaining S3 prefixes, then removes the destination.`
              : `“${destination.name}” can only be deleted when no retained backups reference it. Incremental restic prefixes in this destination are purged; full archives and the backups of removed Relays stay in the bucket. Its backup password is deleted too: save it, and check it opens any you need.`}
          </DialogDescription>
        </DialogHeader>
        {destination.lastError ? (
          <p className="text-xs text-destructive">{destination.lastError}</p>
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
            ) : (
              <Trash2 />
            )}
            {retry ? "Retry delete" : "Delete destination"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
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
      await resetActiveBackupRunsToFirstPage(queryClient)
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
      await resetActiveBackupRunsToFirstPage(queryClient)
    },
    onSuccess: async (result) => {
      await resetActiveBackupRunsToFirstPage(queryClient)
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

function backupRunTargetKind(
  kind: BackupScopeOption["kind"]
): BackupRunScope["kind"] {
  if (kind === "database") return "database"
  // Apps are backed up as their volumes.
  if (kind === "app") return "volume"
  if (kind === "relay") return "platform"
  return "instance"
}
