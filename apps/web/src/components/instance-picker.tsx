import {
  Tooltip,
  TooltipTrigger,
  TooltipContent,
} from "@workspace/ui/components/tooltip"
import * as React from "react"
import { useQuery } from "@tanstack/react-query"
import { useVirtualizer } from "@tanstack/react-virtual"
import { Link } from "@tanstack/react-router"
import {
  UserRound,
  ArrowRight,
  AtSign,
  Bolt,
  Check,
  Cloud,
  Layers,
  ListFilter,
  LoaderCircle,
  Minus,
  Search,
  Star,
  Tag,
  Variable,
  X,
} from "lucide-react"
import type { LucideProps } from "lucide-react"

import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@workspace/ui/components/dropdown-menu"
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
import { cn } from "@workspace/ui/lib/utils"

import { useDrawerPopoverIsDrawer } from "@/components/drawer-popover"
import { GroupPickerCard } from "@/components/group-picker-card"
import { useInstanceFavoriteKeys } from "@/components/instance-favorite"
import { HearthMark } from "@/components/hearth-mark"
import { InstanceCard, isKilnIdentity } from "@/components/instance-card"
import {
  AppKindIcon,
  DatabaseKindIcon,
  GroupKindIcon,
  RelayKindIcon,
  ServerKindIcon,
  TunnelKindIcon,
  VolumeKindIcon,
} from "@/components/instance-kind-icon"
import { instanceFavoriteKey, kilnFavorite } from "@/lib/instance-favorites"
import {
  availableInstancePickerFilters,
  defaultInstancePickerFilterIdsSnapshot,
  favoriteInstancePickerFilter,
  filterInstancePickerItems,
  isInstanceIdentity,
  instancePickerFilterIdsFromSnapshot,
  instancePickerFilterIdsSnapshot,
  subscribeInstancePickerFilterIds,
  writeInstancePickerFilterIds,
  type AnyPickerItem,
  type InstancePickerFilter,
  type InstancePickerItem,
  type InstancePickerKind,
} from "@/lib/instance-picker-filters"
import { accessCapabilitiesQueryOptions } from "@/lib/query-options"

export type {
  InstancePickerItem,
  VolumePickerIdentity,
} from "@/lib/instance-picker-filters"

/** A whole type of instance, including ones added later. */
export type InstancePickerGroup = "all" | "accounts" | InstancePickerKind

interface InstancePickerContentProps<Item extends AnyPickerItem> {
  ariaLabel?: string
  emptyMessage?: string
  /** Shows the "Show favorites only" filter. Off ignores a saved choice. */
  favoritesFilter?: boolean
  /**
   * Shows the bar saying which filters apply and how many rows they leave.
   * Off suits a list too short to need it; the filter buttons still show
   * what's on.
   */
  filterBar?: boolean
  /** Form choices shouldn't inherit filters from navigation or change them. */
  filters?: "shared" | "local" | "none"
  /** Stays below the list, whatever it's searched for or filtered by. */
  footer?: React.ReactNode
  /** Off when another field above the picker should take focus first. */
  focusSearch?: boolean
  /** Stays above the list, whatever it's searched for or filtered by. */
  header?: React.ReactNode
  items: ReadonlyArray<Item>
  /** Multi-select shows checkboxes and keeps the picker open on select. */
  multiple?: boolean
  /** Called after the footer link navigates, usually to close the popover. */
  onNavigate?: () => void
  onSelect: (item: Item) => void
  /** Text pasted into search, which can act on it and cancel the paste. */
  onSearchPaste?: (event: React.ClipboardEvent<HTMLInputElement>) => void
  /**
   * Enables the split "All game servers | All databases | All Relays" row. Unlike
   * selecting every row, a group also covers instances added later.
   */
  onSelectGroup?: (group: InstancePickerGroup) => void
  /** Enables the "Select all" bar in multi-select pickers. */
  onSelectMany?: (keys: ReadonlyArray<string>, selected: boolean) => void
  /** Adds an "All instances" segment to the group row. */
  includeAllGroup?: boolean
  /** Adds "All game servers", "All databases", and "All Relays" segments. */
  includeKindGroups?: boolean
  /** Fixed scopes also cover instances created later, even on an empty installation. */
  scopeGroups?: readonly InstancePickerGroup[]
  /** Row being saved; shows a spinner and locks every row until it settles. */
  pendingKey?: string
  /**
   * A row made from what's typed, such as creating what it names, listed
   * after the matches so Enter reaches it once none are left.
   */
  searchItem?: (search: string) => Item | null
  /** Shown before any typing. Choosing it focuses search without committing a value. */
  searchPrompt?: Item
  /** In place of "Search <ariaLabel>". */
  searchPlaceholder?: string
  selectedGroups?: ReadonlySet<InstancePickerGroup>
  selectedKeys: ReadonlySet<string>
  /** Shows a "View all" footer that follows the active type filter. */
  viewAll?: boolean
}

// Kind `server` is shown to users as "Game Server". See AGENTS.md Naming.
const kindPresentation: Record<
  AnyPickerItem["identity"]["kind"],
  { Icon: React.ComponentType<LucideProps>; label: string; plural: string }
> = {
  app: { Icon: AppKindIcon, label: "App", plural: "apps" },
  database: {
    Icon: DatabaseKindIcon,
    label: "Database",
    plural: "databases",
  },
  relay: { Icon: RelayKindIcon, label: "Relay", plural: "Relays" },
  server: {
    Icon: ServerKindIcon,
    label: "Game Server",
    plural: "game servers",
  },
  tunnel: { Icon: TunnelKindIcon, label: "Tunnel", plural: "tunnels" },
  group: { Icon: GroupKindIcon, label: "Group", plural: "groups" },
  action: { Icon: Bolt, label: "Action", plural: "actions" },
  endpoint: { Icon: Cloud, label: "Endpoint", plural: "endpoints" },
  account: { Icon: UserRound, label: "Account", plural: "accounts" },
  mention: { Icon: AtSign, label: "Mention", plural: "mentions" },
  tag: { Icon: Tag, label: "Tag", plural: "tags" },
  variable: { Icon: Variable, label: "Variable", plural: "variables" },
  volume: { Icon: VolumeKindIcon, label: "Volume", plural: "volumes" },
}

const kindOrder: ReadonlyArray<InstancePickerKind> = [
  "server",
  "database",
  "app",
  "tunnel",
  "relay",
]
const emptyGroups: ReadonlySet<InstancePickerGroup> = new Set()
const emptyGroupList: ReadonlyArray<InstancePickerGroup> = []
const emptyFilterList: ReadonlyArray<InstancePickerFilter> = []

function InstancePickerContentView<
  Item extends AnyPickerItem = InstancePickerItem,
>({
  ariaLabel = "Instances",
  emptyMessage = "No instances found",
  favoritesFilter = true,
  filterBar: showFilterBar = true,
  filters: filterMode = "shared",
  focusSearch = true,
  footer,
  header,
  includeAllGroup = false,
  includeKindGroups = true,
  scopeGroups,
  items: sourceItems,
  multiple = false,
  onNavigate,
  onSearchPaste,
  onSelect: selectItem,
  onSelectGroup,
  onSelectMany,
  pendingKey,
  searchItem,
  searchPrompt,
  searchPlaceholder,
  selectedGroups = emptyGroups,
  selectedKeys,
  viewAll = false,
}: InstancePickerContentProps<Item>) {
  const listId = React.useId()
  const searchInputRef = React.useRef<HTMLInputElement>(null)
  const onSelect = React.useCallback(
    (item: Item) => {
      if (item === searchPrompt) {
        searchInputRef.current?.focus()
        return
      }
      selectItem(item)
    },
    [searchPrompt, selectItem]
  )
  const [search, setSearch] = React.useState("")
  const [activeIndex, setActiveIndex] = React.useState(-1)
  const sharedFilters = useInstancePickerFilterIds()
  const [localIds, setLocalIds] = React.useState<ReadonlyArray<string>>([])
  const filterIds = filterMode === "shared" ? sharedFilters.filterIds : localIds
  const setFilterIds =
    filterMode === "shared" ? sharedFilters.setFilterIds : setLocalIds
  const favoriteKeys = useInstanceFavoriteKeys()
  const items = React.useMemo(
    () =>
      favoriteKeys.size === 0
        ? sourceItems
        : sourceItems.map((item) =>
            favoriteKeys.has(instancePickerFavoriteKey(item))
              ? { ...item, favorite: true }
              : item
          ),
    [favoriteKeys, sourceItems]
  )
  const availableFilters = React.useMemo(() => {
    if (filterMode === "none") return emptyFilterList
    const filters = availableInstancePickerFilters(items)
    return favoritesFilter
      ? filters
      : filters.filter((filter) => filter !== favoriteInstancePickerFilter)
  }, [favoritesFilter, items, filterMode])
  const typeFilters = React.useMemo(
    () => availableFilters.filter((filter) => filter.group === "type"),
    [availableFilters]
  )
  const activeFilters = React.useMemo(
    () => availableFilters.filter((filter) => filterIds.includes(filter.id)),
    [availableFilters, filterIds]
  )
  const activeTypeFilters = React.useMemo(
    () => activeFilters.filter((filter) => filter.group === "type"),
    [activeFilters]
  )
  const favoritesOnly = activeFilters.includes(favoriteInstancePickerFilter)
  const showKind = typeFilters.length > 0
  const query = search.trim().toLocaleLowerCase()
  // Search looks through everything; the saved filters return when it clears.
  const appliedFilters = query ? emptyFilterList : activeFilters
  const noFavorites =
    appliedFilters.includes(favoriteInstancePickerFilter) &&
    !items.some((item) => item.favorite === true)
  const typedSearch = search.trim()
  // Creation prompts are actions, so only count matching records.
  const { visibleItems, shown } = React.useMemo(() => {
    if (!query) {
      const filtered = filterInstancePickerItems(items, activeFilters)
      return {
        visibleItems: searchPrompt ? [searchPrompt, ...filtered] : filtered,
        shown: filtered.length,
      }
    }
    const matches = items.filter((item) =>
      matchesInstancePickerSearch(item, query)
    )
    const typed = searchItem?.(typedSearch)
    return {
      visibleItems: typed ? [...matches, typed] : matches,
      shown: matches.length,
    }
  }, [activeFilters, items, query, searchItem, searchPrompt, typedSearch])
  const selectableIndexes = React.useMemo(
    () => visibleItems.flatMap((item, index) => (item.disabled ? [] : [index])),
    [visibleItems]
  )
  const toggleFilter = React.useCallback(
    (filterId: string, checked: boolean) => {
      setFilterIds(
        checked
          ? [...filterIds.filter((id) => id !== filterId), filterId]
          : filterIds.filter((id) => id !== filterId)
      )
    },
    [filterIds, setFilterIds]
  )
  const toggleFavorites = React.useCallback(
    () => toggleFilter(favoriteInstancePickerFilter.id, !favoritesOnly),
    [favoritesOnly, toggleFilter]
  )
  const showAllTypes = React.useCallback(
    () =>
      setFilterIds(
        filterIds.filter(
          (id) => !typeFilters.some((filter) => filter.id === id)
        )
      ),
    [filterIds, setFilterIds, typeFilters]
  )
  const clearFilters = React.useCallback(() => setFilterIds([]), [setFilterIds])
  // A filter bar button unmounts once its filter is gone, so focus that was
  // on it returns to the search field rather than falling to the page.
  const removeFilter = React.useCallback(
    (filterId: string, hadFocus: boolean) => {
      toggleFilter(filterId, false)
      if (hadFocus) searchInputRef.current?.focus()
    },
    [toggleFilter]
  )
  const clearFiltersFromBar = React.useCallback(
    (hadFocus: boolean) => {
      clearFilters()
      if (hadFocus) searchInputRef.current?.focus()
    },
    [clearFilters]
  )
  const groups = React.useMemo(() => {
    if (!onSelectGroup) return emptyGroupList
    if (scopeGroups) return scopeGroups
    const kinds = includeKindGroups
      ? kindOrder.filter((kind) =>
          items.some((item) => item.identity.kind === kind)
        )
      : []
    return includeAllGroup ? (["all", ...kinds] as const) : kinds
  }, [includeAllGroup, includeKindGroups, items, onSelectGroup, scopeGroups])
  const activeItemIndex =
    activeIndex >= 0 && activeIndex < visibleItems.length ? activeIndex : -1
  // One row's details at a time: the row the pointer last rested on, else
  // the highlighted one. Escape shuts them until the pointer or keys move.
  const [pointerKey, setPointerKey] = React.useState<string | null>(null)
  const [detailsShut, setDetailsShut] = React.useState(false)
  // A hover that was still waiting to open when the arrow keys moved.
  const keyedAt = React.useRef(0)
  const detailsKey = detailsShut
    ? null
    : (pointerKey ?? visibleItems[activeItemIndex]?.key ?? null)
  const onDetails = React.useCallback(
    (key: string, change: "open" | "close" | "dismiss") => {
      if (change === "open") {
        if (performance.now() - keyedAt.current < detailsOpenDelay) return
        setDetailsShut(false)
        setPointerKey(key)
      } else {
        if (change === "dismiss") {
          keyedAt.current = performance.now()
          setDetailsShut(true)
        }
        setPointerKey((current) => (current === key ? null : current))
      }
    },
    []
  )

  const scrollElementRef = React.useRef<HTMLDivElement>(null)
  const rowVirtualizer = useVirtualizer({
    count: visibleItems.length,
    estimateSize: () => 46,
    getItemKey: (index) => visibleItems[index]?.key ?? index,
    getScrollElement: () => scrollElementRef.current,
    overscan: 4,
  })

  const moveActive = React.useCallback(
    (direction: 1 | -1) => {
      if (selectableIndexes.length === 0) return
      const position = selectableIndexes.indexOf(activeItemIndex)
      const next =
        position === -1
          ? direction === 1
            ? 0
            : selectableIndexes.length - 1
          : (position + direction + selectableIndexes.length) %
            selectableIndexes.length
      const index = selectableIndexes[next] ?? -1
      setActiveIndex(index)
      keyedAt.current = performance.now()
      setPointerKey(null)
      setDetailsShut(false)
      if (index >= 0) rowVirtualizer.scrollToIndex(index)
    },
    [activeItemIndex, rowVirtualizer, selectableIndexes]
  )
  const handleSearchKeyDown = React.useCallback(
    (event: React.KeyboardEvent<HTMLInputElement>) => {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault()
        moveActive(event.key === "ArrowDown" ? 1 : -1)
        return
      }
      if (event.key !== "Enter") return
      // Without an arrow-key selection, Enter picks the first search result.
      const item =
        visibleItems[activeItemIndex] ??
        (query ? visibleItems[selectableIndexes[0] ?? -1] : undefined)
      if (!item || item.disabled || pendingKey !== undefined) return
      event.preventDefault()
      onSelect(item)
    },
    [
      activeItemIndex,
      moveActive,
      onSelect,
      pendingKey,
      query,
      selectableIndexes,
      visibleItems,
    ]
  )
  const handleSearchChange = React.useCallback(
    (event: React.ChangeEvent<HTMLInputElement>) => {
      setSearch(event.currentTarget.value)
      setActiveIndex(-1)
    },
    []
  )

  const selectableVisibleKeys = React.useMemo(
    () =>
      // Bulk selection chooses concrete rows. Live tags can also include
      // future instances and always require an explicit choice.
      visibleItems.flatMap((item) =>
        item.disabled || item.stands || item.identity.kind === "tag"
          ? []
          : [item.key]
      ),
    [visibleItems]
  )
  const onlyTypeId =
    activeTypeFilters.length === 1 ? activeTypeFilters[0]?.id : undefined
  // Volumes are a type to filter by, with no list of their own to view.
  const filteredKind =
    onlyTypeId === undefined ||
    onlyTypeId === "account" ||
    onlyTypeId === "tag" ||
    onlyTypeId === "volume" ||
    onlyTypeId === "variable" ||
    onlyTypeId === "group"
      ? undefined
      : (onlyTypeId as InstancePickerKind)
  // Search results span every type, so a type filter can't name them.
  const activeKind = query ? undefined : filteredKind
  // "View all" follows the top search result, then the type filter.
  const viewAllKind = query
    ? (visibleItems.flatMap(listableKind)[0] ?? filteredKind)
    : filteredKind
  const activeItem = visibleItems[activeItemIndex]
  // In a phone drawer the search field sits last, next to the keyboard, and
  // the list fills the drawer.
  const searchAtBottom = useDrawerPopoverIsDrawer()

  const searchBar = (
    <div
      className={cn(
        "flex shrink-0 items-center gap-1.5 border-border/70 p-2",
        searchAtBottom ? "border-t" : "border-b"
      )}
    >
      <div className="relative min-w-0 flex-1">
        <Search
          className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground"
          aria-hidden="true"
        />
        <Input
          ref={searchInputRef}
          // On phones, wait for a tap so the keyboard doesn't cover the list.
          autoFocus={focusSearch && !searchAtBottom}
          type="search"
          role="combobox"
          aria-autocomplete="list"
          aria-controls={listId}
          aria-expanded="true"
          aria-activedescendant={
            activeItem
              ? instancePickerOptionId(listId, activeItem.key)
              : undefined
          }
          value={search}
          onChange={handleSearchChange}
          onKeyDown={handleSearchKeyDown}
          onPaste={onSearchPaste}
          placeholder={
            searchPlaceholder ?? `Search ${ariaLabel.toLocaleLowerCase()}`
          }
          aria-label={`Search ${ariaLabel.toLocaleLowerCase()}`}
          className={cn(
            "bg-input/14 pr-2 pl-8",
            searchAtBottom ? "h-10" : "h-8 text-sm"
          )}
        />
      </div>
      {favoritesFilter && filterMode !== "none" ? (
        <InstancePickerToolButton
          active={favoritesOnly}
          label="Show favorites only"
          touch={searchAtBottom}
          onClick={toggleFavorites}
        >
          <Star
            className={cn(
              "size-3.5",
              favoritesOnly &&
                "fill-amber-400 text-amber-400 light:text-amber-500"
            )}
            aria-hidden="true"
          />
        </InstancePickerToolButton>
      ) : null}
      {typeFilters.length > 0 ? (
        <InstancePickerTypeMenu
          activeFilters={activeTypeFilters}
          filters={typeFilters}
          touch={searchAtBottom}
          onShowAll={showAllTypes}
          onToggle={toggleFilter}
        />
      ) : null}
    </div>
  )

  // Saved filters carry across pickers, so the bar always says what's
  // applied, even when nothing is, and that a search looks past them.
  const filterBar =
    showFilterBar && items.length > 0 ? (
      <InstancePickerFilterBar
        activeFilters={activeFilters}
        atBottom={searchAtBottom}
        searching={query.length > 0}
        shown={shown}
        total={items.length}
        onClear={clearFiltersFromBar}
        onRemove={removeFilter}
      />
    ) : null

  return (
    <>
      {searchAtBottom ? null : searchBar}
      {searchAtBottom ? null : filterBar}
      {multiple && onSelectMany ? (
        <InstancePickerBulkBar
          itemKeys={selectableVisibleKeys}
          kind={activeKind}
          selectedKeys={selectedKeys}
          onSelectMany={onSelectMany}
        />
      ) : null}
      {onSelectGroup && groups.length > 0 && query.length === 0 ? (
        <InstancePickerGroupRow
          groups={groups}
          selectedGroups={selectedGroups}
          onSelect={onSelectGroup}
        />
      ) : null}
      {header}
      {visibleItems.length > 0 ? (
        <div
          ref={scrollElementRef}
          id={listId}
          role="listbox"
          aria-label={ariaLabel}
          aria-multiselectable={multiple || undefined}
          className={cn(
            "overflow-y-auto overscroll-contain p-1.5",
            searchAtBottom ? "min-h-0" : "max-h-72"
          )}
        >
          <div
            className="relative w-full"
            style={{ height: `${rowVirtualizer.getTotalSize()}px` }}
          >
            {rowVirtualizer.getVirtualItems().map((virtualRow) => {
              const item = visibleItems[virtualRow.index]
              if (!item) return null
              return (
                <div
                  key={virtualRow.key}
                  ref={rowVirtualizer.measureElement}
                  className={cn(
                    "absolute top-0 left-0 w-full pb-0.5",
                    virtualRow.index < visibleItems.length - 1 &&
                      "border-b border-border/50"
                  )}
                  data-index={virtualRow.index}
                  style={{ transform: `translateY(${virtualRow.start}px)` }}
                >
                  <InstancePickerRowButton
                    active={virtualRow.index === activeItemIndex}
                    detailsOpen={detailsKey === item.key}
                    onDetails={onDetails}
                    id={instancePickerOptionId(listId, item.key)}
                    item={item}
                    locked={pendingKey !== undefined}
                    multiple={multiple}
                    pending={pendingKey === item.key}
                    checked={rowChecked(item, selectedKeys)}
                    showKind={showKind}
                    onSelect={onSelect as (item: AnyPickerItem) => void}
                  />
                </div>
              )
            })}
          </div>
        </div>
      ) : (
        <InstancePickerEmptyState
          favoritesOnly={noFavorites}
          filtered={appliedFilters.length > 0 && items.length > 0}
          message={items.length === 0 ? emptyMessage : undefined}
          searching={query.length > 0}
          onClearFilters={noFavorites ? toggleFavorites : clearFilters}
        />
      )}
      {viewAll ? (
        <InstancePickerViewAll
          activeKind={viewAllKind}
          items={items}
          search={search.trim()}
          onNavigate={onNavigate}
        />
      ) : null}
      {footer}
      {searchAtBottom ? filterBar : null}
      {searchAtBottom ? searchBar : null}
    </>
  )
}

export const InstancePickerContent = React.memo(
  InstancePickerContentView
) as typeof InstancePickerContentView

function useInstancePickerFilterIds() {
  const { data: userId } = useQuery({
    ...accessCapabilitiesQueryOptions(),
    select: (capabilities) => capabilities.user.id,
  })
  const getSnapshot = React.useCallback(
    () =>
      userId
        ? instancePickerFilterIdsSnapshot(userId)
        : defaultInstancePickerFilterIdsSnapshot(),
    [userId]
  )
  const snapshot = React.useSyncExternalStore(
    subscribeInstancePickerFilterIds,
    getSnapshot,
    defaultInstancePickerFilterIdsSnapshot
  )
  const filterIds = React.useMemo(
    () => instancePickerFilterIdsFromSnapshot(snapshot),
    [snapshot]
  )
  const setFilterIds = React.useCallback(
    (next: ReadonlyArray<string>) => {
      if (userId) writeInstancePickerFilterIds(userId, next)
    },
    [userId]
  )
  return { filterIds, setFilterIds }
}

const kilnFavoriteKey = instanceFavoriteKey(kilnFavorite)

function instancePickerFavoriteKey(item: AnyPickerItem): string {
  const { identity } = item
  if (!isInstanceIdentity(identity)) return ""
  return isKilnIdentity(identity)
    ? kilnFavoriteKey
    : instanceFavoriteKey(identity)
}

/** What "View all" can list this row under; Kiln isn't a Relay to list. */
function listableKind({
  identity,
}: AnyPickerItem): ReadonlyArray<InstancePickerKind> {
  return !isInstanceIdentity(identity) || isKilnIdentity(identity)
    ? []
    : [identity.kind]
}

function matchesInstancePickerSearch(
  item: AnyPickerItem,
  query: string
): boolean {
  return `${item.name} ${item.meta} ${item.searchText ?? ""}`
    .toLocaleLowerCase()
    .includes(query)
}

function instancePickerOptionId(listId: string, key: string) {
  return `${listId}-${key.replace(/[^\w-]/g, "_")}`
}

const toolButtonClassName =
  "relative grid shrink-0 place-items-center rounded-md border border-border/70 text-muted-foreground transition-colors outline-none hover:bg-muted/55 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40 data-[state=open]:bg-muted/55 data-[state=open]:text-foreground"
const activeToolButtonClassName =
  "border-primary/45 bg-primary/8 text-primary-ink"
const toolButtonSize = (touch: boolean) => (touch ? "size-10" : "size-8")
// A tap moves focus to what it lands on, closing a phone's keyboard; cancelling
// it keeps the search field focused while filtering.
const keepSearchFocus = (event: React.SyntheticEvent | Event) =>
  event.preventDefault()
// Closing returns focus to the trigger; skip that while the search field still
// has it, but let a keyboard user who moved into the popover get it back.
const keepTypingFocus = (event: Event) => {
  if (document.activeElement instanceof HTMLInputElement) event.preventDefault()
}

const InstancePickerToolButton = React.memo(function InstancePickerToolButton({
  active,
  children,
  label,
  onClick,
  touch,
}: {
  active: boolean
  children: React.ReactNode
  label: string
  onClick: () => void
  /** Touch-sized, and leaves the search field focused. */
  touch: boolean
}) {
  const button = (
    <button
      type="button"
      aria-label={label}
      aria-pressed={active}
      className={cn(
        toolButtonClassName,
        toolButtonSize(touch),
        active && activeToolButtonClassName
      )}
      onClick={onClick}
      onMouseDown={touch ? keepSearchFocus : undefined}
    >
      {children}
    </button>
  )
  return touch ? (
    button
  ) : (
    <Tooltip delayDuration={350}>
      <TooltipTrigger asChild>{button}</TooltipTrigger>
      <TooltipContent className="z-[90]" sideOffset={6}>
        {label}
      </TooltipContent>
    </Tooltip>
  )
})

const InstancePickerTypeMenu = React.memo(function InstancePickerTypeMenu({
  activeFilters,
  filters,
  onShowAll,
  onToggle,
  touch,
}: {
  activeFilters: ReadonlyArray<InstancePickerFilter>
  filters: ReadonlyArray<InstancePickerFilter>
  onShowAll: () => void
  onToggle: (filterId: string, checked: boolean) => void
  /**
   * For a search bar above a phone's keyboard: touch-sized, opens upward, and
   * leaves the search field focused so the keyboard stays open.
   */
  touch: boolean
}) {
  const filtered = activeFilters.length > 0
  const trigger = (
    <button
      type="button"
      aria-label={
        filtered
          ? `Filter by type, showing ${activeFilters
              .map((filter) => filter.label.toLocaleLowerCase())
              .join(" and ")}`
          : "Filter by type"
      }
      className={cn(
        toolButtonClassName,
        toolButtonSize(touch),
        filtered && activeToolButtonClassName
      )}
      onMouseDown={touch ? keepSearchFocus : undefined}
    >
      <ListFilter className="size-3.5" aria-hidden="true" />
    </button>
  )

  // A menu moves focus into itself, which would close the keyboard; a popover
  // can open without taking focus.
  if (touch) {
    return (
      <Popover>
        <PopoverTrigger asChild>{trigger}</PopoverTrigger>
        <PopoverContent
          align="end"
          side="top"
          aria-label="Filter by type"
          className="z-[80] w-48 p-1"
          onCloseAutoFocus={keepTypingFocus}
          onOpenAutoFocus={keepSearchFocus}
        >
          {filters.map((filter) => {
            const { Icon } = kindPresentation[filter.id as InstancePickerKind]
            const checked = activeFilters.includes(filter)
            return (
              <button
                key={filter.id}
                type="button"
                aria-pressed={checked}
                className={touchMenuItemClassName}
                onClick={() => onToggle(filter.id, !checked)}
                onMouseDown={keepSearchFocus}
              >
                <Icon className="size-4" aria-hidden="true" />
                {filter.label}
                {checked ? (
                  <Check
                    className="absolute right-2.5 size-4"
                    aria-hidden="true"
                  />
                ) : null}
              </button>
            )
          })}
          {filtered ? (
            <>
              <div className="-mx-1 my-1 h-px bg-border" />
              <button
                type="button"
                className={cn(touchMenuItemClassName, "text-muted-foreground")}
                onClick={onShowAll}
                onMouseDown={keepSearchFocus}
              >
                Show all types
              </button>
            </>
          ) : null}
        </PopoverContent>
      </Popover>
    )
  }

  return (
    <DropdownMenu modal={false}>
      <Tooltip delayDuration={350}>
        <TooltipTrigger asChild>
          <DropdownMenuTrigger asChild>{trigger}</DropdownMenuTrigger>
        </TooltipTrigger>
        <TooltipContent className="z-[90]" sideOffset={6}>
          Filter by type
        </TooltipContent>
      </Tooltip>
      <DropdownMenuContent align="end" className="z-[80] w-44 p-1">
        {filters.map((filter) => {
          const { Icon } = kindPresentation[filter.id as InstancePickerKind]
          return (
            <DropdownMenuCheckboxItem
              key={filter.id}
              checked={activeFilters.includes(filter)}
              className="gap-2 py-1.5"
              onCheckedChange={(checked) =>
                onToggle(filter.id, checked === true)
              }
              onSelect={(event) => event.preventDefault()}
            >
              <Icon className="size-3.5" aria-hidden="true" />
              {filter.label}
            </DropdownMenuCheckboxItem>
          )
        })}
        {filtered ? (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              className="py-1.5 text-muted-foreground"
              onSelect={onShowAll}
            >
              Show all types
            </DropdownMenuItem>
          </>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  )
})

const InstancePickerFilterBar = React.memo(function InstancePickerFilterBar({
  activeFilters,
  atBottom,
  onClear,
  onRemove,
  searching,
  shown,
  total,
}: {
  activeFilters: ReadonlyArray<InstancePickerFilter>
  /** Sits above a phone's search field: touch-sized, keeps it focused. */
  atBottom: boolean
  onClear: (hadFocus: boolean) => void
  onRemove: (filterId: string, hadFocus: boolean) => void
  searching: boolean
  shown: number
  total: number
}) {
  const filtered = activeFilters.length > 0
  const barRef = React.useRef<HTMLDivElement>(null)
  // Removing filters can unmount whichever bar control holds focus, not just
  // the one pressed, so any focus inside the bar goes back to search.
  const focusInBar = () =>
    barRef.current?.contains(document.activeElement) ?? false
  const removeChip = React.useCallback(
    (filterId: string) => onRemove(filterId, focusInBar()),
    [onRemove]
  )
  return (
    <div
      ref={barRef}
      className={cn(
        "flex min-h-9 shrink-0 items-center gap-1.5 border-border/70 bg-muted/25 px-2 py-1",
        atBottom ? "border-t" : "border-b"
      )}
    >
      {searching || !filtered ? (
        <span className="type-meta flex min-w-0 flex-1 items-center gap-1.5 text-muted-foreground">
          {searching ? (
            <Search className="size-3 shrink-0" aria-hidden="true" />
          ) : (
            <ListFilter className="size-3 shrink-0" aria-hidden="true" />
          )}
          <span className="truncate">
            {searching
              ? filtered
                ? "Searching everything, filters paused"
                : "Searching everything"
              : "No filters"}
          </span>
        </span>
      ) : (
        <div
          role="group"
          aria-label="Active filters"
          className="flex min-w-0 flex-1 flex-wrap items-center gap-1"
        >
          {activeFilters.map((filter) => (
            <InstancePickerFilterChip
              key={filter.id}
              filter={filter}
              touch={atBottom}
              onRemove={removeChip}
            />
          ))}
        </div>
      )}
      <span className="type-meta shrink-0 text-muted-foreground tabular-nums">
        {shown === total ? `${total} total` : `${shown} of ${total}`}
      </span>
      {filtered && !searching ? (
        <button
          type="button"
          className={cn(
            "type-meta shrink-0 rounded-sm px-1 text-muted-foreground underline-offset-2 outline-none hover:text-foreground hover:underline focus-visible:underline",
            atBottom && "h-8"
          )}
          onClick={() => onClear(focusInBar())}
          onMouseDown={atBottom ? keepSearchFocus : undefined}
        >
          Show all
        </button>
      ) : null}
    </div>
  )
})

const InstancePickerFilterChip = React.memo(function InstancePickerFilterChip({
  filter,
  onRemove,
  touch,
}: {
  filter: InstancePickerFilter
  onRemove: (filterId: string) => void
  touch: boolean
}) {
  const Icon =
    filter.group === "type"
      ? kindPresentation[filter.id as InstancePickerKind].Icon
      : Star
  return (
    <span
      className={cn(
        "type-meta inline-flex items-center gap-1 rounded-md border border-primary/35 bg-primary/8 pl-2 text-primary-ink",
        touch ? "h-8" : "h-6"
      )}
    >
      <Icon className="size-3 shrink-0" aria-hidden="true" />
      {filter.label}
      <button
        type="button"
        aria-label={`Remove ${filter.label.toLocaleLowerCase()} filter`}
        className={cn(
          "grid place-items-center rounded-sm text-primary-ink/70 outline-none hover:bg-primary/15 hover:text-primary-ink focus-visible:ring-2 focus-visible:ring-ring/40",
          touch ? "mr-0.5 size-7" : "mr-0.5 size-5"
        )}
        onClick={() => onRemove(filter.id)}
        onMouseDown={touch ? keepSearchFocus : undefined}
      >
        <X className="size-3" aria-hidden="true" />
      </button>
    </span>
  )
})

const touchMenuItemClassName =
  "type-menu relative flex h-10 w-full items-center gap-2 rounded-md pr-9 pl-2.5 text-left outline-none select-none active:bg-popover-accent active:text-popover-accent-foreground focus-visible:bg-popover-accent"

const InstancePickerBulkBar = React.memo(function InstancePickerBulkBar({
  itemKeys,
  kind,
  onSelectMany,
  selectedKeys,
}: {
  itemKeys: ReadonlyArray<string>
  kind?: InstancePickerKind
  onSelectMany: (keys: ReadonlyArray<string>, selected: boolean) => void
  selectedKeys: ReadonlySet<string>
}) {
  const selectedVisible = itemKeys.filter((key) => selectedKeys.has(key)).length
  const state =
    selectedVisible === 0
      ? "none"
      : selectedVisible === itemKeys.length
        ? "all"
        : "some"

  return (
    <div className="flex items-center gap-2 border-b border-border/70 px-2 py-1.5">
      <button
        type="button"
        role="checkbox"
        aria-checked={
          state === "all" ? true : state === "some" ? "mixed" : false
        }
        disabled={itemKeys.length === 0}
        className="type-control-sm flex items-center gap-2 rounded-md px-2 py-1 text-left outline-none hover:bg-popover-accent focus-visible:ring-2 focus-visible:ring-ring/40 disabled:opacity-50"
        onClick={() => onSelectMany(itemKeys, state !== "all")}
      >
        <InstancePickerCheckbox state={state} />
        Select all {kind ? kindPresentation[kind].plural : "shown"}
      </button>
      <span className="type-meta ml-auto text-muted-foreground">
        {selectedKeys.size} selected
      </span>
      {selectedKeys.size > 0 ? (
        <button
          type="button"
          className="type-meta mr-1.5 text-muted-foreground underline-offset-2 outline-none hover:text-foreground hover:underline focus-visible:underline"
          onClick={() => onSelectMany(Array.from(selectedKeys), false)}
        >
          Clear
        </button>
      ) : null}
    </div>
  )
})

const InstancePickerRowButton = React.memo(function InstancePickerRowButton({
  active,
  id,
  item,
  locked,
  multiple,
  onSelect,
  pending,
  checked,
  showKind,
  detailsOpen,
  onDetails,
}: {
  active: boolean
  /** Chosen, or for a row that stands for others, how many of them are. */
  checked: "all" | "none" | "some"
  /** Whether its details show; the picker keeps one open at a time. */
  detailsOpen: boolean
  onDetails: (key: string, change: "open" | "close" | "dismiss") => void
  id: string
  item: AnyPickerItem
  locked: boolean
  multiple: boolean
  onSelect: (item: AnyPickerItem) => void
  pending: boolean
  showKind: boolean
}) {
  const { identity } = item
  const kind = kindPresentation[identity.kind]
  const selected = checked === "all"
  const plain = isInstanceIdentity(identity)
  const kiln = plain && isKilnIdentity(identity)

  const detailsId = item.details ? `${id}-details` : undefined
  const row = (
    <button
      type="button"
      id={id}
      role="option"
      aria-busy={pending || undefined}
      aria-describedby={detailsId}
      aria-selected={selected}
      tabIndex={-1}
      disabled={item.disabled || locked}
      className={cn(
        "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left transition-[color,background-color,box-shadow] duration-100 outline-none hover:bg-popover-accent hover:text-popover-accent-foreground focus-visible:bg-popover-accent focus-visible:text-popover-accent-foreground focus-visible:ring-2 focus-visible:ring-ring/35 disabled:cursor-not-allowed disabled:opacity-50",
        active && "bg-popover-accent text-popover-accent-foreground",
        selected &&
          !multiple &&
          "bg-primary/8 shadow-[inset_0_0_0_1px_color-mix(in_oklab,var(--primary)_35%,transparent)]"
      )}
      onClick={() => onSelect(item)}
    >
      {multiple ? <InstancePickerCheckbox state={checked} /> : null}
      {item.card ??
        (identity.kind === "group" ? (
          <GroupPickerCard
            groupId={identity.id}
            meta={item.meta}
            name={item.name}
          />
        ) : !plain ? null : (
          <InstanceCard
            className="min-w-0 flex-1 gap-2"
            iconClassName="border-0 bg-muted/55"
            instance={identity}
            meta={item.meta}
            metaClassName="font-mono"
            name={item.name}
            nameClassName="type-control-sm"
            status={item.status}
            statusClassName="ring-popover"
          />
        ))}
      {pending ? (
        <LoaderCircle
          className="size-3.5 shrink-0 animate-spin text-primary-ink"
          aria-hidden="true"
        />
      ) : showKind ? (
        <span className="shrink-0 text-muted-foreground/70 light:text-muted-foreground/85">
          {kiln ? (
            <HearthMark className="size-3.5 text-current" />
          ) : (
            <kind.Icon className="size-3.5" aria-hidden="true" />
          )}
          <span className="sr-only">{kiln ? "Kiln" : kind.label}</span>
        </span>
      ) : null}
    </button>
  )
  if (!item.details) return row
  return (
    <>
      <InstancePickerRowDetails
        open={detailsOpen}
        onChange={(change) => onDetails(item.key, change)}
        details={item.details}
      >
        {row}
      </InstancePickerRowDetails>
      <span id={detailsId} className="sr-only">
        {item.details}
      </span>
    </>
  )
})

const detailsOpenDelay = 250

// A row's details, beside it while the pointer rests on it or the arrow keys
// reach it. Only to read: it lets the pointer through, so a stray click can't
// land outside the picker and close it.
function InstancePickerRowDetails({
  open,
  onChange,
  children,
  details,
}: {
  open: boolean
  onChange: (change: "open" | "close" | "dismiss") => void
  children: React.ReactElement
  details: React.ReactNode
}) {
  return (
    <HoverCard
      open={open}
      onOpenChange={(next) => onChange(next ? "open" : "close")}
      openDelay={detailsOpenDelay}
      closeDelay={60}
    >
      <HoverCardTrigger asChild>{children}</HoverCardTrigger>
      <HoverCardContent
        side="right"
        align="start"
        sideOffset={10}
        collisionPadding={8}
        aria-hidden="true"
        // Escape closes the card, then the next one the picker.
        onEscapeKeyDown={() => onChange("dismiss")}
        // Never bigger than the room beside the row.
        className="pointer-events-none z-[80] max-h-(--radix-hover-card-content-available-height) w-72 max-w-(--radix-hover-card-content-available-width) overflow-hidden"
      >
        {details}
      </HoverCardContent>
    </HoverCard>
  )
}

// A row is chosen or not; one that stands for others is as chosen as they.
function rowChecked(
  item: AnyPickerItem,
  selectedKeys: ReadonlySet<string>
): "all" | "none" | "some" {
  if (!item.stands) return selectedKeys.has(item.key) ? "all" : "none"
  const chosen = item.stands.filter((key) => selectedKeys.has(key)).length
  return chosen === 0 ? "none" : chosen === item.stands.length ? "all" : "some"
}

function InstancePickerCheckbox({ state }: { state: "all" | "none" | "some" }) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "grid size-4 shrink-0 place-items-center rounded-sm border",
        state === "all"
          ? "border-primary bg-primary text-primary-foreground"
          : state === "some"
            ? "border-primary text-primary-ink"
            : "border-input"
      )}
    >
      {state === "all" ? (
        <Check className="size-3" strokeWidth={3} />
      ) : state === "some" ? (
        <Minus className="size-3" strokeWidth={3} />
      ) : null}
    </span>
  )
}

export const instancePickerGroups: Record<
  InstancePickerGroup,
  { Icon: React.ComponentType<LucideProps>; label: string }
> = {
  accounts: { Icon: UserRound, label: "All accounts" },
  all: { Icon: Layers, label: "All instances" },
  app: { Icon: AppKindIcon, label: "All Apps" },
  database: { Icon: DatabaseKindIcon, label: "All databases" },
  relay: { Icon: RelayKindIcon, label: "All Relays" },
  server: { Icon: ServerKindIcon, label: "All game servers" },
  tunnel: { Icon: TunnelKindIcon, label: "All tunnels" },
}

const InstancePickerGroupRow = React.memo(function InstancePickerGroupRow({
  groups,
  onSelect,
  selectedGroups,
}: {
  groups: ReadonlyArray<InstancePickerGroup>
  onSelect: (group: InstancePickerGroup) => void
  selectedGroups: ReadonlySet<InstancePickerGroup>
}) {
  return (
    <div className="border-b border-border/70 p-1.5">
      <div
        role="group"
        aria-label={
          groups.includes("accounts") ? "Target scopes" : "Whole instance types"
        }
        className={cn(
          "overflow-hidden rounded-md border border-border/70 bg-muted/25",
          groups.length > 4
            ? "grid grid-cols-2 gap-px"
            : "flex divide-x divide-border/70"
        )}
      >
        {groups.map((group) => {
          const { Icon, label } = instancePickerGroups[group]
          const selected = selectedGroups.has(group)
          return (
            <button
              key={group}
              type="button"
              aria-pressed={selected}
              title={label}
              className={cn(
                "type-control-sm flex h-9 min-w-0 flex-1 items-center justify-center gap-1.5 px-2 text-muted-foreground transition-colors duration-100 outline-none hover:bg-popover-accent hover:text-popover-accent-foreground focus-visible:bg-popover-accent focus-visible:text-popover-accent-foreground",
                groups.length === 3 && "flex-auto px-1",
                selected &&
                  "bg-primary/8 text-foreground shadow-[inset_0_0_0_1px_color-mix(in_oklab,var(--primary)_35%,transparent)]"
              )}
              onClick={() => onSelect(group)}
            >
              <Icon className="size-3.5 shrink-0" aria-hidden="true" />
              <span className="truncate">{label}</span>
            </button>
          )
        })}
      </div>
    </div>
  )
})

function InstancePickerEmptyState({
  favoritesOnly,
  filtered,
  message,
  onClearFilters,
  searching,
}: {
  favoritesOnly: boolean
  filtered: boolean
  message?: string
  onClearFilters: () => void
  searching: boolean
}) {
  return (
    // Gives up height like the list it stands in for, so a footer stays.
    <div className="min-h-0 shrink overflow-y-auto">
      <div className="px-4 py-6 text-center">
        <p className="type-control-sm">
          {message ??
            (searching
              ? "Nothing matches your search"
              : favoritesOnly
                ? "No favorites yet"
                : "Nothing matches these filters")}
        </p>
        {filtered ? (
          <button
            type="button"
            className="type-meta mt-1 text-muted-foreground underline underline-offset-2 outline-none hover:text-foreground"
            onClick={onClearFilters}
          >
            {favoritesOnly ? "Show everything" : "Clear filters"}
          </button>
        ) : message === undefined ? (
          <p className="type-meta mt-1 text-muted-foreground">
            Try a name, version, or ID.
          </p>
        ) : null}
      </div>
    </div>
  )
}

const footerRowClassName =
  "type-control-sm group flex h-9 w-full items-center gap-2 rounded-md bg-muted/45 px-2.5 text-foreground transition-colors outline-none hover:bg-muted/70 focus-visible:ring-2 focus-visible:ring-ring/40"

const footerRowArrowClassName =
  "ml-auto size-3.5 text-muted-foreground transition-transform duration-150 group-hover:translate-x-0.5 group-focus-visible:translate-x-0.5"

/** A choice beside the instances, for the picker's `header`. */
export const InstancePickerHeaderAction = React.memo(
  function InstancePickerHeaderAction({
    label,
    onClick,
    selected,
  }: {
    label: string
    onClick: () => void
    selected: boolean
  }) {
    return (
      <div className="border-b border-border/70 p-1.5">
        <button
          type="button"
          aria-pressed={selected}
          className="type-control-sm flex h-9 w-full items-center gap-2 rounded-md px-2.5 text-foreground transition-colors outline-none hover:bg-muted/55 focus-visible:ring-2 focus-visible:ring-ring/40"
          onClick={onClick}
        >
          <span>{label}</span>
          {selected ? (
            <Check
              className="ml-auto size-3.5 text-primary-ink"
              aria-hidden="true"
            />
          ) : null}
        </button>
      </div>
    )
  }
)

/** Something to do instead of choosing, for the picker's `footer`. */
export const InstancePickerFooterAction = React.memo(
  function InstancePickerFooterAction({
    icon: Icon,
    label,
    onClick,
  }: {
    icon: React.ComponentType<LucideProps>
    label: string
    onClick: () => void
  }) {
    return (
      <div className="border-t border-border/70 p-1.5">
        <button type="button" className={footerRowClassName} onClick={onClick}>
          <Icon className="size-3.5" aria-hidden="true" />
          <span>{label}</span>
          <ArrowRight className={footerRowArrowClassName} aria-hidden="true" />
        </button>
      </div>
    )
  }
)

const viewAllDestinations = {
  app: { label: "View all apps", to: "/infra/apps" },
  database: { label: "View all databases", to: "/infra/databases" },
  relay: { label: "View all Relays", to: "/infra/relays" },
  server: { label: "View all servers", to: "/infra/servers" },
  tunnel: { label: "View all tunnels", to: "/infra/tunnels" },
} as const

const InstancePickerViewAll = React.memo(function InstancePickerViewAll({
  activeKind,
  items,
  onNavigate,
  search,
}: {
  activeKind?: InstancePickerKind
  items: ReadonlyArray<AnyPickerItem>
  onNavigate?: () => void
  search: string
}) {
  const kind = activeKind ?? items.flatMap(listableKind)[0] ?? "server"
  const destination = viewAllDestinations[kind]
  const { Icon } = kindPresentation[kind]

  return (
    <div className="border-t border-border/70 p-1.5">
      <Link
        to={destination.to}
        search={search ? { search } : {}}
        onClick={onNavigate}
        className={footerRowClassName}
      >
        <Icon className="size-3.5" aria-hidden="true" />
        <span>{destination.label}</span>
        <ArrowRight className={footerRowArrowClassName} aria-hidden="true" />
      </Link>
    </div>
  )
})
