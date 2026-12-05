import * as React from "react"
import { useQuery } from "@tanstack/react-query"
import { Link } from "@tanstack/react-router"
import { ArrowRight, FolderInput, Plus } from "lucide-react"
import type { ResourceKind } from "@workspace/contracts"

import { Button } from "@workspace/ui/components/button"
import { cn } from "@workspace/ui/lib/utils"

import { GroupPickerPopover } from "@/components/instance-groups/group-picker"
import { StatusDot } from "@/components/status-indicator"
import { useInstanceState } from "@/lib/instance-state"
import { instanceStatePresentation } from "@/lib/instance-state-presentation"
import { GroupIcon } from "@/components/instance-groups/group-icon"
import {
  GroupKindIcon,
  instanceKindIcons,
} from "@/components/instance-kind-icon"
import { instanceGroupQueryOptions } from "@/lib/query-options"

// The group an instance is in, as a card on its Info rail: the group's name,
// leading to its page, and the rest of its members with their status. One
// in no group gets a slim card that puts it in one.

/** Which instance's page this is. */
export interface GroupRailInstance {
  id: string
  kind: ResourceKind
  name: string
  relayId: string
}

const memberRoutes = {
  app: "/app/$appId/info",
  database: "/db/$databaseId/info",
  server: "/server/$serverId/info",
} as const

/** A member's live state, as a dot with its label for a tooltip. */
export function MemberStatus(reference: {
  id: string
  kind: ResourceKind
  relayId: string
}) {
  const status = instanceStatePresentation(useInstanceState(reference))
  return (
    <span className="flex shrink-0 items-center" title={status.label}>
      <StatusDot status={status} />
    </span>
  )
}

function MemberLink({
  current,
  member,
}: {
  current: boolean
  member: {
    instanceId: string
    kind: ResourceKind
    name: string | null
    relayId: string
  }
}) {
  const Icon = instanceKindIcons[member.kind]
  const content = (
    <>
      <Icon className="size-3.5 shrink-0" aria-hidden="true" />
      <span
        className={cn(
          "min-w-0 flex-1 truncate",
          current ? "text-foreground" : "text-muted-foreground"
        )}
      >
        {member.name ?? member.instanceId}
      </span>
      {current ? (
        <span className="shrink-0 rounded-sm bg-muted px-1 text-[0.625rem] font-medium tracking-wide text-muted-foreground uppercase">
          Here
        </span>
      ) : null}
      <MemberStatus
        id={member.instanceId}
        kind={member.kind}
        relayId={member.relayId}
      />
    </>
  )
  const className =
    "flex h-8 min-w-0 items-center gap-2 px-3 text-[0.8125rem] transition-colors"
  if (current) return <div className={className}>{content}</div>
  const linkClassName = cn(
    className,
    "outline-none hover:bg-muted/60 focus-visible:bg-muted/60 [&:hover>span]:text-foreground"
  )
  switch (member.kind) {
    case "app":
      return (
        <Link
          className={linkClassName}
          params={{ appId: member.instanceId }}
          to={memberRoutes.app}
        >
          {content}
        </Link>
      )
    case "database":
      return (
        <Link
          className={linkClassName}
          params={{ databaseId: member.instanceId }}
          to={memberRoutes.database}
        >
          {content}
        </Link>
      )
    case "server":
      return (
        <Link
          className={linkClassName}
          params={{ serverId: member.instanceId }}
          to={memberRoutes.server}
        >
          {content}
        </Link>
      )
  }
}

// Most members listed before the card points to the group's page instead.
const SHOWN_MEMBERS = 5

export const InstanceGroupRailCard = React.memo(function InstanceGroupRailCard({
  canGroup,
  instance,
}: {
  /** Whether this person may change how this instance is grouped. */
  canGroup: boolean
  instance: GroupRailInstance
}) {
  const member = React.useMemo(
    () => ({
      instanceId: instance.id,
      kind: instance.kind,
      relayId: instance.relayId,
    }),
    [instance.id, instance.kind, instance.relayId]
  )
  const { data: group, isPending } = useQuery(instanceGroupQueryOptions(member))
  const subject = React.useMemo(
    () => [{ id: instance.id, name: instance.name }],
    [instance.id, instance.name]
  )

  // Held at its height while it loads, so the rail doesn't jump.
  if (isPending) {
    return <section className="mt-6 h-[4.5rem] border bg-background/45" />
  }

  if (!group) {
    return (
      <section className="mt-6 flex min-h-11 items-center gap-2 border border-dashed bg-background/30 px-3 py-2">
        <GroupKindIcon className="size-3.5 shrink-0 opacity-70" />
        <span className="flex-1 text-[0.8125rem] text-muted-foreground">
          Not in a group
        </span>
        {canGroup ? (
          <GroupPickerPopover instances={subject}>
            <Button size="xs" type="button" variant="ghost">
              <Plus /> Add to group
            </Button>
          </GroupPickerPopover>
        ) : null}
      </section>
    )
  }

  const shown = group.members.slice(0, SHOWN_MEMBERS)
  const more = group.members.length - shown.length + group.hidden
  const total = group.members.length + group.hidden
  return (
    <section className="mt-6 border bg-background/45">
      <div className="flex min-h-10 items-center gap-2 border-b px-3 py-1.5">
        <span className="grid size-4 shrink-0 place-items-center overflow-hidden rounded-sm">
          <GroupIcon className="size-3.5" groupId={group.id} />
        </span>
        <Link
          className="min-w-0 flex-1 truncate text-[0.8125rem] font-semibold outline-none hover:text-primary-ink focus-visible:underline"
          params={{ groupId: group.id }}
          to="/infra/groups/$groupId"
          title={`Open ${group.name}`}
        >
          {group.name}
        </Link>
        <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
          {total === 1 ? "1 member" : `${total} members`}
        </span>
        {group.canRemove ? (
          <GroupPickerPopover instances={subject}>
            <Button
              aria-label="Change group"
              className="-mr-1.5 size-7"
              size="icon"
              title="Move to another group, or take it out"
              type="button"
              variant="ghost"
            >
              <FolderInput />
            </Button>
          </GroupPickerPopover>
        ) : null}
      </div>
      <div className="py-1">
        {shown.map((kept) => (
          <MemberLink
            key={kept.instanceId}
            current={kept.instanceId === instance.id}
            member={kept}
          />
        ))}
      </div>
      <Link
        className="flex h-9 items-center justify-center gap-1.5 border-t text-xs text-muted-foreground transition-colors outline-none hover:bg-muted/60 hover:text-foreground focus-visible:bg-muted/60 [&_svg]:size-3.5"
        params={{ groupId: group.id }}
        to="/infra/groups/$groupId"
      >
        {more > 0 ? `${more} more · Open group` : "Open group"}
        <ArrowRight />
      </Link>
    </section>
  )
})
