import {
  memo,
  useCallback,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react"
import {
  ArrowLeft,
  Bookmark,
  Check,
  ChevronsUpDown,
  ChevronRight,
  Eye,
  KeyRound,
  Lock,
  Search,
  ShieldCheck,
  SlidersHorizontal,
  Trash2,
  TriangleAlert,
  Undo2,
  Wrench,
  X,
  type LucideIcon,
} from "lucide-react"
import {
  permissionBlocks,
  type AccessPermission,
  type PermissionScopeType,
  type PermissionSelection,
} from "@workspace/contracts/access-permissions"
import {
  instanceKind,
  instanceNouns,
  nounLabel,
} from "@workspace/contracts/instance-kind"
import { Badge } from "@workspace/ui/components/badge"
import { Button } from "@workspace/ui/components/button"
import {
  Command,
  CommandEmpty,
  CommandInput,
  CommandItem,
  CommandList,
} from "@workspace/ui/components/command"
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@workspace/ui/components/popover"
import { Skeleton } from "@workspace/ui/components/skeleton"
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@workspace/ui/components/tooltip"
import { cn } from "@workspace/ui/lib/utils"
import { instanceKindIcons } from "@/components/instance-kind-icon"
import type {
  PermissionAssignment,
  PermissionContext,
  PermissionTarget,
} from "@/components/permission-editor"
import {
  isDestructive,
  isHostLevel,
  permissionDefinition,
  permissionNodeOption,
  selectionKey,
  tryExpandSelections,
} from "@/lib/permission-nodes"

/** A resource in the editor, and how saving would change it. */
export interface AccessEditorTarget extends PermissionTarget {
  change?: "new" | "edited" | "revoke"
  /** They hold this access already; otherwise saving sends an invitation. */
  saved: boolean
  /** Its permissions are still loading. */
  loading?: boolean
}

/** Saved access marked for removal; saving revokes it. */
export interface RemovedTarget {
  key: string
  context: PermissionContext
}

/**
 * A person's access, one resource at a time: the resources on the left, and
 * for the selected one a role to start from and the permissions it adds up
 * to, as switches grouped the way Kiln's pages are.
 */
export const UserAccessEditor = memo(function UserAccessEditor({
  targets,
  removed,
  activeKey,
  onActiveChange,
  onChange,
  onRemove,
  onRestore,
  addButton,
  disabled,
  emptyTitle,
  emptyMessage,
}: {
  targets: ReadonlyArray<AccessEditorTarget>
  removed: ReadonlyArray<RemovedTarget>
  activeKey?: string
  onActiveChange: (key: string) => void
  onChange: (key: string, assignment: PermissionAssignment) => void
  onRemove: (key: string) => void
  onRestore: (key: string) => void
  addButton: ReactNode
  disabled: boolean
  emptyTitle: string
  emptyMessage: string
}) {
  const active =
    targets.find((target) => target.key === activeKey) ?? targets[0]
  // Phones show the list or one resource. Picking or adding a resource opens
  // it; the back button, or removing it, returns to the list.
  const [listOpen, setListOpen] = useState(true)
  const [seenKey, setSeenKey] = useState(activeKey)
  if (seenKey !== activeKey) {
    setSeenKey(activeKey)
    setListOpen(!activeKey)
  }
  const granted = targets.filter((target) => !target.locked)
  const owned = targets.filter((target) => target.locked)
  const select = useCallback(
    (key: string) => {
      onActiveChange(key)
      setListOpen(false)
    },
    [onActiveChange]
  )

  return (
    <div className="grid min-h-0 flex-1 md:grid-cols-[17rem_minmax(0,1fr)]">
      <nav
        aria-label="Resources"
        className={cn(
          "flex min-h-0 flex-col border-r bg-muted/10",
          !listOpen && "max-md:hidden"
        )}
      >
        <div className="flex h-12 shrink-0 items-center gap-2 border-b pr-2.5 pl-4">
          <h3 className="type-label flex-1 text-muted-foreground">
            Resources
            {granted.length ? (
              <span className="tabular-nums"> · {granted.length}</span>
            ) : null}
          </h3>
          {addButton}
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain py-1.5">
          {granted.length ? (
            <ul>
              {granted.map((target) => (
                <ResourceItem
                  key={target.key}
                  target={target}
                  selected={target.key === active?.key}
                  onSelect={select}
                />
              ))}
            </ul>
          ) : (
            <p className="type-support px-4 py-3 text-muted-foreground">
              Nothing yet.
            </p>
          )}
          {removed.length ? (
            <RailSection title="Removing on save">
              {removed.map((entry) => (
                <RemovedItem
                  key={entry.key}
                  entry={entry}
                  disabled={disabled}
                  onRestore={onRestore}
                />
              ))}
            </RailSection>
          ) : null}
          {owned.length ? (
            <RailSection title="In charge">
              {owned.map((target) => (
                <ResourceItem
                  key={target.key}
                  target={target}
                  selected={target.key === active?.key}
                  onSelect={select}
                />
              ))}
            </RailSection>
          ) : null}
        </div>
      </nav>
      <div
        className={cn(
          "flex min-h-0 min-w-0 flex-col",
          listOpen && "max-md:hidden"
        )}
      >
        {active ? (
          <ResourceDetail
            key={active.key}
            target={active}
            disabled={disabled}
            onChange={onChange}
            onRemove={onRemove}
            onBack={() => setListOpen(true)}
          />
        ) : (
          <EmptyDetail
            title={emptyTitle}
            message={emptyMessage}
            addButton={addButton}
          />
        )}
      </div>
    </div>
  )
})

function RailSection({
  title,
  children,
}: {
  title: string
  children: ReactNode
}) {
  return (
    <section className="mt-3 border-t pt-2">
      <h4 className="type-technical-label px-4 pb-1 text-muted-foreground">
        {title}
      </h4>
      <ul>{children}</ul>
    </section>
  )
}

function EmptyDetail({
  title,
  message,
  addButton,
}: {
  title: string
  message: string
  addButton: ReactNode
}) {
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center">
      <span className="flex size-11 items-center justify-center border bg-muted/30">
        <KeyRound className="size-5 text-muted-foreground" />
      </span>
      <div className="space-y-1">
        <p className="type-card-title">{title}</p>
        <p className="type-support max-w-sm text-muted-foreground">{message}</p>
      </div>
      {addButton}
    </div>
  )
}

function KindIcon({
  scopeType,
  className,
}: {
  scopeType: PermissionScopeType
  className?: string
}) {
  const Icon = instanceKindIcons[instanceKind(scopeType)]
  return <Icon aria-hidden className={className} />
}

const kindNoun = (scopeType: PermissionScopeType) =>
  instanceNouns[instanceKind(scopeType)]

function contextName(context: PermissionContext) {
  return context.scope.resourceType === "relay"
    ? (context.relayName ?? context.scope.relayId)
    : (context.resourceName ?? context.scope.resourceId)
}

function contextPlace(context: PermissionContext) {
  const kind = nounLabel(kindNoun(context.scope.resourceType))
  return context.scope.resourceType === "relay"
    ? kind
    : `${kind} on ${context.relayName ?? context.scope.relayId}`
}

const changeCopy = {
  new: { label: "New", className: "text-sky-700 dark:text-sky-300" },
  edited: { label: "Edited", className: "text-primary-ink" },
  revoke: { label: "Removing", className: "text-destructive" },
} as const

const ResourceItem = memo(function ResourceItem({
  target,
  selected,
  onSelect,
}: {
  target: AccessEditorTarget
  selected: boolean
  onSelect: (key: string) => void
}) {
  const summary = useMemo(() => accessSummary(target), [target])
  // Saved permissions this resource no longer supports block saving; say so
  // here, so the resource holding them is easy to find.
  const unavailable = useMemo(
    () =>
      target.access
        ? target.selections.filter(
            (selection) =>
              !tryExpandSelections(
                [selection],
                target.context.scope.resourceType,
                target.access?.supportedCapabilities
              )
          ).length
        : 0,
    [target]
  )
  const change = target.change ? changeCopy[target.change] : null
  return (
    <li>
      <button
        type="button"
        aria-current={selected || undefined}
        onClick={() => onSelect(target.key)}
        className="group relative flex w-full items-center gap-3 px-4 py-2 text-left outline-none hover:bg-muted/40 focus-visible:bg-muted/40 aria-[current]:bg-muted/70 aria-[current]:before:absolute aria-[current]:before:inset-y-0 aria-[current]:before:left-0 aria-[current]:before:w-0.5 aria-[current]:before:bg-primary"
      >
        <span className="flex size-8 shrink-0 items-center justify-center border bg-background/60">
          <KindIcon
            scopeType={target.context.scope.resourceType}
            className="size-4"
          />
        </span>
        <span className="min-w-0 flex-1">
          <span className="flex min-w-0 items-center gap-1.5">
            <span className="truncate text-sm font-medium">
              {contextName(target.context)}
            </span>
            {change ? (
              <span
                className={cn(
                  "type-technical-label shrink-0",
                  change.className
                )}
              >
                {change.label}
              </span>
            ) : null}
          </span>
          <span
            className={cn(
              "type-meta block truncate text-muted-foreground",
              (target.change === "revoke" || unavailable) && "text-destructive"
            )}
          >
            {unavailable
              ? `Remove ${unavailable} unavailable permission${unavailable === 1 ? "" : "s"}`
              : summary}
          </span>
        </span>
        {target.status?.tone === "warning" ? (
          <span
            title={target.status.label}
            className="size-1.5 shrink-0 bg-amber-500"
          />
        ) : null}
      </button>
    </li>
  )
})

function RemovedItem({
  entry,
  disabled,
  onRestore,
}: {
  entry: RemovedTarget
  disabled: boolean
  onRestore: (key: string) => void
}) {
  return (
    <li className="flex items-center gap-3 py-1.5 pr-2.5 pl-4">
      <span className="flex size-8 shrink-0 items-center justify-center border border-dashed opacity-60">
        <KindIcon
          scopeType={entry.context.scope.resourceType}
          className="size-4"
        />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-sm text-muted-foreground line-through">
          {contextName(entry.context)}
        </span>
        <span className="type-meta block truncate text-destructive">
          Access removed
        </span>
      </span>
      <Button
        type="button"
        variant="ghost"
        size="xs"
        disabled={disabled}
        onClick={() => onRestore(entry.key)}
      >
        <Undo2 />
        Undo
      </Button>
    </li>
  )
}

// ---------------------------------------------------------------------------
// What a target grants, worked out once per change.

interface Role {
  id: string
  builtin: boolean
  name: string
  description: string
  icon: LucideIcon
  selections: ReadonlyArray<PermissionSelection>
  permissions: ReadonlyArray<AccessPermission>
  /** Holds something the signed-in user can't grant. */
  blocked: boolean
}

interface Block {
  key: string
  label: string
  permissions: ReadonlyArray<PermissionRow>
  /** The block's wildcard, `instance.files.all`, when this scope has one. */
  collection?: PermissionSelection
  /** The rows a search leaves showing; the switches still act on the whole block. */
  visible?: ReadonlyArray<PermissionRow>
}

interface PermissionRow {
  key: AccessPermission
  label: string
  description: string
  host: boolean
  destructive: boolean
}

const builtinIcons: Record<string, LucideIcon> = {
  "kiln.observer": Eye,
  "kiln.operator": Wrench,
  "kiln.administrator": ShieldCheck,
}

function targetRoles(target: PermissionTarget): Array<Role> {
  const access = target.access
  if (!access) return []
  const scopeType = target.context.scope.resourceType
  const capabilities = access.supportedCapabilities
  const grantable = new Set(access.permissions)
  const roles: Array<Role> = []
  const push = (role: Omit<Role, "permissions" | "blocked">) => {
    const permissions = tryExpandSelections(
      role.selections,
      scopeType,
      capabilities
    )
    if (!permissions) return
    roles.push({
      ...role,
      permissions,
      blocked: permissions.some((key) => !grantable.has(key)),
    })
  }
  for (const preset of access.defaults ?? [])
    push({
      id: preset.key,
      builtin: true,
      name: preset.name,
      description: preset.description,
      icon: builtinIcons[preset.key] ?? Bookmark,
      selections: preset.selections,
    })
  for (const preset of access.presets ?? [])
    push({
      id: preset.id,
      builtin: false,
      name: preset.name,
      description: "Saved on this resource",
      icon: Bookmark,
      selections: preset.selections,
    })
  return roles
}

const linkedRole = (target: PermissionAssignment, role: Role) =>
  role.builtin
    ? target.builtinKeys.includes(role.id)
    : target.presetIds.includes(role.id)

function scopeBlocks(
  scopeType: PermissionScopeType,
  capabilities?: ReadonlyArray<string>
): Array<Block> {
  return permissionBlocks.flatMap((block) => {
    const permissions = block.permissions.flatMap((key): PermissionRow[] => {
      const definition = permissionDefinition(key)
      if (
        !definition ||
        !tryExpandSelections(
          [{ kind: "permission", key }],
          scopeType,
          capabilities
        )
      )
        return []
      return [
        {
          key: key as AccessPermission,
          label: definition.label,
          description: definition.description,
          host: isHostLevel(key, scopeType),
          destructive: isDestructive(key),
        },
      ]
    })
    if (!permissions.length) return []
    const collection: PermissionSelection = {
      kind: "collection",
      key: `${block.key}.all`,
    }
    return [
      {
        key: block.key,
        label: block.label,
        permissions,
        collection: tryExpandSelections([collection], scopeType, capabilities)
          ? collection
          : undefined,
      },
    ]
  })
}

/** Why a permission is on without its own switch: a role, a wildcard, or another permission. */
type Source = { kind: "role" | "wildcard" | "implied"; label: string }

interface Grants {
  roles: Array<Role>
  blocks: Array<Block>
  effective: Set<AccessPermission>
  direct: Set<string>
  /** Every saved selection, by `selectionKey`. */
  saved: Set<string>
  /** Permissions on through something other than their own switch. */
  sources: Map<AccessPermission, Source>
  /** Saved entries the switches don't show: wildcards, retired or unsupported keys. */
  extras: Array<{
    selection: PermissionSelection
    label: string
    node: string
    unsupported: boolean
  }>
}

function targetGrants(target: PermissionTarget): Grants {
  const scopeType = target.context.scope.resourceType
  const capabilities = target.access?.supportedCapabilities
  const roles = targetRoles(target)
  const blocks = scopeBlocks(scopeType, capabilities)
  const expand = (selections: ReadonlyArray<PermissionSelection>) =>
    tryExpandSelections(selections, scopeType, capabilities)
  const sources = new Map<AccessPermission, Source>()
  const effective = new Set<AccessPermission>()
  for (const role of roles) {
    if (!linkedRole(target, role)) continue
    for (const key of role.permissions) {
      effective.add(key)
      if (!sources.has(key))
        sources.set(key, { kind: "role", label: role.name })
    }
  }
  const blockCollections = new Set(
    blocks.flatMap((block) =>
      block.collection ? [selectionKey(block.collection)] : []
    )
  )
  const shown = new Set(
    blocks.flatMap((block) => block.permissions.map((row) => row.key))
  )
  const direct = new Set<string>()
  const extras: Grants["extras"] = []
  for (const selection of target.selections) {
    const expanded = expand([selection])
    const option = permissionNodeOption(selection)
    if (
      selection.kind === "permission" &&
      shown.has(selection.key as AccessPermission) &&
      expanded
    )
      direct.add(selection.key)
    else if (!blockCollections.has(selectionKey(selection)) || !expanded)
      extras.push({
        selection,
        label: option.label,
        node: option.node,
        unsupported: !expanded,
      })
    for (const key of expanded ?? []) {
      effective.add(key)
      if (selection.kind === "permission" && key === selection.key) continue
      if (sources.has(key)) continue
      sources.set(
        key,
        selection.kind === "collection"
          ? { kind: "wildcard", label: option.label }
          : { kind: "implied", label: option.label }
      )
    }
  }
  return {
    roles,
    blocks,
    effective,
    direct,
    saved: new Set(target.selections.map(selectionKey)),
    sources,
    extras,
  }
}

function hasEntries(target: PermissionAssignment) {
  return (
    target.selections.length > 0 ||
    target.presetIds.length > 0 ||
    target.builtinKeys.length > 0
  )
}

function accessSummary(target: AccessEditorTarget) {
  if (target.locked) return "In charge"
  if (target.change === "revoke") return "No permissions · access removed"
  if (!hasEntries(target)) return "No permissions yet"
  const roles = [
    ...target.builtinKeys.map(
      (key) =>
        target.access?.defaults?.find((preset) => preset.key === key)?.name ??
        key
    ),
    ...target.presetIds.map(
      (id) =>
        target.access?.presets?.find((preset) => preset.id === id)?.name ??
        "Preset"
    ),
  ]
  const extra = target.selections.length
  if (roles.length)
    return extra ? `${roles.join(", ")} + ${extra} more` : roles.join(", ")
  const count = target.access
    ? (tryExpandSelections(
        target.selections,
        target.context.scope.resourceType,
        target.access.supportedCapabilities
      )?.length ?? extra)
    : extra
  return `Custom · ${count} permission${count === 1 ? "" : "s"}`
}

// ---------------------------------------------------------------------------
// One resource.

function ResourceDetail({
  target,
  disabled,
  onChange,
  onRemove,
  onBack,
}: {
  target: AccessEditorTarget
  disabled: boolean
  onChange: (key: string, assignment: PermissionAssignment) => void
  onRemove: (key: string) => void
  onBack: () => void
}) {
  const grants = useMemo(() => targetGrants(target), [target])
  const scopeType = target.context.scope.resourceType
  const loading = !!target.loading
  const readOnly = disabled || !!target.locked || !!target.notice || loading
  const update = (next: Partial<PermissionAssignment>) =>
    onChange(target.key, {
      selections: target.selections,
      presetIds: target.presetIds,
      builtinKeys: target.builtinKeys,
      ...next,
    })
  const pickRole = (role: Role | null) =>
    update({
      builtinKeys: role?.builtin ? [role.id] : [],
      presetIds: role && !role.builtin ? [role.id] : [],
    })
  const setPermission = (key: AccessPermission, on: boolean) =>
    update({
      selections: on
        ? [...target.selections, { kind: "permission", key }]
        : target.selections.filter(
            (selection) =>
              !(selection.kind === "permission" && selection.key === key)
          ),
    })
  // On saves the block's wildcard, which covers its own switches; off clears
  // both. What a role grants stays on.
  const setBlock = (block: Block, on: boolean) => {
    const collection = block.collection!
    const inBlock = new Set<string>(block.permissions.map((row) => row.key))
    const rest = target.selections.filter(
      (selection) =>
        selectionKey(selection) !== selectionKey(collection) &&
        !(selection.kind === "permission" && inBlock.has(selection.key))
    )
    update({ selections: on ? [...rest, collection] : rest })
  }
  const removeSelection = (selection: PermissionSelection) =>
    update({
      selections: target.selections.filter(
        (entry) => selectionKey(entry) !== selectionKey(selection)
      ),
    })

  return (
    <>
      <header className="flex min-h-16 shrink-0 items-center gap-3 border-b py-2.5 pr-3 pl-3 md:pl-5">
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label="Back to resources"
          className="md:hidden"
          onClick={onBack}
        >
          <ArrowLeft />
        </Button>
        <span className="flex size-9 shrink-0 items-center justify-center border bg-background/60">
          <KindIcon scopeType={scopeType} className="size-[1.125rem]" />
        </span>
        <div className="min-w-0 flex-1">
          <h3 className="truncate font-heading text-base font-semibold tracking-[-0.02em]">
            {contextName(target.context)}
          </h3>
          <p className="type-meta flex min-w-0 items-center gap-1.5 truncate text-muted-foreground">
            <span className="truncate">{contextPlace(target.context)}</span>
            {target.status ? (
              <>
                <span className="text-border">·</span>
                <span
                  className={cn(
                    "shrink-0",
                    target.status.tone === "warning" &&
                      "text-amber-700 dark:text-amber-300",
                    target.status.tone === "info" &&
                      "text-sky-700 dark:text-sky-300"
                  )}
                >
                  {target.status.label}
                </span>
              </>
            ) : null}
          </p>
        </div>
        {!target.locked ? (
          <Button
            type="button"
            variant="destructive"
            size="sm"
            disabled={disabled}
            onClick={() => onRemove(target.key)}
          >
            <Trash2 />
            <span className="max-sm:sr-only">
              {target.saved ? "Remove access" : "Remove"}
            </span>
          </Button>
        ) : null}
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
        {target.locked ? (
          <Banner icon={Lock}>{target.locked}</Banner>
        ) : target.notice && target.access ? (
          <Banner icon={TriangleAlert} tone="warn">
            {target.notice}
          </Banner>
        ) : target.notice && !loading ? (
          <Banner icon={TriangleAlert} tone="danger">
            {target.notice}
          </Banner>
        ) : null}
        {target.change === "revoke" ? (
          <Banner icon={TriangleAlert} tone="danger">
            Nothing is granted here, so saving removes their access to this{" "}
            {kindNoun(scopeType)}.
          </Banner>
        ) : null}
        {loading ? (
          <DetailSkeleton />
        ) : target.locked || !target.access ? null : (
          <>
            <RolePicker
              target={target}
              roles={grants.roles}
              readOnly={readOnly}
              onPick={pickRole}
            />
            <PermissionList
              target={target}
              grants={grants}
              readOnly={readOnly}
              onPermission={setPermission}
              onBlock={setBlock}
              onRemoveSelection={removeSelection}
            />
          </>
        )}
      </div>
    </>
  )
}

const bannerTones = {
  muted: "bg-muted/25 [&>svg]:text-muted-foreground",
  warn: "border-amber-500/25 bg-amber-500/5 [&>svg]:text-amber-600 dark:[&>svg]:text-amber-300",
  danger:
    "border-destructive/25 bg-destructive/5 text-destructive [&>svg]:text-destructive",
} as const

function Banner({
  icon: Icon,
  tone = "muted",
  children,
}: {
  icon: LucideIcon
  tone?: keyof typeof bannerTones
  children: ReactNode
}) {
  return (
    <div
      role={tone === "danger" ? "alert" : undefined}
      className={cn(
        "type-support flex gap-2.5 border-b px-5 py-2.5",
        bannerTones[tone]
      )}
    >
      <Icon aria-hidden className="mt-0.5 size-4 shrink-0" />
      <p className="min-w-0 flex-1">{children}</p>
    </div>
  )
}

function DetailSkeleton() {
  return (
    <div className="space-y-6 p-5" aria-label="Loading permissions">
      <div className="grid gap-2 sm:grid-cols-2 xl:grid-cols-4">
        {Array.from({ length: 4 }, (_, index) => (
          <Skeleton key={index} className="h-24" />
        ))}
      </div>
      <div className="space-y-1">
        {Array.from({ length: 6 }, (_, index) => (
          <Skeleton key={index} className="h-11" />
        ))}
      </div>
    </div>
  )
}

// Kiln's roles and Custom sit in one row; presets saved on the resource live
// behind a searchable picker beneath, so any number of them fits.
function RolePicker({
  target,
  roles,
  readOnly,
  onPick,
}: {
  target: PermissionTarget
  roles: ReadonlyArray<Role>
  readOnly: boolean
  onPick: (role: Role | null) => void
}) {
  const linked = roles.filter((role) => linkedRole(target, role))
  const builtin = roles.filter((role) => role.builtin)
  const saved = roles.filter((role) => !role.builtin)
  return (
    <section aria-label="Role" className="px-5 pt-5">
      <div role="radiogroup" aria-label="Role" className="space-y-2">
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
          {builtin.map((role) => (
            <RoleCard
              key={role.id}
              icon={role.icon}
              name={role.name}
              summary={builtinSummaries[role.id] ?? role.description}
              description={role.description}
              meta={
                role.blocked
                  ? "Includes some you can't grant"
                  : permissionCount(role.permissions.length)
              }
              checked={linked.includes(role)}
              disabled={readOnly || role.blocked}
              onPick={() => onPick(role)}
            />
          ))}
          <RoleCard
            icon={SlidersHorizontal}
            name="Custom"
            summary="Only what you pick"
            description="No role. Only the permissions you switch on below."
            meta={
              !linked.length && target.selections.length
                ? `${target.selections.length} picked`
                : "Pick below"
            }
            checked={!linked.length}
            disabled={readOnly}
            onPick={() => onPick(null)}
          />
        </div>
        {saved.length ? (
          <SavedPresetPicker
            presets={saved}
            linked={linked.filter((role) => !role.builtin)}
            disabled={readOnly}
            onPick={onPick}
          />
        ) : null}
      </div>
    </section>
  )
}

// One line each for Kiln's roles; the catalog's full description is the
// tooltip.
const builtinSummaries: Record<string, string> = {
  "kiln.observer": "View only",
  "kiln.operator": "Manage only",
  "kiln.administrator": "All permissions",
}

const permissionCount = (count: number) =>
  `${count} permission${count === 1 ? "" : "s"}`

const radioDot = (checked: boolean) => (
  <span
    aria-hidden
    className={cn(
      "flex size-4 shrink-0 items-center justify-center rounded-full border",
      checked ? "border-primary" : "border-input"
    )}
  >
    {checked ? <span className="size-2 rounded-full bg-primary" /> : null}
  </span>
)

const choiceClassName = (checked: boolean) =>
  cn(
    "flex h-11 min-w-0 items-center gap-2 border bg-background/40 px-3 text-left transition-[background-color,border-color,box-shadow] outline-none focus-visible:ring-2 focus-visible:ring-ring/40 enabled:hover:border-foreground/25 enabled:hover:bg-muted/30 disabled:cursor-not-allowed",
    checked
      ? "border-primary/70 bg-primary/[0.06] shadow-[inset_0_0_0_1px_var(--primary)] enabled:hover:border-primary/70 enabled:hover:bg-primary/[0.08]"
      : "disabled:opacity-55"
  )

function RoleCard({
  icon: Icon,
  name,
  summary,
  description,
  meta,
  checked,
  disabled,
  onPick,
}: {
  icon: LucideIcon
  name: string
  /** A few words that fit on one line; `description` goes in the tooltip. */
  summary: string
  description: string
  meta: string
  checked: boolean
  disabled: boolean
  onPick: () => void
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          role="radio"
          aria-checked={checked}
          aria-description={description}
          disabled={disabled}
          onClick={onPick}
          className={cn(
            choiceClassName(checked),
            "h-auto min-h-[4.75rem] flex-col items-stretch gap-1 py-2.5"
          )}
        >
          <span className="flex min-w-0 items-center gap-2">
            <Icon
              aria-hidden
              className={cn(
                "size-4 shrink-0",
                checked ? "text-primary-ink" : "text-muted-foreground"
              )}
            />
            <span className="min-w-0 flex-1 truncate text-sm font-semibold">
              {name}
            </span>
            {radioDot(checked)}
          </span>
          <span className="type-meta truncate text-muted-foreground">
            {summary}
          </span>
          <span className="type-meta truncate text-muted-foreground/70 tabular-nums">
            {meta}
          </span>
        </button>
      </TooltipTrigger>
      <TooltipContent side="bottom" className="max-w-72">
        {description}
      </TooltipContent>
    </Tooltip>
  )
}

function SavedPresetPicker({
  presets,
  linked,
  disabled,
  onPick,
}: {
  presets: ReadonlyArray<Role>
  linked: ReadonlyArray<Role>
  disabled: boolean
  onPick: (role: Role) => void
}) {
  const [open, setOpen] = useState(false)
  const commandRef = useRef<HTMLDivElement>(null)
  const searchable = presets.length > 6
  const current = linked[0]
  const checked = !!current
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          role="radio"
          aria-checked={checked}
          aria-haspopup="listbox"
          disabled={disabled}
          className={cn(
            choiceClassName(checked),
            "w-full",
            !checked && "border-dashed"
          )}
        >
          <Bookmark
            aria-hidden
            className={cn(
              "size-4 shrink-0",
              checked ? "text-primary-ink" : "text-muted-foreground"
            )}
          />
          {current ? (
            <>
              <span className="min-w-0 flex-1 truncate text-sm font-semibold">
                {current.name}
                {linked.length > 1 ? (
                  <span className="font-normal text-muted-foreground">
                    {" "}
                    + {linked.length - 1} more
                  </span>
                ) : null}
              </span>
              <span className="type-meta shrink-0 text-muted-foreground tabular-nums">
                {permissionCount(current.permissions.length)}
              </span>
            </>
          ) : (
            <span className="min-w-0 flex-1 truncate text-sm text-muted-foreground">
              Saved presets
              <span className="tabular-nums"> · {presets.length}</span>
            </span>
          )}
          <ChevronsUpDown
            aria-hidden
            className="size-4 shrink-0 text-muted-foreground"
          />
          {checked ? radioDot(true) : null}
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        className="w-[var(--radix-popover-trigger-width)] min-w-64 p-1.5"
        // Without a search field, focus the list so arrow keys pick a preset.
        onOpenAutoFocus={(event) => {
          if (searchable) return
          event.preventDefault()
          commandRef.current?.focus()
        }}
      >
        <Command ref={commandRef} tabIndex={-1} className="outline-none">
          {searchable ? (
            <CommandInput
              aria-label="Find a saved preset"
              placeholder="Find a saved preset…"
            />
          ) : null}
          <CommandList aria-label="Saved presets">
            <CommandEmpty>No presets match.</CommandEmpty>
            {presets.map((preset) => (
              <CommandItem
                key={preset.id}
                value={`${preset.name} ${preset.id}`}
                disabled={preset.blocked}
                onSelect={() => {
                  onPick(preset)
                  setOpen(false)
                }}
              >
                <Bookmark className="text-muted-foreground" />
                <span className="min-w-0 flex-1 truncate">{preset.name}</span>
                <span className="type-meta shrink-0 text-muted-foreground tabular-nums">
                  {preset.blocked
                    ? "Can't grant"
                    : permissionCount(preset.permissions.length)}
                </span>
                {linked.includes(preset) ? (
                  <Check className="text-primary-ink" />
                ) : null}
              </CommandItem>
            ))}
          </CommandList>
          <p className="type-meta border-t px-2.5 pt-2 pb-1 text-muted-foreground">
            Saved on this resource. Editing a preset changes everyone it&apos;s
            linked to.
          </p>
        </Command>
      </PopoverContent>
    </Popover>
  )
}

function PermissionList({
  target,
  grants,
  readOnly,
  onPermission,
  onBlock,
  onRemoveSelection,
}: {
  target: PermissionTarget
  grants: Grants
  readOnly: boolean
  onPermission: (key: AccessPermission, on: boolean) => void
  onBlock: (block: Block, on: boolean) => void
  onRemoveSelection: (selection: PermissionSelection) => void
}) {
  const [query, setQuery] = useState("")
  const [open, setOpen] = useState<ReadonlySet<string>>(() => new Set())
  const grantable = useMemo(
    () => new Set(target.access?.permissions ?? []),
    [target.access]
  )
  const text = query.trim().toLowerCase()
  const blocks = useMemo(() => {
    if (!text) return grants.blocks
    return grants.blocks.flatMap((block) => {
      if (block.label.toLowerCase().includes(text)) return [block]
      const permissions = block.permissions.filter(
        (row) =>
          row.label.toLowerCase().includes(text) ||
          row.key.includes(text) ||
          row.description.toLowerCase().includes(text)
      )
      return permissions.length ? [{ ...block, visible: permissions }] : []
    })
  }, [grants.blocks, text])
  const toggleOpen = (key: string) =>
    setOpen((current) => {
      const next = new Set(current)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  const unsupported = grants.extras.filter((extra) => extra.unsupported).length

  return (
    <section aria-label="Permissions" className="px-5 pt-4 pb-6">
      {unsupported ? (
        <p
          role="alert"
          className="type-support mt-3 flex gap-2 border border-destructive/30 bg-destructive/5 px-3 py-2 text-destructive"
        >
          <TriangleAlert className="mt-0.5 size-4 shrink-0" />
          {unsupported === 1
            ? "One saved permission doesn't apply here anymore. Remove it to save."
            : `${unsupported} saved permissions don't apply here anymore. Remove them to save.`}
        </p>
      ) : null}
      {grants.extras.length ? (
        <div className="mt-3 border">
          <p className="type-technical-label border-b bg-muted/20 px-3 py-1.5 text-muted-foreground">
            Also granted
          </p>
          <ul className="divide-y">
            {grants.extras.map((extra) => (
              <li
                key={selectionKey(extra.selection)}
                className="flex items-center gap-3 py-1.5 pr-1.5 pl-3"
              >
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm">{extra.label}</span>
                  <code className="type-meta block truncate font-mono text-muted-foreground">
                    {extra.node}
                  </code>
                </span>
                {extra.unsupported ? (
                  <Badge variant="destructive">Unavailable here</Badge>
                ) : null}
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label={`Remove ${extra.label}`}
                  disabled={readOnly}
                  className="text-muted-foreground hover:text-destructive"
                  onClick={() => onRemoveSelection(extra.selection)}
                >
                  <X />
                </Button>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      <label className="mt-3 flex h-9 items-center gap-2 border border-input/90 bg-input/20 px-3 transition-[border-color,box-shadow] focus-within:border-ring/75 focus-within:ring-2 focus-within:ring-ring/35">
        <Search aria-hidden className="size-4 shrink-0 text-muted-foreground" />
        <input
          type="search"
          aria-label="Find a permission"
          placeholder="Find a permission…"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          className="type-input h-full min-w-0 flex-1 bg-transparent outline-hidden placeholder:text-muted-foreground"
        />
      </label>
      {sectionsOf(blocks).map(([section, entries]) => (
        <div key={section} className="mt-4">
          <h5 className="type-technical-label mb-1.5 text-muted-foreground">
            {section}
          </h5>
          <div className="divide-y border">
            {entries.map((block) => (
              <BlockGroup
                key={block.key}
                block={block}
                grants={grants}
                grantable={grantable}
                open={!!text || open.has(block.key)}
                readOnly={readOnly}
                onToggleOpen={toggleOpen}
                onBlock={onBlock}
                onPermission={onPermission}
              />
            ))}
          </div>
        </div>
      ))}
      {!blocks.length ? (
        <p className="type-support mt-2 border px-4 py-6 text-center text-muted-foreground">
          No permissions match “{query.trim()}”.
        </p>
      ) : null}
    </section>
  )
}

// Headings for the catalog's blocks, so a Relay's two dozen read in a few
// groups. A block not listed here lands under "Other".
const blockSections: ReadonlyArray<[string, ReadonlyArray<string>]> = [
  ["General", ["overview", "access", "preset", "resource.deletion"]],
  [
    "Operate",
    [
      "instance.power",
      "instance.console",
      "instance.logs",
      "instance.terminal",
      "instance.deploy",
      "instance.limits",
      "instance.tunnel",
    ],
  ],
  [
    "Files and settings",
    [
      "instance.files",
      "instance.configuration",
      "instance.network",
      "app.manage",
    ],
  ],
  [
    "Data",
    [
      "database.credentials",
      "database.network",
      "database.dump",
      "database.data",
      "backup",
      "schedule",
    ],
  ],
  [
    "Relay",
    [
      "resource.creation",
      "relay.configuration",
      "relay.connections",
      "relay.activity",
      "relay.logs",
      "relay.terminal",
      "relay.files",
    ],
  ],
]
const sectionOrder = new Map(
  blockSections.flatMap(([section, keys]) =>
    keys.map((key, index) => [key, [section, index] as const])
  )
)

function sectionsOf(blocks: ReadonlyArray<Block>) {
  const grouped = new Map<string, Array<Block>>(
    [...blockSections.map(([section]) => section), "Other"].map((section) => [
      section,
      [],
    ])
  )
  for (const block of blocks)
    grouped.get(sectionOrder.get(block.key)?.[0] ?? "Other")!.push(block)
  for (const entries of grouped.values())
    entries.sort(
      (a, b) =>
        (sectionOrder.get(a.key)?.[1] ?? 99) -
        (sectionOrder.get(b.key)?.[1] ?? 99)
    )
  return [...grouped].filter(([, entries]) => entries.length)
}

function BlockGroup({
  block,
  grants,
  grantable,
  open,
  readOnly,
  onToggleOpen,
  onBlock,
  onPermission,
}: {
  block: Block
  grants: Grants
  grantable: ReadonlySet<AccessPermission>
  open: boolean
  readOnly: boolean
  onToggleOpen: (key: string) => void
  onBlock: (block: Block, on: boolean) => void
  onPermission: (key: AccessPermission, on: boolean) => void
}) {
  const on = block.permissions.filter((row) => grants.effective.has(row.key))
  const all = on.length === block.permissions.length
  const collectionSaved =
    !!block.collection && grants.saved.has(selectionKey(block.collection))
  const blockGrantable = block.permissions.every((row) =>
    grantable.has(row.key)
  )
  // All on through a role or other permissions: nothing here to switch off.
  const lockedAll =
    all &&
    !collectionSaved &&
    !block.permissions.some((row) => grants.direct.has(row.key))
  const panelId = `permission-block-${block.key}`
  return (
    <div>
      <div className="flex min-h-11 items-center gap-2 pr-3">
        <button
          type="button"
          aria-expanded={open}
          aria-controls={panelId}
          onClick={() => onToggleOpen(block.key)}
          className="flex min-h-11 min-w-0 flex-1 items-center gap-2 py-2 pl-3 text-left outline-none hover:bg-muted/25 focus-visible:bg-muted/30"
        >
          <ChevronRight
            aria-hidden
            className={cn(
              "size-4 shrink-0 text-muted-foreground transition-transform",
              open && "rotate-90"
            )}
          />
          <span className="min-w-0 flex-1 truncate text-sm font-medium">
            {block.label}
          </span>
          <BlockMeter on={on.length} total={block.permissions.length} />
        </button>
        {block.collection ? (
          <Toggle
            label={`All ${block.label.toLowerCase()}, including ones Kiln adds later`}
            title={
              collectionSaved
                ? "All of them, including ones Kiln adds later"
                : lockedAll
                  ? "Already all on"
                  : !blockGrantable
                    ? "You can't grant all of these"
                    : "Switch on all of them, including ones Kiln adds later"
            }
            // On only when the wildcard is saved, or a role covers them all;
            // switching each one on by hand doesn't cover ones Kiln adds later.
            checked={collectionSaved || lockedAll}
            locked={lockedAll}
            indeterminate={!collectionSaved && !lockedAll && on.length > 0}
            disabled={
              readOnly || lockedAll || (!collectionSaved && !blockGrantable)
            }
            onChange={(next) => onBlock(block, next)}
          >
            All
          </Toggle>
        ) : null}
      </div>
      {open ? (
        <ul id={panelId} className="border-t bg-muted/[0.07]">
          {(block.visible ?? block.permissions).map((row) => (
            <PermissionItem
              key={row.key}
              row={row}
              on={grants.effective.has(row.key)}
              direct={grants.direct.has(row.key)}
              source={grants.sources.get(row.key)}
              grantable={grantable.has(row.key)}
              readOnly={readOnly}
              onChange={onPermission}
            />
          ))}
        </ul>
      ) : null}
    </div>
  )
}

function BlockMeter({ on, total }: { on: number; total: number }) {
  return (
    <span className="flex shrink-0 items-center gap-2">
      <span className="type-meta text-muted-foreground tabular-nums">
        {on}/{total}
      </span>
      <span
        aria-hidden
        className="hidden h-1 w-10 overflow-hidden bg-muted-foreground/15 sm:block"
      >
        <span
          className="block h-full bg-primary transition-[width]"
          style={{ width: `${(on / total) * 100}%` }}
        />
      </span>
    </span>
  )
}

const sourceCopy: Record<Source["kind"], string> = {
  role: "From",
  wildcard: "From",
  implied: "With",
}

function PermissionItem({
  row,
  on,
  direct,
  source,
  grantable,
  readOnly,
  onChange,
}: {
  row: PermissionRow
  on: boolean
  direct: boolean
  source?: Source
  grantable: boolean
  readOnly: boolean
  onChange: (key: AccessPermission, on: boolean) => void
}) {
  // On through a role or another permission: its switch stays on until that
  // changes. One switched on by hand can always be switched off.
  const inherited = on && !direct && !!source
  return (
    <li className="flex items-center gap-3 py-2 pr-3 pl-9">
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-1">
          <span className="text-sm">{row.label}</span>
          <code className="type-meta font-mono text-[0.6875rem] text-muted-foreground/60">
            {row.key}
          </code>
          {row.host ? (
            <Badge
              variant="destructive"
              title="Reaches the Relay's host node. Only grant this to people you'd trust with root on that machine."
            >
              Host access
            </Badge>
          ) : row.destructive ? (
            <Badge
              variant="outline"
              className="text-muted-foreground"
              title="Includes actions that can't be undone."
            >
              Can't be undone
            </Badge>
          ) : null}
        </div>
        <p className="type-meta mt-0.5 line-clamp-2 text-muted-foreground">
          {row.description}
        </p>
      </div>
      {inherited ? (
        <span
          className="type-meta flex max-w-40 shrink-0 items-center gap-1 border border-primary/25 bg-primary/[0.06] px-1.5 py-0.5 text-primary-ink"
          title={`${sourceCopy[source.kind]} ${source.label}`}
        >
          <Lock aria-hidden className="size-3 shrink-0" />
          <span className="truncate">{source.label}</span>
        </span>
      ) : direct && source ? (
        <span
          className="type-meta hidden max-w-36 shrink-0 truncate text-muted-foreground/70 sm:block"
          title={`Also ${sourceCopy[source.kind].toLowerCase()} ${source.label}`}
        >
          Also {sourceCopy[source.kind].toLowerCase()} {source.label}
        </span>
      ) : null}
      <Toggle
        label={row.label}
        title={
          inherited
            ? `${sourceCopy[source.kind]} ${source.label}`
            : !grantable && !on
              ? "You can't grant this"
              : undefined
        }
        checked={on}
        locked={inherited}
        disabled={readOnly || inherited || (!on && !grantable)}
        onChange={(next) => onChange(row.key, next)}
      />
    </li>
  )
}

/** A compact switch for long lists; the shared one is sized for forms. */
function Toggle({
  label,
  title,
  checked,
  locked,
  indeterminate,
  disabled,
  onChange,
  children,
}: {
  label: string
  title?: string
  checked: boolean
  /** On through something else, so it can't be switched off here. */
  locked?: boolean
  indeterminate?: boolean
  disabled: boolean
  onChange: (checked: boolean) => void
  children?: ReactNode
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      title={title}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className="group/toggle flex shrink-0 items-center gap-2 outline-none disabled:cursor-not-allowed"
    >
      {children ? (
        <span className="type-meta text-muted-foreground group-enabled/toggle:group-hover/toggle:text-foreground">
          {children}
        </span>
      ) : null}
      <span
        className={cn(
          "relative inline-flex h-5 w-9 border transition-[background-color,border-color,box-shadow,opacity] group-focus-visible/toggle:ring-2 group-focus-visible/toggle:ring-ring/40",
          locked && checked
            ? "border-primary/35 bg-primary/25"
            : checked
              ? "border-primary bg-primary"
              : indeterminate
                ? "border-primary/50 bg-primary/20"
                : "border-input bg-muted-foreground/20",
          disabled && !locked && "opacity-50"
        )}
      >
        <span
          aria-hidden
          className={cn(
            "absolute top-0.5 left-0.5 size-3.5 shadow-sm transition-transform",
            locked && checked ? "bg-primary-ink/70" : "bg-background",
            checked ? "translate-x-4" : indeterminate ? "translate-x-2" : ""
          )}
        />
      </span>
    </button>
  )
}
