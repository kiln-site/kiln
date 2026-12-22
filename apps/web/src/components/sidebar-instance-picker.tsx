import * as React from "react"
import { useQuery } from "@tanstack/react-query"

import {
  InstancePickerContent,
  type InstancePickerItem,
} from "@/components/instance-picker"
import {
  appPickerItem,
  databasePickerItem,
  kilnPickerItem,
  relayPickerItem,
  serverPickerItem,
  tunnelPickerItem,
} from "@/components/instance-picker-items"
import { useVisibleKilnHost } from "@/components/kiln/kiln-presentation"
import type { AppDirectoryEntry } from "@/lib/app-route"
import type { ManagedDatabaseDirectoryEntry } from "@/lib/database-route"
import {
  accessibleInfrastructureDestinations,
  type NavigationAccessCapabilities,
} from "@/lib/navigation-destinations"
import {
  appDirectoryQueryOptions,
  managedDatabaseDirectoryQueryOptions,
  relaysQueryOptions,
  serverDirectoryQueryOptions,
  tunnelsQueryOptions,
} from "@/lib/query-options"
import type { RelayDirectoryEntry } from "@/lib/relay-route"
import type { SidebarInstance } from "@/lib/relay-selectors"
import type { TunnelsResult } from "@/server/tunnels"

/** What the sidebar's instance switcher opens, which loads after the page. */
export const SidebarInstancePicker = React.memo(function SidebarInstancePicker({
  capabilities,
  onNavigate,
  onSelect,
  selectedKeys,
}: {
  capabilities: NavigationAccessCapabilities
  onNavigate: () => void
  onSelect: (item: InstancePickerItem) => void
  selectedKeys: ReadonlySet<string>
}) {
  const destinations = accessibleInfrastructureDestinations(capabilities)
  const showDatabases = destinations.some(
    (destination) => destination.to === "/infra/databases"
  )
  const showRelays = destinations.some(
    (destination) => destination.to === "/infra/relays"
  )
  const showApps = destinations.some(
    (destination) => destination.to === "/infra/apps"
  )
  const showTunnels = destinations.some(
    (destination) => destination.to === "/infra/tunnels"
  )
  const { data: serverItems = emptyPickerItems } = useQuery({
    ...serverDirectoryQueryOptions(),
    select: selectSidebarServerPickerItems,
  })
  const { data: relayItems = emptyPickerItems } = useQuery({
    ...relaysQueryOptions(),
    enabled: showRelays,
    select: selectSidebarRelayPickerItems,
  })
  const { data: databaseItems = emptyPickerItems } = useQuery({
    ...managedDatabaseDirectoryQueryOptions(),
    enabled: showDatabases,
    select: selectSidebarDatabasePickerItems,
  })
  const { data: appItems = emptyPickerItems } = useQuery({
    ...appDirectoryQueryOptions(),
    enabled: showApps,
    select: selectSidebarAppPickerItems,
  })
  const { data: tunnelItems = emptyPickerItems } = useQuery({
    ...tunnelsQueryOptions(),
    enabled: showTunnels,
    select: selectSidebarTunnelPickerItems,
  })
  const kilnHost = useVisibleKilnHost(capabilities.isPlatformAdmin)
  const items = React.useMemo(
    () => [
      kilnPickerItem(kilnHost),
      ...serverItems,
      ...(showDatabases ? databaseItems : emptyPickerItems),
      ...(showApps ? appItems : emptyPickerItems),
      ...(showTunnels ? tunnelItems : emptyPickerItems),
      ...(showRelays ? relayItems : emptyPickerItems),
    ],
    [
      appItems,
      showTunnels,
      tunnelItems,
      databaseItems,
      kilnHost,
      relayItems,
      serverItems,
      showApps,
      showDatabases,
      showRelays,
    ]
  )

  return (
    <InstancePickerContent
      ariaLabel="Instances"
      emptyMessage="No managed instances"
      items={items}
      selectedKeys={selectedKeys}
      viewAll={items.length > 1}
      onNavigate={onNavigate}
      onSelect={onSelect}
    />
  )
})

const emptyPickerItems: Array<InstancePickerItem> = []

function selectSidebarServerPickerItems(
  servers: ReadonlyArray<SidebarInstance>
) {
  return servers.map(serverPickerItem)
}

function selectSidebarRelayPickerItems(relays: Array<RelayDirectoryEntry>) {
  return relays.map(relayPickerItem)
}

function selectSidebarDatabasePickerItems(
  databases: Array<ManagedDatabaseDirectoryEntry>
) {
  return databases.map(databasePickerItem)
}

function selectSidebarAppPickerItems(apps: Array<AppDirectoryEntry>) {
  return apps.map(appPickerItem)
}

function selectSidebarTunnelPickerItems(result: TunnelsResult) {
  return result.tunnels.map(tunnelPickerItem)
}
