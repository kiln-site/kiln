import * as React from "react"

import { cn } from "@workspace/ui/lib/utils"

import { useOpenWorkspace } from "@/components/identity-dialog-host"
import { WorkspaceKindIcon } from "@/components/instance-kind-icon"
import type { OwningWorkspace } from "@/lib/workspaces"

/**
 * A workspace as Kiln shows it wherever it owns something, beside
 * `UserIdentity` for a person. For those in it, and whoever runs Kiln,
 * clicking it opens its dialog.
 */
export const WorkspaceIdentityCard = React.memo(function WorkspaceIdentityCard({
  className,
  compact,
  meta,
  metaClassName,
  workspace,
}: {
  className?: string
  /** For a table's row. */
  compact?: boolean
  meta?: React.ReactNode
  metaClassName?: string
  workspace: OwningWorkspace
}) {
  const open = useOpenWorkspace(workspace.id)
  const nameClass = "min-w-0 text-[0.8125rem] font-semibold"
  const name = (
    <span className={compact ? "line-clamp-2 break-words" : "block truncate"}>
      {workspace.name}
    </span>
  )
  return (
    <span
      className={cn(
        "flex min-w-0 items-center",
        // A narrow column keeps the name, not the icon.
        compact ? "@container w-full gap-2 whitespace-normal" : "gap-3",
        // Above a row's stretched link, so a click here opens the workspace.
        open && "group/workspace relative z-10",
        className
      )}
    >
      <span
        className={cn(
          "shrink-0 place-items-center rounded-md border border-border/70 bg-background/35",
          compact ? "hidden size-7 @min-[8rem]:grid" : "grid size-9"
        )}
      >
        <WorkspaceKindIcon
          aria-hidden="true"
          className={compact ? "size-3.5" : "size-4.5"}
        />
      </span>
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        {open ? (
          // Stretched over the whole card.
          <button
            type="button"
            aria-haspopup="dialog"
            onClick={open}
            className={cn(
              nameClass,
              "cursor-pointer text-left outline-none group-hover/workspace:underline before:absolute before:inset-0 focus-visible:before:ring-2 focus-visible:before:ring-ring/50"
            )}
          >
            {name}
          </button>
        ) : (
          <span className={nameClass} title={workspace.name}>
            {name}
          </span>
        )}
        {meta ? (
          <span
            className={cn(
              "truncate text-xs text-muted-foreground",
              metaClassName
            )}
          >
            {meta}
          </span>
        ) : null}
      </span>
    </span>
  )
})
