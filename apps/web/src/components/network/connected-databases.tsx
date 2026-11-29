import * as React from "react"
import { useQuery } from "@tanstack/react-query"
import { Cable, Unplug } from "lucide-react"

import {
  DrawerPopover,
  DrawerPopoverContent,
  DrawerPopoverTrigger,
} from "@/components/drawer-popover"
import { DatabaseKindIcon } from "@/components/instance-kind-icon"
import {
  InstancePickerContent,
  type InstancePickerItem,
} from "@/components/instance-picker"
import {
  RailAddButton,
  RailCard,
  RailIconButton,
  RailItem,
} from "@/components/network/network-page"
import { managedDatabaseDirectoryQueryOptions } from "@/lib/query-options"

const noKeys: ReadonlySet<string> = new Set()
const noWarnings: ReadonlyArray<string> = []

/** A database whose network a game server or an App is on, or will be. */
export interface ConnectedDatabase {
  databaseId: string
  /** What's left before it's joined, such as "Joins on its next deploy". */
  note?: string
}

/**
 * The databases a game server or an App is connected to, in the rail, and
 * connecting another on its Relay. Today the only network instances share
 * is a database's.
 */
export const ConnectedDatabasesCard = React.memo(
  function ConnectedDatabasesCard({
    canWrite,
    connected,
    pending,
    relayId,
    warnings = noWarnings,
    onConnect,
    onDisconnect,
  }: {
    canWrite: boolean
    connected: ReadonlyArray<ConnectedDatabase>
    pending: boolean
    relayId: string
    /** Connections its last start couldn't make, which the next one retries. */
    warnings?: ReadonlyArray<string>
    onConnect: (databaseId: string) => void
    onDisconnect: (databaseId: string) => void
  }) {
    const [open, setOpen] = React.useState(false)
    const { data: databases } = useQuery({
      ...managedDatabaseDirectoryQueryOptions(),
      select: (directory) =>
        directory.filter((database) => database.relayId === relayId),
    })
    const items = React.useMemo(
      () =>
        (databases ?? [])
          .filter(
            (database) =>
              !connected.some(({ databaseId }) => databaseId === database.id) &&
              database.permissions.includes("database.network.write")
          )
          .map((database): InstancePickerItem => ({
            identity: { id: database.id, kind: "database", relayId },
            key: database.id,
            meta: database.hostname,
            name: database.name,
            searchText: database.id,
          })),
      [connected, databases, relayId]
    )
    if (
      connected.length === 0 &&
      warnings.length === 0 &&
      (!canWrite || items.length === 0)
    )
      return null
    return (
      <RailCard
        action={
          canWrite && items.length > 0 ? (
            <DrawerPopover open={open} onOpenChange={setOpen}>
              <DrawerPopoverTrigger asChild>
                <RailAddButton disabled={pending} label="Connect a database" />
              </DrawerPopoverTrigger>
              <DrawerPopoverContent
                title="Connect a database"
                align="end"
                className="w-[min(28rem,calc(100vw-2rem))] overflow-hidden p-0"
              >
                <InstancePickerContent
                  ariaLabel="Databases"
                  emptyMessage="Every database here is connected."
                  favoritesFilter={false}
                  filterBar={false}
                  items={items}
                  selectedKeys={noKeys}
                  onSelect={(item) => {
                    onConnect(item.key)
                    setOpen(false)
                  }}
                />
              </DrawerPopoverContent>
            </DrawerPopover>
          ) : null
        }
        icon={<Cable />}
        title="Connected"
      >
        {connected.map(({ databaseId, note }) => {
          const database = databases?.find(({ id }) => id === databaseId)
          return (
            <RailItem
              key={databaseId}
              action={
                canWrite ? (
                  <RailIconButton
                    disabled={pending}
                    label={`Disconnect ${database?.name ?? databaseId}`}
                    onClick={() => onDisconnect(databaseId)}
                  >
                    <Unplug />
                  </RailIconButton>
                ) : null
              }
              leading={<DatabaseKindIcon />}
              name={database?.name ?? databaseId}
              note={note ?? "Unavailable"}
              value={note ? undefined : database?.hostname}
            />
          )
        })}
        {warnings.map((warning) => (
          <li
            key={warning}
            className="type-meta px-3 py-2 break-words text-amber-700 dark:text-amber-300"
            role="status"
          >
            {warning}
          </li>
        ))}
      </RailCard>
    )
  }
)
