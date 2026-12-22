import { refreshHearthRealtimeTopics } from "@/lib/hearth-realtime"
import type { InstanceKind } from "@workspace/contracts"
import * as React from "react"
import {
  useMutation,
  useQuery,
  useQueryClient,
  queryOptions,
} from "@tanstack/react-query"
import { Hourglass, Power, ShieldCheck, Tag, Variable } from "lucide-react"
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@workspace/ui/components/tooltip"
import {
  InstancePickerContent,
  type InstancePickerItem,
} from "@/components/instance-picker"
import {
  PickerCard,
  pickerCreateItem,
} from "@/components/instance-picker-field"
import { Button } from "@workspace/ui/components/button"
import { Input } from "@workspace/ui/components/input"
import { showToast } from "@workspace/ui/components/sonner"
import {
  DrawerPopover,
  DrawerPopoverContent,
  DrawerPopoverTrigger,
} from "@/components/drawer-popover"
import { tagName, type TagChange } from "@/lib/tags"
import { BackupIcon } from "@/components/backup-icon"
import {
  tagEffectLines,
  tagEffectTopics,
  type TagEffectLine,
  type TagEffectTopic,
  type TagSubjectKind,
} from "@/lib/tag-effects"
import {
  accessCapabilitiesQueryOptions,
  queryKeys,
  tagsQuery,
} from "@/lib/query-options"
import { useBrowserTimeZone } from "@/lib/schedule-timing"
import {
  getCreationTags,
  getTagEffects,
  type getTags,
  updateTags,
} from "@/server/tags"

// What each tag sets off, read only while a picker is open.
const tagEffectsQuery = queryOptions({
  queryKey: queryKeys.instanceTagEffects,
  queryFn: ({ signal }) => getTagEffects({ signal }),
  staleTime: 30_000,
})
// Read before a picker opens, so its rows don't grow a line once they show.
function usePrefetchTagEffects() {
  const client = useQueryClient()
  return React.useCallback(
    () => void client.prefetchQuery(tagEffectsQuery),
    [client]
  )
}
type Entry = Awaited<ReturnType<typeof getTags>>["tags"][number]
const empty: Entry[] = []
const tagDrawerClassName =
  "min-h-[min(45dvh,24rem,var(--drawer-available-height,75dvh))]"
// The same query result feeds the whole table. Build the reverse index once.
const memberships = new WeakMap<Entry, Set<string>>()
function contains(tag: Entry, subject: Subject) {
  if (subject.kind === "backup") return subject.tagIds.includes(tag.id)
  let set = memberships.get(tag)
  if (!set) {
    set = new Set(tag.members.map((m) => m.instanceId))
    memberships.set(tag, set)
  }
  return set.has(subject.id)
}
export function useTags() {
  const { data } = useQuery(tagsQuery)
  const client = useQueryClient()
  // Tags arrive after the page, but whether this person manages them comes
  // with it. Tag controls show from the first render, not once tags land.
  const admin =
    data?.admin ??
    client.getQueryData(accessCapabilitiesQueryOptions().queryKey)
      ?.isPlatformAdmin ??
    false
  return { admin, tags: data?.tags ?? empty }
}

export function useTagSearch() {
  const { tags } = useTags()
  return React.useMemo(() => {
    const names = new Map<string, string>()
    for (const tag of tags) {
      for (const { instanceId: id } of tag.members) {
        const previous = names.get(id)
        names.set(id, previous ? previous + " " + tag.name : tag.name)
      }
    }
    return (id: string) => names.get(id) ?? ""
  }, [tags])
}

function useTagChange() {
  const client = useQueryClient()
  return useMutation({
    mutationFn: (data: TagChange) => updateTags({ data }),
    onSuccess: () => refreshHearthRealtimeTopics(client, ["instance-tags"]),
    onError: (e) => showToast({ type: "error", message: e.message }),
  })
}

type Subject =
  | { id: string; kind: InstanceKind }
  | { id: string; kind: "backup"; tagIds: string[] }
function TagSettings({ tag, back }: { tag: Entry; back: () => void }) {
  const [name, setName] = React.useState(tag.name)
  const [deleting, setDeleting] = React.useState(false)
  const change = useTagChange()
  const valid = tagName.safeParse(name).success
  return (
    <div className="grid gap-3 overflow-y-auto p-4">
      <label className="grid gap-1 text-sm">
        Tag name
        <Input
          maxLength={48}
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
      </label>
      {deleting ? (
        <p className="text-sm text-destructive">Remove this tag everywhere?</p>
      ) : null}
      <div className="flex justify-between gap-2">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={change.isPending}
          onClick={() =>
            deleting
              ? change.mutate(
                  { action: "delete", id: tag.id },
                  { onSuccess: back }
                )
              : setDeleting(true)
          }
        >
          {deleting ? "Delete everywhere" : "Delete"}
        </Button>
        <Button
          type="button"
          className="ml-auto"
          variant="outline"
          size="sm"
          onClick={back}
        >
          Cancel
        </Button>
        {!deleting ? (
          <Button
            type="button"
            size="sm"
            disabled={change.isPending || !valid}
            onClick={() =>
              change.mutate(
                { action: "edit", id: tag.id, name },
                { onSuccess: back }
              )
            }
          >
            Save
          </Button>
        ) : null}
      </div>
    </div>
  )
}
type TagItem = InstancePickerItem<{ kind: "tag"; id: string }>
const newTagPrompt: TagItem = pickerCreateItem({
  identity: { kind: "tag", id: "new" },
  name: "a tag",
  meta: "New tag",
})

export function tagPickerItem(
  { id, name }: Pick<Entry, "id" | "name">,
  meta: string,
  checked = false,
  effects?: ReadonlyArray<TagEffectLine>
): TagItem {
  return {
    identity: { kind: "tag", id },
    key: id,
    name,
    meta: "",
    card: (
      <span className="flex min-w-0 flex-1 items-center gap-2">
        <PickerCard
          name={name}
          icon={
            <Tag
              className={
                checked
                  ? "size-4 text-primary-ink"
                  : "size-4 text-muted-foreground"
              }
            />
          }
          meta={meta}
          metaClassName="font-sans"
        />
        {effects?.length ? <TagEffectIcons lines={effects} /> : null}
      </span>
    ),
    ...(effects?.length
      ? { details: <TagEffectDetails name={name} lines={effects} /> }
      : {}),
  }
}

const topics: Record<
  TagEffectTopic,
  { Icon: React.ComponentType<{ className?: string }>; className: string }
> = {
  policy: {
    Icon: ShieldCheck,
    className: "text-orange-400 light:text-orange-600",
  },
  backup: { Icon: BackupIcon, className: "text-sky-400 light:text-sky-600" },
  power: { Icon: Power, className: "text-amber-400 light:text-amber-600" },
  retention: {
    Icon: Hourglass,
    className: "text-emerald-400 light:text-emerald-600",
  },
  variables: {
    Icon: Variable,
    className: "text-violet-400 light:text-violet-600",
  },
}
// Past three kinds, two icons and a count, so a row never grows.
const visibleTopics = 3

function TagEffectIcons({ lines }: { lines: ReadonlyArray<TagEffectLine> }) {
  const all = tagEffectTopics(lines)
  const shown =
    all.length > visibleTopics ? all.slice(0, visibleTopics - 1) : all
  const more = all.length - shown.length
  return (
    // The details say the same in words.
    <span className="flex shrink-0 items-center gap-1" aria-hidden="true">
      {shown.map((topic) => {
        const { Icon, className } = topics[topic]
        return (
          <span
            key={topic}
            className="grid size-5 place-items-center rounded-[5px] border border-border/70"
          >
            <Icon className={`size-3 ${className}`} />
          </span>
        )
      })}
      {more ? (
        <span className="type-meta grid h-5 min-w-5 place-items-center rounded-[5px] border border-border/70 px-1 text-muted-foreground">
          +{more}
        </span>
      ) : null}
    </span>
  )
}

// The card's most rows. Past that, the last one counts the rest, so it never
// outgrows the screen.
const detailRows = 10

function TagEffectDetails({
  name,
  lines,
}: {
  name: string
  lines: ReadonlyArray<TagEffectLine>
}) {
  const shown =
    lines.length > detailRows ? lines.slice(0, detailRows - 1) : lines
  const more = lines.length - shown.length
  return (
    <span className="block">
      <span className="type-technical-label block wrap-anywhere text-muted-foreground">
        {name}
      </span>
      <span className="mt-2 grid gap-1.5">
        {shown.map((line, index) => {
          const { Icon, className } = topics[line.topics[0] ?? "backup"]
          return (
            // Two schedules can read the same.
            <span key={index} className="type-meta flex items-start gap-2">
              <Icon className={`mt-0.5 size-3.5 shrink-0 ${className}`} />
              <span className="min-w-0 wrap-anywhere text-foreground">
                {line.text}
              </span>
            </span>
          )
        })}
        {more ? (
          <span className="type-meta pl-5.5 text-muted-foreground">
            +{more} more
          </span>
        ) : null}
      </span>
    </span>
  )
}

export function useTagCreation(tags: Entry[], select?: (id: string) => void) {
  const create = useTagChange()
  return {
    prompt: newTagPrompt,
    pending: create.isPending,
    search: (name: string): TagItem | null =>
      !tagName.safeParse(name).success ||
      tags.some((t) => t.name.toLowerCase() === name.toLowerCase())
        ? null
        : pickerCreateItem({
            identity: { kind: "tag", id: "new" },
            name,
            meta: "New tag",
          }),
    create: (name: string) =>
      create.mutate(
        { action: "create", name },
        { onSuccess: ({ id }) => select?.(id) }
      ),
  }
}

export function TagChoices({
  tags,
  checked,
  toggle,
  editor,
  footer,
  kinds,
}: {
  tags: Entry[]
  checked?: (t: Entry) => boolean | "mixed"
  toggle?: (id: string) => void
  editor?: (tag: Entry, back: () => void) => React.ReactNode
  footer?: React.ReactNode
  /** What's being tagged, so only effects that reach it show. */
  kinds?: ReadonlyArray<TagSubjectKind>
}) {
  const [edit, setEdit] = React.useState<Entry>()
  const create = useTagCreation(tags, toggle)
  const { admin } = useTags()
  const { data: effects } = useQuery({
    ...tagEffectsQuery,
    enabled: admin,
  })
  const timeZone = useBrowserTimeZone()
  const kindsKey = kinds?.join()
  // Formatting parses each cron, so not again on every check.
  const linesByTag = React.useMemo(() => {
    const reach = kindsKey?.split(",") as Array<TagSubjectKind> | undefined
    const lines = new Map<string, Array<TagEffectLine>>()
    for (const [id, list] of Object.entries(effects ?? {}))
      lines.set(id, tagEffectLines(list, timeZone, reach))
    return lines
  }, [effects, timeZone, kindsKey])
  if (edit && editor) return editor(edit, () => setEdit(undefined))
  const selected = new Set<string>()
  const items: TagItem[] = tags.map((t) => {
    const state = checked?.(t)
    if (state) selected.add(t.id)
    const lines = linesByTag.get(t.id) ?? []
    // Every row keeps its second line, even before the effects arrive.
    const meta = !effects
      ? "\u00a0"
      : lines.length
        ? `${lines.length} ${lines.length === 1 ? "effect" : "effects"}`
        : effects[t.id]?.length
          ? "No effect here"
          : "Label only"
    return {
      ...tagPickerItem(t, meta, !!state, lines),
      ...(state === "mixed" ? { stands: [t.id, "partial"] } : {}),
    }
  })
  return (
    <div className="flex min-h-0 grow flex-col overflow-hidden">
      <InstancePickerContent<TagItem>
        items={items}
        filters="none"
        filterBar={false}
        selectedKeys={selected}
        multiple={!editor}
        ariaLabel="Tags"
        searchPlaceholder="Find or create a tag"
        searchPrompt={create.prompt}
        {...(create.pending ? { pendingKey: "new" } : {})}
        searchItem={create.search}
        onSelect={(item) => {
          if (item.key === "new") {
            create.create(item.name)
          } else if (editor) setEdit(tags.find((t) => t.id === item.key))
          else toggle?.(item.key)
        }}
        footer={<div className="mt-auto shrink-0">{footer}</div>}
      />
    </div>
  )
}

export function TagManager() {
  return (
    <TagMenu label="Manage tags" button="Tags">
      <TagChoicesEditor />
    </TagMenu>
  )
}
function TagChoicesEditor() {
  const { tags } = useTags()
  return (
    <TagChoices
      tags={tags}
      editor={(tag, back) => <TagSettings tag={tag} back={back} />}
    />
  )
}
export function TagMenu({
  label,
  button,
  children,
}: {
  label: string
  button: string
  children: React.ReactNode
}) {
  const { admin } = useTags()
  const [open, setOpen] = React.useState(false)
  const prefetch = usePrefetchTagEffects()
  if (!admin) return null
  return (
    <DrawerPopover open={open} onOpenChange={setOpen}>
      <Tooltip>
        <TooltipTrigger asChild>
          <DrawerPopoverTrigger asChild>
            <Button
              type="button"
              onFocus={prefetch}
              onPointerEnter={prefetch}
              aria-label={label}
              variant="outline"
              className="shrink-0"
            >
              <Tag />
              <span className="hidden lg:inline">{button}</span>
            </Button>
          </DrawerPopoverTrigger>
        </TooltipTrigger>
        <TooltipContent>{label}</TooltipContent>
      </Tooltip>
      <DrawerPopoverContent
        drawerClassName={tagDrawerClassName}
        title={label}
        align="end"
        className="w-80 overflow-hidden p-0"
      >
        {children}
      </DrawerPopoverContent>
    </DrawerPopover>
  )
}

export function TagButton({
  subjects,
  compact = false,
  profile = false,
  done,
}: {
  subjects: Subject[]
  compact?: boolean
  profile?: boolean
  done?: () => void
}) {
  const { tags, admin } = useTags()
  const [open, setOpen] = React.useState(false)
  const prefetchEffects = usePrefetchTagEffects()
  const prefetch = admin ? prefetchEffects : undefined
  const selected = tags.filter((t) => subjects.some((s) => contains(t, s)))
  const label = selected.map((t) => t.name).join(", ")
  if (!admin && (!compact || !selected.length)) return null
  return (
    <DrawerPopover open={open} onOpenChange={setOpen}>
      <Tooltip>
        <TooltipTrigger asChild>
          <DrawerPopoverTrigger asChild>
            <Button
              type="button"
              onFocus={prefetch}
              onPointerEnter={prefetch}
              variant={compact && !profile ? "ghost" : "outline"}
              size={compact ? "icon-sm" : "sm"}
              className={
                compact
                  ? profile
                    ? "relative shrink-0"
                    : "relative shrink-0 max-md:size-10"
                  : "relative shrink-0"
              }
              aria-label={label ? "Tags · " + label : "Tags"}
            >
              <Tag
                className={label ? "text-primary-ink" : "text-muted-foreground"}
              />
              {compact ? (
                label ? (
                  <span className="absolute top-1 right-1 size-1.5 rounded-full bg-primary-ink" />
                ) : null
              ) : (
                "Tags"
              )}
            </Button>
          </DrawerPopoverTrigger>
        </TooltipTrigger>
        <TooltipContent>{label || "Tags"}</TooltipContent>
      </Tooltip>
      <DrawerPopoverContent
        drawerClassName={tagDrawerClassName}
        title="Tags"
        align="end"
        className="w-80 overflow-hidden p-0"
      >
        {!admin ? (
          <ul className="overflow-auto p-3">
            {selected.map((t) => (
              <li key={t.id}>{t.name}</li>
            ))}
          </ul>
        ) : (
          <TagEditor
            key={subjects.map((s) => s.id).join()}
            subjects={subjects}
            tags={tags}
            close={() => {
              setOpen(false)
              done?.()
            }}
          />
        )}
      </DrawerPopoverContent>
    </DrawerPopover>
  )
}
function TagEditor({
  subjects: selection,
  tags,
  close,
}: {
  subjects: Subject[]
  tags: Entry[]
  close: () => void
}) {
  const subjects = selection.map((s) => s.id)
  const [add, setAdd] = React.useState<string[]>([])
  const [remove, setRemove] = React.useState<string[]>([])
  const change = useTagChange()
  if (subjects.length > 256)
    return <p className="p-3 text-sm">Select up to 256 instances at a time.</p>
  const before = (t: Entry) =>
    selection.every((subject) => contains(t, subject))
      ? true
      : selection.some((subject) => contains(t, subject))
        ? ("mixed" as const)
        : false
  const checked = (t: Entry) =>
    add.includes(t.id) ? true : remove.includes(t.id) ? false : before(t)
  function toggle(id: string) {
    const tag = tags.find((t) => t.id === id)
    if (add.includes(id)) {
      setAdd(add.filter((x) => x !== id))
      if (tag && before(tag) === "mixed") setRemove([...remove, id])
    } else if (remove.includes(id)) setRemove(remove.filter((x) => x !== id))
    else if (tag && before(tag) === true) setRemove([...remove, id])
    else setAdd([...add, id])
  }
  const changes = tags.filter(
    (t) => add.includes(t.id) || remove.includes(t.id)
  )
  return (
    <TagChoices
      tags={tags}
      checked={checked}
      toggle={toggle}
      kinds={[...new Set(selection.map((s) => s.kind))]}
      footer={
        add.length + remove.length > 0 ? (
          <div className="grid max-h-48 shrink-0 gap-2 overflow-auto border-t p-3">
            <Button
              size="sm"
              type="button"
              disabled={change.isPending}
              onClick={() =>
                change.mutate(
                  { action: "assign", subjects, add, remove },
                  {
                    onSuccess: () => {
                      showToast({ type: "success", message: "Tags updated" })
                      close()
                    },
                  }
                )
              }
            >
              {changes.length === 1
                ? (add.length ? "Apply " : "Remove ") + changes[0]!.name
                : "Save tags"}
            </Button>
          </div>
        ) : null
      }
    />
  )
}

export function TagField({
  value,
  onChange,
  kind,
  given = noCreationTags,
}: {
  value: string[]
  onChange: (ids: string[]) => void
  /** What the tags will go on. */
  kind: TagSubjectKind | ReadonlyArray<TagSubjectKind>
  /** Tags policies give it. */
  given?: ReadonlyArray<CreationTag>
}) {
  const [open, setOpen] = React.useState(false)
  const { admin, tags } = useTags()
  const prefetch = usePrefetchTagEffects()
  if (!admin) return <GivenTags given={given} />
  const selected = tags.filter((t) => value.includes(t.id))
  return (
    <div className="grid min-w-0 gap-1">
      <DrawerPopover open={open} onOpenChange={setOpen}>
        <DrawerPopoverTrigger asChild>
          <Button
            type="button"
            onFocus={prefetch}
            onPointerEnter={prefetch}
            variant="outline"
            size="sm"
            className="max-w-full justify-start"
          >
            <Tag />
            <span className="truncate">
              {selected.length
                ? selected.map((t) => t.name).join(", ")
                : "Add tags"}
            </span>
          </Button>
        </DrawerPopoverTrigger>
        <DrawerPopoverContent
          drawerClassName={tagDrawerClassName}
          title="Tags"
          align="start"
          className="w-80 max-w-[95vw] p-0"
        >
          <TagChoices
            tags={tags}
            kinds={typeof kind === "string" ? [kind] : kind}
            checked={(t) => value.includes(t.id)}
            toggle={(id) =>
              onChange(
                value.includes(id)
                  ? value.filter((x) => x !== id)
                  : [...value, id]
              )
            }
          />
        </DrawerPopoverContent>
      </DrawerPopover>
      <GivenTags given={given.filter((t) => value.includes(t.id))} />
    </div>
  )
}

type CreationTag = { id: string; name: string }
const noCreationTags: ReadonlyArray<CreationTag> = []

// Says which tags come from policies.
function GivenTags({ given }: { given: ReadonlyArray<CreationTag> }) {
  if (!given.length) return null
  return (
    <p className="type-meta flex min-w-0 items-center gap-1 text-muted-foreground">
      <span className="truncate">
        From policies: {given.map((t) => t.name).join(", ")}
      </span>
    </p>
  )
}

const creationTagsQuery = (kind: InstanceKind, relayId: string | undefined) =>
  queryOptions({
    queryKey: [
      ...queryKeys.securityPolicies.all,
      "creation-tags",
      kind,
      relayId ?? "",
    ],
    queryFn: () =>
      (kind === "server" || kind === "app" || kind === "database") && relayId
        ? getCreationTags({ data: { kind, relayId } })
        : noCreationTags,
    staleTime: 30_000,
  })

function NewInstanceTagField({
  kind,
  relayId,
  ids,
  onChange,
}: {
  kind: InstanceKind
  relayId: string | undefined
  ids: (given: ReadonlyArray<CreationTag>) => string[]
  onChange: (before: string[], after: string[]) => void
}) {
  const { data: given = noCreationTags } = useQuery(
    creationTagsQuery(kind, relayId)
  )
  const value = ids(given)
  return (
    <TagField
      value={value}
      given={given}
      kind={kind}
      onChange={(next) => onChange(value, next)}
    />
  )
}

export function showTagWarning({ tagWarning }: { tagWarning?: string }) {
  if (tagWarning) showToast({ type: "warning", message: tagWarning })
}

/**
 * The tags a new instance starts with: those policies give it there, until
 * an administrator changes them. What they add or remove holds when another
 * Relay is chosen. Unchanged, none are sent, and Hearth gives it every one.
 */
export function useNewInstanceTags(kind: InstanceKind) {
  const client = useQueryClient()
  const [changes, setChanges] = React.useState<{
    add: ReadonlyArray<string>
    remove: ReadonlyArray<string>
  } | null>(null)
  const chosen = React.useCallback(
    (given: ReadonlyArray<CreationTag>) => {
      const add = changes?.add ?? noIds
      const remove = changes?.remove ?? noIds
      const defaults = given.map((t) => t.id)
      return [
        ...given.filter((t) => !remove.includes(t.id)).map((t) => t.id),
        ...add.filter((id) => !defaults.includes(id)),
      ]
    },
    [changes]
  )
  const onChange = React.useCallback((before: string[], after: string[]) => {
    setChanges((previous) => {
      const add = new Set(previous?.add)
      const remove = new Set(previous?.remove)
      for (const id of after)
        if (!before.includes(id)) {
          add.add(id)
          remove.delete(id)
        }
      for (const id of before)
        if (!after.includes(id)) {
          remove.add(id)
          add.delete(id)
        }
      return { add: [...add], remove: [...remove] }
    })
  }, [])
  const field = React.useCallback(
    (relayId?: string) => (
      <NewInstanceTagField
        kind={kind}
        relayId={relayId}
        ids={chosen}
        onChange={onChange}
      />
    ),
    [kind, chosen, onChange]
  )
  const ids = React.useCallback(
    (relayId?: string) =>
      changes
        ? chosen(
            client.getQueryData(creationTagsQuery(kind, relayId).queryKey) ??
              noCreationTags
          )
        : undefined,
    [changes, chosen, client, kind]
  )
  return { field, ids }
}
const noIds: ReadonlyArray<string> = []
