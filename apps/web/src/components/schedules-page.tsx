import { useTags } from "@/components/tags"
import { resourceMembers } from "@/lib/tags"
import { supportsTagTargets } from "@/lib/schedule-tags"
import {
  kilnAutomation,
  systemDeleteRefusal,
  systemTimingBounds,
  systemTimingIssue,
} from "@/lib/system-schedules"
import * as React from "react"
import { useLiveSuspenseQuery } from "@tanstack/react-db"
import {
  useMutation,
  useMutationState,
  useQueries,
  useQuery,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query"
import {
  Rocket,
  ShieldCheck,
  BrushCleaning,
  Download,
  ArrowDown,
  ArrowUp,
  Check,
  ChevronDown,
  CirclePause,
  CirclePlay,
  CircleCheck,
  CircleHelp,
  CircleX,
  Code2,
  Copy,
  EllipsisVertical,
  FolderSync,
  GripVertical,
  History,
  Layers,
  ListTodo,
  LoaderCircle,
  Pencil,
  Play,
  Plus,
  Power,
  RefreshCw,
  Server,
  Timer,
  Trash2,
  TriangleAlert,
  X,
} from "lucide-react"
import { sortFn_basic } from "@tanstack/react-table"
import { Link, useNavigate, useSearch } from "@tanstack/react-router"
import cronstrue from "cronstrue"
import { Result } from "effect"

import type {
  ScheduleAction,
  ScheduleTarget,
} from "@workspace/contracts/schedules"
import {
  instanceKind,
  scopeType,
  type InstanceInventory,
} from "@workspace/contracts"
import {
  normalizeScheduleCron,
  scheduleRequiresAdmin,
  scheduleActionTypeSchema,
  scheduleExecutionIssue,
  scheduleActionAppliesToTarget,
  scheduleActionNeedsNamedTarget,
  scheduleActionsForSave,
  scheduleActionSupportsTarget,
  scheduleTargetKey,
  runsInHearth,
  validateScheduleCron,
} from "@workspace/contracts/schedules"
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
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@workspace/ui/components/dropdown-menu"
import { Input } from "@workspace/ui/components/input"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@workspace/ui/components/select"
import { Separator } from "@workspace/ui/components/separator"
import { showToast } from "@workspace/ui/components/sonner"
import { Switch } from "@workspace/ui/components/switch"
import { Textarea } from "@workspace/ui/components/textarea"
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@workspace/ui/components/tooltip"
import { cn } from "@workspace/ui/lib/utils"

import { appServices } from "@/components/app/app-presentation"
import { DataTable } from "@/components/data-table-view"
import { HearthMark } from "@/components/hearth-mark"
import {
  DataTableActionGroup,
  DataTableEmptyState,
  DataTableTextCell,
} from "@/components/data-table"
import {
  DataTableToolbar,
  DataTableWorkspace,
} from "@/components/data-table-workspace"
import {
  InstanceKindCounts,
  type InstanceKindCountValues,
} from "@/components/instance-kind-counts"
import { CopyIdentifierMenuItem } from "@/components/copy-identifier-menu-item"
import { IdentityName } from "@/components/identity-name"
import type { IdentityStatusPresentation } from "@/components/identity-name"
import { InstanceCard } from "@/components/instance-card"
import {
  useKilnBackupHost,
  type KilnBackupHost,
} from "@/components/kiln/kiln-presentation"
import {
  ServerKindIcon,
  VolumeKindIcon,
  instanceKindIcons,
} from "@/components/instance-kind-icon"
import { statusColumnWidth } from "@/components/instance-name-presentation"
import { RelativeTime } from "@/components/relative-time"
import { StatusIndicator } from "@/components/status-indicator"
import { BackupIcon } from "@/components/backup-icon"
import {
  DrawerPopover,
  DrawerPopoverContent,
  DrawerPopoverTrigger,
} from "@/components/drawer-popover"
import { InstancePickerContent } from "@/components/instance-picker"
import { PickerPlaceholder } from "@/components/instance-picker-field"
import {
  TargetPicker,
  targetPickerItem,
  type LiveTags,
} from "@/components/target-picker"
import { ScheduleBackupStep } from "@/components/schedule-backup-step"
import { ScheduleConfigureButton } from "@/components/schedule-configure-button"
import {
  ScheduleCleanupStep,
  dockerCleanupSummary,
} from "@/components/schedule-cleanup-step"
import {
  ScheduleSecurityStep,
  securityScanSummary,
} from "@/components/schedule-security-step"
import {
  schedulePickerTarget,
  scheduleTargetNames,
  withVolumeOptions,
  type ScheduleOption,
} from "@/components/schedule-targets"
import {
  scheduleTargetKindLabel,
  useScheduleScope,
  type ScheduleScope,
} from "@/components/schedule-scope"
import {
  createDataTableColumnHelper,
  dataTableColumnMeta,
  defineDataTable,
} from "@/lib/data-table"
import {
  createDataTableSearchStore,
  type DataTableSearchStore,
} from "@/lib/data-table-search"
import { useKilnAutomationsHidden } from "@/lib/kiln-automations-hidden"
import type { DataTableSource } from "@/lib/data-table-source"
import type {
  AnyInstancePickerItem,
  InstancePickerKind,
} from "@/lib/instance-picker-filters"
import { notALoginField } from "@/lib/not-a-login-field"
import {
  appVolumes as readAppVolumes,
  type AppVolumes,
} from "@/lib/schedule-backup-step"
import { targetPickerGroups } from "@/lib/target-picker-groups"
import {
  schedulePresetCron,
  schedulePresetFromCron,
  schedulePresetLabel,
  schedulePresetShortLabel,
  scheduleMonthDays,
  scheduleWeekdayLabel,
  timeZoneObservesDaylightSaving,
  timeZoneShortName,
  useBrowserTimeZone,
  type SchedulePresetKind,
} from "@/lib/schedule-timing"
import {
  removeScheduleFromCache,
  schedulesCollectionOptions,
  upsertScheduleCache,
} from "@/lib/collections/schedules"
import {
  accessCapabilitiesQueryOptions,
  backupStorageQueryOptions,
  githubSyncOverviewQueryOptions,
  githubSyncRunsQueryOptions,
  queryKeys,
  relaySnapshotQueryOptions,
  scheduleOptionsQueryOptions,
  scheduleVolumeOptionsQueryOptions,
  schedulesQueryOptions,
  instanceGroupsQueryOptions,
} from "@/lib/query-options"
import { instanceInventoryQueryOptions } from "@/lib/instance-inventory"
import { getBackupStorage } from "@/server/backup-storage"
import type { GitHubSyncRunView } from "@/server/github-sync.server"
import type { getInstanceGroups } from "@/server/instance-groups"
import { getRelaySnapshot } from "@/server/relay"
import {
  createSchedule,
  deleteSchedule,
  getSchedules,
  runScheduleNow,
  updateSchedule,
} from "@/server/schedules"

type Schedule = Awaited<ReturnType<typeof getSchedules>>[number]
type RelaySnapshot = Awaited<ReturnType<typeof getRelaySnapshot>>
type BackupStorage = Awaited<ReturnType<typeof getBackupStorage>>[number]
type EditorMode = { kind: "create" } | { kind: "edit"; schedule: Schedule }
type ScheduleRun = Schedule["runs"][number]
type ScheduleActionDraft = ScheduleAction | { id: string; type: null }

const relativeFormatter = new Intl.RelativeTimeFormat("en-US", {
  numeric: "auto",
  style: "short",
})
const timestampFormatters = new Map<string, Intl.DateTimeFormat>()
let fullTimestampFormatter: Intl.DateTimeFormat | undefined
const relativeClockListeners = new Set<() => void>()
let relativeClockSnapshot = Date.now()
let relativeClockTimer: ReturnType<typeof setInterval> | null = null

export const SchedulesPage = React.memo(function SchedulesPage() {
  const { data: schedules } = useLiveSuspenseQuery({
    query: (query) =>
      query
        .from({ schedule: schedulesCollectionOptions })
        .orderBy(({ schedule }) => schedule.updatedAt, "desc")
        .orderBy(({ schedule }) => schedule.id, "desc"),
  })
  const { data: scheduleOptions } = useSuspenseQuery({
    ...scheduleOptionsQueryOptions(),
    notifyOnChangeProps: ["data"],
  })
  const { data: instances } = useSuspenseQuery({
    ...relaySnapshotQueryOptions(),
    notifyOnChangeProps: ["data"],
    select: selectScheduleTargetInstances,
  })
  const { data: storage } = useSuspenseQuery({
    ...backupStorageQueryOptions(),
    notifyOnChangeProps: ["data"],
  })
  const navigate = useNavigate({ from: "/automations/schedules" })
  const selectedScope = useScheduleScope()
  const [searchStore] = React.useState(() => createDataTableSearchStore())
  const [editor, setEditor] = React.useState<EditorMode | null>(null)
  const [deleting, setDeleting] = React.useState<Schedule | null>(null)
  const { data: isPlatformAdmin = false } = useQuery({
    ...accessCapabilitiesQueryOptions(),
    select: selectIsPlatformAdmin,
  })
  const kiln = useKilnBackupHost(isPlatformAdmin)
  const options = React.useMemo(
    () =>
      kilnScheduleOptions(
        scheduleOptionsWithInstanceNames(scheduleOptions, instances),
        kiln,
        schedules
      ),
    [instances, kiln, scheduleOptions, schedules]
  )
  const canCreate =
    isPlatformAdmin || options.some((option) => option.canCreate)
  const optionMap = React.useMemo(
    () => new Map(options.map((option) => [scheduleTargetKey(option), option])),
    [options]
  )
  const [kilnHidden, setKilnHidden] = useKilnAutomationsHidden()
  // The Kiln button shows while any Kiln automation exists; the empty state
  // points to it only when it is what hides this scope's schedules.
  const { hasKilnAutomations, kilnHidesScoped, scopedSchedules } =
    React.useMemo(() => {
      const hasAny = schedules.some(kilnAutomation)
      if (!selectedScope && !(kilnHidden && hasAny))
        return {
          hasKilnAutomations: hasAny,
          kilnHidesScoped: false,
          scopedSchedules: schedules,
        }
      let hidesAny = false
      const visible = schedules.filter((schedule) => {
        if (selectedScope && !scheduleMatchesScope(schedule, selectedScope))
          return false
        if (!kilnHidden || !kilnAutomation(schedule)) return true
        hidesAny = true
        return false
      })
      return {
        hasKilnAutomations: hasAny,
        kilnHidesScoped: hidesAny,
        scopedSchedules: visible,
      }
    }, [kilnHidden, schedules, selectedScope])
  const openEdit = React.useCallback(
    (schedule: Schedule) => setEditor({ kind: "edit", schedule }),
    []
  )
  const openDelete = React.useCallback(
    (schedule: Schedule) => setDeleting(schedule),
    []
  )
  const openCreate = React.useCallback(() => setEditor({ kind: "create" }), [])
  const viewHistory = React.useCallback(
    (schedule: Schedule) => {
      void navigate({
        to: "/automations/history",
        search: (previous) => ({
          ...previous,
          run: undefined,
          runRelay: undefined,
          schedule: schedule.id,
        }),
      })
    },
    [navigate]
  )
  const viewRun = React.useCallback(
    (schedule: Schedule, run: ScheduleRun) => {
      void navigate({
        to: "/automations/history",
        search: (previous) => ({
          ...previous,
          run: run.id,
          runRelay: run.relayId ?? undefined,
          schedule: schedule.id,
        }),
      })
    },
    [navigate]
  )

  return (
    <div className="mx-auto flex h-full min-h-[34rem] w-full max-w-[90rem] flex-col px-3 pb-3 sm:px-5 sm:pb-5">
      <DataTableWorkspace
        toolbar={
          <ScheduleToolbar
            canCreate={canCreate}
            kilnHidden={hasKilnAutomations ? kilnHidden : null}
            searchStore={searchStore}
            onCreate={openCreate}
            onKilnHiddenChange={setKilnHidden}
          />
        }
      >
        <ScheduleTable
          canCreate={canCreate}
          kilnHidden={kilnHidesScoped}
          optionMap={optionMap}
          schedules={scopedSchedules}
          scope={selectedScope}
          searchStore={searchStore}
          onCreate={openCreate}
          onDelete={openDelete}
          onEdit={openEdit}
          onViewHistory={viewHistory}
          onViewRun={viewRun}
        />
      </DataTableWorkspace>

      {editor ? (
        <ScheduleEditorDialog
          mode={editor}
          options={options}
          storage={storage}
          onClose={() => setEditor(null)}
          onSaved={() => setEditor(null)}
        />
      ) : null}
      <DeleteScheduleDialog
        schedule={deleting}
        onClose={() => setDeleting(null)}
      />
    </div>
  )
})

const ScheduleToolbar = React.memo(function ScheduleToolbar({
  canCreate,
  kilnHidden,
  searchStore,
  onCreate,
  onKilnHiddenChange,
}: {
  canCreate: boolean
  /** Null when there are no Kiln automations to hide. */
  kilnHidden: boolean | null
  searchStore: DataTableSearchStore
  onCreate: () => void
  onKilnHiddenChange: (hidden: boolean) => void
}) {
  const search = React.useMemo(
    () => ({
      ariaLabel: "Search schedules",
      closeMobileWhenEmpty: true,
      id: "schedule-search",
      placeholder: "Search schedules",
      store: searchStore,
    }),
    [searchStore]
  )
  return (
    <DataTableToolbar
      actions={
        canCreate ? (
          <Button aria-label="Create schedule" size="sm" onClick={onCreate}>
            <Plus />
            <span className="hidden sm:inline">Create schedule</span>
          </Button>
        ) : null
      }
      controls={
        kilnHidden === null ? undefined : (
          <HideKilnAutomationsButton
            hidden={kilnHidden}
            onHiddenChange={onKilnHiddenChange}
          />
        )
      }
      leading={<ScheduleSyncButton />}
      search={search}
    />
  )
})

const HideKilnAutomationsButton = React.memo(
  function HideKilnAutomationsButton({
    hidden,
    onHiddenChange,
  }: {
    hidden: boolean
    onHiddenChange: (hidden: boolean) => void
  }) {
    return (
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            type="button"
            size="icon"
            variant="outline"
            aria-label="Hide Kiln automations"
            aria-pressed={hidden}
            className={cn(
              hidden &&
                "border-primary/45 bg-primary/8 text-primary-ink hover:border-primary/55 hover:bg-primary/12 hover:text-primary-ink"
            )}
            onClick={() => onHiddenChange(!hidden)}
          >
            <HearthMark className="size-4" />
          </Button>
        </TooltipTrigger>
        <TooltipContent side="bottom" sideOffset={6}>
          {hidden ? "Kiln automations hidden" : "Hide Kiln automations"}
        </TooltipContent>
      </Tooltip>
    )
  }
)

const ScheduleSyncButton = React.memo(function ScheduleSyncButton() {
  const { fetchStatus, refetch } = useQuery({
    ...schedulesQueryOptions(),
    notifyOnChangeProps: ["fetchStatus"],
  })
  const syncing = fetchStatus === "fetching"

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          type="button"
          size="icon"
          variant="outline"
          aria-label="Sync schedules"
          aria-busy={syncing}
          disabled={syncing}
          onClick={() => void refetch()}
        >
          <RefreshCw className={syncing ? "animate-spin" : ""} />
        </Button>
      </TooltipTrigger>
      <TooltipContent side="bottom" sideOffset={6}>
        Sync schedules
      </TooltipContent>
    </Tooltip>
  )
})

/**
 * A schedule with what its row shows that depends on the scope and the
 * caller's access, worked out once per schedule.
 */
interface ScheduleTableItem {
  canDelete: boolean
  canDuplicate: boolean
  canEdit: boolean
  canRun: boolean
  lastRun: ScheduleRun | null
  schedule: Schedule
  targetCounts: InstanceKindCountValues
  targets: ReadonlyArray<HistoryTarget>
  targetsAvailable: boolean
}

const scheduleColumnHelper = createDataTableColumnHelper<ScheduleTableItem>()
const ScheduleTable = React.memo(function ScheduleTable({
  canCreate,
  kilnHidden,
  optionMap,
  schedules,
  scope,
  searchStore,
  onCreate,
  onDelete,
  onEdit,
  onViewHistory,
  onViewRun,
}: {
  canCreate: boolean
  /** Whether Kiln automations are left out of `schedules`. */
  kilnHidden: boolean
  optionMap: ReadonlyMap<string, ScheduleOption>
  schedules: Array<Schedule>
  scope: ScheduleScope | null
  searchStore: DataTableSearchStore
  onCreate: () => void
  onDelete: (schedule: Schedule) => void
  onEdit: (schedule: Schedule) => void
  onViewHistory: (schedule: Schedule) => void
  onViewRun: (schedule: Schedule, run: ScheduleRun) => void
}) {
  // Items keep their identity while their schedule, the scope, and access
  // stay the same, so an update to one schedule re-renders only its row.
  const itemCache = React.useMemo(
    () => new WeakMap<Schedule, ScheduleTableItem>(),
    [optionMap, scope]
  )
  const { tags } = useTags()
  const scheduleSearchFields = React.useMemo(() => {
    const names = new Map(tags.map((tag) => [tag.id, tag.name]))
    return [
      (item: ScheduleTableItem) => scheduleSearchText(item.schedule),
      (item: ScheduleTableItem) =>
        item.schedule.tagIds.map((id) => names.get(id)).join(" "),
    ]
  }, [tags])
  const source = React.useMemo((): DataTableSource<ScheduleTableItem> => {
    const rows = schedules.map((schedule) => {
      let item = itemCache.get(schedule)
      if (!item) {
        item = scheduleTableItem(schedule, optionMap, scope)
        itemCache.set(schedule, item)
      }
      return item
    })
    return { body: { kind: "ready" }, refreshing: false, rows }
  }, [itemCache, optionMap, schedules, scope])
  // The columns read everything that changes from the row, so they're built
  // once and cells never remount, which would drop a pending action.
  const definition = React.useMemo(
    () =>
      defineDataTable({
        ariaLabel: "Schedules",
        columns: scheduleColumnHelper.columns([
          scheduleColumnHelper.accessor(
            ({ schedule }) => scheduleStatusPresentation(schedule).label,
            {
              id: "status",
              header: () => (
                <span className="sr-only sm:not-sr-only">Status</span>
              ),
              sortFn: "text",
              cell: ({ row }) => (
                <StatusIndicator
                  status={scheduleStatusPresentation(row.original.schedule)}
                />
              ),
              meta: dataTableColumnMeta(
                { width: { base: "2.5rem", sm: statusColumnWidth } },
                {
                  cellClassName: "px-2 sm:px-3",
                  headerClassName: "px-2 sm:px-3",
                  headerLabelClassName: "shrink-0 overflow-visible text-clip",
                }
              ),
            }
          ),
          scheduleColumnHelper.accessor(({ schedule }) => schedule.name, {
            id: "schedule",
            header: "Schedule",
            sortFn: "text",
            cell: ({ row }) => (
              <ScheduleName
                canEdit={row.original.canEdit}
                schedule={row.original.schedule}
                onEdit={onEdit}
              />
            ),
            meta: dataTableColumnMeta({
              width: { base: "minmax(0,1fr)", md: "minmax(0,1.3fr)" },
            }),
          }),
          scheduleColumnHelper.accessor(({ targets }) => targets.length, {
            id: "targets",
            header: "Targets",
            sortFn: sortFn_basic,
            cell: ({ row }) => (
              <HistoryTargets
                counts={row.original.targetCounts}
                name={row.original.schedule.name}
                relayName=""
                targets={row.original.targets}
              />
            ),
            meta: dataTableColumnMeta({ hideBelow: "xl", width: "11rem" }),
          }),
          scheduleColumnHelper.accessor(
            ({ schedule }) => scheduleNextRun(schedule)?.getTime() ?? Infinity,
            {
              id: "timing",
              header: "Timing",
              sortFn: sortFn_basic,
              cell: ({ row }) => (
                <ScheduleTiming schedule={row.original.schedule} />
              ),
              meta: dataTableColumnMeta({
                hideBelow: "md",
                width: "minmax(7.5rem,0.6fr)",
              }),
            }
          ),
          scheduleColumnHelper.accessor(
            ({ lastRun }) => lastRun?.finishedAt ?? 0,
            {
              id: "latest",
              header: "Latest run",
              sortFn: sortFn_basic,
              cell: ({ row }) => (
                <ScheduleLastRun
                  run={row.original.lastRun}
                  schedule={row.original.schedule}
                  onView={onViewRun}
                />
              ),
              meta: dataTableColumnMeta({ hideBelow: "lg", width: "9rem" }),
            }
          ),
          scheduleColumnHelper.display({
            id: "actions",
            header: () => <span className="sr-only">Actions</span>,
            enableSorting: false,
            cell: ({ row }) => (
              <ScheduleActions
                item={row.original}
                onDelete={onDelete}
                onEdit={onEdit}
                onViewHistory={onViewHistory}
              />
            ),
            meta: dataTableColumnMeta(
              { width: { base: "11.25rem", sm: "11.75rem" } },
              {
                cellClassName: "px-1 sm:px-2",
                headerClassName: "px-1 sm:px-2",
              }
            ),
          }),
        ]),
        getRowId: ({ schedule }) => scheduleRowKey(schedule),
        search: { fields: scheduleSearchFields },
        virtualization: true,
      }),
    [onDelete, onEdit, onViewHistory, onViewRun, scheduleSearchFields]
  )
  const emptyState = React.useCallback(
    ({ searchActive }: { searchActive: boolean }) => (
      <DataTableEmptyState
        action={
          !searchActive && canCreate ? (
            <Button type="button" size="sm" onClick={onCreate}>
              <Plus /> Create schedule
            </Button>
          ) : undefined
        }
        description={
          <span className="block max-w-sm">
            {searchActive
              ? "Try a schedule name, cron expression, action, or target."
              : kilnHidden
                ? "Kiln automations are hidden. Show them with the Kiln button."
                : scope
                  ? "Choose another scope or create a schedule for it."
                  : "Choose what to run, where to run it and when."}
          </span>
        }
        icon={
          <Play className="size-6 text-muted-foreground/45 light:text-muted-foreground/72" />
        }
        title={
          searchActive
            ? "No schedules match your search"
            : scope
              ? "No schedules in this scope"
              : kilnHidden
                ? "No other schedules"
                : "No schedules yet"
        }
      />
    ),
    [canCreate, kilnHidden, onCreate, scope]
  )

  return (
    <DataTable
      definition={definition}
      emptyState={emptyState}
      searchStore={searchStore}
      source={source}
    />
  )
})

function scheduleTableItem(
  schedule: Schedule,
  optionMap: ReadonlyMap<string, ScheduleOption>,
  scope: ScheduleScope | null
): ScheduleTableItem {
  const targets = schedule.targets.map((target) =>
    scheduleHistoryTarget(
      target,
      optionMap.get(scheduleTargetKey(target))?.relayName
    )
  )
  return {
    canDelete:
      !kilnAutomation(schedule) &&
      schedule.targets.every(
        (target) => optionMap.get(scheduleTargetKey(target))?.canDelete
      ),
    canDuplicate: canOperateSchedule(schedule, optionMap, "canCreate"),
    canEdit: canOperateSchedule(schedule, optionMap, "canUpdate"),
    canRun:
      schedule.targets.length > 0 &&
      canOperateSchedule(schedule, optionMap, "canExecute"),
    lastRun: scheduleLastRun(schedule, scope),
    schedule,
    targetCounts: historyTargetCounts(targets),
    targets,
    targetsAvailable: schedule.targets.every(
      (target) => optionMap.get(scheduleTargetKey(target))?.available
    ),
  }
}

const ScheduleName = React.memo(function ScheduleName({
  canEdit,
  schedule,
  onEdit,
}: {
  canEdit: boolean
  schedule: Schedule
  onEdit: (schedule: Schedule) => void
}) {
  const { tags } = useTags()
  const labels = tags
    .filter((t) => schedule.tagIds.includes(t.id))
    .map((t) => t.name)
  const card = (
    <IdentityName
      icon={<ListTodo className="size-4" aria-hidden="true" />}
      meta={[
        ...(kilnAutomation(schedule) ? ["Kiln automation"] : []),
        scheduleActionSummary(schedule),
        ...labels,
        ...(!schedule.targets.length ? ["Waiting for matches"] : []),
      ].join(" · ")}
      name={schedule.name}
      nameClassName={
        canEdit
          ? "transition-colors group-hover/schedule-name:text-primary-ink"
          : undefined
      }
    />
  )
  if (!canEdit) return card
  return (
    <button
      type="button"
      aria-label={`Edit ${schedule.name}`}
      className="group/schedule-name flex max-w-full min-w-0 rounded-md text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
      onClick={() => onEdit(schedule)}
    >
      {card}
    </button>
  )
})

const ScheduleActions = React.memo(function ScheduleActions({
  item,
  onDelete,
  onEdit,
  onViewHistory,
}: {
  item: ScheduleTableItem
  onDelete: (schedule: Schedule) => void
  onEdit: (schedule: Schedule) => void
  onViewHistory: (schedule: Schedule) => void
}) {
  const queryClient = useQueryClient()
  const {
    canDelete,
    canDuplicate,
    canEdit,
    canRun,
    schedule,
    targetsAvailable,
  } = item
  // A virtual row remounts when it scrolls back into view, so pending state
  // comes from the mutation cache rather than this row's observers.
  const pendingActions = useMutationState({
    filters: { mutationKey: scheduleActionKey(schedule.id), status: "pending" },
    select: (mutation) => mutation.options.mutationKey?.[2],
  })
  const runMutation = useMutation({
    mutationKey: scheduleActionKey(schedule.id, "run"),
    mutationFn: () => runScheduleNow({ data: { id: schedule.id } }),
    onSuccess: async (result) => {
      await queryClient.invalidateQueries({
        queryKey: queryKeys.schedules.all,
      })
      showToast({
        message:
          result.started === result.total
            ? "Schedule started"
            : `Schedule started on ${result.started} of ${result.total} Relays`,
        type: result.started === result.total ? "success" : "warning",
      })
    },
    onError: (cause) =>
      showToast({
        message: errorMessage(cause, "The schedule could not be started"),
        type: "error",
      }),
  })
  const enabledMutation = useMutation({
    mutationKey: scheduleActionKey(schedule.id, "enabled"),
    mutationFn: (enabled: boolean) =>
      updateSchedule({
        data: {
          ...scheduleInput(schedule),
          enabled,
          id: schedule.id,
          revision: schedule.revision,
        },
      }),
    onSuccess: (updated, enabled) => {
      upsertScheduleCache(queryClient, updated)
      showToast({
        message: enabled ? "Schedule enabled" : "Schedule disabled",
        type: "success",
      })
    },
    onError: (cause) =>
      showToast({
        message: errorMessage(cause, "The schedule could not be updated"),
        type: "error",
      }),
  })
  const duplicateMutation = useMutation({
    mutationKey: scheduleActionKey(schedule.id, "duplicate"),
    mutationFn: () =>
      createSchedule({
        data: {
          ...scheduleInput(schedule),
          actions: schedule.actions.map((action) => ({
            ...action,
            id: crypto.randomUUID(),
          })),
          enabled: false,
        },
      }),
    onSuccess: (created) => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.instanceTags })
      upsertScheduleCache(queryClient, created)
      showToast({ message: "Schedule duplicated", type: "success" })
    },
    onError: (cause) =>
      showToast({
        message: errorMessage(cause, "The schedule could not be duplicated"),
        type: "error",
      }),
  })

  const kiln = kilnAutomation(schedule)
  const running = pendingActions.includes("run")
  const updatingEnabled = pendingActions.includes("enabled")
  const duplicating = pendingActions.includes("duplicate")

  return (
    <DataTableActionGroup>
      {canRun ? (
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="px-2 text-xs"
          disabled={running}
          onClick={() => runMutation.mutate()}
        >
          {running ? <LoaderCircle className="animate-spin" /> : <Play />}
          Run now
        </Button>
      ) : null}
      {canEdit ? (
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              type="button"
              size="icon-sm"
              variant="ghost"
              aria-label={`Edit ${schedule.name}`}
              onClick={() => onEdit(schedule)}
            >
              <Pencil />
            </Button>
          </TooltipTrigger>
          <TooltipContent side="bottom" sideOffset={6}>
            Edit schedule
          </TooltipContent>
        </Tooltip>
      ) : null}
      {canDelete ? (
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              type="button"
              size="icon-sm"
              variant="ghost"
              className="text-destructive hover:bg-destructive/10 hover:text-destructive light:hover:bg-destructive/20"
              aria-label={`Delete ${schedule.name}`}
              onClick={() => onDelete(schedule)}
            >
              <Trash2 />
            </Button>
          </TooltipTrigger>
          <TooltipContent side="bottom" sideOffset={6}>
            Delete schedule
          </TooltipContent>
        </Tooltip>
      ) : kiln && canEdit ? (
        <Tooltip>
          <TooltipTrigger asChild>
            {/* Focusable, so the reason reaches keyboard users too. */}
            <Button
              type="button"
              size="icon-sm"
              variant="ghost"
              className="cursor-not-allowed text-muted-foreground/50 hover:bg-transparent hover:text-muted-foreground/50"
              aria-disabled
              aria-label={`${schedule.name} can’t be deleted`}
            >
              <Trash2 />
            </Button>
          </TooltipTrigger>
          <TooltipContent side="bottom" sideOffset={6}>
            {systemDeleteRefusal}
          </TooltipContent>
        </Tooltip>
      ) : null}
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            type="button"
            size="icon-sm"
            variant="ghost"
            aria-label={`More actions for ${schedule.name}`}
          >
            <EllipsisVertical />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="min-w-48">
          <CopyIdentifierMenuItem label="Schedule ID" value={schedule.id} />
          {canDuplicate ? (
            <DropdownMenuItem
              disabled={duplicating}
              onSelect={() => duplicateMutation.mutate()}
            >
              {duplicating ? (
                <LoaderCircle className="animate-spin" />
              ) : (
                <Copy />
              )}
              Duplicate schedule
            </DropdownMenuItem>
          ) : null}
          <DropdownMenuItem onSelect={() => onViewHistory(schedule)}>
            <History /> View history
          </DropdownMenuItem>
          {canEdit && targetsAvailable ? (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                disabled={updatingEnabled}
                onSelect={() => enabledMutation.mutate(!schedule.enabled)}
              >
                {updatingEnabled ? (
                  <LoaderCircle className="animate-spin" />
                ) : schedule.enabled ? (
                  <CirclePause />
                ) : (
                  <CirclePlay />
                )}
                {schedule.enabled ? "Disable schedule" : "Enable schedule"}
              </DropdownMenuItem>
            </>
          ) : null}
        </DropdownMenuContent>
      </DropdownMenu>
    </DataTableActionGroup>
  )
})

function scheduleActionKey(
  scheduleId: string,
  action?: "duplicate" | "enabled" | "run"
) {
  return action
    ? ["schedule-action", scheduleId, action]
    : ["schedule-action", scheduleId]
}

/** The cron as words, with the next run under it. */
const ScheduleTiming = React.memo(function ScheduleTiming({
  schedule,
}: {
  schedule: Schedule
}) {
  const timeZone = useBrowserTimeZone()
  const label = React.useMemo(() => {
    const preset = schedulePresetFromCron(schedule.cron, timeZone, Date.now())
    return preset
      ? {
          long: schedulePresetLabel(preset),
          short: schedulePresetShortLabel(preset),
        }
      : null
  }, [schedule.cron, timeZone])
  const nextRun = scheduleNextRun(schedule)
  return (
    <span className="flex min-w-0 flex-col items-start">
      <Tooltip>
        <TooltipTrigger asChild>
          <span
            tabIndex={0}
            className={cn(
              "max-w-full cursor-default truncate rounded-sm text-xs text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/40",
              label ? "font-medium" : "font-mono"
            )}
          >
            {label?.short ?? schedule.cron}
          </span>
        </TooltipTrigger>
        <TooltipContent side="bottom">
          {label ? <p>{label.long}</p> : null}
          <p className="font-mono">{schedule.cron} UTC</p>
        </TooltipContent>
      </Tooltip>
      {nextRun ? (
        <Tooltip>
          <TooltipTrigger asChild>
            <time
              dateTime={nextRun.toISOString()}
              tabIndex={0}
              className="type-meta max-w-full cursor-default truncate rounded-sm text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
              suppressHydrationWarning
            >
              Next <RelativeTimeText date={nextRun} />
            </time>
          </TooltipTrigger>
          <TooltipContent side="bottom">
            {fullTimestampLabel(nextRun)}
          </TooltipContent>
        </Tooltip>
      ) : (
        <span className="type-meta text-muted-foreground">Not scheduled</span>
      )}
    </span>
  )
})

const RelativeTimeText = React.memo(function RelativeTimeText({
  date,
}: {
  date: Date
}) {
  const serverSnapshot = React.useMemo(() => Date.now(), [])
  const getServerSnapshot = React.useCallback(
    () => serverSnapshot,
    [serverSnapshot]
  )
  const now = React.useSyncExternalStore(
    subscribeRelativeClock,
    getRelativeClockSnapshot,
    getServerSnapshot
  )
  return relativeTime(date, now)
})

const ScheduleLastRun = React.memo(function ScheduleLastRun({
  run,
  schedule,
  onView,
}: {
  run: ScheduleRun | null
  schedule: Schedule
  onView: (schedule: Schedule, run: ScheduleRun) => void
}) {
  if (!run) {
    return <span className="type-meta text-muted-foreground">Never</span>
  }
  const result = latestRunResult(run)
  const finishedAt = new Date(run.finishedAt)
  // The tooltip sits on the button, so focusing it shows the full date too.
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          aria-label={`View the latest ${schedule.name} run: ${result}`}
          className="group/latest-run type-meta flex max-w-full min-w-0 flex-col items-start rounded-sm text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
          onClick={() => onView(schedule, run)}
        >
          <span
            className={cn(
              "inline-flex max-w-full items-center gap-1.5 text-xs font-medium group-hover/latest-run:underline",
              latestRunResultClassName[result]
            )}
          >
            <span
              className={cn(
                "size-1.5 shrink-0 rounded-full",
                latestRunResultDotClassName[result]
              )}
            />
            {result}
          </span>
          <time
            className="max-w-full truncate text-muted-foreground"
            dateTime={finishedAt.toISOString()}
            suppressHydrationWarning
          >
            <RelativeTimeText date={finishedAt} />
          </time>
        </button>
      </TooltipTrigger>
      <TooltipContent side="bottom">
        {fullTimestampLabel(finishedAt)}
      </TooltipContent>
    </Tooltip>
  )
})

const latestRunResultClassName = {
  Failed: "text-destructive",
  Interrupted: "text-destructive",
  Success: "text-emerald-700 dark:text-emerald-300",
} as const satisfies Record<ReturnType<typeof latestRunResult>, string>

const latestRunResultDotClassName = {
  Failed: "bg-destructive",
  Interrupted: "bg-destructive",
  Success: "bg-emerald-500 dark:bg-emerald-400",
} as const satisfies Record<ReturnType<typeof latestRunResult>, string>

function latestRunResult(run: ScheduleRun) {
  if (run.status === "interrupted") return "Interrupted" as const
  const attempts = [
    ...run.sequenceAttempts,
    ...run.targetRuns.flatMap((targetRun) => targetRun.attempts),
  ]
  const passed = attempts.filter((attempt) => attempt.status === "succeeded")
  const failed = attempts.filter((attempt) =>
    ["failed", "interrupted", "not_run", "skipped_missing", "unknown"].includes(
      attempt.status
    )
  )
  if (passed.length === 0) return "Failed" as const
  if (failed.length > 0) return "Failed" as const
  return "Success" as const
}

export const ScheduleHistoryPage = React.memo(function ScheduleHistoryPage() {
  const { data: schedules } = useLiveSuspenseQuery({
    query: (query) =>
      query
        .from({ schedule: schedulesCollectionOptions })
        .orderBy(({ schedule }) => schedule.updatedAt, "desc")
        .orderBy(({ schedule }) => schedule.id, "desc"),
  })
  const search = useSearch({ from: "/_app/automations" })
  const navigate = useNavigate({ from: "/automations/history" })
  const selectedScope = useScheduleScope()
  const [searchStore] = React.useState(() => createDataTableSearchStore())
  const filteredSchedule = React.useMemo(
    () =>
      search.schedule
        ? (schedules.find((schedule) => schedule.id === search.schedule) ??
          null)
        : null,
    [schedules, search.schedule]
  )
  const { data: syncRuns } = useSuspenseQuery({
    ...githubSyncRunsQueryOptions(),
    notifyOnChangeProps: ["data"],
  })
  // Hearth can run a single schedule across targets on different Relays.
  const { data: relayNames } = useSuspenseQuery({
    ...scheduleOptionsQueryOptions(),
    notifyOnChangeProps: ["data"],
    select: selectHistoryRelayNames,
  })
  const runs = React.useMemo(
    () => scheduleHistoryRuns(schedules, selectedScope, search.schedule),
    [schedules, search.schedule, selectedScope]
  )
  const entries = React.useMemo(
    () =>
      automationHistoryEntries(
        runs,
        // A schedule's own history has no syncs in it.
        search.schedule ? [] : syncRuns,
        selectedScope,
        relayNames
      ),
    [relayNames, runs, search.schedule, selectedScope, syncRuns]
  )
  const selectedRun = React.useMemo(
    () =>
      search.run
        ? (runs.find(
            (run) =>
              run.id === search.run &&
              (!search.runRelay || run.relayId === search.runRelay)
          ) ?? null)
        : null,
    [runs, search.run, search.runRelay]
  )
  const clearScheduleFilter = React.useCallback(
    () =>
      void navigate({
        replace: true,
        search: (previous) => ({
          ...previous,
          run: undefined,
          runRelay: undefined,
          schedule: undefined,
        }),
      }),
    [navigate]
  )
  const openEntry = React.useCallback(
    (entry: AutomationHistoryEntry) => {
      if (entry.kind === "sync") {
        void navigate({ to: "/automations/sync", search: automationScope })
        return
      }
      void navigate({
        replace: true,
        search: (previous) => ({
          ...previous,
          run: entry.run.id,
          runRelay: entry.run.relayId ?? undefined,
        }),
      })
    },
    [navigate]
  )
  const closeRun = React.useCallback(() => {
    void navigate({
      replace: true,
      search: (previous) => ({
        ...previous,
        run: undefined,
        runRelay: undefined,
      }),
    })
  }, [navigate])

  return (
    <div className="mx-auto flex h-full min-h-[34rem] w-full max-w-[90rem] flex-col px-3 pb-3 sm:px-5 sm:pb-5">
      <DataTableWorkspace
        toolbar={
          <HistoryToolbar
            filteredScheduleName={
              search.schedule
                ? (filteredSchedule?.name ?? "Unknown schedule")
                : null
            }
            searchStore={searchStore}
            onClearScheduleFilter={clearScheduleFilter}
          />
        }
      >
        <ScheduleHistoryTable
          entries={entries}
          resetKey={search.schedule ?? ""}
          scopeActive={selectedScope !== null}
          searchStore={searchStore}
          onOpenEntry={openEntry}
        />
      </DataTableWorkspace>
      <ScheduleRunDialog run={selectedRun} onClose={closeRun} />
    </div>
  )
})

type ScheduleHistoryRun = Schedule["runs"][number] & {
  definitionActions: Schedule["actions"]
  scheduleName: string
}

function scheduleHistoryRuns(
  schedules: ReadonlyArray<Schedule>,
  scope: ScheduleScope | null,
  scheduleId: string | undefined
): Array<ScheduleHistoryRun> {
  const runs: Array<ScheduleHistoryRun> = []
  for (const schedule of schedules) {
    if (scheduleId && schedule.id !== scheduleId) continue
    for (const run of schedule.runs) {
      if (
        scope &&
        !run.targetRuns.some((targetRun) =>
          scheduleTargetMatchesScope(
            targetRun.target,
            scope,
            run.relayId === targetRun.target.relayId
          )
        )
      ) {
        continue
      }
      runs.push({
        ...run,
        // A step may keep its ID when its configuration changes.
        definitionActions:
          run.revision === schedule.revision ? schedule.actions : [],
        scheduleName: schedule.name,
      })
    }
  }
  return runs.sort((left, right) => right.scheduledAt - left.scheduledAt)
}

/** A schedule or sync target, by the kind the instance picker uses. */
interface HistoryTarget {
  id: string
  /** `all` is every game server, database and App. */
  kind: InstancePickerKind | "volume" | "all"
  name: string
  /** Kiln itself, distinct from a Relay on which it runs. */
  platform?: boolean
  relayId: string
  /** Falls back to the Relay that ran it. */
  relayName?: string
}

interface HistoryEntryBase {
  durationMs: number
  name: string
  relayId: string | null
  relayName: string
  startedAt: number
  targetCounts: InstanceKindCountValues
  targets: ReadonlyArray<HistoryTarget>
}

/** Schedule runs and sync runs, newest first. */
type AutomationHistoryEntry =
  | (HistoryEntryBase & { kind: "schedule"; run: ScheduleHistoryRun })
  | (HistoryEntryBase & { kind: "sync"; run: GitHubSyncRunView })

function automationHistoryEntries(
  scheduleRuns: ReadonlyArray<ScheduleHistoryRun>,
  syncRuns: ReadonlyArray<GitHubSyncRunView>,
  scope: ScheduleScope | null,
  relayNames: ReadonlyMap<string, string>
): Array<AutomationHistoryEntry> {
  const entries: Array<AutomationHistoryEntry> = scheduleRuns.map((run) => ({
    ...historyEntryBase(
      run.scheduleName,
      run,
      run.relayId,
      run.relayId === null
        ? "Hearth"
        : (relayNames.get(run.relayId) ?? run.relayId),
      run.targetRuns.map(({ target }) =>
        scheduleHistoryTarget(
          target,
          relayNames.get(target.relayId) ?? target.relayId
        )
      )
    ),
    kind: "schedule",
    run,
  }))
  for (const run of syncRuns) {
    if (scope && !syncTargetMatchesScope(run.sync.target, scope)) continue
    const { target } = run.sync
    entries.push({
      ...historyEntryBase(
        syncName(run),
        run,
        target.relayId,
        target.relayName,
        [
          {
            id: target.kind === "relay" ? target.relayId : target.id,
            kind: target.kind,
            name: target.name,
            relayId: target.relayId,
          },
        ]
      ),
      kind: "sync",
      run,
    })
  }
  return entries.sort((left, right) => right.startedAt - left.startedAt)
}

function historyEntryBase(
  name: string,
  run: { finishedAt: number; startedAt: number },
  relayId: string | null,
  relayName: string,
  targets: ReadonlyArray<HistoryTarget>
): HistoryEntryBase {
  return {
    durationMs: Math.max(0, run.finishedAt - run.startedAt),
    name,
    relayId,
    relayName,
    startedAt: run.startedAt,
    targetCounts: historyTargetCounts(targets),
    targets,
  }
}

function historyTargetCounts(
  targets: ReadonlyArray<HistoryTarget>
): InstanceKindCountValues {
  const counts = { apps: 0, databases: 0, instances: 0, relays: 0, volumes: 0 }
  for (const target of targets) {
    if (target.kind === "server") counts.instances += 1
    else if (target.kind === "app") counts.apps += 1
    else if (target.kind === "database") counts.databases += 1
    else if (target.kind === "volume") counts.volumes += 1
    else if (target.kind === "relay" && !target.platform) counts.relays += 1
  }
  return counts
}

function scheduleHistoryTarget(
  target: ScheduleTarget,
  relayName?: string
): HistoryTarget {
  if (target.kind === "all") return { ...target, kind: "all", relayName }
  return {
    id: target.kind === "relay" ? target.relayId : target.id,
    kind:
      target.kind === "volume"
        ? target.kind
        : instanceKind(target.kind === "node" ? "relay" : target.kind),
    name: target.kind === "relay" ? "Kiln" : target.name,
    platform: target.kind === "relay",
    relayId: target.relayId,
    relayName,
  }
}

function syncName(run: GitHubSyncRunView) {
  return `${run.sync.repository}${run.sync.sourcePath ? `/${run.sync.sourcePath}` : ""}`
}

function syncTargetMatchesScope(
  target: GitHubSyncRunView["sync"]["target"],
  scope: ScheduleScope
) {
  if (!("id" in scope)) return scope.kind === target.kind
  if (scope.kind === "relay") return target.relayId === scope.relayId
  return (
    scope.kind === target.kind &&
    scope.id === target.id &&
    scope.relayId === target.relayId
  )
}

const syncTriggerLabel = {
  created: "Created",
  manual: "Sync now",
  poll: "New commit",
  push: "Push",
} as const satisfies Record<GitHubSyncRunView["trigger"], string>

// Leaving history keeps the scope picker's choice and drops the run.
function automationScope(previous: {
  kind?: "app" | "database" | "relay" | "server"
  relay?: string
  target?: string
}) {
  // Backups' search can scope to an App, which automations don't.
  return {
    kind: previous.kind === "app" ? undefined : previous.kind,
    relay: previous.relay,
    target: previous.target,
  }
}

const HistoryToolbar = React.memo(function HistoryToolbar({
  filteredScheduleName,
  searchStore,
  onClearScheduleFilter,
}: {
  filteredScheduleName: string | null
  searchStore: DataTableSearchStore
  onClearScheduleFilter: () => void
}) {
  const search = React.useMemo(
    () => ({
      ariaLabel: "Search run history",
      closeMobileWhenEmpty: true,
      id: "schedule-history-search",
      placeholder: "Search run history",
      store: searchStore,
    }),
    [searchStore]
  )
  return (
    <DataTableToolbar
      controls={
        filteredScheduleName ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="type-control-sm flex max-w-32 min-w-0 gap-1.5 px-2 sm:max-w-52"
            aria-label={`Clear history filter for ${filteredScheduleName}`}
            onClick={onClearScheduleFilter}
          >
            <span className="truncate">{filteredScheduleName}</span>
            <X className="shrink-0" />
          </Button>
        ) : null
      }
      leading={<ScheduleSyncButton />}
      search={search}
    />
  )
})

const historyColumnHelper =
  createDataTableColumnHelper<AutomationHistoryEntry>()
const historyTableInitialState = {
  sorting: [{ desc: true, id: "started" }],
}

const ScheduleHistoryTable = React.memo(function ScheduleHistoryTable({
  entries,
  resetKey,
  scopeActive,
  searchStore,
  onOpenEntry,
}: {
  entries: Array<AutomationHistoryEntry>
  resetKey: string
  scopeActive: boolean
  searchStore: DataTableSearchStore
  onOpenEntry: (entry: AutomationHistoryEntry) => void
}) {
  const source = React.useMemo(
    (): DataTableSource<AutomationHistoryEntry> => ({
      body: { kind: "ready" },
      refreshing: false,
      resetKey,
      rows: entries,
    }),
    [entries, resetKey]
  )
  const definition = React.useMemo(
    () =>
      defineDataTable({
        ariaLabel: "Automation history",
        columns: historyColumnHelper.columns([
          historyColumnHelper.accessor(historyStatus, {
            id: "status",
            header: () => (
              <span className="sr-only sm:not-sr-only">Status</span>
            ),
            sortFn: "text",
            cell: ({ row }) => (
              <>
                <HistoryRowOpen entry={row.original} onOpen={onOpenEntry} />
                <RunStatusDot status={historyStatus(row.original)} />
              </>
            ),
            meta: dataTableColumnMeta(
              { width: { base: "2.5rem", sm: "7rem" } },
              {
                cellClassName: "px-2 sm:px-3",
                headerClassName: "px-2 sm:px-3",
              }
            ),
          }),
          historyColumnHelper.accessor("name", {
            id: "automation",
            header: "Automation",
            sortFn: "text",
            cell: ({ row }) => <HistoryAutomation entry={row.original} />,
            meta: dataTableColumnMeta({
              width: { base: "minmax(0,1fr)", md: "minmax(0,1.4fr)" },
            }),
          }),
          historyColumnHelper.accessor((entry) => entry.targets.length, {
            id: "targets",
            header: "Targets",
            sortFn: sortFn_basic,
            cell: ({ row }) => (
              <HistoryTargets
                counts={row.original.targetCounts}
                name={row.original.name}
                relayName={row.original.relayName}
                targets={row.original.targets}
              />
            ),
            meta: dataTableColumnMeta({ hideBelow: "lg", width: "11rem" }),
          }),
          historyColumnHelper.accessor("startedAt", {
            id: "started",
            header: "Started",
            sortFn: sortFn_basic,
            cell: ({ row }) => (
              <HistoryStarted entry={row.original} onOpen={onOpenEntry} />
            ),
            meta: dataTableColumnMeta({
              width: { base: "7.5rem" },
            }),
          }),
          historyColumnHelper.accessor("durationMs", {
            id: "duration",
            header: "Duration",
            sortFn: sortFn_basic,
            cell: ({ row }) => (
              <DataTableTextCell
                monospace
                value={
                  historyStatus(row.original) === "running"
                    ? "—"
                    : durationLabel(row.original.durationMs)
                }
              />
            ),
            meta: dataTableColumnMeta({ hideBelow: "xl", width: "8rem" }),
          }),
          historyColumnHelper.accessor("relayName", {
            id: "relay",
            header: "Runner",
            sortFn: "text",
            cell: ({ row }) => (
              <HistoryRunner
                relayId={row.original.relayId}
                relayName={row.original.relayName}
              />
            ),
            meta: dataTableColumnMeta({
              hideBelow: "xl",
              width: "minmax(10rem,0.8fr)",
            }),
          }),
          historyColumnHelper.display({
            id: "actions",
            header: () => <span className="sr-only">Actions</span>,
            enableSorting: false,
            cell: ({ row }) => <HistoryActions entry={row.original} />,
            // The whole cell sits above the row's open button, so a click
            // that misses the menu doesn't open the run instead.
            meta: dataTableColumnMeta(
              { width: { base: "2.5rem", sm: "3rem" } },
              {
                cellClassName: "relative z-10 justify-end px-1 sm:px-2",
                headerClassName: "px-1 sm:px-2",
              }
            ),
          }),
        ]),
        getRowClassName: () => "relative cursor-pointer",
        getRowId: historyRowKey,
        model: { initialState: historyTableInitialState },
        search: { fields: historySearchFields },
        virtualization: true,
      }),
    [onOpenEntry]
  )
  return (
    <DataTable
      definition={definition}
      emptyState={({ searchActive }) => (
        <DataTableEmptyState
          description={
            <span className="block max-w-sm">
              {scopeActive && !searchActive
                ? "Completed and attempted runs in this scope will appear here."
                : "Completed and attempted automation runs will appear here."}
            </span>
          }
          icon={
            <Play className="size-6 text-muted-foreground/45 light:text-muted-foreground/72" />
          }
          title={
            searchActive
              ? "No runs match your search"
              : scopeActive
                ? "No runs in this scope"
                : "No automation runs yet"
          }
        />
      )}
      searchStore={searchStore}
      source={source}
    />
  )
})

/**
 * Covers the whole row, so a click anywhere but the automation link, the
 * targets, or the start time opens the run. The row is `relative`, and those
 * cells sit above this button.
 */
const HistoryRowOpen = React.memo(function HistoryRowOpen({
  entry,
  onOpen,
}: {
  entry: AutomationHistoryEntry
  onOpen: (entry: AutomationHistoryEntry) => void
}) {
  const timeZone = useBrowserTimeZone()
  return (
    <button
      type="button"
      aria-label={
        entry.kind === "schedule"
          ? `View ${entry.name} run from ${timestampLabel(new Date(entry.startedAt), timeZone)} details`
          : `View the sync from ${entry.name}`
      }
      className="absolute inset-0 outline-none focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-inset"
      onClick={() => onOpen(entry)}
    />
  )
})

const HistoryAutomation = React.memo(function HistoryAutomation({
  entry,
}: {
  entry: AutomationHistoryEntry
}) {
  const Icon = entry.kind === "schedule" ? ListTodo : FolderSync
  const meta =
    entry.kind === "schedule"
      ? `Schedule · r${entry.run.revision}`
      : entry.run.status === "error"
        ? entry.run.message
        : [
            `Sync · ${syncTriggerLabel[entry.run.trigger]}`,
            entry.run.changedCount === 0
              ? "up to date"
              : `${entry.run.changedCount} ${entry.run.changedCount === 1 ? "file" : "files"} updated`,
            entry.run.message,
          ]
            .filter(Boolean)
            .join(" · ")
  return (
    <Link
      to={
        entry.kind === "schedule"
          ? "/automations/schedules"
          : "/automations/sync"
      }
      search={automationScope}
      className="group/automation-link relative z-10 flex max-w-full min-w-0 rounded-md outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
    >
      <IdentityName
        icon={<Icon className="size-4" aria-hidden="true" />}
        meta={meta}
        name={entry.name}
        nameClassName="transition-colors group-hover/automation-link:text-primary-ink"
      />
    </Link>
  )
})

const HistoryRunner = React.memo(function HistoryRunner({
  relayId,
  relayName,
}: {
  relayId: string | null
  relayName: string
}) {
  if (relayId === null) return <span className="type-meta">{relayName}</span>
  return (
    <Link
      to="/relay/$relayId"
      params={{ relayId }}
      className="group/relay-link relative z-10 flex max-w-full min-w-0 rounded-md outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
    >
      <InstanceCard
        instance={{ id: relayId, kind: "relay", relayId }}
        meta={relayId}
        metaClassName="font-mono"
        name={relayName}
        nameClassName="transition-colors group-hover/relay-link:text-primary-ink"
        showFavorite={false}
      />
    </Link>
  )
})

const HistoryActions = React.memo(function HistoryActions({
  entry,
}: {
  entry: AutomationHistoryEntry
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          size="icon-sm"
          variant="ghost"
          aria-label={`More actions for ${entry.name}`}
        >
          <EllipsisVertical />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-44">
        <CopyIdentifierMenuItem label="Run ID" value={entry.run.id} />
        {entry.kind === "schedule" ? (
          <CopyIdentifierMenuItem
            label="Schedule ID"
            value={entry.run.scheduleId}
          />
        ) : (
          <CopyIdentifierMenuItem label="Sync ID" value={entry.run.syncId} />
        )}
        {entry.relayId !== null && (
          <CopyIdentifierMenuItem label="Relay ID" value={entry.relayId} />
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  )
})

// Positioned so its full date shows on hover above the row's open button; a
// click still opens the run.
const HistoryStarted = React.memo(function HistoryStarted({
  entry,
  onOpen,
}: {
  entry: AutomationHistoryEntry
  onOpen: (entry: AutomationHistoryEntry) => void
}) {
  return (
    <span className="relative min-w-0" onClick={() => onOpen(entry)}>
      <RelativeTime
        className="type-meta block text-foreground"
        timestamp={entry.startedAt}
      />
    </span>
  )
})

const HistoryTargets = React.memo(function HistoryTargets({
  counts,
  name,
  relayName,
  targets,
}: {
  counts: InstanceKindCountValues
  name: string
  relayName: string
  targets: ReadonlyArray<HistoryTarget>
}) {
  const [open, setOpen] = React.useState(false)
  const close = React.useCallback(() => setOpen(false), [])
  return (
    <DrawerPopover open={open} onOpenChange={setOpen}>
      <DrawerPopoverTrigger asChild>
        <button
          type="button"
          aria-label={`${targets.length} ${targets.length === 1 ? "target" : "targets"} for ${name}`}
          className="type-meta relative z-10 -mx-1.5 flex h-8 min-w-0 items-center gap-3 rounded-md px-1.5 text-muted-foreground transition-colors outline-none hover:bg-muted/55 focus-visible:ring-2 focus-visible:ring-ring/40 data-[state=open]:bg-muted/55"
        >
          {targets.some(
            (target) => target.platform || target.kind === "all"
          ) ? (
            <span className="text-foreground">
              {targets.some((target) => target.platform)
                ? "Kiln"
                : "All instances"}
              {targets.length > 1 ? ` + ${targets.length - 1}` : ""}
            </span>
          ) : (
            <InstanceKindCounts counts={counts} />
          )}
        </button>
      </DrawerPopoverTrigger>
      <DrawerPopoverContent
        title="Targets"
        aria-label="Targets"
        align="start"
        sideOffset={6}
        className="w-72 max-w-[calc(100vw-1rem)] overflow-hidden p-0"
      >
        <HistoryTargetPicker
          relayName={relayName}
          targets={targets}
          onNavigate={close}
        />
      </DrawerPopoverContent>
    </DrawerPopover>
  )
})

const noSelectedTargets: ReadonlySet<string> = new Set()

const HistoryTargetPicker = React.memo(function HistoryTargetPicker({
  relayName,
  targets,
  onNavigate,
}: {
  relayName: string
  targets: ReadonlyArray<HistoryTarget>
  onNavigate: () => void
}) {
  const navigate = useNavigate()
  const { data: servers } = useQuery({
    ...relaySnapshotQueryOptions(),
    select: selectHistoryTargetServers,
  })
  const items = React.useMemo(
    () =>
      targets.map((target) =>
        historyTargetPickerItem(target, servers, relayName)
      ),
    [relayName, servers, targets]
  )
  const select = React.useCallback(
    (item: AnyInstancePickerItem) => {
      onNavigate()
      void navigate({ href: historyTargetHref(item.identity) })
    },
    [navigate, onNavigate]
  )
  return (
    <InstancePickerContent
      ariaLabel="Targets"
      emptyMessage="No targets"
      favoritesFilter={false}
      includeKindGroups={false}
      items={items}
      selectedKeys={noSelectedTargets}
      onSelect={select}
    />
  )
})

function historyTargetPickerItem(
  target: HistoryTarget,
  servers: ReadonlyMap<string, HistoryTargetServer> | undefined,
  runRelayName: string
): AnyInstancePickerItem {
  if (target.kind === "volume" || target.kind === "all") {
    return targetPickerItem({
      id: target.id,
      key: `${target.kind}:${target.relayId}:${target.id}`,
      kind: target.kind,
      name: target.name,
      relayId: target.relayId,
      relayName: target.relayName ?? runRelayName,
    })
  }
  const server =
    target.kind === "server"
      ? servers?.get(`${target.relayId}:${target.id}`)
      : undefined
  const relayName = server?.relayName ?? target.relayName ?? runRelayName
  const kindLabel =
    target.kind === "server"
      ? "Game Server"
      : target.kind === "database"
        ? "Database"
        : target.kind === "app"
          ? "App"
          : target.platform
            ? "Kiln"
            : "Relay"
  return {
    identity:
      target.kind === "server"
        ? {
            brickId: server?.brickId,
            id: target.id,
            implementation: server?.implementation,
            kind: "server",
            relayId: target.relayId,
          }
        : target.kind === "relay"
          ? {
              id: target.relayId,
              kind: "relay",
              platform: target.platform,
              relayId: target.relayId,
              source: "fleet",
            }
          : { id: target.id, kind: target.kind, relayId: target.relayId },
    key: `${target.kind}:${target.relayId}:${target.id}`,
    meta: target.platform
      ? `On ${relayName}`
      : target.kind === "relay"
        ? "Relay"
        : `${server?.implementation ?? kindLabel} · ${relayName}`,
    name: server?.name ?? target.name,
    searchText: `${kindLabel} ${relayName} ${target.id}`,
  }
}

// Each workspace route takes the instance's ID. A volume has no page of its
// own: its Relay's Volumes lists it.
function historyTargetHref(identity: AnyInstancePickerItem["identity"]) {
  if (identity.kind === "volume") {
    return `/relay/${encodeURIComponent(identity.relayId)}/volumes`
  }
  if (identity.kind === "group") return "/automations/history"
  if (identity.kind === "server") {
    return `/server/${encodeURIComponent(identity.id)}`
  }
  if (identity.kind === "database") {
    return `/db/${encodeURIComponent(identity.id)}`
  }
  if (identity.kind === "app") return `/app/${encodeURIComponent(identity.id)}`
  if (identity.kind === "tunnel") {
    return `/tunnel/${encodeURIComponent(identity.id)}`
  }
  if (identity.platform) return "/kiln/info"
  return `/relay/${encodeURIComponent(identity.relayId)}`
}

interface HistoryTargetServer {
  brickId?: string
  implementation: string
  name: string
  relayName: string
}

function selectHistoryTargetServers(snapshot: RelaySnapshot) {
  return new Map<string, HistoryTargetServer>(
    snapshot.instances.map((instance) => [
      `${instance.relayId}:${instance.id}`,
      {
        brickId: instance.brickId,
        implementation: instance.implementation,
        name: instance.name,
        relayName: instance.relayName,
      },
    ])
  )
}

function selectHistoryRelayNames(options: Array<ScheduleOption>) {
  return new Map(options.map((option) => [option.relayId, option.relayName]))
}

function historyStatus(entry: AutomationHistoryEntry): ScheduleRun["status"] {
  if (entry.kind === "schedule") return entry.run.status
  return entry.run.status === "success" ? "succeeded" : "failed"
}

const ScheduleRunDialog = React.memo(function ScheduleRunDialog({
  run,
  onClose,
}: {
  run: ScheduleHistoryRun | null
  onClose: () => void
}) {
  const actionsById = React.useMemo(
    () => new Map(run?.definitionActions.map((action) => [action.id, action])),
    [run]
  )

  return (
    <Dialog open={run !== null} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="grid max-h-[min(90dvh,52rem)] grid-rows-[auto_minmax(0,1fr)] gap-0 overflow-hidden p-0 sm:max-w-3xl">
        {run ? (
          <>
            <DialogHeader className="border-b px-5 py-4 pr-12">
              <div className="flex items-start gap-3">
                <RunResultIcon
                  status={run.status}
                  className="mt-0.5 size-5 shrink-0"
                />
                <div className="min-w-0">
                  <DialogTitle className="truncate text-base">
                    {run.scheduleName}
                  </DialogTitle>
                  <DialogDescription className="mt-1">
                    Run details and ordered action audit history
                  </DialogDescription>
                </div>
              </div>
            </DialogHeader>

            <div className="min-h-0 overflow-y-auto">
              <section className="grid gap-px border-b bg-border sm:grid-cols-2 lg:grid-cols-4">
                <RunMetadataItem
                  label="Status"
                  value={runStatusLabel(run.status)}
                />
                <RunMetadataItem
                  label="Started"
                  value={timestampLabel(new Date(run.startedAt))}
                  detail={<RelativeTimeText date={new Date(run.startedAt)} />}
                />
                <RunMetadataItem
                  label="Duration"
                  value={
                    run.status === "running"
                      ? "In progress"
                      : durationLabel(run.finishedAt - run.startedAt)
                  }
                />
                <RunMetadataItem
                  label="Runner"
                  value={run.relayId ?? "Hearth"}
                  mono={run.relayId !== null}
                />
              </section>

              <section className="border-b px-5 py-4">
                <h3 className="text-xs font-semibold">Run metadata</h3>
                <dl className="type-meta mt-3 grid gap-x-6 gap-y-3 sm:grid-cols-2">
                  <RunMetadataRow label="Run ID" value={run.id} mono />
                  <RunMetadataRow
                    label="Schedule ID"
                    value={run.scheduleId}
                    mono
                  />
                  <RunMetadataRow
                    label="Revision"
                    value={`r${run.revision}`}
                    mono
                  />
                  <RunMetadataRow
                    label="Scheduled for"
                    value={fullTimestampLabel(new Date(run.scheduledAt))}
                  />
                  <RunMetadataRow
                    label="Completed"
                    value={
                      run.status === "running"
                        ? "Not completed"
                        : fullTimestampLabel(new Date(run.finishedAt))
                    }
                  />
                  <RunMetadataRow
                    label="Targets"
                    value={`${run.targetRuns.length}`}
                    mono
                  />
                </dl>
              </section>

              {run.sequenceAttempts.length > 0 ? (
                <section className="border-b px-5 py-4">
                  <div className="flex items-center justify-between gap-4">
                    <div>
                      <h3 className="text-xs font-semibold">
                        Sequence activity
                      </h3>
                      <p className="type-meta mt-0.5 text-muted-foreground">
                        Waits pause the sequence once between target actions.
                      </p>
                    </div>
                    <Badge variant="outline" className="type-meta font-mono">
                      {run.sequenceAttempts.length} attempts
                    </Badge>
                  </div>
                  <div className="mt-4 overflow-hidden rounded-lg border bg-background/35">
                    <ActionAttemptAudit
                      actionsById={actionsById}
                      attempts={run.sequenceAttempts}
                    />
                  </div>
                </section>
              ) : null}

              <section className="px-5 py-4">
                <div className="flex items-center justify-between gap-4">
                  <div>
                    <h3 className="text-xs font-semibold">Target activity</h3>
                    <p className="type-meta mt-0.5 text-muted-foreground">
                      Actions appear in the order they ran on each target.
                    </p>
                  </div>
                  <Badge variant="outline" className="type-meta font-mono">
                    {run.targetRuns.reduce(
                      (count, targetRun) => count + targetRun.attempts.length,
                      0
                    )}{" "}
                    attempts
                  </Badge>
                </div>

                {run.targetRuns.length === 0 ? (
                  <div className="mt-4 rounded-lg border border-dashed px-4 py-8 text-center text-xs text-muted-foreground">
                    No targets were attempted for this run.
                  </div>
                ) : (
                  <div className="mt-4 space-y-3">
                    {run.targetRuns.map((targetRun) => (
                      <TargetRunAudit
                        key={targetRun.id}
                        actionsById={actionsById}
                        run={targetRun}
                      />
                    ))}
                  </div>
                )}
              </section>
            </div>
          </>
        ) : null}
      </DialogContent>
    </Dialog>
  )
})

function RunMetadataItem({
  label,
  value,
  detail,
  mono = false,
}: {
  label: string
  value: string
  detail?: React.ReactNode
  mono?: boolean
}) {
  return (
    <div className="min-w-0 bg-background px-5 py-3.5">
      <p className="type-technical-label text-muted-foreground">{label}</p>
      <p
        className={`mt-1 truncate text-xs font-medium text-foreground ${mono ? "font-mono" : ""}`}
        title={value}
      >
        {value}
      </p>
      {detail ? (
        <p className="type-meta mt-0.5 text-muted-foreground">{detail}</p>
      ) : null}
    </div>
  )
}

function RunMetadataRow({
  label,
  value,
  mono = false,
}: {
  label: string
  value: string
  mono?: boolean
}) {
  return (
    <div className="min-w-0">
      <dt className="text-muted-foreground">{label}</dt>
      <dd
        className={`type-meta mt-0.5 truncate text-foreground ${mono ? "font-mono" : ""}`}
        title={value}
      >
        {value}
      </dd>
    </div>
  )
}

function TargetRunAudit({
  actionsById,
  run,
}: {
  actionsById: ReadonlyMap<string, ScheduleAction>
  run: ScheduleHistoryRun["targetRuns"][number]
}) {
  return (
    <article className="overflow-hidden rounded-lg border bg-background/35">
      <header className="flex items-center gap-3 border-b bg-muted/15 px-3 py-2.5">
        <TargetIcon
          kind={run.target.kind}
          className="size-3.5 shrink-0 text-muted-foreground"
        />
        <div className="min-w-0 flex-1">
          <p className="truncate text-xs font-semibold">
            {run.target.kind === "relay" ? "Kiln" : run.target.name}
          </p>
          {run.target.kind !== "relay" && (
            <p className="type-meta truncate font-mono text-muted-foreground">
              {scheduleTargetKindLabel(run.target.kind)} · {run.target.id}
            </p>
          )}
        </div>
        <span className="type-meta text-muted-foreground">
          {durationLabel(run.finishedAt - run.startedAt)}
        </span>
        <RunResultIcon status={run.status} className="size-4 shrink-0" />
      </header>
      {run.error ? (
        <p className="type-meta border-b border-destructive/20 bg-destructive/5 px-3 py-2 text-destructive light:bg-destructive/10">
          {run.error}
        </p>
      ) : null}
      {run.attempts.length === 0 ? (
        <p className="type-meta px-3 py-4 text-muted-foreground">
          No actions were attempted.
        </p>
      ) : (
        <ActionAttemptAudit actionsById={actionsById} attempts={run.attempts} />
      )}
    </article>
  )
}

function ActionAttemptAudit({
  actionsById,
  attempts,
}: {
  actionsById: ReadonlyMap<string, ScheduleAction>
  attempts: ReadonlyArray<ScheduleHistoryRun["sequenceAttempts"][number]>
}) {
  return (
    <ol className="divide-y divide-border/70">
      {attempts.map((attempt, index) => {
        const action = actionsById.get(attempt.actionId)
        return (
          <li key={attempt.id} className="flex gap-3 px-3 py-3">
            <span className="type-meta relative mt-0.5 grid size-6 shrink-0 place-items-center rounded-full border bg-background font-mono text-muted-foreground">
              {index + 1}
            </span>
            <ActionIcon
              type={attempt.actionType}
              className="mt-1 size-3.5 shrink-0 text-primary-ink"
            />
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                <p className="type-card-title">
                  {actionLabel(attempt.actionType)}
                </p>
                <AttemptStatus status={attempt.status} />
              </div>
              <p className="type-meta mt-0.5 truncate font-mono text-muted-foreground">
                {actionAuditSummary(action, attempt.actionId)}
              </p>
              <p className="type-meta mt-1 text-muted-foreground">
                {timestampLabel(new Date(attempt.startedAt))} ·{" "}
                {durationLabel(attempt.finishedAt - attempt.startedAt)}
              </p>
              {attempt.error ? (
                <p className="type-meta mt-2 rounded-md border border-destructive/20 bg-destructive/5 px-2.5 py-2 text-destructive light:bg-destructive/10">
                  {attempt.error}
                </p>
              ) : null}
              {attempt.result ? (
                <CommandResult result={attempt.result} />
              ) : null}
            </div>
          </li>
        )
      })}
    </ol>
  )
}

function AttemptStatus({
  status,
}: {
  status: ScheduleHistoryRun["targetRuns"][number]["attempts"][number]["status"]
}) {
  const succeeded = status === "succeeded"
  const failed = status === "failed" || status === "interrupted"
  // It may have run; nothing runs it again.
  const unknown = status === "unknown"
  return (
    <span
      className={`type-label inline-flex items-center gap-1 capitalize ${succeeded ? "text-emerald-400" : failed ? "text-destructive" : unknown ? "text-amber-300" : "text-muted-foreground"}`}
    >
      {succeeded ? (
        <Check className="size-3" />
      ) : failed ? (
        <X className="size-3" />
      ) : unknown ? (
        <CircleHelp className="size-3" />
      ) : (
        <CirclePause className="size-3" />
      )}
      {status.replaceAll("_", " ")}
    </span>
  )
}

// What a command run in a container printed, and how it exited.
function CommandResult({
  result,
}: {
  result: NonNullable<
    ScheduleHistoryRun["targetRuns"][number]["attempts"][number]["result"]
  >
}) {
  return (
    <div className="mt-2 min-w-0">
      <p className="type-meta text-muted-foreground">
        {result.exitCode === null
          ? "Exit code unknown"
          : `Exit code ${result.exitCode}`}
        {result.truncated ? " · showing the end of its output" : ""}
      </p>
      {result.output ? (
        <pre className="type-meta mt-1 max-h-48 overflow-auto rounded-md border bg-muted/40 px-2.5 py-2 font-mono break-all whitespace-pre-wrap">
          {result.output}
        </pre>
      ) : null}
    </div>
  )
}

function ScheduleEditorDialog({
  mode,
  options,
  storage,
  onClose,
  onSaved,
}: {
  mode: EditorMode
  options: ReadonlyArray<ScheduleOption>
  storage: ReadonlyArray<BackupStorage>
  onClose: () => void
  onSaved: (scheduleId: string) => void
}) {
  const queryClient = useQueryClient()
  const existing = mode.kind === "edit" ? mode.schedule : null
  const kiln = existing ? kilnAutomation(existing) : undefined
  const permissionKey = mode.kind === "create" ? "canCreate" : "canUpdate"
  // Volumes are their Relays' to list, asked for only while editing.
  const { data: volumeOptions } = useQuery({
    ...scheduleVolumeOptionsQueryOptions(),
    notifyOnChangeProps: ["data"],
  })
  const editorOptions = React.useMemo(() => {
    const referenced = new Set(existing?.targets.map(scheduleTargetKey) ?? [])
    return withVolumeOptions(options, volumeOptions).filter(
      (option) => option.available || referenced.has(scheduleTargetKey(option))
    )
  }, [existing, options, volumeOptions])
  const appVolumes = React.useMemo(
    () => readAppVolumes(volumeOptions),
    [volumeOptions]
  )
  const timeZone = useBrowserTimeZone()
  const [name, setName] = React.useState(existing?.name ?? "")
  // A new schedule runs daily at the viewer's midnight.
  const [cron, setCron] = React.useState(() =>
    existing
      ? normalizeScheduleCron(existing.cron)
      : (schedulePresetCron(
          { kind: "daily", minutes: 0 },
          timeZone,
          Date.now()
        ) ?? "0 0 * * *")
  )
  const [enabled, setEnabled] = React.useState(existing?.enabled ?? true)
  const [continueOnFailure, setContinueOnFailure] = React.useState(
    existing?.continueOnFailure ?? false
  )
  const { tags } = useTags()
  const [tagIds, setTagIds] = React.useState<string[]>(existing?.tagIds ?? [])
  const taggedIds = React.useMemo(
    () =>
      new Set(
        tags
          .filter((t) => tagIds.includes(t.id))
          .flatMap((t) => resourceMembers(t).map((m) => m.instanceId))
      ),
    [tags, tagIds]
  )
  const editedTargets = React.useRef(!!existing)
  const [selectedTargets, setSelectedTargets] = React.useState(() => {
    if (existing) return new Set(existing.directKeys)
    const selectable = editorOptions.filter((option) => option[permissionKey])
    const onlyTarget =
      selectable.length === 1 && !tags.length ? selectable[0] : undefined
    return new Set(onlyTarget ? [scheduleTargetKey(onlyTarget)] : [])
  })
  const [actions, setActions] = React.useState<Array<ScheduleActionDraft>>(
    existing?.actions ?? []
  )
  const cronSummary = React.useMemo(
    () => cronDescription(cron, timeZone),
    [cron, timeZone]
  )
  const timingNote = React.useMemo(() => {
    if (!kiln) return null
    const issue = cronSummary === null ? null : systemTimingIssue(kiln, cron)
    return issue
      ? { text: issue, invalid: true }
      : { text: systemTimingBounds(kiln), invalid: false }
  }, [kiln, cron, cronSummary])
  const selectedOptions = React.useMemo(
    () =>
      editorOptions.filter(
        (option) =>
          selectedTargets.has(scheduleTargetKey(option)) ||
          taggedIds.has(option.id)
      ),
    [editorOptions, selectedTargets, taggedIds]
  )
  const completeActions = React.useMemo(() => {
    const selectedTargetKeys = new Set(
      selectedOptions.map((option) => scheduleTargetKey(option))
    )
    const complete: Array<ScheduleAction> = []
    for (const action of actions) {
      if (!isCompleteScheduleAction(action)) continue
      // Marked as Hearth saves it, so what's checked here is what runs.
      const [scoped] = scheduleActionsForSave([
        action.type === "wait" || action.targetKeys === undefined
          ? action
          : {
              ...action,
              targetKeys: action.targetKeys.filter((key) =>
                selectedTargetKeys.has(key)
              ),
            },
      ])
      if (!scoped) continue
      complete.push(
        scoped.type === "console_command"
          ? { ...scoped, services: commandServices(scoped, selectedOptions) }
          : scoped
      )
    }
    return complete
  }, [actions, selectedOptions])
  const actionSelectionValid = completeActions.every((action) =>
    scheduleActionPermitted(action, selectedOptions, permissionKey)
  )
  const executionIssue = scheduleExecutionIssue(
    completeActions,
    selectedOptions
  )
  const canSave =
    !executionIssue &&
    !timingNote?.invalid &&
    name.trim().length > 0 &&
    cronSummary !== null &&
    (selectedOptions.length > 0 || tagIds.length > 0) &&
    (!tagIds.length || supportsTagTargets(completeActions)) &&
    selectedOptions.every((option) => option.available) &&
    selectedOptions.every((option) => option[permissionKey]) &&
    actions.length > 0 &&
    actions.length === completeActions.length &&
    completeActions.every(scheduleActionIsConfigured) &&
    completeActions.every((action) =>
      commandServicesChosen(action, selectedOptions)
    ) &&
    actionSelectionValid

  const mutation = useMutation({
    mutationFn: async () => {
      const data = {
        tagIds,
        directKeys: [...selectedTargets],
        actions: completeActions,
        continueOnFailure,
        cron,
        enabled,
        name,
        // Only what names it: Hearth takes no other keys of a target.
        targets: selectedOptions.map(({ id, kind, name, relayId }) => ({
          id,
          kind,
          name,
          relayId,
        })),
      }
      return existing
        ? updateSchedule({
            data: { ...data, id: existing.id, revision: existing.revision },
          })
        : createSchedule({ data })
    },
    onSuccess: (schedule) => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.instanceTags })
      upsertScheduleCache(queryClient, schedule)
      // A volume is among the schedule options only once a schedule names
      // it, and the options say what may be run or edited.
      if (schedule?.targets.some((target) => target.kind === "volume")) {
        void queryClient.invalidateQueries({
          queryKey: queryKeys.schedules.options,
        })
      }
      showToast({
        message: existing ? "Schedule updated" : "Schedule created",
        type: "success",
      })
      if (schedule) onSaved(schedule.id)
    },
    onError: (cause) =>
      showToast({
        message: errorMessage(cause, "The schedule could not be saved"),
        type: "error",
      }),
  })

  const addAction = React.useCallback(() => {
    setActions((current) => [
      ...current,
      { id: crypto.randomUUID(), type: null },
    ])
  }, [])
  const updateAction = React.useCallback((next: ScheduleActionDraft) => {
    setActions((current) =>
      current.map((item) => (item.id === next.id ? next : item))
    )
  }, [])
  const moveEditorAction = React.useCallback(
    (actionId: string, direction: -1 | 1) => {
      setActions((current) => {
        const index = current.findIndex((action) => action.id === actionId)
        return index < 0 ? current : moveAction(current, index, direction)
      })
    },
    []
  )
  const reorderEditorAction = React.useCallback(
    (actionId: string, targetId: string) => {
      setActions((current) => reorderAction(current, actionId, targetId))
    },
    []
  )
  const removeAction = React.useCallback((actionId: string) => {
    setActions((current) => current.filter((action) => action.id !== actionId))
  }, [])
  const toggleTargets = React.useCallback(
    (keys: ReadonlyArray<string>, checked: boolean) => {
      editedTargets.current = true
      setSelectedTargets((current) => {
        const next = new Set(current)
        for (const key of keys) {
          if (checked) next.add(key)
          else next.delete(key)
        }
        return next
      })
    },
    []
  )

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="grid h-[min(90dvh,56rem)] max-h-none grid-rows-[auto_minmax(0,1fr)] gap-4 overflow-hidden sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>
            {kiln
              ? "Edit Kiln automation"
              : existing
                ? "Edit schedule"
                : "Create schedule"}
          </DialogTitle>
          {kiln ? (
            <DialogDescription>
              {kiln.description} Kiln runs it, so only when it runs can change,
              and it can be turned off.
            </DialogDescription>
          ) : (
            <DialogDescription className="sr-only">
              Configure when this schedule runs, which targets it applies to,
              and the actions it performs.
            </DialogDescription>
          )}
        </DialogHeader>

        <form
          onSubmit={(event) => {
            // A form action would reset the pickers before the save settles.
            event.preventDefault()
            if (canSave && !mutation.isPending) mutation.mutate()
          }}
          className="grid min-h-0 grid-rows-[minmax(0,1fr)_auto] gap-5"
        >
          <ScheduleEditorFields
            locked={Boolean(kiln)}
            timingNote={timingNote}
            liveTags={{
              ids: tagIds,
              onChange: (next) => {
                if (next.length && !editedTargets.current)
                  setSelectedTargets(new Set())
                setTagIds(next)
              },
            }}
            tags={
              executionIssue ? (
                <p role="alert" className="type-support text-destructive">
                  {executionIssue}
                </p>
              ) : tagIds.length ? (
                <p className="type-support max-h-14 overflow-auto text-muted-foreground">
                  {!completeActions.length ||
                  supportsTagTargets(completeActions)
                    ? taggedIds.size
                      ? "Matched by tag · " +
                        selectedOptions
                          .filter((o) => taggedIds.has(o.id))
                          .map((o) => o.name)
                          .join(", ")
                      : "Waiting for tagged instances"
                    : "Choose a live local backup, start, stop or restart step for all targets."}
                </p>
              ) : null
            }
            actionSelectionValid={actionSelectionValid}
            actions={actions}
            appVolumes={appVolumes}
            continueOnFailure={continueOnFailure}
            cron={cron}
            cronSummary={cronSummary}
            name={name}
            options={editorOptions}
            permissionKey={permissionKey}
            selectedOptions={selectedOptions}
            selectedOptionsCount={selectedOptions.length}
            selectedTargets={selectedTargets}
            storage={storage}
            onActionAdd={addAction}
            onActionChange={updateAction}
            onActionMove={moveEditorAction}
            onActionRemove={removeAction}
            onActionReorder={reorderEditorAction}
            onContinueOnFailureChange={setContinueOnFailure}
            onCronChange={setCron}
            onNameChange={setName}
            onTargetToggle={toggleTargets}
          />

          <DialogFooter className="flex-row flex-nowrap items-center">
            <Button
              aria-label={`Schedule is ${enabled ? "enabled" : "disabled"}. Click to ${enabled ? "disable" : "enable"}.`}
              aria-pressed={enabled}
              className={`mr-auto ${enabled ? "border-emerald-500/35 bg-emerald-500/10 text-emerald-400 hover:bg-emerald-500/15 hover:text-emerald-300 light:bg-emerald-500/20 light:text-emerald-700 light:hover:bg-emerald-500/30 light:hover:text-emerald-700" : "text-muted-foreground"}`}
              size="sm"
              type="button"
              variant="outline"
              onClick={() => setEnabled((current) => !current)}
            >
              {enabled ? (
                <CircleCheck className="size-3.5" />
              ) : (
                <CirclePause className="size-3.5" />
              )}
              {enabled ? "Enabled" : "Disabled"}
            </Button>
            <div className="ml-auto flex items-center gap-2">
              <Button
                size="sm"
                type="button"
                variant="outline"
                onClick={onClose}
              >
                Cancel
              </Button>
              <Button
                size="sm"
                type="submit"
                disabled={!canSave || mutation.isPending}
              >
                {mutation.isPending ? (
                  <LoaderCircle className="size-3.5 animate-spin" />
                ) : (
                  <Check className="size-3.5" />
                )}
                {existing ? "Save changes" : "Create schedule"}
              </Button>
            </div>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

const ScheduleEditorFields = React.memo(function ScheduleEditorFields({
  locked,
  timingNote,
  tags,
  liveTags,
  actionSelectionValid,
  actions,
  appVolumes,
  continueOnFailure,
  cron,
  cronSummary,
  name,
  options,
  permissionKey,
  selectedOptions,
  selectedOptionsCount,
  selectedTargets,
  storage,
  onActionAdd,
  onActionChange,
  onActionMove,
  onActionRemove,
  onActionReorder,
  onContinueOnFailureChange,
  onCronChange,
  onNameChange,
  onTargetToggle,
}: {
  locked: boolean
  timingNote: { readonly text: string; readonly invalid: boolean } | null
  tags: React.ReactNode
  liveTags: LiveTags
  actionSelectionValid: boolean
  actions: ReadonlyArray<ScheduleActionDraft>
  appVolumes: AppVolumes
  continueOnFailure: boolean
  cron: string
  cronSummary: string | null
  name: string
  options: ReadonlyArray<ScheduleOption>
  permissionKey: "canCreate" | "canUpdate"
  selectedOptions: ReadonlyArray<ScheduleOption>
  selectedOptionsCount: number
  selectedTargets: ReadonlySet<string>
  storage: ReadonlyArray<BackupStorage>
  onActionAdd: () => void
  onActionChange: (action: ScheduleActionDraft) => void
  onActionMove: (actionId: string, direction: -1 | 1) => void
  onActionRemove: (actionId: string) => void
  onActionReorder: (actionId: string, targetId: string) => void
  onContinueOnFailureChange: (continueOnFailure: boolean) => void
  onCronChange: React.Dispatch<React.SetStateAction<string>>
  onNameChange: React.Dispatch<React.SetStateAction<string>>
  onTargetToggle: (keys: ReadonlyArray<string>, checked: boolean) => void
}) {
  return (
    <div className="grid min-h-0 grid-rows-[auto_auto_minmax(0,1fr)] gap-5">
      <ScheduleDetailsFields
        cron={cron}
        cronSummary={cronSummary}
        locked={locked}
        name={name}
        timingNote={timingNote}
        onCronChange={onCronChange}
        onNameChange={onNameChange}
      />
      {/* What a Kiln automation does and targets is Kiln's. */}
      <fieldset disabled={locked} className="contents">
        <EditorSection
          aside={
            <span className="type-code text-muted-foreground">
              {selectedOptionsCount} selected
            </span>
          }
          title="Targets"
        >
          <ScheduleTargetSelector
            liveTags={liveTags}
            options={options}
            permissionKey={permissionKey}
            selectedTargets={selectedTargets}
            onToggle={onTargetToggle}
          />
          {tags}
          {selectedOptions.some((option) => !option.available) ? (
            <p className="type-meta mt-2 text-destructive" role="alert">
              Remove unavailable targets before saving this schedule.
            </p>
          ) : null}
        </EditorSection>
        <EditorSection
          className="grid min-h-0 grid-rows-[auto_minmax(0,1fr)]"
          contentClassName="grid min-h-0 grid-rows-[minmax(0,1fr)_auto]"
          aside={
            locked ? null : (
              <div className="flex items-center gap-3">
                <Tooltip>
                  <TooltipTrigger asChild>
                    <label className="type-meta flex cursor-pointer items-center gap-2 text-muted-foreground">
                      <Switch
                        checked={continueOnFailure}
                        onCheckedChange={onContinueOnFailureChange}
                      />
                      Continue on failure
                    </label>
                  </TooltipTrigger>
                  <TooltipContent>
                    Run the remaining actions even if one fails or times out
                  </TooltipContent>
                </Tooltip>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={onActionAdd}
                >
                  <Plus className="size-3.5" />
                  Add Action
                </Button>
              </div>
            )
          }
          title="Actions"
        >
          <ScheduleActionsEditor
            actions={actions}
            appVolumes={appVolumes}
            hideHeader
            permissionKey={permissionKey}
            selectedOptions={selectedOptions}
            storage={storage}
            onChange={onActionChange}
            onMove={onActionMove}
            onRemove={onActionRemove}
            onReorder={onActionReorder}
          />
          <ScheduleActionValidationMessage
            actions={actions}
            valid={actionSelectionValid}
          />
        </EditorSection>
      </fieldset>
    </div>
  )
})

function ScheduleActionValidationMessage({
  actions,
  valid,
}: {
  actions: ReadonlyArray<ScheduleActionDraft>
  valid: boolean
}) {
  return actions.some((action) => action.type !== null) && !valid ? (
    <p className="type-meta mt-2 text-destructive" role="alert">
      You do not have permission to configure one or more selected actions.
    </p>
  ) : null
}

type TimingDraft = {
  day: number
  kind: SchedulePresetKind | "custom"
  minute: number
  minutes: number
  weekday: number
}

function timingDraft(cron: string, timeZone: string): TimingDraft {
  const preset = schedulePresetFromCron(cron, timeZone, Date.now())
  return {
    day: preset?.kind === "monthly" ? preset.day : 1,
    kind: preset?.kind ?? "custom",
    minute: preset?.kind === "hourly" ? preset.minute : 0,
    minutes: preset && preset.kind !== "hourly" ? preset.minutes : 0,
    weekday: preset?.kind === "weekly" ? preset.weekday : 1,
  }
}

/** The UTC cron a draft's preset saves, or null for a custom cron. */
function timingDraftCron(draft: TimingDraft, timeZone: string) {
  const now = Date.now()
  switch (draft.kind) {
    case "custom":
      return null
    case "hourly":
      return schedulePresetCron(
        { kind: "hourly", minute: draft.minute },
        timeZone,
        now
      )
    case "daily":
      return schedulePresetCron(
        { kind: "daily", minutes: draft.minutes },
        timeZone,
        now
      )
    case "weekly":
      return schedulePresetCron(
        { kind: "weekly", minutes: draft.minutes, weekday: draft.weekday },
        timeZone,
        now
      )
    case "monthly":
      return schedulePresetCron(
        { day: draft.day, kind: "monthly", minutes: draft.minutes },
        timeZone,
        now
      )
  }
}

const weekdays = [1, 2, 3, 4, 5, 6, 0] as const
const monthDays = Array.from({ length: scheduleMonthDays }, (_, index) =>
  String(index + 1)
)

function timeInputValue(minutes: number) {
  return `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`
}

function timeInputMinutes(value: string) {
  const match = /^(\d{2}):(\d{2})/u.exec(value)
  return match ? Number(match[1]) * 60 + Number(match[2]) : null
}

const ScheduleDetailsFields = React.memo(function ScheduleDetailsFields({
  cron,
  cronSummary,
  locked,
  name,
  timingNote,
  onCronChange,
  onNameChange,
}: {
  cron: string
  cronSummary: string | null
  /** Kiln's own automation, whose name stays Kiln's. */
  locked: boolean
  name: string
  /** A Kiln automation's timing bounds, or why the timing is outside them. */
  timingNote: { readonly text: string; readonly invalid: boolean } | null
  onCronChange: React.Dispatch<React.SetStateAction<string>>
  onNameChange: React.Dispatch<React.SetStateAction<string>>
}) {
  const timeZone = useBrowserTimeZone()
  const [timing, setTiming] = React.useState(() => timingDraft(cron, timeZone))
  // A monthly day can land outside days 1–28 in UTC, which cron can't run.
  const [outOfRange, setOutOfRange] = React.useState(false)
  const changeTiming = (next: TimingDraft) => {
    setTiming(next)
    const nextCron = timingDraftCron(next, timeZone)
    setOutOfRange(next.kind !== "custom" && nextCron === null)
    if (next.kind !== "custom") onCronChange(nextCron ?? "")
  }
  const zoneName = React.useMemo(
    () => timeZoneShortName(timeZone, Date.now()),
    [timeZone]
  )
  const showsDaylightSaving = React.useMemo(
    () => timeZoneObservesDaylightSaving(timeZone, Date.now()),
    [timeZone]
  )
  const showsTime =
    timing.kind === "daily" ||
    timing.kind === "weekly" ||
    timing.kind === "monthly"
  return (
    <div className="space-y-2.5">
      <div className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_12rem]">
        <Field label="Name">
          <Input
            aria-label="Schedule name"
            {...notALoginField}
            name="schedule-name"
            disabled={locked}
            value={name}
            maxLength={120}
            placeholder="Daily server backup"
            onChange={(event) => onNameChange(event.target.value)}
          />
        </Field>
        <Field label="Timing">
          <Select
            value={timing.kind}
            onValueChange={(value) =>
              changeTiming({
                ...timing,
                kind: value as TimingDraft["kind"],
              })
            }
          >
            <SelectTrigger className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="hourly">Hourly</SelectItem>
              <SelectItem value="daily">Daily</SelectItem>
              <SelectItem value="weekly">Weekly</SelectItem>
              <SelectItem value="monthly">Monthly</SelectItem>
              <SelectItem value="custom">Custom</SelectItem>
            </SelectContent>
          </Select>
        </Field>
      </div>
      {showsTime ? (
        <div className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_12rem]">
          {timing.kind === "weekly" ? (
            <Field label="Day">
              <Select
                value={String(timing.weekday)}
                onValueChange={(value) =>
                  changeTiming({ ...timing, weekday: Number(value) })
                }
              >
                <SelectTrigger className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {weekdays.map((weekday) => (
                    <SelectItem key={weekday} value={String(weekday)}>
                      {scheduleWeekdayLabel(weekday)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Field>
          ) : timing.kind === "monthly" ? (
            <Field label="Day of the month">
              <Select
                value={String(timing.day)}
                onValueChange={(value) =>
                  changeTiming({ ...timing, day: Number(value) })
                }
              >
                <SelectTrigger className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {monthDays.map((day) => (
                    <SelectItem key={day} value={day}>
                      {day}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Field>
          ) : (
            <div className="hidden sm:block" />
          )}
          <Field label={`Time (${zoneName})`}>
            <Input
              aria-label={`Time, ${zoneName}`}
              type="time"
              required
              value={timeInputValue(timing.minutes)}
              onChange={(event) => {
                const minutes = timeInputMinutes(event.target.value)
                if (minutes !== null) changeTiming({ ...timing, minutes })
              }}
            />
          </Field>
        </div>
      ) : null}
      <div className="grid gap-2 sm:grid-cols-[minmax(12rem,0.8fr)_minmax(0,1.2fr)] sm:items-end">
        <Field label="Cron (UTC)">
          <Input
            aria-label="Cron expression, in UTC"
            className="font-mono"
            value={cron}
            maxLength={120}
            placeholder="0 0 * * *"
            onChange={(event) => {
              setTiming({ ...timing, kind: "custom" })
              setOutOfRange(false)
              onCronChange(event.target.value)
            }}
          />
        </Field>
        <div
          className={`flex min-h-8 items-center rounded-lg border px-3 py-1 text-xs leading-5 ${cronSummary !== null ? "bg-muted/25 text-foreground" : "border-destructive/35 bg-destructive/5 text-destructive light:bg-destructive/10"}`}
          role={cronSummary === null ? "alert" : undefined}
        >
          {outOfRange
            ? "In UTC that falls outside days 1–28. Pick another day or time."
            : (cronSummary ?? "Enter a valid five-part cron expression.")}
        </div>
      </div>
      {timingNote ? (
        <p
          className={`type-meta ${timingNote.invalid ? "text-destructive" : "text-muted-foreground"}`}
          role={timingNote.invalid ? "alert" : undefined}
        >
          {timingNote.text}
        </p>
      ) : null}
      {showsDaylightSaving && showsTime ? (
        <p className="type-meta text-muted-foreground">
          Schedules run on UTC, so this local time moves an hour when daylight
          saving starts or ends.
        </p>
      ) : null}
    </div>
  )
})

// The same picker New Backup draws. A schedule names an App itself, backed
// up as whatever volumes it uses when it runs, so a group's App is one of
// its members here rather than standing for its volumes.
const ScheduleTargetSelector = React.memo(function ScheduleTargetSelector({
  liveTags,
  options,
  permissionKey,
  selectedTargets,
  onToggle,
}: {
  liveTags: LiveTags
  options: ReadonlyArray<ScheduleOption>
  permissionKey: "canCreate" | "canUpdate"
  selectedTargets: ReadonlySet<string>
  onToggle: (keys: ReadonlyArray<string>, checked: boolean) => void
}) {
  const { data: instanceGroups } = useQuery({
    ...instanceGroupsQueryOptions(),
    notifyOnChangeProps: ["data"],
  })
  const targets = React.useMemo(
    () => options.map((option) => schedulePickerTarget(option, permissionKey)),
    [options, permissionKey]
  )
  // A group is a row that ticks its members: the schedule keeps them, each
  // a target of its own, and never the group.
  const groups = React.useMemo(
    () =>
      targetPickerGroups({
        app: "target",
        groups: instanceGroups ?? noInstanceGroups,
        keyOf: (kind, relayId, id) => scheduleTargetKey({ id, kind, relayId }),
        targets: targets.filter(
          (target) => !target.disabled && !target.unavailable
        ),
      }),
    [instanceGroups, targets]
  )
  return (
    <TargetPicker
      liveTags={liveTags}
      ariaLabel="Targets"
      emptyMessage="No accessible schedule targets found."
      groups={groups}
      placeholder="Choose instances, tags, Relays, volumes or Kiln"
      selectedKeys={selectedTargets}
      targets={targets}
      onToggle={onToggle}
    />
  )
})

const noInstanceGroups: Awaited<ReturnType<typeof getInstanceGroups>> = []

const ScheduleActionsEditor = React.memo(function ScheduleActionsEditor({
  actions,
  appVolumes,
  hideHeader = false,
  permissionKey,
  selectedOptions,
  storage,
  onChange,
  onMove,
  onRemove,
  onReorder,
}: {
  actions: ReadonlyArray<ScheduleActionDraft>
  appVolumes: AppVolumes
  hideHeader?: boolean
  permissionKey: "canCreate" | "canUpdate"
  selectedOptions: ReadonlyArray<ScheduleOption>
  storage: ReadonlyArray<BackupStorage>
  onChange: (action: ScheduleActionDraft) => void
  onMove: (actionId: string, direction: -1 | 1) => void
  onRemove: (actionId: string) => void
  onReorder: (actionId: string, targetId: string) => void
}) {
  const [draggedActionId, setDraggedActionId] = React.useState<string | null>(
    null
  )
  const draggedActionIdRef = React.useRef<string | null>(null)
  const actionViewportRef = React.useRef<HTMLDivElement>(null)
  const previousActionCountRef = React.useRef(actions.length)
  React.useEffect(() => {
    const actionAdded = actions.length > previousActionCountRef.current
    previousActionCountRef.current = actions.length
    if (actionAdded && actionViewportRef.current) {
      const viewport = actionViewportRef.current
      const rows = viewport.querySelectorAll<HTMLElement>(
        "[data-schedule-action-row]"
      )
      const lastRow = rows.item(rows.length - 1)
      const revealThrough = lastRow
        ? lastRow.offsetTop - viewport.offsetTop + lastRow.offsetHeight / 2
        : 0
      if (revealThrough > viewport.scrollTop + viewport.clientHeight) {
        viewport.scrollTop = revealThrough - viewport.clientHeight
      }
    }
  }, [actions.length])
  const startDragging = React.useCallback((actionId: string) => {
    draggedActionIdRef.current = actionId
    setDraggedActionId(actionId)
  }, [])
  const stopDragging = React.useCallback(() => {
    draggedActionIdRef.current = null
    setDraggedActionId(null)
  }, [])
  const dragOverAction = React.useCallback(
    (targetId: string) => {
      const actionId = draggedActionIdRef.current
      if (actionId && actionId !== targetId) onReorder(actionId, targetId)
    },
    [onReorder]
  )
  return (
    <div className="h-full min-h-0">
      {hideHeader ? null : <h3 className="text-sm font-semibold">Actions</h3>}
      <div
        ref={actionViewportRef}
        aria-label="Schedule actions"
        className={`${hideHeader ? "" : "mt-3"} h-full min-h-0 [scrollbar-gutter:stable] overflow-y-auto overscroll-contain pr-1`}
        role="region"
      >
        {actions.length === 0 ? (
          <div className="grid h-full place-items-center rounded-lg border border-dashed p-4 text-center text-xs text-muted-foreground">
            Add an action to build this schedule.
          </div>
        ) : (
          <div className="space-y-2">
            {actions.map((action, index) => (
              <ActionEditor
                key={action.id}
                action={action}
                appVolumes={appVolumes}
                dragging={draggedActionId === action.id}
                index={index}
                permissionKey={permissionKey}
                selectedOptions={selectedOptions}
                storage={storage}
                total={actions.length}
                onChange={onChange}
                onDragEnd={stopDragging}
                onDragOver={dragOverAction}
                onDragStart={startDragging}
                onMove={onMove}
                onRemove={onRemove}
              />
            ))}
          </div>
        )}
      </div>
    </div>
  )
})

function EditorSection({
  aside,
  children,
  className = "",
  contentClassName = "space-y-3",
  title,
}: {
  aside?: React.ReactNode
  children: React.ReactNode
  className?: string
  contentClassName?: string
  title: string
}) {
  return (
    <section className={className}>
      <div className="flex items-center justify-between gap-4">
        <h3 className="text-xs font-semibold">{title}</h3>
        {aside ? <div className="shrink-0">{aside}</div> : null}
      </div>
      <div className={`mt-2.5 ${contentClassName}`}>{children}</div>
    </section>
  )
}

function Field({
  label,
  labelId,
  hint,
  className,
  children,
}: {
  label: string
  labelId?: string
  hint?: string
  className?: string
  children: React.ReactNode
}) {
  return (
    <label className={className}>
      <span
        id={labelId}
        className="mb-1.5 flex items-center justify-between gap-3 text-xs font-medium"
      >
        {label}
        {hint ? (
          <span className="font-normal text-muted-foreground">{hint}</span>
        ) : null}
      </span>
      {children}
    </label>
  )
}

const ActionEditor = React.memo(function ActionEditor({
  action,
  appVolumes,
  dragging,
  index,
  permissionKey,
  selectedOptions,
  storage,
  total,
  onChange,
  onDragEnd,
  onDragOver,
  onDragStart,
  onMove,
  onRemove,
}: {
  action: ScheduleActionDraft
  appVolumes: AppVolumes
  dragging: boolean
  index: number
  permissionKey: "canCreate" | "canUpdate"
  selectedOptions: ReadonlyArray<ScheduleOption>
  storage: ReadonlyArray<BackupStorage>
  total: number
  onChange: (action: ScheduleActionDraft) => void
  onDragEnd: () => void
  onDragOver: (actionId: string) => void
  onDragStart: (actionId: string) => void
  onMove: (actionId: string, direction: -1 | 1) => void
  onRemove: (actionId: string) => void
}) {
  const {
    actionTargetKeys,
    commandApps,
    eligibleTargets,
    namedRestrictedTargets,
    restrictedTargets,
    selectedActionTargets,
    unsupportedTargets,
  } = React.useMemo(() => {
    if (action.type === null || action.type === "wait") {
      return {
        actionTargetKeys: new Set<string>(),
        commandApps: [],
        eligibleTargets: [],
        namedRestrictedTargets: [],
        restrictedTargets: [],
        selectedActionTargets: [],
        unsupportedTargets: [],
      }
    }
    const eligible = selectedOptions.filter(
      (target) =>
        scheduleActionSupportsTarget(action, target) &&
        target[permissionKey] &&
        target.permittedActions.includes(action.type)
    )
    // Without its own list, a step runs on every eligible target except
    // those it must name.
    const keys = new Set<string>(
      action.targetKeys ??
        eligible
          .filter((target) => !scheduleActionNeedsNamedTarget(action, target))
          .map((target) => scheduleTargetKey(target))
    )
    const selected = eligible.filter((target) =>
      keys.has(scheduleTargetKey(target))
    )
    const restricted = selectedOptions.filter(
      (target) =>
        scheduleActionSupportsTarget(action, target) &&
        (!target[permissionKey] ||
          !target.permittedActions.includes(action.type))
    )
    // Targets a saved step names that this person can't run it on, as when
    // it was saved before commands reached databases. They show as chosen so
    // they can be removed, and can't be chosen again.
    const namedRestricted = restricted.filter(
      (target) =>
        action.targetKeys?.includes(scheduleTargetKey(target)) === true
    )
    return {
      actionTargetKeys: keys,
      commandApps:
        action.type === "console_command"
          ? selected.filter((target) => target.kind === "app")
          : [],
      eligibleTargets: eligible,
      namedRestrictedTargets: namedRestricted,
      restrictedTargets: restricted,
      selectedActionTargets: [...selected, ...namedRestricted],
      unsupportedTargets: selectedOptions.filter(
        (target) => !scheduleActionSupportsTarget(action, target)
      ),
    }
  }, [action, permissionKey, selectedOptions])
  const changeAction = React.useCallback(
    (next: ScheduleActionDraft) =>
      onChange(namingNewTargets(action, next, selectedOptions, permissionKey)),
    [action, onChange, permissionKey, selectedOptions]
  )
  const appServiceOptions = useAppServices(commandApps)
  // An App with one service runs the command there unless someone picks
  // otherwise.
  React.useEffect(() => {
    if (action.type !== "console_command") return
    const defaults: Record<string, string> = {}
    for (const target of commandApps) {
      const key = scheduleTargetKey(target)
      const services = appServiceOptions.get(key)
      if (!action.services?.[key] && services?.length === 1) {
        defaults[key] = services[0]!
      }
    }
    if (Object.keys(defaults).length === 0) return
    onChange({ ...action, services: { ...action.services, ...defaults } })
  }, [action, appServiceOptions, commandApps, onChange])

  return (
    <div
      data-schedule-action-row
      className={`space-y-2 rounded-lg border bg-background/45 p-1 transition-[border-color,opacity] sm:p-2 ${dragging ? "border-primary/40 opacity-55" : ""}`}
      onDragOver={(event) => {
        event.preventDefault()
        onDragOver(action.id)
      }}
      onDrop={(event) => event.preventDefault()}
    >
      <div className="grid min-h-10 grid-cols-[1.25rem_minmax(0,1fr)_auto] items-center gap-1 sm:min-h-11 sm:grid-cols-[2rem_12rem_minmax(0,1fr)_auto] sm:gap-2">
        <Tooltip>
          <TooltipTrigger asChild>
            <button
              aria-label={`Reorder action ${index + 1}. Use arrow keys or drag.`}
              className="row-span-2 -my-1 grid h-[calc(100%+0.5rem)] w-5 cursor-grab place-items-center rounded-md text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40 active:cursor-grabbing sm:row-span-1 sm:-my-2 sm:h-[calc(100%+1rem)] sm:w-8"
              draggable
              type="button"
              onDragEnd={onDragEnd}
              onDragStart={(event) => {
                event.dataTransfer.effectAllowed = "move"
                event.dataTransfer.setData("text/plain", action.id)
                onDragStart(action.id)
              }}
              onKeyDown={(event) => {
                if (event.key === "ArrowUp" && index > 0) {
                  event.preventDefault()
                  onMove(action.id, -1)
                }
                if (event.key === "ArrowDown" && index < total - 1) {
                  event.preventDefault()
                  onMove(action.id, 1)
                }
              }}
            >
              <GripVertical className="size-4" />
            </button>
          </TooltipTrigger>
          <TooltipContent side="left">Drag to reorder</TooltipContent>
        </Tooltip>
        <div className="flex min-w-0 items-center">
          <ScheduleActionTypeSelect
            action={action}
            index={index}
            onChange={changeAction}
          />
        </div>
        <div className="col-span-2 col-start-2 row-start-2 flex min-w-0 items-center gap-1.5 empty:hidden sm:col-auto sm:row-auto sm:empty:flex">
          {action.type === "console_command" ? (
            <CommandEditorField
              apps={commandApps}
              appServices={appServiceOptions}
              services={action.services}
              targetKinds={selectedActionTargets.map((target) => target.kind)}
              value={action.command}
              onChange={(command, services) =>
                onChange({ ...action, command, services })
              }
            />
          ) : action.type === "backup" ? (
            <ScheduleBackupStep
              action={action}
              appVolumes={appVolumes}
              permissionKey={permissionKey}
              storage={storage}
              targets={selectedOptions}
              onChange={onChange}
            />
          ) : action.type === "power" ? (
            <Select
              value={action.action}
              onValueChange={(value) =>
                changeAction({
                  ...action,
                  action: value as typeof action.action,
                })
              }
            >
              <SelectTrigger className="h-8 w-20 min-w-0 font-medium sm:w-28 [&_[data-slot=select-value]]:truncate">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="start">Start</SelectItem>
                <SelectItem value="stop">Stop</SelectItem>
                <SelectItem value="restart">Restart</SelectItem>
                <SelectItem value="kill">Kill</SelectItem>
              </SelectContent>
            </Select>
          ) : action.type === "deploy" ? (
            <span className="type-support truncate text-muted-foreground">
              Deploy with current settings
            </span>
          ) : action.type === "check_updates" ? (
            <span className="type-support truncate text-muted-foreground">
              {updateCheckSummary(selectedActionTargets)}
            </span>
          ) : action.type === "security_scan" ? (
            <ScheduleSecurityStep
              action={action}
              targets={selectedOptions}
              onChange={changeAction}
            />
          ) : action.type === "docker_cleanup" ? (
            <ScheduleCleanupStep action={action} onChange={changeAction} />
          ) : action.type === "run_schedule" ? (
            <ReferencedScheduleSelect
              value={action.referenceId}
              onChange={(referenceId) =>
                changeAction({ ...action, referenceId })
              }
            />
          ) : action.type === "sync" ? (
            <SyncSelect
              value={action.referenceId}
              onChange={(referenceId) =>
                changeAction({ ...action, referenceId })
              }
            />
          ) : action.type === "update_kiln" ? (
            <span className="type-support truncate text-muted-foreground">
              Update Hearth and all Relays
            </span>
          ) : action.type === "wait" ? (
            <WaitEditorFields action={action} onChange={onChange} />
          ) : null}
        </div>
        <div className="flex shrink-0 items-center gap-0.5">
          {action.type !== null && action.type !== "wait" ? (
            <>
              <ActionCompatibilityWarning
                restrictedTargets={restrictedTargets}
                unsupportedTargets={unsupportedTargets}
              />
              {action.type === "backup" ? null : (
                <ScheduleActionTargetsButton
                  action={action}
                  eligibleTargets={eligibleTargets}
                  targets={selectedOptions}
                  selectedTargets={selectedActionTargets}
                  onToggle={(targetKeyValues, checked) => {
                    if (action.type === null) return
                    const eligibleKeys = new Set(
                      eligibleTargets.map(scheduleTargetKey)
                    )
                    const next = new Set([
                      ...actionTargetKeys,
                      ...namedRestrictedTargets.map(scheduleTargetKey),
                    ])
                    for (const targetKeyValue of targetKeyValues) {
                      // Only targets this person may run it on can be added.
                      if (checked && eligibleKeys.has(targetKeyValue))
                        next.add(targetKeyValue)
                      else if (!checked) next.delete(targetKeyValue)
                    }
                    onChange({ ...action, targetKeys: [...next] })
                  }}
                />
              )}
              <Separator
                className="mx-1 data-vertical:h-4 data-vertical:self-center"
                orientation="vertical"
              />
            </>
          ) : null}
          <ActionRowButton
            disabled={total === 1 || index === total - 1}
            icon={ArrowDown}
            label={`Move action ${index + 1} down`}
            tooltip="Move down"
            onClick={() => onMove(action.id, 1)}
          />
          <ActionRowButton
            disabled={total === 1 || index === 0}
            icon={ArrowUp}
            label={`Move action ${index + 1} up`}
            tooltip="Move up"
            onClick={() => onMove(action.id, -1)}
          />
          <ActionRowButton
            destructive
            icon={Trash2}
            label={`Delete action ${index + 1}`}
            tooltip="Delete action"
            onClick={() => onRemove(action.id)}
          />
        </div>
      </div>
      {action.type !== null && namedRestrictedTargets.length > 0 ? (
        <NamedRestrictedTargetsNote
          action={action}
          targets={namedRestrictedTargets}
        />
      ) : null}
    </div>
  )
})

// Why a step that names targets this person can't run it on can't be saved,
// and what to do about it.
function NamedRestrictedTargetsNote({
  action,
  targets,
}: {
  action: ScheduleAction
  targets: ReadonlyArray<ScheduleOption>
}) {
  const shell = (target: ScheduleOption) =>
    action.type === "console_command" &&
    (target.kind === "database" || target.kind === "app")
  const shells = targets.filter(shell)
  const others = targets.filter((target) => !shell(target))
  return (
    <p className="type-meta rounded-md border border-amber-400/30 bg-amber-400/5 px-2.5 py-2 text-pretty text-amber-300 light:text-amber-700">
      {shells.length > 0
        ? `Saving runs this command in ${scheduleTargetNames(shells)}'s shell, which needs the terminal permission (instance.terminal) there or on its Relay. `
        : null}
      {others.length > 0
        ? `You don't have permission to run this action on ${scheduleTargetNames(others)}. `
        : null}
      Remove {scheduleTargetNames(targets)} from this step to save.
    </p>
  )
}

const ScheduleActionTargetsButton = React.memo(
  function ScheduleActionTargetsButton({
    action,
    eligibleTargets,
    onToggle,
    selectedTargets,
    targets,
  }: {
    action: ScheduleAction
    eligibleTargets: ReadonlyArray<ScheduleOption>
    onToggle: (targetKeys: ReadonlyArray<string>, checked: boolean) => void
    selectedTargets: ReadonlyArray<ScheduleOption>
    targets: ReadonlyArray<ScheduleOption>
  }) {
    const [open, setOpen] = React.useState(false)
    const selectedKeys = React.useMemo(
      () => new Set(selectedTargets.map(scheduleTargetKey)),
      [selectedTargets]
    )
    // A target it can't run on stays removable while the step names it.
    const items = React.useMemo(() => {
      const eligibleKeys = new Set(eligibleTargets.map(scheduleTargetKey))
      return targets.map((target) => ({
        ...targetPickerItem(schedulePickerTarget(target)),
        disabled:
          !eligibleKeys.has(scheduleTargetKey(target)) &&
          !selectedKeys.has(scheduleTargetKey(target)),
      }))
    }, [eligibleTargets, selectedKeys, targets])
    const toggleTarget = React.useCallback(
      (item: AnyInstancePickerItem) =>
        onToggle([item.key], !selectedKeys.has(item.key)),
      [onToggle, selectedKeys]
    )

    return (
      <DrawerPopover open={open} onOpenChange={setOpen}>
        <Tooltip>
          <TooltipTrigger asChild>
            <DrawerPopoverTrigger asChild>
              <Button
                aria-expanded={open}
                aria-label={`${selectedTargets.length} ${selectedTargets.length === 1 ? "target" : "targets"} for ${actionLabel(action.type)}`}
                size="icon-sm"
                type="button"
                variant="ghost"
              >
                <Server className="size-3.5" />
              </Button>
            </DrawerPopoverTrigger>
          </TooltipTrigger>
          <TooltipContent side="top">
            {selectedTargets.length} action targets
          </TooltipContent>
        </Tooltip>
        <DrawerPopoverContent
          title="Action targets"
          align="end"
          className="z-[70] w-[min(28rem,calc(100vw-2rem))] overflow-hidden p-0"
        >
          <p className="type-meta border-b border-border/70 px-3.5 py-2 text-muted-foreground">
            Choose which of this schedule&apos;s targets run this action.
          </p>
          <InstancePickerContent
            multiple
            ariaLabel="Action targets"
            emptyMessage="No compatible targets selected."
            items={items}
            selectedKeys={selectedKeys}
            onSelect={toggleTarget}
            onSelectMany={onToggle}
          />
        </DrawerPopoverContent>
      </DrawerPopover>
    )
  }
)

const ActionRowButton = React.memo(function ActionRowButton({
  destructive = false,
  disabled = false,
  icon: Icon,
  label,
  tooltip,
  onClick,
}: {
  destructive?: boolean
  disabled?: boolean
  icon: typeof ArrowDown
  label: string
  tooltip: string
  onClick: () => void
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          aria-label={label}
          className={
            destructive ? "text-destructive hover:text-destructive" : undefined
          }
          disabled={disabled}
          size="icon-sm"
          type="button"
          variant="ghost"
          onClick={onClick}
        >
          <Icon className="size-3.5" />
        </Button>
      </TooltipTrigger>
      <TooltipContent side="top">{tooltip}</TooltipContent>
    </Tooltip>
  )
})

function ActionCompatibilityWarning({
  restrictedTargets,
  unsupportedTargets,
}: {
  restrictedTargets: ReadonlyArray<ScheduleOption>
  unsupportedTargets: ReadonlyArray<ScheduleOption>
}) {
  if (restrictedTargets.length === 0 && unsupportedTargets.length === 0) {
    return null
  }
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          aria-label="Action compatibility warning"
          className="grid size-7 shrink-0 place-items-center rounded-md text-amber-400 outline-none hover:bg-amber-400/10 focus-visible:ring-2 focus-visible:ring-ring/40 light:text-amber-700 light:hover:bg-amber-400/20"
          type="button"
        >
          <TriangleAlert className="size-4" />
        </button>
      </TooltipTrigger>
      <TooltipContent className="max-w-xs space-y-1 text-pretty" side="top">
        {unsupportedTargets.length > 0 ? (
          <p>
            This action will be skipped on{" "}
            {scheduleTargetNames(unsupportedTargets)}
            because they do not support it.
          </p>
        ) : null}
        {restrictedTargets.length > 0 ? (
          <p>
            You do not have permission to run this action on{" "}
            {scheduleTargetNames(restrictedTargets)}.
          </p>
        ) : null}
      </TooltipContent>
    </Tooltip>
  )
}

function ReferencedScheduleSelect({
  value,
  onChange,
}: {
  value: string
  onChange: (id: string) => void
}) {
  const { data } = useQuery(schedulesQueryOptions())
  if (!data?.length)
    return (
      <span className="type-support text-muted-foreground">
        Create a schedule to run first.
      </span>
    )
  return (
    <Select value={value} onValueChange={onChange}>
      <SelectTrigger
        aria-label="Schedule to run"
        className="h-8 max-w-full min-w-0 [&_[data-slot=select-value]]:truncate"
      >
        <SelectValue placeholder="Choose a schedule" />
      </SelectTrigger>
      <SelectContent>
        {data.map((schedule) => (
          <SelectItem key={schedule.id} value={schedule.id}>
            {schedule.name}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}
function SyncSelect({
  value,
  onChange,
}: {
  value: string
  onChange: (id: string) => void
}) {
  const { data, isPending } = useQuery(githubSyncOverviewQueryOptions())
  const options = data?.syncs.filter((sync) => sync.canManage) ?? []
  if (!options.length)
    return (
      <span className="type-support text-muted-foreground">
        {isPending
          ? "Loading syncs…"
          : "Create a GitHub sync in Automations first."}
      </span>
    )
  return (
    <Select value={value} onValueChange={onChange}>
      <SelectTrigger
        aria-label="GitHub sync"
        className="h-8 max-w-full min-w-0 [&_[data-slot=select-value]]:truncate"
      >
        <SelectValue placeholder="Choose a sync" />
      </SelectTrigger>
      <SelectContent>
        {options.map((sync) => (
          <SelectItem key={sync.id} value={sync.id}>
            {sync.repository} · {sync.branch} → {sync.target.name}{" "}
            {sync.targetPath}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}
const ScheduleActionTypeSelect = React.memo(function ScheduleActionTypeSelect({
  action,
  index,
  onChange,
}: {
  action: ScheduleActionDraft
  index: number
  onChange: (action: ScheduleActionDraft) => void
}) {
  const { data: admin } = useQuery({
    ...accessCapabilitiesQueryOptions(),
    select: selectIsPlatformAdmin,
  })
  const [open, setOpen] = React.useState(false)
  const label =
    action.type === null ? "Select Action" : actionLabel(action.type)
  return (
    <DrawerPopover open={open} onOpenChange={setOpen}>
      <DrawerPopoverTrigger asChild>
        <Button
          type="button"
          variant="outline"
          aria-label={`Action ${index + 1} type, ${label}`}
          className="min-w-0 flex-1 justify-start gap-2 text-sm font-medium"
        >
          {action.type !== null && (
            <ActionIcon
              type={action.type}
              className="size-4 text-primary-ink"
            />
          )}
          <span
            className={cn(
              "flex-1 truncate text-left",
              action.type === null && "text-muted-foreground"
            )}
          >
            {label}
          </span>
          <ChevronDown className="size-4 text-muted-foreground" />
        </Button>
      </DrawerPopoverTrigger>
      <DrawerPopoverContent
        title="Choose an action"
        align="start"
        className="z-[70] flex h-84 max-h-(--radix-popover-content-available-height) w-[min(22rem,calc(100vw-2rem))] flex-col overflow-hidden p-0"
      >
        <InstancePickerContent
          ariaLabel="Actions"
          filterBar={false}
          filters="none"
          items={admin ? scheduleActionItems : standardScheduleActionItems}
          selectedKeys={new Set(action.type === null ? [] : [action.type])}
          onSelect={({ key }) => {
            if (key !== action.type)
              onChange(createScheduleAction(key, action.id))
            setOpen(false)
          }}
        />
      </DrawerPopoverContent>
    </DrawerPopover>
  )
})

const CommandEditorField = React.memo(function CommandEditorField({
  apps,
  appServices,
  services,
  targetKinds,
  value,
  onChange,
}: {
  apps: ReadonlyArray<ScheduleOption>
  appServices: ReadonlyMap<string, ReadonlyArray<string> | undefined>
  services: Readonly<Record<string, string>> | undefined
  targetKinds: ReadonlyArray<ScheduleTarget["kind"]>
  value: string
  onChange: (
    value: string,
    services: Record<string, string> | undefined
  ) => void
}) {
  const [open, setOpen] = React.useState(false)
  const [draft, setDraft] = React.useState(value)
  const [serviceDraft, setServiceDraft] = React.useState(services)
  const openEditor = React.useCallback(() => {
    setDraft(value)
    setServiceDraft(services)
    setOpen(true)
  }, [services, value])
  const unchosen = apps.some((app) => !services?.[scheduleTargetKey(app)])
  const consoles = targetKinds.includes("instance")
  const shells = targetKinds.some(
    (kind) => kind === "app" || kind === "database"
  )
  const service =
    apps.length === 1 && apps[0]
      ? services?.[scheduleTargetKey(apps[0])]
      : undefined
  const runIn = [
    ...(consoles ? ["Console"] : []),
    ...(shells ? ["Shell"] : []),
    ...(service ? [service] : []),
  ]
  const lines = value.trim().split("\n").length
  const summary = unchosen
    ? "Choose App services"
    : !value.trim()
      ? "Enter a command"
      : [...runIn, lines === 1 ? "1 line" : `${lines} lines`].join(" · ")
  return (
    <>
      <ScheduleConfigureButton
        label="Configure Command"
        summary={summary}
        warning={unchosen}
        onClick={openEditor}
      />
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="sm:max-w-xl">
          <DialogHeader>
            <DialogTitle>Configure Command</DialogTitle>
            <DialogDescription className={shells ? undefined : "sr-only"}>
              {shells
                ? `${consoles ? "Game servers get it in their console. " : ""}Apps and databases run it with sh in their container, for up to 10 minutes; the run keeps its exit code and the end of its output.`
                : "Enter the console command this action should run."}
            </DialogDescription>
          </DialogHeader>
          <Textarea
            autoFocus
            aria-label="Command editor"
            className="min-h-40 resize-y font-mono text-xs"
            maxLength={4096}
            placeholder={
              consoles ? "say Server backing up..." : "php artisan migrate"
            }
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
          />
          {apps.length > 0 ? (
            <div className="grid gap-2">
              <p className="text-xs font-medium">Runs in</p>
              {apps.map((app) => {
                const key = scheduleTargetKey(app)
                return (
                  <AppServiceSelect
                    key={key}
                    name={app.name}
                    services={appServices.get(key)}
                    value={serviceDraft?.[key]}
                    onChange={(service) =>
                      setServiceDraft((current) => ({
                        ...current,
                        [key]: service,
                      }))
                    }
                  />
                )
              })}
            </div>
          ) : null}
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => setOpen(false)}
            >
              Cancel
            </Button>
            <Button
              type="button"
              onClick={() => {
                onChange(draft, serviceDraft)
                setOpen(false)
              }}
            >
              Save command
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
})

const WaitEditorFields = React.memo(function WaitEditorFields({
  action,
  onChange,
}: {
  action: Extract<ScheduleAction, { type: "wait" }>
  onChange: (action: ScheduleActionDraft) => void
}) {
  return (
    <>
      <Input
        aria-label="Wait duration"
        className="h-8 w-20 font-mono sm:w-24"
        inputMode="numeric"
        min={1}
        step={1}
        type="number"
        value={action.duration || ""}
        onChange={(event) =>
          onChange({
            ...action,
            duration: event.target.valueAsNumber || 0,
          })
        }
      />
      <Select
        value={action.unit}
        onValueChange={(value) =>
          onChange({
            ...action,
            unit: value as typeof action.unit,
          })
        }
      >
        <SelectTrigger
          aria-label="Wait time unit"
          className="h-8 w-24 min-w-0 font-medium sm:w-32 [&_[data-slot=select-value]]:truncate"
        >
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="milliseconds">Milliseconds</SelectItem>
          <SelectItem value="seconds">Seconds</SelectItem>
          <SelectItem value="minutes">Minutes</SelectItem>
          <SelectItem value="hours">Hours</SelectItem>
          <SelectItem value="days">Days</SelectItem>
        </SelectContent>
      </Select>
    </>
  )
})

function DeleteScheduleDialog({
  schedule,
  onClose,
}: {
  schedule: Schedule | null
  onClose: () => void
}) {
  const queryClient = useQueryClient()
  const mutation = useMutation({
    mutationFn: () =>
      schedule
        ? deleteSchedule({ data: { id: schedule.id } })
        : Promise.resolve(null),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.instanceTags })
      if (schedule) removeScheduleFromCache(queryClient, schedule.id)
      showToast({ message: "Schedule deleted", type: "success" })
      onClose()
    },
    onError: (cause) =>
      showToast({
        message: errorMessage(cause, "The schedule could not be deleted"),
        type: "error",
      }),
  })
  return (
    <Dialog
      open={schedule !== null}
      onOpenChange={(open) => !open && onClose()}
    >
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Delete schedule?</DialogTitle>
          <DialogDescription>
            {schedule?.name} will stop running. Existing run history is
            retained.
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant="destructive"
            disabled={mutation.isPending}
            onClick={() => mutation.mutate()}
          >
            {mutation.isPending ? (
              <LoaderCircle className="size-4 animate-spin" />
            ) : (
              <Trash2 className="size-4" />
            )}
            Delete schedule
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function RunStatusDot({
  status,
}: {
  status: Schedule["runs"][number]["status"]
}) {
  const label = status.replaceAll("_", " ")
  return (
    <span
      className={`type-label inline-flex items-center gap-1.5 capitalize ${status === "succeeded" ? "text-emerald-400" : status === "failed" || status === "interrupted" ? "text-destructive" : status === "partial" || status === "running" ? "text-amber-300" : "text-muted-foreground"}`}
    >
      <span
        className={`size-1.5 shrink-0 rounded-full ${status === "succeeded" ? "bg-emerald-400" : status === "failed" || status === "interrupted" ? "bg-destructive" : status === "partial" || status === "running" ? `${status === "running" ? "animate-pulse " : ""}bg-amber-400` : "bg-muted-foreground"}`}
      />
      <span className="hidden sm:inline">{label}</span>
    </span>
  )
}

function RunResultIcon({
  status,
  className,
}: {
  status: string
  className?: string
}) {
  if (status === "succeeded") {
    return (
      <CircleCheck
        className={`${className ?? ""} text-emerald-400 light:text-emerald-700`}
      />
    )
  }
  if (status === "running") {
    return (
      <LoaderCircle
        className={`${className ?? ""} animate-spin text-amber-300 light:text-amber-700`}
      />
    )
  }
  if (status === "partial") {
    return (
      <CircleX
        className={`${className ?? ""} text-amber-300 light:text-amber-700`}
      />
    )
  }
  if (status === "noop" || status.startsWith("skipped")) {
    return (
      <CirclePause className={`${className ?? ""} text-muted-foreground`} />
    )
  }
  return <CircleX className={`${className ?? ""} text-destructive`} />
}

function TargetIcon({
  kind,
  className,
}: {
  kind: ScheduleTarget["kind"]
  className?: string
}) {
  const Icon =
    kind === "instance"
      ? ServerKindIcon
      : kind === "volume"
        ? VolumeKindIcon
        : kind === "all"
          ? Layers
          : instanceKindIcons[kind === "node" ? "relay" : kind]
  return <Icon className={className} aria-hidden="true" />
}

const actionDetails = {
  console_command: {
    label: "Command",
    icon: Code2,
    description: "Run a console or shell command",
  },
  backup: {
    label: "Backup",
    icon: BackupIcon,
    description: "Create a backup to a destination",
  },
  power: {
    label: "Power",
    icon: Power,
    description: "Start, stop, or restart instances",
  },
  wait: {
    label: "Wait",
    icon: Timer,
    description: "Pause before the next action",
  },
  deploy: {
    label: "Deploy",
    icon: Rocket,
    description: "Redeploy an instance",
  },
  check_updates: {
    label: "Check for updates",
    icon: RefreshCw,
    description: "Check Kiln or instance versions",
  },
  security_scan: {
    label: "Security scan",
    icon: ShieldCheck,
    description: "Scan vulnerabilities or refresh inventory",
  },
  docker_cleanup: {
    label: "Docker cleanup",
    icon: BrushCleaning,
    description: "Remove unused images and build cache",
  },
  sync: {
    label: "Sync",
    icon: FolderSync,
    description: "Sync files from GitHub",
  },
  run_schedule: {
    label: "Run schedule",
    icon: ListTodo,
    description: "Run another schedule and wait",
  },
  update_kiln: {
    label: "Update Kiln",
    icon: Download,
    description: "Update Hearth and all Relays",
  },
}

const scheduleActionItems = scheduleActionTypeSchema.options.map((type) => {
  const { label, description } = actionDetails[type]
  return {
    key: type,
    identity: { kind: "action" as const, id: type },
    name: label,
    meta: description,
    searchText:
      type === "security_scan" ? "refresh vulnerability database" : undefined,
    card: (
      <PickerPlaceholder
        icon={<ActionIcon type={type} className="size-4" />}
        name={label}
        meta={description}
      />
    ),
  }
})
const standardScheduleActionItems = scheduleActionItems.filter(
  ({ key }) => !scheduleRequiresAdmin(key)
)

function ActionIcon({
  type,
  className,
}: {
  type: ScheduleAction["type"]
  className?: string
}) {
  const Icon = actionDetails[type].icon
  return <Icon className={className} aria-hidden="true" />
}

function actionLabel(type: ScheduleAction["type"]) {
  return actionDetails[type].label
}

function updateCheckSummary(targets: ReadonlyArray<ScheduleTarget>) {
  if (!targets.length) return "Select Kiln or instances"
  if (!targets.some((target) => target.kind === "relay"))
    return "Instance update policies"
  return targets.length === 1
    ? "Kiln releases"
    : "Kiln releases · Instance policies"
}

function actionAuditSummary(
  action: ScheduleAction | undefined,
  actionId: string
) {
  if (!action) return `Action ${actionId}`
  if (action.type === "console_command") return action.command
  if (action.type === "backup") return action.name
  if (action.type === "wait") return waitDurationLabel(action)
  if (action.type === "docker_cleanup") return dockerCleanupSummary(action)
  if (action.type === "security_scan") return securityScanSummary(action)
  return action.type === "power" ? action.action : actionLabel(action.type)
}

function runStatusLabel(status: string) {
  return status
    .replaceAll("_", " ")
    .replace(/^./u, (value) => value.toUpperCase())
}

function scheduleOptionsWithInstanceNames(
  options: ReadonlyArray<ScheduleOption>,
  instances: ReadonlyArray<{
    id: string
    name: string
    relayId: string
    relayName: string
  }>
): Array<ScheduleOption> {
  const instancesById = new Map(
    instances.map((instance) => [
      `${instance.relayId}:${instance.id}`,
      instance,
    ])
  )
  return options.map((option) => {
    if (option.kind !== "instance") return option
    const instance = instancesById.get(`${option.relayId}:${option.id}`)
    return instance
      ? { ...option, name: instance.name, relayName: instance.relayName }
      : option
  })
}

// Preserve references to former hosts so schedules can still be edited.
function kilnScheduleOptions(
  options: ReadonlyArray<ScheduleOption>,
  kiln: KilnBackupHost | null,
  schedules: ReadonlyArray<Pick<Schedule, "targets">>
): Array<ScheduleOption> {
  const named = new Set(
    schedules.flatMap((schedule) =>
      schedule.targets.flatMap((target) =>
        target.kind === "relay" ? [target.relayId] : []
      )
    )
  )
  // The installation has one picker entry. A release check or a scan
  // needs no local Docker access. Only backups need the co-located Relay.
  const anchor =
    kiln?.relayId ??
    options.find((option) => option.kind === "relay" && option.available)
      ?.relayId
  return options.flatMap((option) => {
    if (option.kind !== "relay" || option.relayId === kiln?.relayId)
      return [option]
    if (option.relayId !== anchor && !named.has(option.relayId)) return []
    return [
      {
        ...option,
        permittedActions: option.permittedActions.filter(
          (type) => type !== "backup"
        ),
      },
    ]
  })
}

function selectIsPlatformAdmin(capabilities: { isPlatformAdmin: boolean }) {
  return capabilities.isPlatformAdmin
}

function selectScheduleTargetInstances(snapshot: RelaySnapshot) {
  return snapshot.instances.map(({ id, name, relayId, relayName }) => ({
    id,
    name,
    relayId,
    relayName,
  }))
}

function canOperateSchedule(
  schedule: Pick<Schedule, "actions" | "targets">,
  options: ReadonlyMap<string, ScheduleOption>,
  permission: "canCreate" | "canExecute" | "canUpdate"
) {
  return schedule.targets.every((target) => {
    const option = options.get(scheduleTargetKey(target))
    if (!option?.[permission]) return false
    const permittedActions = new Set(option.permittedActions)
    return schedule.actions.every(
      (action) =>
        !scheduleActionAppliesToTarget(action, target) ||
        permittedActions.has(action.type)
    )
  })
}

/**
 * Choosing a command or kill for targets that must be named, such as
 * databases, names every target it can run on, so they're included and
 * authorized as such.
 */
function namingNewTargets(
  previous: ScheduleActionDraft,
  next: ScheduleActionDraft,
  targets: ReadonlyArray<ScheduleOption>,
  permission: "canCreate" | "canUpdate"
): ScheduleActionDraft {
  if (next.type === null || next.type === "wait") return next
  if (next.targetKeys !== undefined) return next
  const chosen =
    previous.type !== next.type ||
    (previous.type === "power" &&
      next.type === "power" &&
      previous.action !== next.action)
  if (!chosen) return next
  const eligible = targets.filter(
    (target) =>
      scheduleActionSupportsTarget(next, target) &&
      target[permission] &&
      target.permittedActions.includes(next.type)
  )
  if (!eligible.some((target) => scheduleActionNeedsNamedTarget(next, target)))
    return next
  return {
    ...next,
    targetKeys: eligible.map((target) => scheduleTargetKey(target)),
  }
}

function scheduleActionPermitted(
  action: ScheduleAction,
  targets: ReadonlyArray<ScheduleOption>,
  permission: "canCreate" | "canUpdate"
) {
  if (action.type === "wait") return true
  const compatible = targets.filter((target) =>
    scheduleActionAppliesToTarget(action, target)
  )
  return compatible.every(
    (target) =>
      target[permission] && target.permittedActions.includes(action.type)
  )
}

function moveAction(
  actions: Array<ScheduleActionDraft>,
  index: number,
  direction: -1 | 1
) {
  const nextIndex = index + direction
  if (nextIndex < 0 || nextIndex >= actions.length) return actions
  const next = [...actions]
  const current = next[index]
  const other = next[nextIndex]
  if (!current || !other) return actions
  next[index] = other
  next[nextIndex] = current
  return next
}

function reorderAction(
  actions: Array<ScheduleActionDraft>,
  actionId: string,
  targetId: string
) {
  const sourceIndex = actions.findIndex((action) => action.id === actionId)
  const targetIndex = actions.findIndex((action) => action.id === targetId)
  if (sourceIndex < 0 || targetIndex < 0 || sourceIndex === targetIndex) {
    return actions
  }
  const next = [...actions]
  const [action] = next.splice(sourceIndex, 1)
  if (!action) return actions
  next.splice(targetIndex, 0, action)
  return next
}

function createScheduleAction(
  type: ScheduleAction["type"],
  id: string
): ScheduleAction {
  if (type === "deploy") return { id, type }
  if (type === "check_updates") return { id, type }
  if (type === "security_scan") return { id, type }
  if (type === "docker_cleanup") return { id, type }
  if (type === "sync") return { id, type, referenceId: "" }
  if (type === "run_schedule") return { id, type, referenceId: "" }
  if (type === "update_kiln") return { id, type }
  if (type === "console_command") return { command: "", id, type }
  if (type === "backup") {
    return {
      destination: { kind: "local" },
      id,
      mode: "incremental",
      name: "scheduled-<schedule>-<timestamp>",
      type,
    }
  }
  if (type === "wait") return { duration: 1, id, type, unit: "seconds" }
  return { action: "restart", id, type }
}

// The service each App target runs a command in, by target key. Undefined
// until an App's Relay reports its services.
function useAppServices(
  apps: ReadonlyArray<ScheduleOption>
): ReadonlyMap<string, ReadonlyArray<string> | undefined> {
  return useQueries({
    queries: apps.map((app) =>
      instanceInventoryQueryOptions(
        { id: app.id, kind: "app", relayId: app.relayId },
        "detail"
      )
    ),
    combine: React.useCallback(
      (results: ReadonlyArray<{ data?: InstanceInventory }>) =>
        new Map(
          apps.map((app, index) => {
            const value = results[index]?.data
            return [
              scheduleTargetKey(app),
              value?.kind === "app" && value.view === "detail" && value.data
                ? appServices(value.data)
                : undefined,
            ] as const
          })
        ),
      [apps]
    ),
  })
}

const AppServiceSelect = React.memo(function AppServiceSelect({
  name,
  services,
  value,
  onChange,
}: {
  name: string
  services: ReadonlyArray<string> | undefined
  value: string | undefined
  onChange: (service: string) => void
}) {
  const choices =
    value && services && !services.includes(value)
      ? [...services, value]
      : (services ?? (value ? [value] : []))
  return (
    <div className="flex min-w-0 items-center justify-between gap-3 rounded-md border px-2.5 py-1.5">
      <span className="flex min-w-0 items-center gap-2 text-sm">
        <TargetIcon kind="app" className="size-3.5 shrink-0" />
        <span className="truncate">{name}</span>
      </span>
      <Select
        disabled={choices.length === 0}
        value={value ?? ""}
        onValueChange={onChange}
      >
        <SelectTrigger
          aria-label={`Service of ${name}`}
          className="h-8 w-40 min-w-0 font-mono text-xs [&_[data-slot=select-value]]:truncate"
        >
          <SelectValue
            placeholder={
              services === undefined
                ? "Loading services…"
                : services.length === 0
                  ? "Not deployed"
                  : "Choose a service"
            }
          />
        </SelectTrigger>
        <SelectContent>
          {choices.map((service) => (
            <SelectItem key={service} value={service}>
              {service}
              {services && !services.includes(service) ? " (gone)" : ""}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  )
})

// Only the services of Apps the command still runs on.
function commandServices(
  action: Extract<ScheduleAction, { type: "console_command" }>,
  targets: ReadonlyArray<ScheduleOption>
): Record<string, string> | undefined {
  const services = Object.fromEntries(
    targets.flatMap((target) => {
      const service = action.services?.[scheduleTargetKey(target)]
      return target.kind === "app" &&
        service &&
        scheduleActionAppliesToTarget(action, target)
        ? [[scheduleTargetKey(target), service]]
        : []
    })
  )
  return Object.keys(services).length > 0 ? services : undefined
}

// Every App a command runs on names the service it runs in.
function commandServicesChosen(
  action: ScheduleAction,
  targets: ReadonlyArray<ScheduleOption>
) {
  if (action.type !== "console_command") return true
  return targets.every(
    (target) =>
      target.kind !== "app" ||
      !scheduleActionAppliesToTarget(action, target) ||
      Boolean(action.services?.[scheduleTargetKey(target)])
  )
}

function isCompleteScheduleAction(
  action: ScheduleActionDraft
): action is ScheduleAction {
  return action.type !== null
}

function scheduleActionIsConfigured(action: ScheduleAction) {
  if (action.type === "sync" || action.type === "run_schedule")
    return Boolean(action.referenceId)
  if (action.type === "console_command") return action.command.trim().length > 0
  if (action.type === "wait") {
    return Number.isSafeInteger(action.duration) && action.duration > 0
  }
  return true
}

function waitDurationLabel(
  action: Pick<Extract<ScheduleAction, { type: "wait" }>, "duration" | "unit">
) {
  const unit =
    action.duration === 1 ? action.unit.replace(/s$/u, "") : action.unit
  return `${action.duration} ${unit}`
}

/**
 * The cron in words: a preset in the viewer's time zone, or a custom cron in
 * UTC, where it runs.
 */
function cronDescription(cron: string, timeZone: string) {
  if (!validateScheduleCron(cron)) return null
  const now = Date.now()
  const preset = schedulePresetFromCron(cron, timeZone, now)
  if (preset) {
    const label = schedulePresetLabel(preset)
    return preset.kind === "hourly"
      ? label
      : `${label} ${timeZoneShortName(timeZone, now)}`
  }
  return Result.getOrElse(
    Result.try(
      () =>
        `${stripTrailingPeriod(
          cronstrue.toString(normalizeScheduleCron(cron), {
            throwExceptionOnParseError: true,
          })
        )} UTC`
    ),
    () => null
  )
}

function scheduleInput(schedule: Schedule) {
  return {
    tagIds: schedule.tagIds,
    directKeys: schedule.directKeys,
    actions: schedule.actions,
    continueOnFailure: schedule.continueOnFailure,
    cron: schedule.cron,
    enabled: schedule.enabled,
    name: schedule.name,
    targets: schedule.targets,
  }
}

function scheduleRowKey(schedule: Schedule) {
  return schedule.id
}

function scheduleMatchesScope(
  schedule: Pick<Schedule, "targets" | "actions">,
  scope: ScheduleScope
) {
  const onRelay = !runsInHearth(schedule.actions)
  return schedule.targets.some((target) =>
    scheduleTargetMatchesScope(target, scope, onRelay)
  )
}

function scheduleTargetMatchesScope(
  target: ScheduleTarget,
  scope: ScheduleScope,
  onRelay: boolean
) {
  const kind = scope.kind ?? "server"
  // A Kiln backup belongs to its executing Relay. A Hearth action's
  // Kiln target only uses that Relay as an anchor for the installation.
  if (kind === "relay") {
    if (target.kind !== "node" && !(onRelay && target.kind === "relay"))
      return false
  } else if (target.kind !== scopeType(kind)) return false
  return (
    !("id" in scope) ||
    (target.id === scope.id && target.relayId === scope.relayId)
  )
}

function scheduleSearchText(schedule: Schedule) {
  return [
    schedule.name,
    schedule.cron,
    ...schedule.actions.flatMap((action) => [
      actionLabel(action.type),
      action.type === "console_command"
        ? action.command
        : action.type === "backup"
          ? action.name
          : action.type === "wait"
            ? waitDurationLabel(action)
            : action.type === "power"
              ? action.action
              : actionLabel(action.type),
    ]),
    ...schedule.targets.flatMap((target) => [
      target.name,
      target.kind,
      target.id,
    ]),
  ].join(" ")
}

const historySearchFields = [historySearchText] as const

function historyRowKey(entry: AutomationHistoryEntry) {
  return entry.kind === "schedule"
    ? `${entry.run.relayId}:${entry.run.id}`
    : `sync:${entry.run.id}`
}

function historySearchText(entry: AutomationHistoryEntry) {
  if (entry.kind === "sync") {
    const { run } = entry
    return [
      "sync",
      run.sync.repository,
      run.sync.sourcePath,
      run.sync.branch,
      run.sync.target.name,
      run.sync.target.relayName,
      run.status,
      syncTriggerLabel[run.trigger],
      run.message ?? "",
      run.commitMessage ?? "",
    ].join(" ")
  }
  const { run } = entry
  return [
    run.scheduleName,
    run.status,
    run.relayId,
    entry.relayName,
    ...run.targetRuns.flatMap((targetRun) => [
      targetRun.target.name,
      targetRun.target.kind,
      targetRun.status,
    ]),
  ].join(" ")
}

function durationLabel(durationMs: number) {
  const safeDuration = Math.max(0, durationMs)
  if (safeDuration < 1_000) return `${safeDuration} ms`
  if (safeDuration < 60_000) return `${(safeDuration / 1_000).toFixed(1)} s`
  const minutes = Math.floor(safeDuration / 60_000)
  const seconds = Math.round((safeDuration % 60_000) / 1_000)
  return `${minutes}m ${seconds}s`
}

/** In the browser's time zone, or `timeZone` where the label is rendered on the server too. */
function timestampLabel(date: Date, timeZone?: string) {
  let formatter = timestampFormatters.get(timeZone ?? "")
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-US", {
      dateStyle: "medium",
      timeStyle: "short",
      timeZone,
    })
    timestampFormatters.set(timeZone ?? "", formatter)
  }
  return formatter.format(date)
}

/** In the browser's time zone; only shown in tooltips and dialogs. */
function fullTimestampLabel(date: Date) {
  fullTimestampFormatter ??= new Intl.DateTimeFormat("en-US", {
    dateStyle: "full",
    timeStyle: "long",
  })
  return fullTimestampFormatter.format(date)
}

function scheduleNextRun(schedule: Schedule) {
  if (schedule.hearthNextRunAt != null)
    return schedule.hearthNextRunAt ? new Date(schedule.hearthNextRunAt) : null
  const times = schedule.deployments.flatMap((deployment) =>
    deployment.nextRunAt ? [new Date(deployment.nextRunAt)] : []
  )
  return (
    times.sort((left, right) => left.getTime() - right.getTime())[0] ?? null
  )
}

function scheduleLastRun(
  schedule: Schedule,
  scope: ScheduleScope | null
): ScheduleRun | null {
  let latest: ScheduleRun | null = null
  for (const run of schedule.runs) {
    if (run.status === "running") continue
    if (
      scope &&
      !run.targetRuns.some((targetRun) =>
        scheduleTargetMatchesScope(
          targetRun.target,
          scope,
          run.relayId === targetRun.target.relayId
        )
      )
    ) {
      continue
    }
    if (!latest || run.finishedAt > latest.finishedAt) latest = run
  }
  return latest
}

function scheduleStatusPresentation(
  schedule: Schedule
): IdentityStatusPresentation {
  if (schedule.runs.some((run) => run.status === "running")) {
    return { label: "Running", pulse: true, tone: "info" }
  }
  return schedule.enabled
    ? { label: "Enabled", tone: "success" }
    : { label: "Disabled", tone: "neutral" }
}

/** "Backup · Restart · Command", or how many actions when there are many. */
function scheduleActionSummary(schedule: Schedule) {
  if (schedule.actions.length === 0) return "No actions"
  if (schedule.actions.length > 3) return `${schedule.actions.length} actions`
  return schedule.actions.map((action) => actionLabel(action.type)).join(" · ")
}

function subscribeRelativeClock(listener: () => void) {
  if (relativeClockListeners.size === 0) relativeClockSnapshot = Date.now()
  relativeClockListeners.add(listener)
  if (!relativeClockTimer) {
    relativeClockTimer = setInterval(() => {
      relativeClockSnapshot = Date.now()
      for (const notify of relativeClockListeners) notify()
    }, 30_000)
  }
  return () => {
    relativeClockListeners.delete(listener)
    if (relativeClockListeners.size === 0 && relativeClockTimer) {
      clearInterval(relativeClockTimer)
      relativeClockTimer = null
    }
  }
}

function getRelativeClockSnapshot() {
  return relativeClockSnapshot
}

function relativeTime(date: Date, now: number = Date.now()) {
  const difference = date.getTime() - now
  const minutes = Math.round(difference / 60_000)
  if (Math.abs(minutes) < 60) {
    return stripTrailingPeriod(relativeFormatter.format(minutes, "minute"))
  }
  const hours = Math.round(difference / 3_600_000)
  if (Math.abs(hours) < 48) {
    return stripTrailingPeriod(relativeFormatter.format(hours, "hour"))
  }
  return stripTrailingPeriod(
    relativeFormatter.format(Math.round(difference / 86_400_000), "day")
  )
}

function stripTrailingPeriod(value: string) {
  return value.endsWith(".") ? value.slice(0, -1) : value
}

function errorMessage(cause: unknown, fallback: string) {
  return cause instanceof Error ? cause.message : fallback
}
