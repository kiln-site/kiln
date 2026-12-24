import { useMutation, useQueryClient } from "@tanstack/react-query"

import { Badge } from "@workspace/ui/components/badge"
import { Progress } from "@workspace/ui/components/progress"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@workspace/ui/components/select"
import { showToast } from "@workspace/ui/components/sonner"
import { cn } from "@workspace/ui/lib/utils"

import { formatBytes } from "@/lib/format-bytes"
import { queryKeys } from "@/lib/query-options"
import {
  workspaceRoleLabels,
  workspaceRoles,
  type WorkspaceAllowanceView,
  type WorkspaceLimits,
  type WorkspaceRole,
  type WorkspaceStatus,
  type WorkspaceView,
} from "@/lib/workspaces"

// What the workspace settings and the platform's workspaces share.

/** A change to workspaces, with a toast for how it went. */
export function useWorkspaceChange<Input = void, Output = unknown>(
  change: (input: Input) => Promise<Output>,
  options: {
    readonly message?: string
    readonly onDone?: (output: Output) => void
    /** Its form shows what went wrong instead. */
    readonly quiet?: boolean
  } = {}
) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: change,
    onError: (error) => {
      if (!options.quiet) showToast({ message: error.message, type: "error" })
    },
    onSuccess: async (output) => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.workspaces.all }),
        // Whether they may add Relays, and whether workspaces show at all.
        queryClient.invalidateQueries({
          queryKey: queryKeys.access.capabilities,
        }),
      ])
      if (options.message)
        showToast({ message: options.message, type: "success" })
      options.onDone?.(output)
    },
  })
}

const statusLabels = {
  locked: "Locked",
  read_only: "Read-only",
} as const

export function WorkspaceStatusBadge({ status }: { status: WorkspaceStatus }) {
  if (status === "active") return null
  return (
    <Badge
      className={cn(
        status === "read_only" &&
          "border-amber-400/25 bg-amber-400/8 text-amber-200 light:text-amber-800"
      )}
      variant={status === "locked" ? "destructive" : "outline"}
    >
      {statusLabels[status]}
    </Badge>
  )
}

const countOf = (value: number) => value.toLocaleString("en-US")

const relaysLabel = (relays: number | null) =>
  relays === null
    ? "Any number of Relays"
    : relays === 1
      ? "1 Relay"
      : `${countOf(relays)} Relays`

const storageLabel = (bytes: number | null) =>
  bytes === null
    ? "unlimited backup storage"
    : bytes === 0
      ? "no backup storage"
      : `${formatBytes(bytes)} of backup storage`

export const limitsLabel = (limits: WorkspaceLimits) =>
  limits.relays === null && limits.backupStorageBytes === null
    ? "No limits"
    : `${relaysLabel(limits.relays)}, ${storageLabel(limits.backupStorageBytes)}`

export const allowanceName = ({ plan, quantity }: WorkspaceAllowanceView) =>
  plan === null
    ? "Its own limits"
    : quantity > 1
      ? `${plan} × ${quantity}`
      : plan

/** What one allowance gives in all. */
export const allowanceLimits = (
  allowance: WorkspaceAllowanceView
): WorkspaceLimits => ({
  backupStorageBytes:
    allowance.backupStorageBytes === null
      ? null
      : allowance.backupStorageBytes * allowance.quantity,
  relays:
    allowance.relays === null ? null : allowance.relays * allowance.quantity,
})

/** "2 of 5"; only what's used when nothing limits it; or that there's none. */
export const usageLabel = (
  used: number,
  limit: number | null,
  format: (value: number) => string = countOf
) =>
  limit === null
    ? format(used)
    : limit === 0 && used === 0
      ? "None"
      : `${format(used)} of ${format(limit)}`

function UsageMeter({
  format,
  label,
  limit,
  used,
}: {
  format?: (value: number) => string
  label: string
  limit: number | null
  used: number
}) {
  const share =
    limit === null ? 0 : limit === 0 ? (used ? 100 : 0) : (used / limit) * 100
  return (
    <div className="grid gap-1.5 px-4 py-3">
      <div className="flex items-baseline justify-between gap-3 text-xs">
        <span className="font-medium">{label}</span>
        <span className="text-muted-foreground tabular-nums">
          {usageLabel(used, limit, format)}
          {limit === null ? " · no limit" : null}
        </span>
      </div>
      <Progress
        aria-label={label}
        className={cn(
          limit === null && "opacity-0",
          share > 100 && "[&_[data-slot=progress-indicator]]:bg-amber-400"
        )}
        value={Math.min(100, share)}
      />
    </div>
  )
}

export function WorkspaceUsage({
  workspace: { limits, usage },
}: {
  workspace: WorkspaceView
}) {
  return (
    <div className="grid border-b sm:grid-cols-2 sm:divide-x">
      <UsageMeter label="Relays" limit={limits.relays} used={usage.relays} />
      <UsageMeter
        format={formatBytes}
        label="Kiln backup storage"
        limit={limits.backupStorageBytes}
        used={usage.backupStorageBytes}
      />
    </div>
  )
}

export function RoleSelect({
  disabled,
  label,
  owners,
  value,
  onChange,
}: {
  disabled: boolean
  label: string
  /** Whether owner is one to choose. */
  owners: boolean
  value: WorkspaceRole
  onChange: (role: WorkspaceRole) => void
}) {
  return (
    <Select
      disabled={disabled}
      value={value}
      onValueChange={(next) => {
        const role = workspaceRoles.find((known) => known === next)
        if (role && role !== value) onChange(role)
      }}
    >
      <SelectTrigger aria-label={label} className="h-8 w-34">
        <SelectValue>{workspaceRoleLabels[value]}</SelectValue>
      </SelectTrigger>
      <SelectContent>
        {workspaceRoles
          .filter((role) => owners || role !== "owner")
          .map((role) => (
            <SelectItem key={role} value={role}>
              {workspaceRoleLabels[role]}
            </SelectItem>
          ))}
      </SelectContent>
    </Select>
  )
}

export function FormError({ error }: { error: Error | null }) {
  return error ? (
    <p className="text-xs text-destructive" role="alert">
      {error.message}
    </p>
  ) : null
}
