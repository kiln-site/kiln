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

// What a select calls the option without an ID.
const ownWorkspace = "own"

/**
 * Which workspace a new Relay goes to, for someone with more than one. Null
 * is one of their own, made with the Relay, which is asked for by naming none.
 */
export function useRelayWorkspace(saved?: string | null) {
  const { data: options } = useQuery(relayWorkspacesQueryOptions())
  const [chosen, setChosen] = React.useState(saved)
  const current =
    options?.find(({ id }) => id === chosen) ??
    // One they chose that's gone isn't swapped for another.
    (chosen
      ? undefined
      : (options?.find(({ refusal }) => refusal === null) ?? options?.[0]))
  return {
    current,
    options,
    setChosen,
    workspaceId: (chosen === undefined ? current?.id : chosen) ?? undefined,
  }
}

export function RelayWorkspaceField({
  disabled,
  workspace: { current, options, setChosen },
}: {
  disabled: boolean
  workspace: ReturnType<typeof useRelayWorkspace>
}) {
  const id = React.useId()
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
        value={current ? (current.id ?? ownWorkspace) : ""}
        onValueChange={(value) =>
          setChosen(value === ownWorkspace ? null : value)
        }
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
            {current?.name}
          </SelectValue>
        </SelectTrigger>
        <SelectContent>
          {options.map((option) => (
            <SelectItem
              key={option.id ?? ownWorkspace}
              disabled={option.refusal !== null}
              value={option.id ?? ownWorkspace}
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
        : "None of your workspaces has room for another Relay."}
      {options?.some(({ status }) => status === "active")
        ? " You can still re-pair one you have."
        : null}
    </p>
  )
}
