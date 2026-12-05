import * as React from "react"

import { cn } from "@workspace/ui/lib/utils"

import { EditableIcon } from "@/components/icon-editor-dialog"
import { SubjectIcon } from "@/components/icon-image"
import { GroupKindIcon } from "@/components/instance-kind-icon"
import type { IconSubject } from "@/lib/icons"

// A group's icon is an icon like any instance's: someone's own choice, made
// with the same editor, or else the group icon.

export const groupIconSubject = (groupId: string) =>
  ({ kind: "group", id: groupId }) as const satisfies IconSubject

/** A group's icon, filling its box, or the group icon without one. */
export function GroupIcon({
  className,
  groupId,
}: {
  /** Sizes the group icon shown without one of its own. */
  className?: string
  groupId: string
}) {
  return (
    <SubjectIcon
      fallback={<GroupKindIcon className={cn("size-4", className)} />}
      subject={groupIconSubject(groupId)}
    />
  )
}

/** A group's icon that opens the icon editor, for those who may change it. */
export function GroupIconEditor({
  canEdit,
  className,
  groupId,
}: {
  canEdit: boolean
  className?: string
  groupId: string
}) {
  const editor = React.useMemo(
    () => ({
      fallback: <GroupKindIcon />,
      fit: "contain" as const,
      noun: "group",
      subject: groupIconSubject(groupId),
      title: "Group icon",
    }),
    [groupId]
  )
  return (
    <EditableIcon canEdit={canEdit} className={className} editor={editor} />
  )
}
