import * as React from "react"
import {
  useMutation,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query"
import { Link, useNavigate } from "@tanstack/react-router"
import {
  Archive,
  EllipsisVertical,
  FolderInput,
  LoaderCircle,
  LogOut,
  Pencil,
  Play,
  Plus,
  RotateCw,
  Split,
  Square,
  Trash2,
} from "lucide-react"

import { Button } from "@workspace/ui/components/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@workspace/ui/components/dialog"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@workspace/ui/components/dropdown-menu"
import { showToast } from "@workspace/ui/components/sonner"
import { cn } from "@workspace/ui/lib/utils"

import { DeleteGroupForm } from "@/components/instance-group"
import {
  groupKindNames,
  RenameGroupDialog,
  SplitGroupDialog,
} from "@/components/instance-groups/group-dialogs"
import { GroupIconEditor } from "@/components/instance-groups/group-icon"
import {
  GroupMembersPopover,
  GroupPickerPopover,
} from "@/components/instance-groups/group-picker"
import { MemberKindCounts } from "@/components/instance-groups/groups-page"
import { GroupMemberTable } from "@/components/instance-groups/instances-page"
import { SelectionOverlay } from "@/components/instance-groups/selection-overlay"
import { InfoCopyValue } from "@/components/info-page"
import { changeInstancePower } from "@/lib/instance-actions"
import {
  instanceGroupByIdQueryOptions,
  queryKeys,
  relaysQueryOptions,
} from "@/lib/query-options"
import type { InstanceGroupView } from "@/server/instance-group-change.server"
import { removeInstanceGroupMember } from "@/server/instance-groups"

// A group, opened over the Groups table: its members, each as the Instances
// table shows it, and what can be done to them together, adding more,
// moving or splitting some off. Each member keeps its own page;
// this gathers them.

type Member = InstanceGroupView["members"][number]

type Dialogs =
  | { kind: "delete" }
  | { kind: "rename" }
  | { kind: "split"; members: ReadonlyArray<string> }

const memberName = (member: Member) =>
  member.name ?? `${groupKindNames[member.kind]} ${member.instanceId}`

export function InstanceGroupDialog({
  groupId,
  onClose,
}: {
  groupId: string
  onClose: () => void
}) {
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
    >
      <DialogContent className="flex h-[min(44rem,calc(100dvh-2rem))] flex-col gap-0 overflow-hidden p-0 sm:max-w-4xl">
        <React.Suspense
          fallback={
            <div className="flex flex-1 items-center justify-center">
              <LoaderCircle className="size-5 animate-spin text-muted-foreground" />
            </div>
          }
        >
          <GroupView groupId={groupId} />
        </React.Suspense>
      </DialogContent>
    </Dialog>
  )
}

function GroupView({ groupId }: { groupId: string }) {
  const { data: group } = useSuspenseQuery(
    instanceGroupByIdQueryOptions(groupId)
  )
  const [dialog, setDialog] = React.useState<Dialogs | null>(null)
  const [selected, setSelected] = React.useState<ReadonlySet<string>>(new Set())
  // A member that left is no longer selected.
  const chosen = group.members.filter((member) =>
    selected.has(member.instanceId)
  )
  const close = (open: boolean) => {
    if (!open) setDialog(null)
  }
  const clearSelection = React.useCallback(() => setSelected(new Set()), [])

  return (
    <>
      <GroupHeader
        group={group}
        onDelete={() => setDialog({ kind: "delete" })}
        onRename={() => setDialog({ kind: "rename" })}
        onSplit={() =>
          setDialog({
            kind: "split",
            members: chosen.map((member) => member.instanceId),
          })
        }
      />
      <div className="relative flex min-h-0 flex-1 flex-col">
        <div
          className={cn(
            "min-h-0 flex-1 overflow-y-auto",
            chosen.length > 0 && "pb-16"
          )}
        >
          <GroupMemberTable
            memberIds={group.members.map((member) => member.instanceId)}
            selected={selected}
            onSelectedChange={setSelected}
          />
          {group.hidden > 0 ? (
            <p className="border-t px-6 py-3 text-xs text-muted-foreground">
              {group.hidden === 1
                ? "1 more member you can't see."
                : `${group.hidden} more members you can't see.`}
            </p>
          ) : null}
        </div>
        <SelectionOverlay count={chosen.length} onClear={clearSelection}>
          <PowerButtons members={chosen} size="sm" />
          <GroupPickerPopover
            align="center"
            instances={chosen.map((member) => ({
              id: member.instanceId,
              name: memberName(member),
            }))}
            onDone={clearSelection}
          >
            <Button
              disabled={!chosen.every((member) => member.canRemove)}
              size="sm"
              type="button"
              variant="outline"
            >
              <FolderInput /> Move to…
            </Button>
          </GroupPickerPopover>
          <Button
            disabled={!chosen.every((member) => member.canRemove)}
            size="sm"
            type="button"
            variant="outline"
            onClick={() =>
              setDialog({
                kind: "split",
                members: chosen.map((member) => member.instanceId),
              })
            }
          >
            <Split /> Split off
          </Button>
          <RemoveSelectedButton
            group={group}
            members={chosen}
            onRemoved={clearSelection}
          />
        </SelectionOverlay>
      </div>
      {group.brick ? (
        <footer className="shrink-0 border-t bg-background/30 px-6 py-3 text-xs text-muted-foreground">
          Installed from the Brick{" "}
          <span className="font-mono text-foreground">
            {brickName(group.brick)}
          </span>
          . Its Apps take the Brick&apos;s new revisions while they stay in this
          group; one moved out keeps running as it is, but no longer takes them.
        </footer>
      ) : null}

      {dialog?.kind === "rename" ? (
        <RenameGroupDialog group={group} onOpenChange={close} />
      ) : null}
      {dialog?.kind === "split" ? (
        <SplitGroupDialog
          group={group}
          initial={dialog.members}
          onOpenChange={close}
        />
      ) : null}
      {dialog?.kind === "delete" ? (
        <DeleteGroupDialog group={group} onOpenChange={close} />
      ) : null}
    </>
  )
}

// The last part of a Brick's address, which names it.
function brickName(source: string) {
  const path = URL.canParse(source) ? new URL(source).pathname : source
  return path.split("/").filter(Boolean).at(-1) ?? source
}

function GroupHeader({
  group,
  onDelete,
  onRename,
  onSplit,
}: {
  group: InstanceGroupView
  onDelete: () => void
  onRename: () => void
  onSplit: () => void
}) {
  const { data: relays } = useSuspenseQuery(relaysQueryOptions())
  const relayIds = [...new Set(group.members.map((member) => member.relayId))]
  const relayNames = relayIds.map(
    (id) => relays.find((relay) => relay.id === id)?.name ?? id
  )
  return (
    <header className="flex shrink-0 items-center gap-4 border-b px-6 py-5 pr-14">
      <GroupIconEditor
        canEdit={group.canRename}
        className="size-16 [&_svg]:size-8"
        groupId={group.id}
      />
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-center gap-1.5">
          <DialogTitle className="truncate text-2xl font-semibold tracking-tight">
            {group.name}
          </DialogTitle>
          {group.canRename ? (
            <Button
              aria-label="Rename group"
              className="size-7 text-muted-foreground"
              size="icon"
              type="button"
              variant="ghost"
              onClick={onRename}
            >
              <Pencil className="size-3.5" />
            </Button>
          ) : null}
        </div>
        <DialogDescription
          render={<div />}
          className="mt-1 flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1 text-xs text-muted-foreground"
        >
          <MemberKindCounts hidden={group.hidden} members={group.members} />
          <span aria-hidden="true" className="text-border">
            |
          </span>
          <InfoCopyValue label="group ID" value={group.id} />
          <span aria-hidden="true" className="text-border">
            |
          </span>
          {relayNames.length === 1 ? (
            <InfoCopyValue
              label="Relay name"
              mono={false}
              value={relayNames[0] ?? ""}
            />
          ) : (
            <span className="truncate">{relayNames.length} Relays</span>
          )}
          <span aria-hidden="true" className="text-border">
            |
          </span>
          <span className="truncate">
            {group.brick
              ? `From ${brickName(group.brick)}`
              : group.owner
                ? group.owner.name
                : "Made by hand"}
          </span>
        </DialogDescription>
      </div>
      <div className="flex shrink-0 items-center gap-2">
        <GroupMembersPopover group={group}>
          <Button type="button" variant="outline">
            <Plus /> Add
          </Button>
        </GroupMembersPopover>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              aria-label="More group actions"
              size="icon"
              type="button"
              variant="outline"
            >
              <EllipsisVertical />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-56">
            {group.canRename ? (
              <DropdownMenuItem onSelect={onRename}>
                <Pencil /> Rename
              </DropdownMenuItem>
            ) : null}
            <DropdownMenuItem onSelect={onSplit}>
              <Split /> Split into a new group…
            </DropdownMenuItem>
            <DropdownMenuItem asChild>
              <Link to="/backups">
                <Archive /> Back up members…
              </Link>
            </DropdownMenuItem>
            {group.canDelete ? (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuItem variant="destructive" onSelect={onDelete}>
                  <Trash2 /> Delete group…
                </DropdownMenuItem>
              </>
            ) : null}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </header>
  )
}

const powerLabels = {
  restart: "Restarting",
  start: "Starting",
  stop: "Stopping",
} as const

// Starts, stops or restarts each member in turn; each is its own change,
// which its own page shows.
export function PowerButtons({
  members,
  size = "default",
}: {
  members: ReadonlyArray<Pick<Member, "instanceId" | "kind" | "relayId">>
  size?: "default" | "sm"
}) {
  const power = useMutation({
    mutationFn: async (action: "restart" | "start" | "stop") => {
      const results = await Promise.allSettled(
        members.map((member) =>
          changeInstancePower(
            {
              id: member.instanceId,
              kind: member.kind,
              relayId: member.relayId,
            },
            action
          )
        )
      )
      return {
        action,
        failed: results.filter((result) => result.status === "rejected"),
      }
    },
    onSuccess: ({ action, failed }) => {
      showToast(
        failed.length === 0
          ? {
              message: `${powerLabels[action]} ${members.length === 1 ? "1 member" : `${members.length} members`}`,
              type: "success",
            }
          : {
              message: `${failed.length} of ${members.length} couldn't change`,
              description: String(
                (failed[0] as PromiseRejectedResult).reason?.message ?? ""
              ),
              type: "error",
            }
      )
    },
  })
  if (members.length === 0) return null
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          disabled={power.isPending}
          size={size}
          type="button"
          variant="outline"
        >
          {power.isPending ? (
            <LoaderCircle className="animate-spin" />
          ) : (
            <Play />
          )}
          Power
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-48">
        <DropdownMenuLabel className="text-xs font-normal text-muted-foreground">
          {members.length === 1 ? "1 member" : `All ${members.length} members`}
        </DropdownMenuLabel>
        <DropdownMenuItem onSelect={() => power.mutate("start")}>
          <Play /> Start
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => power.mutate("restart")}>
          <RotateCw /> Restart
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => power.mutate("stop")}>
          <Square /> Stop
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

function useRemoveMembers(group: InstanceGroupView) {
  const queryClient = useQueryClient()
  const navigate = useNavigate()
  return useMutation({
    mutationFn: async (members: ReadonlyArray<Member>) => {
      let ended = false
      for (const member of members) {
        const result = await removeInstanceGroupMember({
          data: { groupId: group.id, instanceId: member.instanceId },
        })
        ended = result.ended
      }
      return { ended, members }
    },
    onSuccess: async ({ ended, members }) => {
      showToast({
        message:
          members.length === 1
            ? `${memberName(members[0]!)} left ${group.name}`
            : `${members.length} members left ${group.name}`,
        description: ended
          ? "That was the last of them, so the group is gone."
          : undefined,
        type: "success",
      })
      if (ended) await navigate({ to: "/infra/groups" })
      await queryClient.invalidateQueries({
        queryKey: queryKeys.instanceGroups.all,
      })
    },
    onError: (error) =>
      showToast({
        message: "Couldn't change the group",
        description: error.message,
        type: "error",
      }),
  })
}

function RemoveSelectedButton({
  group,
  members,
  onRemoved,
}: {
  group: InstanceGroupView
  members: ReadonlyArray<Member>
  onRemoved: () => void
}) {
  const remove = useRemoveMembers(group)
  return (
    <Button
      disabled={
        remove.isPending || !members.every((member) => member.canRemove)
      }
      size="sm"
      type="button"
      variant="outline"
      onClick={() => remove.mutate(members, { onSuccess: onRemoved })}
    >
      {remove.isPending ? (
        <LoaderCircle className="animate-spin" />
      ) : (
        <LogOut />
      )}
      Remove from group
    </Button>
  )
}

function DeleteGroupDialog({
  group,
  onOpenChange,
}: {
  group: InstanceGroupView
  onOpenChange: (open: boolean) => void
}) {
  const navigate = useNavigate()
  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DeleteGroupForm
          group={group}
          onCancel={() => onOpenChange(false)}
          onDeleted={() => {
            onOpenChange(false)
            void navigate({ to: "/infra/groups" })
          }}
        />
      </DialogContent>
    </Dialog>
  )
}
