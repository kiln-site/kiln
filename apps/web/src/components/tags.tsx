import type { ResourceKind } from "@workspace/contracts"
import { recoverPromise } from "@/effect/promise"
import * as React from "react"
import {
  useMutation,
  useQuery,
  useQueryClient,
  queryOptions,
} from "@tanstack/react-query"
import { Check, Minus, Plus, Settings2, Tag } from "lucide-react"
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
// The same query result feeds the whole table. Build the reverse index once.
const memberships = new WeakMap<Entry, Set<string>>()
function contains(tag: Entry, id: string) {
  let set = memberships.get(tag)
  if (!set) {
    set = new Set([...tag.members.map((m) => m.instanceId), ...tag.backups])
    memberships.set(tag, set)
  }
  return set.has(id)
}
export function useTags() {
  const { data } = useQuery(tagsQuery)
  return { admin: data?.admin ?? false, tags: data?.tags ?? empty }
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
function TagSettings({ tag, back }: { tag: Entry; back: () => void }) {
  const [name, setName] = React.useState(tag.name)
  const [days, setDays] = React.useState(tag.days?.toString() ?? "")
  const [deleting, setDeleting] = React.useState(false)
  const change = useTagChange()
  const uses = [...tag.schedules.map(scheduleLabel), ...tag.variables]
  return (
    <div className="grid gap-3 p-3">
      <label className="grid gap-1 text-sm">
        Tag name
        <Input
          maxLength={48}
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
      </label>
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
      <p className="type-meta">
        {tag.members.length} instances · {tag.backups.length} backups
        {uses.length ? " · " + uses.join(", ") : ""}
      </p>
      {deleting ? (
        <p className="text-sm text-destructive">
          Remove this tag from every instance and backup?
        </p>
      ) : null}
      {(deleting || (tag.days !== null && days !== String(tag.days))) &&
      tag.days !== null ? (
        <p className="text-sm text-destructive">
          Shorter retention can expire older backups on the next cleanup.
        </p>
      ) : null}
      <div className="flex justify-between gap-2">
        {!uses.length ? (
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
            disabled={
              change.isPending ||
              !tagName.safeParse(name).success ||
              (!!days &&
                (!Number.isInteger(Number(days)) ||
                  Number(days) < 1 ||
                  Number(days) > 36500))
            }
            onClick={() =>
              change.mutate(
                {
                  action: "edit",
                  id: tag.id,
                  name,
                  days: days ? Number(days) : null,
                },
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

type Subject = { id: string; kind: ResourceKind | "backup" }
function Choices({
  subjects,
  tags,
  checked,
  toggle,
  settings,
}: {
  subjects?: Subject[]
  tags: Entry[]
  checked: (tag: Entry) => boolean | "mixed"
  toggle: (id: string) => void
  settings: boolean | "manage"
}) {
  const [search, setSearch] = React.useState("")
  const [edit, setEdit] = React.useState<Entry>()
  const create = useTagChange()
  const q = search.trim().toLowerCase()
  const filtered = tags.filter((t) => t.name.toLowerCase().includes(q))
  const make = q && !filtered.some((t) => t.name.toLowerCase() === q)
  const valid = tagName.safeParse(search).success
  const add = () =>
    create.mutate(
      { action: "create", name: search },
      {
        onSuccess: ({ id }) => {
          setSearch("")
          if (settings !== "manage") toggle(id)
        },
      }
    )
  if (edit) return <TagSettings tag={edit} back={() => setEdit(undefined)} />
  return (
    <div className="grid gap-2 p-2">
      <Input
        aria-label="Find or create a tag"
        placeholder="Find or create a tag"
        maxLength={48}
        value={search}
        onChange={(e) => setSearch(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault()
            if (make && valid && !create.isPending) add()
            else if (filtered.length === 1) {
              if (settings === "manage") setEdit(filtered[0])
              else toggle(filtered[0]!.id)
            }
          }
        }}
      />
      <div className="max-h-56 overflow-auto">
        {filtered.map((t) => {
          const state = checked(t)
          const uses = [
            ...(!subjects || subjects.some((s) => s.kind !== "backup")
              ? t.schedules.map(scheduleLabel)
              : []),
            ...(t.variables.length &&
            (!subjects || subjects.some((s) => s.kind === "app"))
              ? [
                  t.variables.length +
                    (t.variables.length === 1 ? " variable" : " variables"),
                ]
              : []),
            ...(t.days && (!subjects || subjects.some((s) => s.kind !== "app"))
              ? ["Keep backups " + t.days + " days"]
              : []),
          ]
          return (
            <div className="flex items-center gap-1" key={t.id}>
              <button
                type="button"
                role={settings === "manage" ? undefined : "checkbox"}
                aria-checked={settings === "manage" ? undefined : state}
                className="flex min-w-0 flex-1 items-center gap-2 rounded-md p-2 text-left hover:bg-muted"
                onClick={() =>
                  settings === "manage" ? setEdit(t) : toggle(t.id)
                }
              >
                {settings === "manage" ? (
                  <Tag className="size-4" />
                ) : (
                  <span
                    className={
                      state
                        ? "grid size-4 shrink-0 place-items-center rounded bg-primary text-primary-foreground"
                        : "size-4 shrink-0 rounded border border-input"
                    }
                  >
                    {state === "mixed" ? (
                      <Minus className="size-3" />
                    ) : state ? (
                      <Check className="size-3" />
                    ) : null}
                  </span>
                )}
                <span className="min-w-0">
                  <span className="block truncate text-sm">{t.name}</span>
                  <span className="type-meta block truncate text-muted-foreground">
                    {settings
                      ? uses.join(" · ") ||
                        (settings === "manage"
                          ? t.members.length + " instances"
                          : "")
                      : t.members.length + " matching"}
                  </span>
                </span>
              </button>
              {settings ? (
                <Button
                  variant="ghost"
                  size="icon-sm"
                  type="button"
                  aria-label={"Edit " + t.name}
                  onClick={() => setEdit(t)}
                >
                  <Settings2 />
                </Button>
              ) : null}
            </div>
          )
        })}
        {make ? (
          <Button
            type="button"
            variant="ghost"
            className="max-w-full justify-start"
            disabled={!valid || create.isPending}
            onClick={add}
          >
            <Plus />
            <span className="truncate">Create “{search.trim()}”</span>
          </Button>
        ) : null}
        {!q && !tags.length ? (
          <p className="type-support p-2 text-muted-foreground">
            Type a name to create your first tag.
          </p>
        ) : null}
      </div>
    </div>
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
  const selected = tags.filter((t) =>
    subjects.some(({ id }) => contains(t, id))
  )
  const label = compact ? selected.map((t) => t.name).join(", ") : "Tags"
  if (!admin)
    return !compact ? null : <span className="type-meta truncate">{label}</span>
  return (
    <DrawerPopover open={open} onOpenChange={setOpen}>
      <DrawerPopoverTrigger asChild>
        <Button
          type="button"
          variant={compact ? "ghost" : "outline"}
          size="sm"
          className={
            compact
              ? "relative z-10 max-w-full justify-start px-1.5 text-xs"
              : "shrink-0"
          }
          aria-label={
            compact ? "Edit tags" + (label ? " · " + label : "") : "Tags"
          }
        >
          <Tag
            className={label ? "text-primary-ink" : "text-muted-foreground"}
          />
          <span className="truncate">{label || "Add tag"}</span>
        </Button>
      </DrawerPopoverTrigger>
      <DrawerPopoverContent
        align="center"
        title="Tags"
        className="w-80 max-w-[95vw] p-0"
      >
        {open && !subjects.length ? (
          <Choices
            settings="manage"
            tags={tags}
            checked={() => false}
            toggle={() => {}}
          />
        ) : open ? (
          <TagEditor
            subjects={subjects}
            tags={tags}
            close={() => {
              setOpen(false)
              done?.()
            }}
          />
        ) : null}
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
    if (t.days && changed.some((s) => s.kind !== "app"))
      effects.add(
        adding
          ? (changed.some((s) => s.kind === "app")
              ? "Keep game server and database backups at least "
              : "Keep backups at least ") +
              t.days +
              " days, subject to platform limits"
          : "Removing retention may expire older backups at cleanup"
      )
    if (!changed.some((s) => s.kind !== "backup")) continue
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
    <>
      <Choices
        subjects={selection}
        tags={tags}
        checked={checked}
        toggle={toggle}
        settings
      />
      {add.length + remove.length > 0 ? (
        <div className="grid gap-2 border-t p-3">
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
      ) : null}
    </>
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
        ...(t.days && kind !== "app"
          ? ["Keep backups " + t.days + " days"]
          : []),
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
            settings={false}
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
