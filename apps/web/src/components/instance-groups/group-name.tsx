import { Link } from "@tanstack/react-router"
import { cn } from "@workspace/ui/lib/utils"
import { dataTableRowLinkClassName } from "@/components/data-table"
import { IdentityName } from "@/components/identity-name"
import { GroupIcon } from "@/components/instance-groups/group-icon"

export function GroupName({
  group,
  fromBrick,
}: {
  group: { id: string; name: string }
  fromBrick?: boolean
}) {
  return (
    <Link
      className={cn(
        dataTableRowLinkClassName,
        "group/group flex min-h-14 min-w-0 flex-1 items-center px-3 outline-none focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:ring-inset"
      )}
      params={{ groupId: group.id }}
      preload="intent"
      to="/infra/groups/$groupId"
    >
      <IdentityName
        className="min-w-0 flex-1"
        icon={<GroupIcon groupId={group.id} />}
        meta={group.id}
        metaClassName="font-mono"
        name={group.name}
        nameAccessory={
          fromBrick ? (
            <span className="hidden shrink-0 rounded-sm border border-border/70 px-1 text-[0.625rem] font-normal text-muted-foreground sm:inline">
              From a Brick
            </span>
          ) : null
        }
        nameClassName="transition-colors group-hover/group:text-primary-ink"
      />
    </Link>
  )
}
