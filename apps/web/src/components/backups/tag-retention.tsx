import * as React from "react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { Button } from "@workspace/ui/components/button"
import { Input } from "@workspace/ui/components/input"
import { showToast } from "@workspace/ui/components/sonner"
import { TagChoices, TagMenu, useTags } from "@/components/tags"
import {
  getTagRetention,
  updateTagRetention,
} from "@/server/backup-tag-retention"

const retentionKey = ["backups", "tag-retention"] as const
export function TagRetention() {
  return (
    <TagMenu label="Tag retention" button="Tag retention">
      <RetentionTargets />
    </TagMenu>
  )
}

function RetentionTargets() {
  const { tags } = useTags()
  const { data, error } = useQuery({
    queryKey: retentionKey,
    queryFn: () => getTagRetention(),
  })
  if (!data)
    return (
      <p className="p-4 text-sm">{error?.message ?? "Loading retention…"}</p>
    )
  return (
    <TagChoices
      tags={tags}
      describe={({ id }) => {
        const days = data[id]
        return days
          ? `Keep for at least ${days} ${days === 1 ? "day" : "days"}`
          : "Use existing retention"
      }}
      editor={(tag, back) => (
        <RetentionRule
          id={tag.id}
          name={tag.name}
          current={data[tag.id]}
          back={back}
        />
      )}
    />
  )
}

function RetentionRule({
  id,
  name,
  current,
  back,
}: {
  id: string
  name: string
  current: number | undefined
  back: () => void
}) {
  const client = useQueryClient()
  const [days, setDays] = React.useState(current?.toString() ?? "")
  const change = useMutation({
    mutationFn: () =>
      updateTagRetention({ data: { id, days: days ? Number(days) : null } }),
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: retentionKey })
      back()
    },
    onError: (e) => showToast({ type: "error", message: e.message }),
  })
  const valid =
    !days ||
    (Number.isInteger(Number(days)) &&
      Number(days) >= 1 &&
      Number(days) <= 36500)
  return (
    <div className="grid gap-3 overflow-y-auto p-4">
      <h3 className="truncate font-medium">{name}</h3>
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
      {current && Number(days) < current ? (
        <p className="text-sm text-destructive">
          Shorter retention can expire older backups on the next cleanup.
        </p>
      ) : null}
      <div className="flex justify-end gap-2">
        <Button type="button" size="sm" variant="outline" onClick={back}>
          Cancel
        </Button>
        <Button
          type="button"
          size="sm"
          disabled={change.isPending || !valid}
          onClick={() => change.mutate()}
        >
          Save
        </Button>
      </div>
    </div>
  )
}
