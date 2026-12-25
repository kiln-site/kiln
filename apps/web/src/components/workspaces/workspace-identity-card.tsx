import * as React from "react"

import { cn } from "@workspace/ui/lib/utils"

import { useOpenWorkspace } from "@/components/identity-dialog-host"
import {
  IdentityName,
  type IdentityNameProps,
} from "@/components/identity-name"
import { WorkspaceIcon } from "@/components/workspaces/workspace-icon"
import type { OwningWorkspace } from "@/lib/workspaces"

/**
 * A workspace as Kiln shows it wherever it owns something, like an instance:
 * its icon, its name, and its ID. For those in it, and whoever runs Kiln,
 * clicking it opens its dialog, unless `openable` is false where something
 * else does.
 */
export const WorkspaceIdentityCard = React.memo(function WorkspaceIdentityCard({
  className,
  metaClassName,
  nameClassName,
  openable = true,
  workspace,
  ...props
}: Pick<
  IdentityNameProps,
  "className" | "iconClassName" | "metaClassName" | "nameClassName"
> & {
  openable?: boolean
  workspace: OwningWorkspace
}) {
  const openDialog = useOpenWorkspace(workspace.id)
  const open = openable ? openDialog : null
  const card = (
    <IdentityName
      {...props}
      className={open ? "flex-1" : className}
      icon={<WorkspaceIcon workspace={workspace} />}
      meta={
        <>
          <span>Workspace:</span>
          <span className="font-mono">{workspace.id}</span>
        </>
      }
      // One line that ends with the ID: with too little room for both, the ID
      // wraps below the label, which is then what's cut off.
      metaClassName={cn(
        "flex h-[1lh] flex-wrap content-end gap-x-1",
        metaClassName
      )}
      name={workspace.name}
      nameTitle={open ? undefined : workspace.name}
      nameClassName={cn("group-hover/workspace:underline", nameClassName)}
    />
  )
  if (!open) return card
  return (
    <button
      type="button"
      aria-haspopup="dialog"
      onClick={open}
      className={cn(
        // Above a row's stretched link, so a click here opens the workspace.
        "group/workspace relative z-10 flex min-w-0 cursor-pointer text-left outline-none before:absolute before:inset-0 focus-visible:before:ring-2 focus-visible:before:ring-ring/50",
        className
      )}
    >
      {card}
    </button>
  )
})
