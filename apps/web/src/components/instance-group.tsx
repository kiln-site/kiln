import * as React from "react"
import { useMutation, useQueryClient } from "@tanstack/react-query"
import { CircleAlert, LoaderCircle, Trash2 } from "lucide-react"
import { instanceNouns, nounLabel } from "@workspace/contracts/instance-kind"

import { Button } from "@workspace/ui/components/button"
import {
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@workspace/ui/components/dialog"
import { showToast } from "@workspace/ui/components/sonner"

import {
  DeleteConfirmationFields,
  useDeleteConfirmation,
} from "@/components/delete-confirmation-fields"
import { queryKeys } from "@/lib/query-options"
import {
  deleteInstanceGroup,
  type getInstanceGroup,
} from "@/server/instance-groups"

// Deleting a group, from its page: which members go with it, and the
// confirmation.

type Group = NonNullable<Awaited<ReturnType<typeof getInstanceGroup>>>
type Member = Group["members"][number]

const kindName = (kind: Member["kind"]) => nounLabel(instanceNouns[kind])

const memberName = (member: Member) =>
  member.name ?? `${kindName(member.kind)} ${member.instanceId}`

export function DeleteGroupForm({
  group,
  onCancel,
  onDeleted,
}: {
  group: Pick<Group, "id" | "members" | "name">
  onCancel: () => void
  onDeleted: () => void
}) {
  const queryClient = useQueryClient()
  const confirmation = useDeleteConfirmation(group.name)
  // The members to delete with the group. None, until some are chosen:
  // forgetting a group mustn't cost a database by default.
  const [chosen, setChosen] = React.useState<ReadonlySet<string>>(new Set())
  const doomed = group.members.filter((member) => chosen.has(member.instanceId))
  const remove = useMutation({
    mutationFn: () =>
      deleteInstanceGroup({
        data: {
          ...confirmation.input,
          delete: doomed.map((member) => member.instanceId),
          groupId: group.id,
        },
      }),
    onSuccess: async () => {
      onDeleted()
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.apps.all }),
        queryClient.invalidateQueries({ queryKey: queryKeys.databases.all }),
        queryClient.invalidateQueries({
          queryKey: queryKeys.instanceGroups.all,
        }),
      ])
      showToast({
        description:
          doomed.length === 0
            ? "Its members stay as they are."
            : doomed.length === 1
              ? "One member is being deleted."
              : `${doomed.length} members are being deleted.`,
        message: `${group.name} deleted`,
        type: "success",
      })
    },
  })

  return (
    <form
      className="grid gap-4"
      onSubmit={(event) => {
        event.preventDefault()
        if (confirmation.ready && !remove.isPending) remove.mutate()
      }}
    >
      <DialogHeader>
        <DialogTitle>Delete {group.name}?</DialogTitle>
        <DialogDescription>
          The group is forgotten, and its members stay, in no group. A member
          checked here is deleted with it, and its data, without a final backup;
          to take one, delete it from its own page first.
        </DialogDescription>
      </DialogHeader>
      <fieldset className="grid gap-2" disabled={remove.isPending}>
        {group.members.map((member) => (
          <label
            key={member.instanceId}
            className="flex cursor-pointer items-center gap-3 rounded-lg border border-border/70 px-3 py-2 text-sm"
          >
            <input
              checked={chosen.has(member.instanceId)}
              className="size-4 rounded-[3px] border-input accent-destructive"
              type="checkbox"
              onChange={(event) => {
                const next = new Set(chosen)
                if (event.currentTarget.checked) next.add(member.instanceId)
                else next.delete(member.instanceId)
                setChosen(next)
              }}
            />
            <span className="min-w-0 flex-1 truncate">
              Also delete {memberName(member)}
            </span>
            <span className="type-meta text-muted-foreground">
              {kindName(member.kind)}
            </span>
          </label>
        ))}
      </fieldset>
      {doomed.length > 0 ? (
        <div className="flex items-start gap-3 rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-xs light:bg-destructive/10">
          <CircleAlert className="mt-0.5 size-4 shrink-0 text-destructive" />
          This action cannot be undone.
        </div>
      ) : null}
      <DeleteConfirmationFields
        confirmation={confirmation}
        disabled={remove.isPending}
      />
      {remove.error ? (
        <p className="text-xs text-destructive">{remove.error.message}</p>
      ) : null}
      <DialogFooter>
        <Button
          disabled={remove.isPending}
          type="button"
          variant="ghost"
          onClick={onCancel}
        >
          Back
        </Button>
        <Button
          disabled={remove.isPending || !confirmation.ready}
          type="submit"
          variant="destructive"
        >
          {remove.isPending ? (
            <LoaderCircle className="animate-spin" />
          ) : (
            <Trash2 />
          )}
          Delete group
        </Button>
      </DialogFooter>
    </form>
  )
}
