import * as React from "react"
import { useQuery } from "@tanstack/react-query"
import { Link } from "@tanstack/react-router"
import { Database, Settings2 } from "lucide-react"

import { Button } from "@workspace/ui/components/button"

import {
  InfoCopyValue,
  InfoDetailRow,
  InfoDetails,
  InfoFact,
  InfoSection,
} from "@/components/info-page"
import { InstanceProfileActions } from "@/components/instance-profile"
import { RelayKindIcon } from "@/components/instance-kind-icon"
import { useRelayLiveStatus } from "@/components/relay/relay-presentation"
import { RelayVersion } from "@/components/relay/relay-version"
import { canAccessRelayPermission } from "@/lib/navigation-destinations"
import type { AccessPermission } from "@/lib/permissions"
import {
  accessCapabilitiesQueryOptions,
  relayControlDialQueryOptions,
  relayHostFilesQueryOptions,
  relaySnapshotQueryOptions,
} from "@/lib/query-options"
import type { RelayFleetSnapshot } from "@/lib/relay-fleet"
import { controlOrder, direction } from "@/lib/relay-routes"
import type { RelayDirectoryEntry } from "@/lib/relay-route"

// Loaded when someone opens it, so the Relays page stays out of this route.
const EditRelayDialog = React.lazy(async () => {
  const module = await import("@/components/relays-page")
  return { default: module.EditRelayDialog }
})

// The Relay's details on its Info page; Configure changes them.

// Where the Relay's database and Traefik config are in its host files, for
// those who can browse them. Read only while the Relay is reachable, so a
// paused Relay's failed read isn't kept once it's back.
export function useRelayHostFiles(relay: RelayDirectoryEntry) {
  const { connected } = useRelayLiveStatus(relay)
  const canReadFiles = useRelayPermission(relay.id, "relay.files.read")
  const selectVersion = React.useCallback(
    (snapshot: RelayFleetSnapshot) =>
      snapshot.nodes.find((node) => node.relayId === relay.id)?.version ?? null,
    [relay.id]
  )
  const { data: version = null } = useQuery({
    ...relaySnapshotQueryOptions(),
    select: selectVersion,
  })
  const { data } = useQuery({
    ...relayHostFilesQueryOptions(relay.id, version),
    enabled: canReadFiles && connected,
  })
  return canReadFiles && connected ? (data ?? null) : null
}

export function useRelayPermission(
  relayId: string,
  permission: AccessPermission
): boolean {
  const { data = false } = useQuery({
    ...accessCapabilitiesQueryOptions(),
    select: (capabilities) =>
      canAccessRelayPermission(capabilities, relayId, permission),
  })
  return data
}

export function RelayGeneralSettings({
  relay,
}: {
  relay: RelayDirectoryEntry
}) {
  return (
    <InfoSection
      icon={<RelayKindIcon />}
      title="Relay"
      action={
        <>
          <RelayDatabaseButton relay={relay} />
          <InstanceProfileActions
            name={relay.name}
            id={relay.id}
            kind="relay"
            relayId={relay.id}
          />
        </>
      }
    >
      <InfoFact label="Name">
        <InfoCopyValue label="Relay name" mono={false} value={relay.name} />
      </InfoFact>
      <InfoFact label="Kiln ID">
        <InfoCopyValue label="Relay ID" value={relay.id} />
      </InfoFact>
      <InfoFact label="Version">
        <RelayVersion relay={relay} />
      </InfoFact>
      <InfoFact label="Connection">
        <RelayConnectionFact relay={relay} />
      </InfoFact>
      <InfoFact label="TLS">
        <InfoDetails title="TLS" trigger={tlsLabel(relay)}>
          <p>{tlsDescription(relay)}</p>
          <InfoDetailRow
            label="Browser origin"
            value={relay.browserOrigin || "Same as address"}
          />
          <p>Set when the Relay was paired.</p>
        </InfoDetails>
      </InfoFact>
      {relay.lastError ? (
        <InfoFact label="Last error">
          <span
            className="truncate font-mono text-xs text-muted-foreground"
            title={relay.lastError}
          >
            {relay.lastError}
          </span>
        </InfoFact>
      ) : null}
    </InfoSection>
  )
}

// Opens the Relay's own SQLite database in its host files, where it's pinned
// by default.
function RelayDatabaseButton({ relay }: { relay: RelayDirectoryEntry }) {
  const files = useRelayHostFiles(relay)
  if (!files) return null
  return (
    <Button asChild size="sm" variant="outline">
      <Link
        to="/relay/$relayId/files/$"
        params={{ relayId: relay.id, _splat: files.database }}
      >
        <Database />
        Database
      </Link>
    </Button>
  )
}

// Opens the name, address and proxy dialog.
export function RelayConfigureButton({
  relay,
}: {
  relay: RelayDirectoryEntry
}) {
  const canConfigure = useRelayPermission(relay.id, "relay.configure")
  const [open, setOpen] = React.useState(false)
  if (!canConfigure) return null
  return (
    <>
      <Button
        type="button"
        size="sm"
        variant="outline"
        onClick={() => setOpen(true)}
      >
        <Settings2 />
        Configure
      </Button>
      {open ? (
        <React.Suspense fallback={null}>
          <EditRelayDialog relay={relay} open onOpenChange={setOpen} />
        </React.Suspense>
      ) : null}
    </>
  )
}

function RelayConnectionFact({ relay }: { relay: RelayDirectoryEntry }) {
  const { connected } = useRelayLiveStatus(relay)
  const { data } = useQuery({
    ...relayControlDialQueryOptions(relay.id),
    enabled: connected,
  })
  const active = connected ? data?.active : null
  const first = controlOrder(relay)[0]
  return (
    <Link
      className="text-primary-ink hover:underline"
      to="/relay/$relayId/connections"
      params={{ relayId: relay.id }}
    >
      {active
        ? direction(active) === "relay"
          ? "Dial out"
          : "Dial in"
        : connected
          ? "Connections"
          : "Not connected"}
      {active && active.id !== first?.id ? " (fallback)" : null}
    </Link>
  )
}

function tlsLabel(relay: RelayDirectoryEntry): string {
  if (!relay.useTls) return "Off"
  return relay.managedTls ? "Managed by the Relay" : "Custom certificate"
}

function tlsDescription(relay: RelayDirectoryEntry): string {
  if (!relay.useTls) {
    return "Traffic between Hearth and this Relay is not encrypted."
  }
  return relay.managedTls
    ? "The Relay issues its own certificate. Hearth trusts it through the certificate authority saved when the Relay was paired."
    : "The Relay serves a certificate from a public or custom certificate authority."
}
