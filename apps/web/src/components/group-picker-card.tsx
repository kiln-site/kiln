import { IdentityName } from "@/components/identity-name"
import { GroupIcon } from "@/components/instance-groups/group-icon"

/**
 * A group of instances as a picker's row shows it, in place of an
 * instance's card: its name, and what choosing it chooses.
 */
export function GroupPickerCard({
  groupId,
  meta,
  name,
}: {
  groupId: string
  meta: string
  name: string
}) {
  return (
    <IdentityName
      className="min-w-0 flex-1 gap-2"
      icon={<GroupIcon groupId={groupId} />}
      iconClassName="border-0 bg-muted/55"
      meta={meta}
      metaClassName="font-mono"
      name={name}
      nameClassName="type-control-sm"
    />
  )
}
