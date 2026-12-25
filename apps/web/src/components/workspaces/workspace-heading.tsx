import { EditableIcon } from "@/components/icon-editor-dialog"
import { InfoCopyValue } from "@/components/info-page"
import { RenameButton } from "@/components/rename-dialog"
import {
  WorkspaceFallbackIcon,
  workspaceIconSubject,
} from "@/components/workspaces/workspace-icon"
import { useWorkspaceChange } from "@/components/workspaces/workspace-parts"
import type { WorkspaceView } from "@/lib/workspaces"
import { saveWorkspaceName } from "@/server/workspaces"

// What a workspace is headed with, where those who manage it change it.

/** Its icon, or its owner's picture until it's given one. */
export function EditableWorkspaceIcon({
  className,
  workspace: { canManage, id, owner },
}: {
  className?: string
  workspace: WorkspaceView
}) {
  return (
    <EditableIcon
      canEdit={canManage}
      className={className}
      editor={{
        fallback: <WorkspaceFallbackIcon owner={owner} />,
        fallbackLabel: owner ? "owner's picture" : undefined,
        fit: "contain",
        noun: "workspace",
        subject: workspaceIconSubject(id),
        title: "Workspace icon",
      }}
    />
  )
}

/** Names it, or calls it after its owner again. */
export function RenameWorkspaceButton({
  workspace: { canManage, givenName, id, owner },
}: {
  workspace: WorkspaceView
}) {
  const rename = useWorkspaceChange(
    (name: string) =>
      saveWorkspaceName({ data: { name: name || null, workspaceId: id } }),
    { quiet: true }
  )
  if (!canManage) return null
  return (
    <RenameButton
      compact
      fallback={
        owner
          ? { hint: "Leave it empty to use its owner's.", name: owner.name }
          : undefined
      }
      id={id}
      maxLength={80}
      name={givenName ?? ""}
      noun="workspace"
      rename={rename.mutateAsync}
    />
  )
}

export function WorkspaceIdLine({ id }: { id: string }) {
  return (
    <span className="type-meta flex min-w-0 items-center gap-1 text-muted-foreground">
      Workspace:
      <InfoCopyValue label="workspace ID" value={id} />
    </span>
  )
}
