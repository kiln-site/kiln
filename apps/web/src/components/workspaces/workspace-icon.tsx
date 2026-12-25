import * as React from "react"

import { UserAvatar } from "@/components/account-avatar"
import { HearthMark } from "@/components/hearth-mark"
import { SubjectIcon } from "@/components/icon-image"
import type { IconSubject } from "@/lib/icons"
import type { OwningWorkspace } from "@/lib/workspaces"

export const workspaceIconSubject = (id: string) =>
  ({ id, kind: "workspace" }) as const satisfies IconSubject

/**
 * What a workspace shows without an icon of its own, filling its box: its
 * owner's picture, which it follows. Their initials scale with it.
 */
export function WorkspaceFallbackIcon({
  owner,
}: Pick<OwningWorkspace, "owner">) {
  return owner ? (
    <UserAvatar
      className="@container size-full rounded-[inherit] after:hidden"
      fallbackClassName="rounded-[inherit] text-[38cqw]"
      name={owner.name}
      // The icon index lists it for everyone shown the workspace.
      pictureDigest={null}
      size="default"
      userId={owner.id}
    />
  ) : (
    <HearthMark className="size-1/2" />
  )
}

/** A workspace's icon, filling its box. */
export const WorkspaceIcon = React.memo(function WorkspaceIcon({
  workspace: { id, owner },
}: {
  workspace: OwningWorkspace
}) {
  const subject = React.useMemo(() => workspaceIconSubject(id), [id])
  return (
    <SubjectIcon
      fallback={<WorkspaceFallbackIcon owner={owner} />}
      subject={subject}
    />
  )
})
