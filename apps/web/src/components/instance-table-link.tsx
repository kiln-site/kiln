import { Link } from "@tanstack/react-router"
import { cn } from "@workspace/ui/lib/utils"
import { dataTableRowLinkClassName } from "@/components/data-table"
import {
  InstanceCard,
  type InstanceIdentity,
  type InstanceCardProps,
} from "@/components/instance-card"

const linkClassName = cn(
  dataTableRowLinkClassName,
  "group/instance flex min-h-14 min-w-0 flex-1 items-center px-3 outline-none focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:ring-inset"
)

export function InstanceTableLink({
  instance,
  name,
  state,
  meta,
}: Pick<InstanceCardProps, "name" | "state" | "meta"> & {
  instance: InstanceIdentity & { kind: "relay" | "app" | "server" | "database" }
}) {
  const card = (
    <InstanceCard
      className="min-w-0 flex-1"
      iconFavorite
      iconFavoriteClassName="md:hidden"
      instance={instance}
      meta={meta ?? instance.id}
      metaClassName={meta === undefined ? "font-mono" : undefined}
      name={name}
      nameClassName="transition-colors group-hover/instance:text-primary-ink"
      showFavorite={false}
      state={state}
    />
  )
  switch (instance.kind) {
    case "relay":
      return (
        <Link
          className={linkClassName}
          params={{ relayId: instance.id }}
          preload="intent"
          to="/relay/$relayId"
        >
          {card}
        </Link>
      )
    case "app":
      return (
        <Link
          className={linkClassName}
          params={{ appId: instance.id }}
          preload="intent"
          to="/app/$appId"
        >
          {card}
        </Link>
      )
    case "database":
      return (
        <Link
          className={linkClassName}
          params={{ databaseId: instance.id }}
          preload="intent"
          to="/db/$databaseId"
        >
          {card}
        </Link>
      )
    case "server":
      return (
        <Link
          className={linkClassName}
          params={{ serverId: instance.id }}
          preload="intent"
          to="/server/$serverId/console"
        >
          {card}
        </Link>
      )
  }
}
