import * as React from "react"
import { useQuery } from "@tanstack/react-query"

import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@workspace/ui/components/select"

import { relayWorkspacesQueryOptions } from "@/lib/query-options"

/** Which workspace a new Relay goes to, for someone with more than one. */
export function useRelayWorkspace(saved?: string | null) {
  const { data: options } = useQuery(relayWorkspacesQueryOptions())
  const [chosen, setChosen] = React.useState(saved ?? null)
  const workspaceId =
    chosen ??
    options?.find(({ refusal }) => refusal === null)?.id ??
    options?.[0]?.id
  return { options, setChosen, workspaceId }
}

export function RelayWorkspaceField({
  disabled,
  workspace: { options, setChosen, workspaceId },
}: {
  disabled: boolean
  workspace: ReturnType<typeof useRelayWorkspace>
}) {
  const id = React.useId()
  const [only] = options ?? []
  const current = options?.find((option) => option.id === workspaceId)
  if (!options || !only) return null
  // One that can take it needs no choosing, or mentioning.
  if (options.length === 1 && !only.refusal) return null
  return (
    <div className="grid gap-1.5">
      <label className="type-label block text-muted-foreground" htmlFor={id}>
        Workspace
      </label>
      <Select
        disabled={disabled || options.length === 1}
        value={workspaceId ?? ""}
        onValueChange={setChosen}
      >
        <SelectTrigger className="w-full" id={id}>
          <SelectValue>{current?.name}</SelectValue>
        </SelectTrigger>
        <SelectContent>
          {options.map((option) => (
            <SelectItem
              key={option.id}
              disabled={option.refusal !== null}
              value={option.id}
            >
              {option.name}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {current?.refusal ? (
        <p className="text-xs text-destructive">{current.refusal}</p>
      ) : null}
    </div>
  )
}

/**
 * Says beforehand that no workspace of theirs can take a new Relay, so nobody
 * installs one to find out.
 */
export function RelayRoomNotice() {
  const { data: options } = useQuery(relayWorkspacesQueryOptions())
  const [first] = options ?? []
  if (!first || options?.some(({ refusal }) => refusal === null)) return null
  return (
    <p className="type-meta border border-amber-400/25 bg-amber-400/8 px-3 py-2.5 text-amber-200 light:text-amber-800">
      {options?.length === 1
        ? first.refusal
        : "None of your workspaces has room for another Relay."}{" "}
      You can still re-pair one you have.
    </p>
  )
}
