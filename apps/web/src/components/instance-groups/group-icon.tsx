import * as React from "react"
import { useQuery } from "@tanstack/react-query"

import { cn } from "@workspace/ui/lib/utils"

import { SubjectIcon } from "@/components/icon-image"
import {
  GroupKindIcon,
  instanceKindIcons,
} from "@/components/instance-kind-icon"
import type { IconSubject } from "@/lib/icons"
import { iconIndexQueryOptions } from "@/lib/query-options"

export function GroupFallback({
  groupId,
  className,
}: {
  groupId: string
  className?: string
}) {
  const { data: kind } = useQuery({
    ...iconIndexQueryOptions(),
    select: (index) => index.groupMembers[groupId]?.kind ?? null,
    notifyOnChangeProps: ["data"],
  })
  const Icon = kind ? instanceKindIcons[kind] : GroupKindIcon
  return <Icon className={className} />
}

export const groupIconSubject = (groupId: string) =>
  ({ kind: "group", id: groupId }) as const satisfies IconSubject

/** A group's icon, filling its box, or the group icon without one. */
export const GroupIcon = React.memo(function GroupIcon({
  className,
  groupId,
}: {
  /** Sizes the group icon shown without one of its own. */
  className?: string
  groupId: string
}) {
  return (
    <SubjectIcon
      fallback={
        <GroupFallback groupId={groupId} className={cn("size-4", className)} />
      }
      subject={groupIconSubject(groupId)}
    />
  )
})
