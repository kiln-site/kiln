import type { ResourceKind } from "@workspace/contracts"
import { recoverPromise } from "@/effect/promise"
import * as React from "react"
import {
  useMutation,
  useQuery,
  useQueryClient,
  queryOptions,
} from "@tanstack/react-query"
import { Plus, Tag } from "lucide-react"
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@workspace/ui/components/tooltip"
import {
  InstancePickerContent,
  InstancePickerFooterAction,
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
import { queryKeys } from "@/lib/query-options"
import { getTags, updateTags } from "@/server/tags"

export const tagsQuery = queryOptions({
  queryKey: ["instance-tags"],
  queryFn: ({ signal }) => getTags({ signal }),
  staleTime: 5000,
})
type Entry = Awaited<ReturnType<typeof getTags>>["tags"][number]
const empty: Entry[] = []
const tagDrawerClassName =
  "min-h-[min(45dvh,24rem,var(--drawer-available-height,75dvh))]"
// The same query result feeds the whole table. Build the reverse index once.
const memberships = new WeakMap<Entry, Set<string>>()
function contains(tag: Entry, id: string) {
  let set = memberships.get(tag)
  if (!set) {
    set = new Set([
      ...tag.members.map((m) => m.instanceId),
      ...tag.relays,
      ...tag.backups,
    ])
    memberships.set(tag, set)
  }
  return set.has(id)
}
export function useTags() {
  const { data } = useQuery(tagsQuery)
  return { admin: data?.admin ?? false, tags: data?.tags ?? empty }
}

export function useTagSearch() {
  const { tags } = useTags()
  return React.useMemo(() => {
    const names = new Map<string, string>()
    for (const tag of tags) {
      for (const id of [
        ...tag.relays,
        ...tag.members.map((m) => m.instanceId),
      ]) {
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
    onSuccess: async () => {
      await Promise.all(
        [
          tagsQuery.queryKey,
          queryKeys.schedules.all,
          ["shared-values"],
          ["backups", "runs"],
        ].map((queryKey) => client.invalidateQueries({ queryKey }))
      )
    },
    onError: (e) => showToast({ type: "error", message: e.message }),
  })
}

function scheduleLabel(s: Entry["schedules"][number]) {
  return s.name + (s.steps.length ? " · " + s.steps.join(", ") : "")
}
type Subject = { id: string; kind: ResourceKind | "relay" | "backup" }
type Manager = "manage" | "retention"
function TagSettings({
  tag,
  back,
  mode,
}: {
  tag: Entry
  back: () => void
  mode: Manager
}) {
  const [name, setName] = React.useState(tag.name)
  const [days, setDays] = React.useState(tag.days?.toString() ?? "")
  const [deleting, setDeleting] = React.useState(false)
  const change = useTagChange()
  const uses = [...tag.schedules.map((s) => s.name), ...tag.variables]
  const retention = mode === "retention"
  const valid = retention
    ? !days ||
      (Number.isInteger(Number(days)) &&
        Number(days) >= 1 &&
        Number(days) <= 36500)
    : tagName.safeParse(name).success
  return (
    <div className="grid gap-3 overflow-y-auto p-4">
      {retention ? (
        <>
          <h3 className="truncate font-medium">{tag.name}</h3>
          <label className="grid gap-1 text-sm">
            Keep backups for at least (days)
            <Input
              type="number"
              min={1}
              max={36500}
              value={days}
              placeholder="Use existing retention"
              onChange={(e) => setDays(e.target.value)}
            />
          </label>
          <p className="type-support text-muted-foreground">
            Applies to tagged backups and backups of tagged game servers and
            databases. Platform limits still apply.
          </p>
          {tag.days !== null && Number(days) < tag.days ? (
            <p className="text-sm text-destructive">
              Shorter retention can expire older backups on the next cleanup.
            </p>
          ) : null}
        </>
      ) : (
        <>
          <label className="grid gap-1 text-sm">
            Tag name
            <Input
              maxLength={48}
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </label>
          {uses.length ? (
            <p className="type-support text-muted-foreground">
              Used by {uses.join(", ")}
            </p>
          ) : null}
          {deleting ? (
            <p className="text-sm text-destructive">
              Remove this tag everywhere?
            </p>
          ) : null}
        </>
      )}
      <div className="flex justify-between gap-2">
        {!retention && !uses.length ? (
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
        ) : null}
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
                retention
                  ? {
                      action: "retention",
                      id: tag.id,
                      days: days ? Number(days) : null,
                    }
                  : { action: "edit", id: tag.id, name },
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
function NewTag({
  initialName,
  tags,
  pending,
  cancel,
  create,
}: {
  initialName: string
  tags: Entry[]
  pending: boolean
  cancel: () => void
  create: (name: string) => void
}) {
  const [value, setValue] = React.useState(initialName)
  const name = value.trim()
  const valid = tagName.safeParse(name)
  const duplicate = tags.some(
    (t) => t.name.toLowerCase() === name.toLowerCase()
  )
  const error = duplicate
    ? "That tag already exists."
    : name && !valid.success
      ? valid.error.issues[0]?.message
      : null
  const disabled = pending || !valid.success || duplicate
  return (
    <div className="flex min-h-0 grow flex-col gap-3 overflow-auto p-4">
      <label className="grid gap-2 text-sm font-medium">
        New tag
        <Input
          autoFocus
          placeholder="Tag name"
          maxLength={48}
          autoCapitalize="none"
          value={value}
          disabled={pending}
          aria-invalid={!!error}
          onChange={(event) => setValue(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== "Enter" || event.nativeEvent.isComposing) return
            event.preventDefault()
            event.stopPropagation()
            if (!disabled) create(name)
          }}
        />
      </label>
      {error ? (
        <p role="alert" className="type-support text-destructive">
          {error}
        </p>
      ) : null}
      <div className="mt-auto flex justify-end gap-2">
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={pending}
          onClick={cancel}
        >
          Cancel
        </Button>
        <Button
          type="button"
          size="sm"
          disabled={disabled}
          onClick={() => create(name)}
        >
          Create tag
        </Button>
      </div>
    </div>
  )
}

type TagItem = InstancePickerItem<{ kind: "tag"; id: string }>
function Choices({
  tags,
  checked,
  toggle,
  mode,
  footer,
  matching = false,
}: {
  tags: Entry[]
  checked?: (t: Entry) => boolean | "mixed"
  toggle?: (id: string) => void
  mode?: Manager
  footer?: React.ReactNode
  matching?: boolean
}) {
  const [edit, setEdit] = React.useState<Entry>()
  const [newName, setNewName] = React.useState<string>()
  const create = useTagChange()
  function createTag(name: string) {
    if (create.isPending) return
    create.mutate(
      { action: "create", name },
      {
        onSuccess: ({ id }) => {
          setNewName(undefined)
          toggle?.(id)
        },
      }
    )
  }
  if (newName !== undefined)
    return (
      <NewTag
        initialName={newName}
        tags={tags}
        pending={create.isPending}
        cancel={() => setNewName(undefined)}
        create={createTag}
      />
    )
  if (edit && mode)
    return (
      <TagSettings tag={edit} mode={mode} back={() => setEdit(undefined)} />
    )
  const selected = new Set<string>()
  const items: TagItem[] = tags.map((t) => {
    const state = checked?.(t)
    if (state) selected.add(t.id)
    const count = t.members.length + (matching ? 0 : t.relays.length)
    const meta =
      mode === "retention"
        ? t.days
          ? "Keep for at least " + t.days + (t.days === 1 ? " day" : " days")
          : "Use existing retention"
        : matching
          ? count + " matching"
          : count + (count === 1 ? " instance" : " instances")
    return {
      identity: { kind: "tag", id: t.id },
      key: t.id,
      name: t.name,
      meta: "",
      ...(state === "mixed" ? { stands: [t.id, "partial"] } : {}),
      card: (
        <PickerCard
          name={t.name}
          icon={
            <Tag
              className={
                state
                  ? "size-4 text-primary-ink"
                  : "size-4 text-muted-foreground"
              }
            />
          }
          meta={meta}
          metaClassName={undefined}
        />
      ),
    }
  })
  return (
    <div className="flex min-h-0 grow flex-col overflow-hidden">
      <InstancePickerContent<TagItem>
        items={items}
        filters="none"
        filterBar={false}
        selectedKeys={selected}
        multiple={!mode}
        ariaLabel="Tags"
        searchPlaceholder="Find or create a tag"
        emptyMessage="No tags yet"
        {...(create.isPending ? { pendingKey: "new" } : {})}
        searchItem={(name) =>
          !tagName.safeParse(name).success ||
          tags.some((t) => t.name.toLowerCase() === name.toLowerCase())
            ? null
            : pickerCreateItem({
                identity: { kind: "tag", id: "new" },
                name,
                meta: "New tag",
              })
        }
        onSelect={(item) => {
          if (item.key === "new") {
            createTag(item.name)
          } else if (mode) setEdit(tags.find((t) => t.id === item.key))
          else toggle?.(item.key)
        }}
        footer={(search) => (
          <>
            <div className="mt-auto shrink-0">
              <InstancePickerFooterAction
                icon={Plus}
                label="New tag"
                onClick={() => {
                  if (!create.isPending) setNewName(search)
                }}
              />
            </div>
            {footer}
          </>
        )}
      />
    </div>
  )
}

export function TagManager({ retention = false }: { retention?: boolean }) {
  const { admin, tags } = useTags()
  const [open, setOpen] = React.useState(false)
  if (!admin) return null
  const label = retention ? "Tag retention" : "Manage tags"
  return (
    <DrawerPopover open={open} onOpenChange={setOpen}>
      <Tooltip>
        <TooltipTrigger asChild>
          <DrawerPopoverTrigger asChild>
            <Button
              type="button"
              aria-label={label}
              variant="outline"
              className="shrink-0"
            >
              <Tag />
              <span className="hidden lg:inline">
                {retention ? label : "Tags"}
              </span>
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
        <Choices mode={retention ? "retention" : "manage"} tags={tags} />
      </DrawerPopoverContent>
    </DrawerPopover>
  )
}

export function TagButton({
  subjects,
  compact = false,
  done,
}: {
  subjects: Subject[]
  compact?: boolean
  done?: () => void
}) {
  const { tags, admin } = useTags()
  const [open, setOpen] = React.useState(false)
  const selected = tags.filter((t) => subjects.some((s) => contains(t, s.id)))
  const label = selected.map((t) => t.name).join(", ")
  if (!admin && (!compact || !selected.length)) return null
  return (
    <DrawerPopover open={open} onOpenChange={setOpen}>
      <Tooltip>
        <TooltipTrigger asChild>
          <DrawerPopoverTrigger asChild>
            <Button
              type="button"
              variant={compact ? "ghost" : "outline"}
              size={compact ? "icon-sm" : "sm"}
              className={
                compact
                  ? "relative shrink-0 max-md:size-10"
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
    subjects.every((id) => contains(t, id))
      ? true
      : subjects.some((id) => contains(t, id))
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
  const effects = new Set<string>()
  const changes = tags.filter(
    (t) => add.includes(t.id) || remove.includes(t.id)
  )
  for (const t of changes) {
    const adding = add.includes(t.id)
    const changed = selection.filter((s) => contains(t, s.id) !== adding)
    if (!changed.some((s) => s.kind !== "backup" && s.kind !== "relay"))
      continue
    if (t.variables.length && changed.some((s) => s.kind === "app"))
      effects.add(
        (adding
          ? "Allow App references to "
          : "App references may stop working for ") + t.variables.join(", ")
      )
    for (const schedule of t.schedules) {
      const related = tags.filter((candidate) =>
        candidate.schedules.some((s) => s.id === schedule.id)
      )
      const affected = subjects.filter(
        (id) =>
          !schedule.direct.includes(id) &&
          related.some((r) => contains(r, id)) !==
            related.some(
              (r) =>
                add.includes(r.id) ||
                (!remove.includes(r.id) && contains(r, id))
            )
      )
      for (const joining of [true, false]) {
        const n = affected.filter(
          (id) => related.some((r) => contains(r, id)) !== joining
        ).length
        if (n)
          effects.add(
            (subjects.length > 1
              ? n + (n === 1 ? " instance will " : " instances will ")
              : "Will ") +
              (joining ? "join " : "leave ") +
              scheduleLabel(schedule)
          )
      }
    }
  }
  return (
    <Choices
      tags={tags}
      checked={checked}
      toggle={toggle}
      footer={
        add.length + remove.length > 0 ? (
          <div className="grid max-h-48 shrink-0 gap-2 overflow-auto border-t p-3">
            {[...effects].map((effect) => (
              <p key={effect} className="type-support break-words">
                {effect}
              </p>
            ))}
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
  schedule = false,
  kind,
}: {
  value: string[]
  onChange: (ids: string[]) => void
  schedule?: boolean
  kind?: ResourceKind
}) {
  const [open, setOpen] = React.useState(false)
  const { admin, tags } = useTags()
  if (!admin) return null
  const selected = tags.filter((t) => value.includes(t.id))
  const uses = [
    ...new Set(
      selected.flatMap((t) => [
        ...t.schedules.map(scheduleLabel),
        ...(kind === "app" ? t.variables : []),
      ])
    ),
  ]
  return (
    <div className="grid min-w-0 gap-1">
      <DrawerPopover open={open} onOpenChange={setOpen}>
        <DrawerPopoverTrigger asChild>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="max-w-full justify-start"
          >
            <Tag />
            <span className="truncate">
              {selected.length
                ? selected.map((t) => t.name).join(", ")
                : schedule
                  ? "Target tags"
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
          <Choices
            tags={tags}
            checked={(t) => value.includes(t.id)}
            toggle={(id) =>
              onChange(
                value.includes(id)
                  ? value.filter((x) => x !== id)
                  : [...value, id]
              )
            }
            matching={schedule}
          />
        </DrawerPopoverContent>
      </DrawerPopover>
      {!schedule && uses.length ? (
        <p className="type-meta text-muted-foreground">{uses.join(" · ")}</p>
      ) : null}
    </div>
  )
}

export function useNewInstanceTags(kind: ResourceKind) {
  const [ids, setIds] = React.useState<string[]>([])
  const change = useTagChange()
  const assign = async (id: string) => {
    if (ids.length)
      await recoverPromise(
        () =>
          change.mutateAsync({
            action: "assign",
            subjects: [id],
            add: ids,
            remove: [],
          }),
        () =>
          showToast({
            type: "warning",
            message: "Instance created. Add the tags again in Instances.",
          })
      )
  }
  return {
    field: <TagField kind={kind} value={ids} onChange={setIds} />,
    assign,
  }
}
