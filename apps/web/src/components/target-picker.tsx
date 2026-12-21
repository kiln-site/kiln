import { tagPickerItem, useTagCreation, useTags } from "@/components/tags"
import { resourceMembers } from "@/lib/tags"
import {
  instanceKind,
  type ResourceType,
} from "@workspace/contracts/instance-kind"
import * as React from "react"
import { ChevronsUpDown, Layers } from "lucide-react"

import { Button } from "@workspace/ui/components/button"

import {
  DrawerPopover,
  DrawerPopoverContent,
  DrawerPopoverTrigger,
} from "@/components/drawer-popover"
import { GroupPickerCard } from "@/components/group-picker-card"
import { IdentityName } from "@/components/identity-name"
import { InstanceCard } from "@/components/instance-card"
import { InstancePickerContent } from "@/components/instance-picker"
import { VolumePickerCard } from "@/components/volumes/volume-field"
import {
  isInstanceIdentity,
  type AnyInstancePickerItem,
  type AnyPickerItem,
} from "@/lib/instance-picker-filters"

// The one picker of what a backup or a schedule runs on. New Backup and the
// schedule editor both draw it, so a row, a group, and what is chosen look
// and behave the same in both; what differs between them is the targets and
// groups each passes.

/** One thing that can be chosen, each a target of its own. */
export interface PickerTarget {
  id: string
  key: string
  /**
   * `platform` is Kiln itself, kept on the Relay `relayId`; `all` is every
   * game server, database and App, as they are when it runs.
   */
  kind: ResourceType | "all" | "platform" | "volume" | "relay"
  name: string
  relayId: string
  relayName: string
  /** What its row says beneath its name: its Relay and ID when unsaid. */
  description?: string | undefined
  /** More that finding it matches, such as the Apps that use a volume. */
  searchText?: string | undefined
  /** It can't be chosen, as without permission to. */
  disabled?: boolean | undefined
  /**
   * It is gone, so it can't be chosen; once chosen, as by a schedule saved
   * before it went, it can still be taken off.
   */
  unavailable?: boolean | undefined
}

/**
 * A row that stands for several targets: an App for the volumes it uses,
 * or a group of instances for its members. Choosing it chooses them, all of
 * them or none, and nothing remembers it was used: what is chosen is them,
 * never the row.
 */
export interface PickerGroup {
  /** What it stands for, or why it can't be chosen. */
  description: string
  id: string
  key: string
  kind: "app" | "group" | "tag"
  /** The targets it stands for, by key. None when it can't be chosen. */
  members: ReadonlyArray<string>
  name: string
  relayId: string
  searchText?: string
}

const noGroups: ReadonlyArray<PickerGroup> = []

export function liveTagPickerItem(
  tag: { id: string; name: string },
  matches: number
) {
  return tagPickerItem(tag, `${matches} matching · Follows tag`)
}

export interface LiveTags {
  ids: string[]
  onChange: (ids: string[]) => void
}

export const TargetPicker = React.memo(function TargetPicker({
  ariaLabel,
  emptyMessage,
  groups = noGroups,
  liveTags,
  onToggle,
  placeholder,
  selectedKeys,
  targets,
}: {
  ariaLabel: string
  /** What the list and the field say when there is nothing to choose. */
  emptyMessage: string
  /** Rows that stand for several of `targets`, listed first. */
  groups?: ReadonlyArray<PickerGroup>
  liveTags?: LiveTags | undefined
  onToggle: (keys: ReadonlyArray<string>, selected: boolean) => void
  placeholder: string
  selectedKeys: ReadonlySet<string>
  targets: ReadonlyArray<PickerTarget>
}) {
  const [open, setOpen] = React.useState(false)
  const { tags, admin } = useTags()
  const live = admin ? liveTags : undefined
  const create = useTagCreation(tags, (id) => live?.onChange([...live.ids, id]))
  const tagRows = React.useMemo(
    () =>
      live
        ? tags.map((t) => liveTagPickerItem(t, resourceMembers(t).length))
        : [],
    [tags, !!live]
  )
  const selected = React.useMemo(
    () => (live ? new Set([...selectedKeys, ...live.ids]) : selectedKeys),
    [selectedKeys, live?.ids]
  )
  // Groups first: each is a quick way to what follows it.
  const items = React.useMemo(
    () => [
      ...tagRows,
      ...groups.map(targetPickerGroupItem),
      ...targets.map(targetPickerItem),
    ],
    [groups, targets, tagRows]
  )
  // One that's gone stays removable while chosen. Only those rows change
  // with what is chosen; the rest are the same rows every time.
  const shown = React.useMemo(() => {
    if (!targets.some((target) => target.unavailable)) return items
    const removable = new Set(
      targets.flatMap((target) =>
        target.unavailable && selectedKeys.has(target.key) ? [target.key] : []
      )
    )
    if (removable.size === 0) return items
    return items.map((item) =>
      removable.has(item.key) ? { ...item, disabled: false } : item
    )
  }, [items, selectedKeys, targets])
  // What is chosen, in the order it is listed.
  const chosen = React.useMemo(
    () => items.filter((item) => !item.stands && selected.has(item.key)),
    [items, selected]
  )
  const [onlyItem] = chosen.length === 1 ? chosen : []
  // Several can be chosen, so the list stays open as each is ticked. A
  // row that stands for others only ticks them: all of them, or none when
  // they all are already.
  const toggleItem = React.useCallback(
    (item: AnyPickerItem) => {
      if (live && item.identity.kind === "tag") {
        if (item.key === "new") create.create(item.name)
        else
          live.onChange(
            live.ids.includes(item.key)
              ? live.ids.filter((id) => id !== item.key)
              : [...live.ids, item.key]
          )
        return
      }
      const keys = item.stands ?? [item.key]
      onToggle(keys, !keys.every((key) => selectedKeys.has(key)))
    },
    [onToggle, selectedKeys, live, create]
  )

  return (
    <DrawerPopover open={open} onOpenChange={setOpen}>
      <DrawerPopoverTrigger asChild>
        <Button
          type="button"
          variant="outline"
          role="combobox"
          aria-expanded={open}
          aria-label={ariaLabel}
          disabled={!live && targets.length === 0}
          // One height whatever is chosen, and no wider than its field.
          className="h-12.5 w-full min-w-0 justify-between gap-3 px-2 py-1.5 font-normal"
        >
          {onlyItem?.identity.kind === "tag" ||
          onlyItem?.identity.kind === "group" ? (
            onlyItem.card
          ) : onlyItem?.identity.kind === "volume" ? (
            <VolumePickerCard
              className="min-w-0 flex-1 gap-2 text-left"
              iconClassName="size-7 border-0 bg-muted/55"
              meta={onlyItem.meta}
              name={onlyItem.name}
            />
          ) : onlyItem && isInstanceIdentity(onlyItem.identity) ? (
            <InstanceCard
              className="min-w-0 flex-1 gap-2 text-left"
              iconClassName="size-7 border-0 bg-muted/55"
              instance={onlyItem.identity}
              meta={onlyItem.meta}
              metaClassName="font-mono"
              name={onlyItem.name}
              nameClassName="type-control-sm"
              statusClassName="ring-background"
            />
          ) : chosen.length > 1 ? (
            <span className="min-w-0 flex-1 px-1 text-left">
              <span className="type-control-sm block">
                {chosen.length} targets
              </span>
              <span className="type-meta block truncate text-muted-foreground">
                {chosen.map(({ name }) => name).join(", ")}
              </span>
            </span>
          ) : (
            <span className="truncate px-1 text-muted-foreground">
              {!live && targets.length === 0 ? emptyMessage : placeholder}
            </span>
          )}
          <ChevronsUpDown className="size-3.5 shrink-0 text-muted-foreground" />
        </Button>
      </DrawerPopoverTrigger>
      <DrawerPopoverContent
        title={ariaLabel}
        align="start"
        className="z-[70] w-(--radix-popover-trigger-width) min-w-72 overflow-hidden p-0"
      >
        <InstancePickerContent<AnyPickerItem>
          {...(live
            ? {
                searchPrompt: create.prompt,
                searchItem: create.search,
                searchPlaceholder: "Find a target or create a tag",
                ...(create.pending ? { pendingKey: "new" } : {}),
              }
            : {})}
          ariaLabel={ariaLabel}
          emptyMessage={emptyMessage}
          items={shown}
          multiple
          selectedKeys={selected}
          onSelect={toggleItem}
          onSelectMany={(keys, checked) => {
            if (!checked && live && keys.some((key) => live.ids.includes(key)))
              live.onChange(live.ids.filter((id) => !keys.includes(id)))
            onToggle(
              keys.filter((key) => !live?.ids.includes(key)),
              checked
            )
          }}
        />
      </DrawerPopoverContent>
    </DrawerPopover>
  )
})

const kindLabels: Record<PickerTarget["kind"], string> = {
  all: "All instances",
  app: "App",
  database: "Database",
  instance: "Game Server",
  platform: "Kiln",
  relay: "Relay",
  volume: "Volume",
}

/** A target's row, as every list of targets draws it. */
export function targetPickerItem(target: PickerTarget): AnyInstancePickerItem {
  const unavailable = target.unavailable === true
  const row = {
    disabled: target.disabled === true || unavailable,
    key: target.key,
  }
  if (target.kind === "relay")
    return {
      ...row,
      identity: {
        id: target.relayId,
        kind: "relay",
        relayId: target.relayId,
        source: "fleet",
      },
      meta: unavailable ? "Unavailable" : `Relay · ${target.relayId}`,
      name: target.name,
      searchText: `relay ${target.name} ${target.id}`,
    }
  if (target.kind === "all") {
    const meta = unavailable
      ? "Unavailable"
      : "Every game server, database and App, as they are when it runs"
    return {
      ...row,
      card: (
        <IdentityName
          className="min-w-0 flex-1 gap-2 text-left"
          icon={<Layers aria-hidden className="size-4" />}
          iconClassName="border-0 bg-muted/55"
          meta={meta}
          name={target.name}
          nameClassName="type-control-sm"
        />
      ),
      identity: { id: target.key, kind: "group" },
      meta,
      name: target.name,
      searchText: "all instances every game server database app",
    }
  }
  if (target.kind === "platform") {
    return {
      ...row,
      identity: {
        id: target.relayId,
        kind: "relay",
        platform: true,
        relayId: target.relayId,
        source: "fleet",
      },
      meta: unavailable
        ? `Unavailable · On ${target.relayName}`
        : `On ${target.relayName}`,
      name: "Kiln",
      searchText: `kiln hearth platform ${target.relayName} ${target.relayId}`,
    }
  }
  const searchText = `${kindLabels[target.kind]} ${target.id} ${target.relayName} ${target.searchText ?? ""}`
  if (target.kind === "volume") {
    // A volume's own card, as its Relay's volumes and an App's show it.
    const meta = unavailable
      ? `Unavailable · ${target.relayName}`
      : (target.description ?? `${target.relayName} · ${target.id.slice(0, 8)}`)
    return {
      ...row,
      card: <VolumePickerCard meta={meta} name={target.name} />,
      identity: { id: target.id, kind: "volume", relayId: target.relayId },
      meta,
      name: target.name,
      searchText,
    }
  }
  return {
    ...row,
    identity: {
      id: target.id,
      kind: instanceKind(target.kind),
      relayId: target.relayId,
    },
    meta: unavailable
      ? `Unavailable · ${kindLabels[target.kind]} · ${target.relayName}`
      : (target.description ?? `${target.relayName} · ${target.id}`),
    name: target.name,
    searchText,
  }
}

// A group's row: an App's own card, or a group's, saying what it stands for.
function targetPickerGroupItem(group: PickerGroup): AnyPickerItem {
  if (group.kind === "tag")
    return {
      ...tagPickerItem(group, `Current matches · ${group.description}`),
      key: group.key,
      disabled: group.members.length === 0,
      stands: group.members,
      searchText: group.searchText ?? "",
    }
  const row = {
    disabled: group.members.length === 0,
    key: group.key,
    meta: group.description,
    name: group.name,
    searchText: `${group.id} ${group.searchText ?? ""}`,
    stands: group.members,
  }
  return group.kind === "app"
    ? {
        ...row,
        identity: { id: group.id, kind: "app", relayId: group.relayId },
      }
    : {
        ...row,
        card: (
          <GroupPickerCard
            groupId={group.id}
            meta={group.description}
            name={group.name}
          />
        ),
        identity: { id: group.id, kind: "group" },
      }
}
