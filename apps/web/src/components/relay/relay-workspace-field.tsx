import * as React from "react"
import { useQuery } from "@tanstack/react-query"

import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@workspace/ui/components/select"

import { WorkspaceIdentityCard } from "@/components/workspaces/workspace-identity-card"
import { relayWorkspacesQueryOptions } from "@/lib/query-options"

/** Which workspace a new Relay goes to, for someone with more than one. */
export function useRelayWorkspace(saved?: string | null) {
  const { data: options, isError } = useQuery(relayWorkspacesQueryOptions())
  const [chosen, setChosen] = React.useState(saved)
  const current =
    options?.find(({ id }) => id === chosen) ??
    // One they chose that's gone isn't swapped for another.
    (chosen
      ? undefined
      : (options?.find(({ refusal }) => refusal === null) ?? options?.[0]))
  return {
    current,
    failed: isError && !options,
    options,
    /** Until then, nobody has seen which one it would go to. */
    ready: options !== undefined,
    setChosen,
    workspaceId: chosen ?? current?.id,
  }
}

export function RelayWorkspaceField({
  disabled,
  workspace: { current, failed, options, setChosen },
}: {
  disabled: boolean
  workspace: ReturnType<typeof useRelayWorkspace>
}) {
  const id = React.useId()
  if (failed)
    return (
      <p className="text-xs text-destructive">
        Your workspaces couldn&apos;t be loaded. Close this and try again.
      </p>
    )
  if (!options?.length) return null
  const only = options.length === 1 && current !== undefined
  // One that can take it needs no choosing, or mentioning.
  if (only && !current.refusal) return null
  return (
    <div className="grid gap-1.5">
      <label className="type-label block text-muted-foreground" htmlFor={id}>
        Workspace
      </label>
      <Select
        disabled={disabled || only}
        value={current?.id ?? ""}
        onValueChange={setChosen}
      >
        <SelectTrigger
          className="w-full [&_[data-slot=select-value]]:min-w-0 [&_[data-slot=select-value]]:truncate"
          id={id}
        >
          <SelectValue
            placeholder={
              // One they were adding it to is gone, and that can't change now.
              disabled
                ? "No longer available. Cancel to choose another."
                : "Choose a workspace"
            }
          >
            {current ? (
              <span className="flex min-w-0 items-center gap-2">
                <span className="truncate">{current.name}</span>
                <span className="shrink-0 font-mono text-xs text-muted-foreground">
                  {current.id}
                </span>
              </span>
            ) : undefined}
          </SelectValue>
        </SelectTrigger>
        <SelectContent>
          {options.map((option) => (
            <SelectItem
              key={option.id}
              // Lets a long name be cut short.
              className="[&>span:first-child]:min-w-0"
              disabled={option.refusal !== null}
              textValue={option.name}
              value={option.id}
            >
              <WorkspaceIdentityCard openable={false} workspace={option} />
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
        : "None of your workspaces has room for another Relay."}
      {options?.some(({ status }) => status === "active")
        ? " You can still re-pair one you have."
        : null}
    </p>
  )
}
