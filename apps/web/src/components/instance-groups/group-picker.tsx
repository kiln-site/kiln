import * as React from "react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { useNavigate } from "@tanstack/react-router"
import { LoaderCircle, LogOut } from "lucide-react"

import { Button } from "@workspace/ui/components/button"
import { Input } from "@workspace/ui/components/input"

import { showToast } from "@workspace/ui/components/sonner"

import {
  DrawerPopover,
  DrawerPopoverContent,
  DrawerPopoverTrigger,
} from "@/components/drawer-popover"
import {
  InstancePickerContent,
  InstancePickerFooterAction,
  type InstancePickerItem,
} from "@/components/instance-picker"
import { pickerCreateItem } from "@/components/instance-picker-field"
import {
  groupKindName,
  useGroupableInstances,
  useGroupMemberships,
} from "@/components/instance-groups/group-dialogs"
import type { GroupPickerIdentity } from "@/lib/instance-picker-filters"
import { instanceGroupsQueryOptions, queryKeys } from "@/lib/query-options"
import {
  addInstanceGroupMembers,
  createGroupOfInstances,
  removeInstanceGroupMember,
} from "@/server/instance-groups"

// Choosing a group is the instance picker listing groups: pick one to put
// instances in it, or type a name to make a new one of them. Choosing a
// group's members is the same picker listing instances, checked for each
// one in it, and a new group is a name and the instances checked for it.

type GroupItem = InstancePickerItem<GroupPickerIdentity>

const NEW_GROUP = "new-group"
const popoverClassName = "w-[min(28rem,calc(100vw-2rem))] overflow-hidden p-0"
const noKeys: ReadonlySet<string> = new Set()

function useInvalidateGroups() {
  const queryClient = useQueryClient()
  return React.useCallback(
    () =>
      queryClient.invalidateQueries({ queryKey: queryKeys.instanceGroups.all }),
    [queryClient]
  )
}

const membersLabel = (count: number) =>
  count === 1 ? "1 member" : `${count} members`

/**
 * A trigger that opens the group picker for some instances. Choosing a
 * group moves them into it; typing a name makes a new group of them.
 */
export function GroupPickerPopover({
  align = "end",
  children,
  instances,
  onDone,
}: {
  align?: "center" | "end" | "start"
  /** The trigger, such as a button. */
  children: React.ReactElement
  instances: ReadonlyArray<{ id: string; name: string }>
  /** After they've moved, as to clear the rows checked. */
  onDone?: () => void
}) {
  const [open, setOpen] = React.useState(false)
  return (
    <DrawerPopover open={open} onOpenChange={setOpen}>
      <DrawerPopoverTrigger asChild>{children}</DrawerPopoverTrigger>
      <DrawerPopoverContent
        align={align}
        className={popoverClassName}
        title="Add to group"
      >
        <GroupPickerList
          instances={instances}
          onDone={() => {
            setOpen(false)
            onDone?.()
          }}
        />
      </DrawerPopoverContent>
    </DrawerPopover>
  )
}

function GroupPickerList({
  instances,
  onDone,
}: {
  instances: ReadonlyArray<{ id: string; name: string }>
  onDone: () => void
}) {
  const navigate = useNavigate()
  const invalidate = useInvalidateGroups()
  const { data: groups = [] } = useQuery(instanceGroupsQueryOptions())
  const memberships = useGroupMemberships()
  const [idempotencyKey] = React.useState(() => crypto.randomUUID())
  const ids = instances.map((instance) => instance.id)
  const subject =
    instances.length === 1
      ? (instances[0]?.name ?? "It")
      : `${instances.length} instances`
  // The groups they're in now: one, when they're all in the same.
  const current = new Set(ids.map((id) => memberships.get(id)?.id ?? null))
  const currentGroup =
    current.size === 1 ? ([...current][0] ?? undefined) : undefined
  const grouped = ids.filter((id) => memberships.has(id))

  const items = React.useMemo(
    () =>
      groups.map((group): GroupItem => {
        const total = group.members.length + group.hidden
        const names = group.members
          .slice(0, 3)
          .map((member) => member.name ?? member.instanceId)
        return {
          identity: { id: group.id, kind: "group" },
          key: group.id,
          meta: `${membersLabel(total)} · ${names.join(", ")}`,
          name: group.name,
          searchText: group.members
            .map((member) => `${member.name ?? ""} ${member.instanceId}`)
            .join(" "),
        }
      }),
    [groups]
  )

  const searchItem = React.useCallback(
    (text: string): GroupItem | null => {
      const name = text.trim()
      if (!name) return null
      const taken = groups.some(
        (group) => group.name.toLowerCase() === name.toLowerCase()
      )
      return taken
        ? null
        : pickerCreateItem({
            identity: { id: NEW_GROUP, kind: "group" },
            meta:
              instances.length === 1
                ? `A new group for ${subject}`
                : `A new group of these ${instances.length}`,
            name,
          })
    },
    [groups, instances.length, subject]
  )

  const move = useMutation({
    mutationFn: async (item: GroupItem) => {
      if (item.key === NEW_GROUP) {
        const name = (item.searchText ?? item.name).trim()
        const made = await createGroupOfInstances({
          data: { idempotencyKey, members: ids, name },
        })
        return { id: made.id, name }
      }
      await addInstanceGroupMembers({
        data: { groupId: item.key, members: ids },
      })
      return { id: item.key, name: item.name }
    },
    onSuccess: async (group) => {
      await invalidate()
      onDone()
      showToast({
        message: `${subject} ${instances.length === 1 ? "is" : "are"} in ${group.name}`,
        type: "success",
        action: {
          label: "Open group",
          onClick: () =>
            void navigate({
              params: { groupId: group.id },
              to: "/infra/groups/$groupId",
            }),
        },
      })
    },
    onError: (error) =>
      showToast({
        message: "Couldn't change the group",
        description: error.message,
        type: "error",
      }),
  })

  const remove = useMutation({
    mutationFn: async () => {
      for (const id of grouped) {
        await removeInstanceGroupMember({
          data: { groupId: memberships.get(id)!.id, instanceId: id },
        })
      }
    },
    onSuccess: async () => {
      await invalidate()
      onDone()
      showToast({
        message: `${subject} ${instances.length === 1 ? "is" : "are"} in no group now`,
        type: "success",
      })
    },
    onError: (error) =>
      showToast({
        message: "Couldn't change the group",
        description: error.message,
        type: "error",
      }),
  })

  const selectedKeys = React.useMemo(
    () => (currentGroup ? new Set([currentGroup]) : noKeys),
    [currentGroup]
  )

  return (
    <InstancePickerContent
      ariaLabel="Groups"
      emptyMessage="No groups yet. Type a name to make one."
      favoritesFilter={false}
      filterBar={false}
      footer={
        grouped.length > 0 ? (
          <InstancePickerFooterAction
            icon={LogOut}
            label={
              currentGroup
                ? `Take out of ${memberships.get(grouped[0]!)?.name ?? "its group"}`
                : "Take out of their groups"
            }
            onClick={() => remove.mutate()}
          />
        ) : undefined
      }
      items={items}
      pendingKey={move.isPending ? move.variables.key : undefined}
      searchItem={searchItem}
      searchPlaceholder="Find a group, or name a new one"
      selectedKeys={selectedKeys}
      onSelect={(item) => {
        if (item.key === currentGroup) onDone()
        else if (!move.isPending) move.mutate(item)
      }}
    />
  )
}

/**
 * A trigger that opens the instance picker over a group's members: checking
 * an instance adds it, unchecking a member takes it out. Its last member
 * stays; deleting the group is how that goes.
 */
export function GroupMembersPopover({
  children,
  group,
}: {
  children: React.ReactElement
  group: {
    id: string
    members: ReadonlyArray<{ canRemove?: boolean; instanceId: string }>
    name: string
  }
}) {
  const [open, setOpen] = React.useState(false)
  return (
    <DrawerPopover open={open} onOpenChange={setOpen}>
      <DrawerPopoverTrigger asChild>{children}</DrawerPopoverTrigger>
      <DrawerPopoverContent
        align="end"
        className={popoverClassName}
        title={`Members of ${group.name}`}
      >
        <GroupMembersList group={group} />
      </DrawerPopoverContent>
    </DrawerPopover>
  )
}

function GroupMembersList({
  group,
}: {
  group: {
    id: string
    members: ReadonlyArray<{ canRemove?: boolean; instanceId: string }>
    name: string
  }
}) {
  const listed = useInstanceItems(group.id)
  const invalidate = useInvalidateGroups()
  const members = React.useMemo(
    () => new Set(group.members.map((member) => member.instanceId)),
    [group.members]
  )
  const removable = React.useMemo(
    () =>
      new Set(
        group.members
          .filter((member) => member.canRemove !== false)
          .map((member) => member.instanceId)
      ),
    [group.members]
  )
  const items = React.useMemo(
    () =>
      listed.map((item) => ({
        ...item,
        // Its last member stays; deleting the group is how that goes.
        disabled:
          members.has(item.key) &&
          (members.size === 1 || !removable.has(item.key)),
      })),
    [listed, members, removable]
  )
  const change = useMutation({
    mutationFn: async (item: InstancePickerItem) => {
      if (members.has(item.key)) {
        await removeInstanceGroupMember({
          data: { groupId: group.id, instanceId: item.key },
        })
        return { added: false, item }
      }
      await addInstanceGroupMembers({
        data: { groupId: group.id, members: [item.key] },
      })
      return { added: true, item }
    },
    onSuccess: async ({ added, item }) => {
      await invalidate()
      showToast({
        message: added
          ? `${item.name} is in ${group.name}`
          : `${item.name} left ${group.name}`,
        type: "success",
      })
    },
    onError: (error) =>
      showToast({
        message: "Couldn't change the group",
        description: error.message,
        type: "error",
      }),
  })
  return (
    <InstancePickerContent
      multiple
      ariaLabel="Game servers, Apps and databases"
      emptyMessage="No instances yet."
      favoritesFilter={false}
      items={items}
      pendingKey={change.isPending ? change.variables.key : undefined}
      searchPlaceholder="Find game servers, Apps and databases"
      selectedKeys={members}
      onSelect={(item) => {
        if (!change.isPending) change.mutate(item)
      }}
    />
  )
}

// The instances a picker of them lists, each saying the group it's in now.
function useInstanceItems(currentGroup?: string) {
  const instances = useGroupableInstances()
  const memberships = useGroupMemberships()
  return React.useMemo(
    () =>
      instances.map((instance): InstancePickerItem => {
        const elsewhere = memberships.get(instance.id)
        const relay = instance.relayName ?? instance.relayId
        return {
          identity: {
            id: instance.id,
            kind: instance.kind,
            relayId: instance.relayId,
          },
          key: instance.id,
          meta:
            elsewhere && elsewhere.id !== currentGroup
              ? `In ${elsewhere.name} · ${relay}`
              : `${groupKindName(instance.kind)} · ${relay}`,
          name: instance.name,
          searchText: `${instance.id} ${relay}`,
        }
      }),
    [currentGroup, instances, memberships]
  )
}

/**
 * A trigger that opens a new group: its name, and the instances checked
 * for it. Those already in a group move to it.
 */
export function NewGroupPopover({
  align = "end",
  children,
}: {
  align?: "center" | "end" | "start"
  children: React.ReactElement
}) {
  const [open, setOpen] = React.useState(false)
  return (
    <DrawerPopover open={open} onOpenChange={setOpen}>
      <DrawerPopoverTrigger asChild>{children}</DrawerPopoverTrigger>
      <DrawerPopoverContent
        align={align}
        className={popoverClassName}
        title="New group"
      >
        <NewGroupForm onDone={() => setOpen(false)} />
      </DrawerPopoverContent>
    </DrawerPopover>
  )
}

function NewGroupForm({ onDone }: { onDone: () => void }) {
  const navigate = useNavigate()
  const invalidate = useInvalidateGroups()
  const items = useInstanceItems()
  const [name, setName] = React.useState("")
  const [chosen, setChosen] = React.useState<ReadonlySet<string>>(noKeys)
  const [idempotencyKey] = React.useState(() => crypto.randomUUID())
  const create = useMutation({
    mutationFn: () =>
      createGroupOfInstances({
        data: {
          idempotencyKey,
          members: [...chosen],
          name: name.trim(),
        },
      }),
    onSuccess: async (made) => {
      await invalidate()
      onDone()
      showToast({ message: `Made ${name.trim()}`, type: "success" })
      void navigate({
        params: { groupId: made.id },
        to: "/infra/groups/$groupId",
      })
    },
    onError: (error) =>
      showToast({
        message: "Couldn't make the group",
        description: error.message,
        type: "error",
      }),
  })
  const ready = name.trim().length > 0 && chosen.size > 0
  return (
    <form
      // Shrinks with a short popover, so the list scrolls and Make stays.
      className="flex min-h-0 flex-col"
      onSubmit={(event) => {
        event.preventDefault()
        if (ready && !create.isPending) create.mutate()
      }}
    >
      <div className="border-b border-border/70 p-2">
        <Input
          aria-label="Group name"
          autoFocus
          maxLength={120}
          placeholder="Name the group"
          value={name}
          onChange={(event) => setName(event.currentTarget.value)}
        />
      </div>
      <InstancePickerContent
        multiple
        ariaLabel="Members"
        focusSearch={false}
        emptyMessage="No instances yet."
        favoritesFilter={false}
        items={items}
        searchPlaceholder="Find instances to put in it"
        selectedKeys={chosen}
        onSelect={(item) => {
          const next = new Set(chosen)
          if (next.has(item.key)) next.delete(item.key)
          else next.add(item.key)
          setChosen(next)
        }}
        footer={
          <div className="flex items-center gap-2 border-t border-border/70 p-2">
            <span className="flex-1 text-xs text-muted-foreground">
              {chosen.size === 0
                ? "Check what goes in it"
                : chosen.size === 1
                  ? "1 instance"
                  : `${chosen.size} instances`}
            </span>
            <Button
              disabled={!ready || create.isPending}
              size="sm"
              type="submit"
            >
              {create.isPending ? (
                <LoaderCircle className="animate-spin" />
              ) : null}
              Make group
            </Button>
          </div>
        }
      />
    </form>
  )
}
