import * as React from "react"
import { useLiveQuery } from "@tanstack/react-db"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { useNavigate } from "@tanstack/react-router"
import { LoaderCircle } from "lucide-react"
import type { DatabaseEngine } from "@workspace/contracts/database-engines"
import {
  instanceNouns,
  nounLabel,
  type ResourceKind,
} from "@workspace/contracts/instance-kind"

import { Button } from "@workspace/ui/components/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@workspace/ui/components/dialog"
import { Input } from "@workspace/ui/components/input"
import { showToast } from "@workspace/ui/components/sonner"

import { instanceKindIcons } from "@/components/instance-kind-icon"
import {
  infraAppsCollectionOptions,
  infraDatabasesCollectionOptions,
  infraServersCollectionOptions,
} from "@/lib/collections/infra-directories"
import { instanceGroupsQueryOptions, queryKeys } from "@/lib/query-options"
import {
  renameInstanceGroup,
  splitInstanceGroup,
} from "@/server/instance-groups"

// What the group pickers and a group's page share: the instances someone
// can group, which group each is in, and the dialogs that split a group and
// rename one. Hearth decides who may; each only asks.

/** A kind as a label names it: "Game server", "App", "Database". */
export const groupKindName = (kind: ResourceKind) =>
  nounLabel(instanceNouns[kind])

/** An instance someone can put in a group, as the pickers list it. */
export interface GroupableInstance {
  /** How players reach a game server. */
  address?: string | null
  /** A database's engine. */
  engine?: DatabaseEngine
  id: string
  kind: ResourceKind
  name: string
  relayId: string
  relayName: string | null
  /** An App's name in a tailnet, when that is how it's reached. */
  tunnelName?: string | null
}

const kindOrder: Record<ResourceKind, number> = {
  server: 0,
  app: 1,
  database: 2,
}

/**
 * Every game server, App and database this person can see, from Hearth's
 * own directories, game servers first.
 */
export function useGroupableInstances(): ReadonlyArray<GroupableInstance> {
  const { data: servers } = useLiveQuery((query) =>
    query.from({ row: infraServersCollectionOptions })
  )
  const { data: apps } = useLiveQuery((query) =>
    query.from({ row: infraAppsCollectionOptions })
  )
  const { data: databases } = useLiveQuery((query) =>
    query.from({ row: infraDatabasesCollectionOptions })
  )
  return React.useMemo(() => {
    const named = (
      kind: ResourceKind,
      row: {
        id: string
        name?: string | null
        relayId: string
        relayName?: string | null
      }
    ): GroupableInstance => ({
      id: row.id,
      kind,
      name: row.name || row.id,
      relayId: row.relayId,
      relayName: row.relayName ?? null,
    })
    return [
      ...(servers ?? []).map((row) => ({
        ...named("server", row),
        address: row.connectAddress,
      })),
      ...(apps ?? []).map((row) => ({
        ...named("app", row),
        tunnelName: row.primaryTunnelName,
      })),
      ...(databases ?? []).map((row) => ({
        ...named("database", row),
        engine: row.engine,
      })),
    ].sort(
      (a, b) =>
        kindOrder[a.kind] - kindOrder[b.kind] || a.name.localeCompare(b.name)
    )
  }, [apps, databases, servers])
}

/** Which group each instance is in, by instance ID. */
export function useGroupMemberships() {
  const { data: groups } = useQuery(instanceGroupsQueryOptions())
  return React.useMemo(() => {
    const memberships = new Map<string, { id: string; name: string }>()
    for (const group of groups ?? []) {
      for (const member of group.members) {
        memberships.set(member.instanceId, { id: group.id, name: group.name })
      }
    }
    return memberships
  }, [groups])
}

function useInvalidateGroups() {
  const queryClient = useQueryClient()
  return React.useCallback(
    () =>
      queryClient.invalidateQueries({ queryKey: queryKeys.instanceGroups.all }),
    [queryClient]
  )
}

function ErrorLine({ error }: { error: Error | null }) {
  return error ? (
    <p className="text-xs text-destructive">{error.message}</p>
  ) : null
}

function GroupNameField({
  autoFocus,
  disabled,
  onChange,
  value,
}: {
  autoFocus?: boolean
  disabled?: boolean
  onChange: (value: string) => void
  value: string
}) {
  const id = React.useId()
  return (
    <div className="grid gap-1.5">
      <label className="text-xs font-medium" htmlFor={id}>
        Group name
      </label>
      <Input
        autoFocus={autoFocus}
        disabled={disabled}
        id={id}
        maxLength={120}
        placeholder="Production, Minecraft network…"
        value={value}
        onChange={(event) => onChange(event.currentTarget.value)}
      />
    </div>
  )
}

/** Moves some of a group's members into a new group of their own. */
export function SplitGroupDialog({
  group,
  initial,
  onOpenChange,
}: {
  group: {
    id: string
    members: ReadonlyArray<{
      instanceId: string
      kind: ResourceKind
      name: string | null
    }>
    name: string
  }
  initial?: ReadonlyArray<string>
  onOpenChange: (open: boolean) => void
}) {
  const navigate = useNavigate()
  const invalidate = useInvalidateGroups()
  const [name, setName] = React.useState(`${group.name} (split)`)
  const [chosen, setChosen] = React.useState<ReadonlySet<string>>(
    () => new Set(initial)
  )
  const [idempotencyKey] = React.useState(() => crypto.randomUUID())
  const split = useMutation({
    mutationFn: () =>
      splitInstanceGroup({
        data: {
          groupId: group.id,
          idempotencyKey,
          members: [...chosen],
          name: name.trim(),
        },
      }),
    onSuccess: async (made) => {
      await invalidate()
      onOpenChange(false)
      showToast({
        message: `Split into ${name.trim()}`,
        description: made.ended
          ? `Every member moved, so ${group.name} is gone.`
          : `${group.name} keeps the rest.`,
        type: "success",
        action: made.ended
          ? undefined
          : {
              label: "Open",
              onClick: () =>
                void navigate({
                  params: { groupId: made.id },
                  to: "/infra/groups/$groupId",
                }),
            },
      })
      if (made.ended) {
        await navigate({
          params: { groupId: made.id },
          to: "/infra/groups/$groupId",
        })
      }
    },
  })
  const ready = name.trim().length > 0 && chosen.size > 0
  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <form
          className="grid gap-4"
          onSubmit={(event) => {
            event.preventDefault()
            if (ready && !split.isPending) split.mutate()
          }}
        >
          <DialogHeader>
            <DialogTitle>Split {group.name}</DialogTitle>
            <DialogDescription>
              The members you choose move to a new group of their own. The rest
              stay in {group.name}.
            </DialogDescription>
          </DialogHeader>
          <fieldset className="grid gap-1.5" disabled={split.isPending}>
            {group.members.map((member) => {
              const Icon = instanceKindIcons[member.kind]
              return (
                <label
                  key={member.instanceId}
                  className="flex cursor-pointer items-center gap-3 rounded-lg border border-border/70 px-3 py-2 text-sm hover:bg-muted/40"
                >
                  <input
                    checked={chosen.has(member.instanceId)}
                    className="size-4 rounded-[3px] border-input accent-primary"
                    type="checkbox"
                    onChange={(event) => {
                      const next = new Set(chosen)
                      if (event.currentTarget.checked)
                        next.add(member.instanceId)
                      else next.delete(member.instanceId)
                      setChosen(next)
                    }}
                  />
                  <Icon className="size-4 shrink-0" aria-hidden="true" />
                  <span className="min-w-0 flex-1 truncate">
                    {member.name ?? member.instanceId}
                  </span>
                  <span className="type-meta text-muted-foreground">
                    {groupKindName(member.kind)}
                  </span>
                </label>
              )
            })}
          </fieldset>
          <GroupNameField
            disabled={split.isPending}
            value={name}
            onChange={setName}
          />
          {chosen.size === group.members.length && chosen.size > 0 ? (
            <p className="text-xs text-muted-foreground">
              Every member moves, so {group.name} ends. Renaming it does the
              same with less fuss.
            </p>
          ) : null}
          <ErrorLine error={split.error} />
          <DialogFooter>
            <Button
              type="button"
              variant="ghost"
              onClick={() => onOpenChange(false)}
            >
              Cancel
            </Button>
            <Button disabled={!ready || split.isPending} type="submit">
              {split.isPending ? (
                <LoaderCircle className="animate-spin" />
              ) : null}
              Split {chosen.size > 0 ? chosen.size : ""} off
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

export function RenameGroupDialog({
  group,
  onOpenChange,
}: {
  group: { id: string; name: string }
  onOpenChange: (open: boolean) => void
}) {
  const invalidate = useInvalidateGroups()
  const [name, setName] = React.useState(group.name)
  const rename = useMutation({
    mutationFn: () =>
      renameInstanceGroup({ data: { groupId: group.id, name: name.trim() } }),
    onSuccess: async () => {
      await invalidate()
      onOpenChange(false)
      showToast({ message: `Renamed to ${name.trim()}`, type: "success" })
    },
  })
  const ready = name.trim().length > 0 && name.trim() !== group.name
  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-sm">
        <form
          className="grid gap-4"
          onSubmit={(event) => {
            event.preventDefault()
            if (ready && !rename.isPending) rename.mutate()
          }}
        >
          <DialogHeader>
            <DialogTitle>Rename group</DialogTitle>
          </DialogHeader>
          <GroupNameField
            autoFocus
            disabled={rename.isPending}
            value={name}
            onChange={setName}
          />
          <ErrorLine error={rename.error} />
          <DialogFooter>
            <Button
              type="button"
              variant="ghost"
              onClick={() => onOpenChange(false)}
            >
              Cancel
            </Button>
            <Button disabled={!ready || rename.isPending} type="submit">
              {rename.isPending ? (
                <LoaderCircle className="animate-spin" />
              ) : null}
              Rename
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
