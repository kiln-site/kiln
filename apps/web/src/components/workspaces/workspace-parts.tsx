import type { ReactNode } from "react"
import { useMutation, useQueryClient } from "@tanstack/react-query"
import { ExternalLink } from "lucide-react"

import { Badge } from "@workspace/ui/components/badge"
import { Button } from "@workspace/ui/components/button"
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

import { InfoHint } from "@/components/info-page"
import { formatBytes } from "@/lib/format-bytes"
import { queryKeys } from "@/lib/query-options"
import {
  emailSchema,
  workspaceRoleLabels,
  workspaceRoles,
  type WorkspaceAllowanceView,
  type WorkspaceLimits,
  type WorkspaceRole,
  type WorkspaceStatus,
  type WorkspaceView,
} from "@/lib/workspaces"

// What someone's own workspaces and the list of every one share.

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

/**
 * An email as someone typed it, or why it can't be used in words for its
 * form: a browser's own check takes one without a domain's ending.
 */
export function readEmail(value: string): string {
  const email = emailSchema.safeParse(value.trim())
  if (!email.success)
    throw new Error("Enter a full email address, such as sam@example.com.")
  return email.data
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

export const allowanceName = ({
  backupStorageBytes,
  plan,
  quantity,
  relays,
}: WorkspaceAllowanceView) =>
  plan === null
    ? relays === null && backupStorageBytes === null
      ? "No limits"
      : "Its own limits"
    : quantity > 1
      ? `${plan} × ${quantity}`
      : plan

// What one allowance gives in all.
const allowanceLimits = (
  allowance: WorkspaceAllowanceView
): WorkspaceLimits => ({
  backupStorageBytes:
    allowance.backupStorageBytes === null
      ? null
      : allowance.backupStorageBytes * allowance.quantity,
  relays:
    allowance.relays === null ? null : allowance.relays * allowance.quantity,
})

/** What an allowance gives, unless its name says so already. */
export function allowanceDetail(allowance: WorkspaceAllowanceView) {
  const detail = limitsLabel(allowanceLimits(allowance))
  return detail === allowanceName(allowance) ? null : detail
}

/** Where an allowance a connector keeps is changed or cancelled. */
export function ManageAllowance({
  allowance: { manageUrl },
}: {
  allowance: WorkspaceAllowanceView
}) {
  return manageUrl ? (
    <Button asChild size="xs" variant="ghost">
      <a href={manageUrl} rel="noreferrer" target="_blank">
        Manage
        <ExternalLink />
      </a>
    </Button>
  ) : null
}

/** How a backup counts towards a limit, which its stored size doesn't show. */
export const backupsCountInFull =
  "Each backup counts at its full size, incremental ones too."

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
  full,
  hint,
  label,
  limit,
  used,
}: {
  format?: (value: number) => string
  /** What being full means, where that isn't plain from the numbers. */
  full?: string
  hint?: ReactNode
  label: string
  limit: number | null
  used: number
}) {
  const share =
    limit === null ? 0 : limit === 0 ? (used ? 100 : 0) : (used / limit) * 100
  return (
    <div className="grid content-start gap-1.5 px-4 py-3">
      <div className="flex items-baseline justify-between gap-3 text-xs">
        <span className="flex items-center gap-0.5 font-medium">
          {label}
          {/* No taller than the label, so both meters line up. */}
          {hint ? <span className="-my-1">{hint}</span> : null}
        </span>
        <span className="text-muted-foreground tabular-nums">
          {usageLabel(used, limit, format)}
          {limit === null ? " · no limit" : null}
        </span>
      </div>
      <Progress
        aria-hidden={limit === null}
        aria-label={label}
        className={cn(
          limit === null && "opacity-0",
          share > 100 && "[&_[data-slot=progress-indicator]]:bg-amber-400"
        )}
        value={Math.min(100, share)}
      />
      {full && limit !== null && used > 0 && used >= limit ? (
        <p className="text-xs text-amber-200 light:text-amber-800">{full}</p>
      ) : null}
    </div>
  )
}

export function WorkspaceUsage({
  workspace: { limits, status, usage },
}: {
  workspace: WorkspaceView
}) {
  return (
    <div className="grid border-b sm:grid-cols-2 sm:divide-x">
      <UsageMeter label="Relays" limit={limits.relays} used={usage.relays} />
      <UsageMeter
        format={formatBytes}
        full={`It's full, so new backups to Kiln's destinations are refused.${
          // A read-only one can't delete backups.
          status === "active" ? " Delete some, or add storage." : ""
        }`}
        hint={
          <InfoHint
            align="start"
            label="About Kiln backup storage"
            title="Kiln backup storage"
          >
            What its Relays' backups take on destinations this Kiln provides to
            everyone. {backupsCountInFull}
          </InfoHint>
        }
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
