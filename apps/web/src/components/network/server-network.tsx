import * as React from "react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { useNavigate } from "@tanstack/react-router"
import { Network, RotateCcw } from "lucide-react"
import {
  instanceTailscaleMemberId,
  relayInstancePortInputSchema,
} from "@workspace/contracts"
import type {
  RelayInstancePortAllocation,
  RelayInstancePortInput,
  RelayInstancePortProtocol,
} from "@workspace/contracts"

import { showToast } from "@workspace/ui/components/sonner"

import {
  domainStatusPresentation,
  vanityDomainChoices,
  type DomainSettings,
} from "@/components/domains-shared"
import { InfoCopyValue, InfoFact, InfoRailCard } from "@/components/info-page"
import {
  useInstanceIdentity,
  useInstancePermissions,
  useInstanceRelayConnected,
} from "@/components/instance-workspace-context"
import {
  ConnectedDatabasesCard,
  type ConnectedDatabase,
} from "@/components/network/connected-databases"
import {
  Field,
  PortInput,
  type DomainSuffix,
} from "@/components/network/fields"
import {
  ConfirmDialog,
  NetworkPage,
  RelayLink,
} from "@/components/network/network-page"
import { hostPort, portProtocolLabels } from "@/components/network/ports"
import {
  attempt,
  LabelField,
  orderForms,
  ProtocolField,
  RouteDialog,
  RoutePane,
  type RouteDialogState,
  type RouteForm,
} from "@/components/network/route-dialog"
import {
  RoutesTable,
  routesSource,
  type RouteRow,
} from "@/components/network/routes-table"
import type { TargetInstance } from "@/components/network/target-field"
import {
  DisconnectTunnelDialog,
  isTunnelRow,
  TunnelPane,
  TunnelsRailCard,
  tunnelLabel,
  useTunnelRouteActions,
  useTunnelRoutes,
  type TunnelMember,
  type TunnelMembership,
  type TunnelRoutes,
} from "@/components/network/tunnel-routes"
import { usePortLease } from "@/components/network/use-port-lease"
import {
  DomainPane,
  isHeldRow,
  isWebRouteRow,
  useWebRoutes,
  type JoinAddresses,
  type WebRoutes,
} from "@/components/network/web-routes"
import type { TunnelOverview } from "@/components/tunnel/tunnel-data"
import { ensuringPromise, forkPromise } from "@/effect/promise"
import { createDataTableSearchStore } from "@/lib/data-table-search"
import { instanceInventoryScope } from "@/lib/instance-inventory"
import {
  domainSettingsQueryOptions,
  instanceDomainQueryOptions,
  queryKeys,
  replaceRelaySnapshotInstance,
} from "@/lib/query-options"
import type { RelayFleetSnapshot } from "@/lib/relay-fleet"
import type { InstanceWorkspaceInstance } from "@/lib/relay-selectors"
import {
  invalidateRelaySnapshots,
  updateRelaySnapshots,
} from "@/lib/server-workspace"
import { useServerSnapshot } from "@/lib/use-server-workspace"
import { updateManagedDatabaseNetwork } from "@/server/databases"
import {
  createInstanceDomain,
  updateInstanceDomain,
  type ManagedDomainOverview,
  type ResourceWebHostname,
} from "@/server/domains"
import { changeInstancePower } from "@/lib/instance-actions"
import {
  removeInstanceDatabaseConnection,
  updateInstancePorts,
} from "@/server/relay"

// A game server's Network page: its ports, the domains and join addresses
// that lead to them, and its names in tunnels, as one Routes table.

const DeleteDomainDialog = React.lazy(() =>
  import("@/components/domains-dialogs").then((module) => ({
    default: module.DeleteDomainDialog,
  }))
)
const ReleaseHostnameDialog = React.lazy(() =>
  import("@/components/domains-dialogs").then((module) => ({
    default: module.ReleaseHostnameDialog,
  }))
)
const AdoptRecordDialog = React.lazy(() =>
  import("@/components/domains-dialogs").then((module) => ({
    default: module.AdoptRecordDialog,
  }))
)

const portPrefix = "port:"
const joinPrefix = "join:"
const protocols = ["tcp", "udp", "both"] as const
const noJoins: ReadonlyArray<ManagedDomainOverview> = []
const noDomains: ReadonlyArray<string> = []
const noConnections: NonNullable<
  RelayFleetSnapshot["instances"][number]["savedDatabaseConnections"]
> = []
const noWarnings: ReadonlyArray<string> = []
const noPorts = () => noNumbers
const noNumbers: ReadonlyArray<number> = []

function selectJoinDomains(data: {
  vanityDomains: ReadonlyArray<{ domain: string }>
}) {
  return data.vanityDomains.map(({ domain }) => domain)
}

function selectSuffixes(data: DomainSettings): Array<DomainSuffix> {
  return vanityDomainChoices(data).map(({ domain }) => ({
    empty: null,
    note: "DNS by Kiln",
    suffix: domain,
    tunnel: false,
  }))
}

type Removal =
  | { allocation: RelayInstancePortAllocation; kind: "port" }
  | { domain: ManagedDomainOverview; kind: "join" }
  | { hostname: ResourceWebHostname; kind: "held" }
  | { kind: "tunnel"; membership: TunnelMembership }

export function ServerNetworkPage({
  editGamePort = false,
}: {
  editGamePort?: boolean
}) {
  const instance = useInstanceIdentity()
  const permissions = useInstancePermissions()
  if (!permissions.networkRead) {
    return (
      <div className="grid min-h-0 flex-1 place-items-center bg-background/55">
        <p className="text-sm text-muted-foreground">
          You do not have permission to view network routes.
        </p>
      </div>
    )
  }
  return (
    <ServerNetwork
      // Another server's routes start fresh, its open dialog included.
      key={`${instance.relayId}:${instance.id}`}
      editGamePort={editGamePort}
      instance={instance}
    />
  )
}

function ServerNetwork({
  editGamePort,
  instance,
}: {
  editGamePort: boolean
  instance: InstanceWorkspaceInstance
}) {
  const permissions = useInstancePermissions()
  const relayConnected = useInstanceRelayConnected()
  const queryClient = useQueryClient()
  const navigate = useNavigate({ from: "/server/$serverId/network" })
  const [searchStore] = React.useState(() => createDataTableSearchStore())
  const canWrite =
    permissions.networkWrite && instance.managedByRelay && relayConnected
  const [dialog, setDialog] = React.useState<RouteDialogState | null>(() =>
    editGamePort && canWrite
      ? { id: `${portPrefix}primary`, mode: "edit" }
      : null
  )
  // The header's link asks for it again while this page is open.
  const [asked, setAsked] = React.useState(editGamePort)
  if (asked !== editGamePort) {
    setAsked(editGamePort)
    if (editGamePort && canWrite) {
      setDialog({ id: `${portPrefix}primary`, mode: "edit" })
    }
  }
  const [removal, setRemoval] = React.useState<Removal | null>(null)
  const [adopting, setAdopting] = React.useState<ResourceWebHostname | null>(
    null
  )

  const resource = React.useMemo(
    () => ({
      relayId: instance.relayId,
      resourceId: instance.id,
      resourceType: "instance" as const,
    }),
    [instance.id, instance.relayId]
  )
  const members = React.useMemo(
    (): Array<TunnelMember> => [
      {
        memberId: instanceTailscaleMemberId(instance.id),
        name: instance.name,
        relayId: instance.relayId,
        relayName: instance.relayName,
        service: null,
      },
    ],
    [instance.id, instance.name, instance.relayId, instance.relayName]
  )
  const web = useWebRoutes(resource, {
    canWrite,
    defaultService: "app",
    enabled: true,
    kind: "server",
    primary: false,
  })
  const tunnels = useTunnelRoutes({
    canPrimary: true,
    canRename: permissions.tunnelRename,
    members,
  })
  const tunnelActions = useTunnelRouteActions(tunnels)

  const selectJoins = React.useCallback(
    (data: DomainSettings) =>
      data.managedDomains.filter(
        (domain) =>
          domain.instanceId === instance.id &&
          domain.relayId === instance.relayId
      ),
    [instance.id, instance.relayId]
  )
  const { data: joins = noJoins } = useQuery({
    ...domainSettingsQueryOptions(),
    select: selectJoins,
  })
  const { data: suffixes } = useQuery({
    ...domainSettingsQueryOptions(),
    select: selectSuffixes,
  })
  // Its owner's vanity domains too, which the Domains page's list leaves out
  // for anyone else.
  const { data: joinDomains = noDomains } = useQuery({
    ...instanceDomainQueryOptions(instance.relayId, instance.id),
    select: selectJoinDomains,
  })
  const makeJoinPrimary = useMutation({
    // Only the star: its name stays as it stands once the lane is held, so
    // a page that hasn't seen a rename can't undo it.
    mutationFn: (domain: ManagedDomainOverview) =>
      updateInstanceDomain({ data: { id: domain.id, primary: true } }),
    onError: (error) =>
      showToast({
        description: error.message,
        message: "Could not change the primary address",
        type: "error",
      }),
    onSettled: () =>
      queryClient.invalidateQueries({ queryKey: queryKeys.domains.settings }),
  })

  const updatePorts = useMutation({
    mutationFn: (ports: Array<RelayInstancePortInput>) =>
      updateInstancePorts({
        data: { instanceId: instance.id, ports, relayId: instance.relayId },
      }),
    onSuccess: async (updated) => {
      updateRelaySnapshots(queryClient, (snapshot) =>
        replaceRelaySnapshotInstance(snapshot, updated)
      )
      showToast({
        description: updated.pendingPrimaryPort
          ? "Restart the server when you are ready to apply it."
          : undefined,
        message: updated.pendingPrimaryPort
          ? "Default Server saved"
          : "Ports saved",
        type: "success",
      })
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.relay.connection }),
        invalidateRelaySnapshots(queryClient),
      ])
    },
  })
  const restart = useMutation({
    mutationFn: () =>
      changeInstancePower(
        { id: instance.id, kind: "server", relayId: instance.relayId },
        "restart"
      ),
    onError: (error) =>
      showToast({
        description: error.message,
        message: "Could not restart the server",
        type: "error",
      }),
    onSuccess: async ({ server }) => {
      updateRelaySnapshots(queryClient, (snapshot) =>
        replaceRelaySnapshotInstance(snapshot, server)
      )
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: queryKeys.relay.webRoutes(instance.relayId, instance.id),
        }),
        invalidateRelaySnapshots(queryClient),
      ])
    },
  })

  const selectConnections = React.useCallback(
    (snapshot: RelayFleetSnapshot) =>
      snapshot.instances.find(
        (server) =>
          server.id === instance.id && server.relayId === instance.relayId
      )?.savedDatabaseConnections ?? noConnections,
    [instance.id, instance.relayId]
  )
  const { data: connections = noConnections } =
    useServerSnapshot(selectConnections)
  const selectWarnings = React.useCallback(
    (snapshot: RelayFleetSnapshot) =>
      snapshot.instances.find(
        (server) =>
          server.id === instance.id && server.relayId === instance.relayId
      )?.databaseConnectionWarnings ?? noWarnings,
    [instance.id, instance.relayId]
  )
  const { data: warnings = noWarnings } = useServerSnapshot(selectWarnings)
  const connected = React.useMemo(
    (): Array<ConnectedDatabase> =>
      connections.map(({ databaseId }) => ({ databaseId })),
    [connections]
  )
  const connect = useMutation({
    mutationFn: (databaseId: string) =>
      updateManagedDatabaseNetwork({
        data: {
          connected: true,
          databaseId,
          member: { id: instance.id, kind: "instance" },
          relayId: instance.relayId,
        },
      }),
    onError: (error) =>
      showToast({
        description: error.message,
        message: "Could not connect the database",
        type: "error",
      }),
    onSuccess: () =>
      Promise.all([
        invalidateRelaySnapshots(queryClient),
        queryClient.invalidateQueries({
          queryKey: instanceInventoryScope({ kind: "database" }),
        }),
      ]),
  })
  const disconnect = useMutation({
    mutationFn: (databaseId: string) =>
      removeInstanceDatabaseConnection({
        data: {
          databaseId,
          databaseRelayId:
            connections.find((candidate) => candidate.databaseId === databaseId)
              ?.relayId ?? instance.relayId,
          instanceId: instance.id,
          relayId: instance.relayId,
        },
      }),
    onError: (error) =>
      showToast({
        description: error.message,
        message: "Could not disconnect the database",
        type: "error",
      }),
    onSuccess: (updated) => {
      updateRelaySnapshots(queryClient, (snapshot) =>
        replaceRelaySnapshotInstance(snapshot, updated)
      )
      return queryClient.invalidateQueries({
        queryKey: instanceInventoryScope({ kind: "database" }),
      })
    },
  })

  const primaryPort = instance.ports.find(({ kind }) => kind === "primary")
  const pendingPrimary = primaryPort ? undefined : instance.pendingPrimaryPort
  const portsBusy = updatePorts.isPending
  const joinPrimaryId = makeJoinPrimary.isPending
    ? makeJoinPrimary.variables.id
    : null
  const running = instance.observedState === "running"
  const rows = React.useMemo((): Array<RouteRow> => {
    const host = instance.publicHost
    const list: Array<RouteRow> = [...tunnels.rows]
    if (!primaryPort)
      list.push({
        address: "Default Server",
        busy: portsBusy,
        checks: false,
        destination: pendingPrimary
          ? `Port ${pendingPrimary.internalPort}`
          : "Not configured",
        destinationCopy: pendingPrimary
          ? String(pendingPrimary.internalPort)
          : null,
        edit: canWrite,
        id: `${portPrefix}primary`,
        kind: "port",
        label: "",
        primary: null,
        proxied: null,
        remove: null,
        removeBlocked: null,
        status: pendingPrimary
          ? {
              detail: "Restart the server to open it.",
              label: "Pending restart",
              tone: "warning",
            }
          : { label: "Not configured", tone: "danger" },
        type: pendingPrimary ? portProtocolLabels[pendingPrimary.protocol] : "",
      })
    for (const allocation of instance.ports)
      list.push({
        address: host
          ? hostPort(host, allocation.externalPort)
          : String(allocation.externalPort),
        busy: false,
        checks: false,
        destination: `Port ${allocation.internalPort}`,
        destinationCopy: String(allocation.internalPort),
        edit: canWrite && !portsBusy,
        id: `${portPrefix}${allocation.id}`,
        kind: "port",
        label: allocation.name,
        primary: null,
        proxied: null,
        remove:
          canWrite && !portsBusy && allocation.kind === "custom"
            ? { disconnects: false, label: `Remove ${allocation.name}` }
            : null,
        removeBlocked: !canWrite
          ? null
          : allocation.kind === "primary"
            ? "It can't go without its game port"
            : allocation.kind === "brick"
              ? "Its Brick opens this port"
              : null,
        // A port is open only while its container runs.
        status: running
          ? { label: "Open", tone: "success" }
          : { label: "Stopped", tone: "neutral" },
        type: portProtocolLabels[allocation.protocol],
      })
    for (const domain of joins) {
      const primary = joinPrimaryId
        ? joinPrimaryId === domain.id
        : domain.primary
      list.push({
        address: domain.address,
        busy: false,
        checks: false,
        destination: `Port ${primaryPort?.internalPort ?? domain.port}`,
        destinationCopy: String(primaryPort?.internalPort ?? domain.port),
        canMakePrimary: domain.canManage && domain.status !== "removing",
        // One being removed can only be removed again.
        edit: domain.canManage && domain.status !== "removing",
        id: `${joinPrefix}${domain.id}`,
        kind: "domain",
        badge: domain.srvActive
          ? {
              detail:
                "Players type the name alone: an SRV record carries its port.",
              label: "SRV",
            }
          : undefined,
        label: "",
        // Whoever can't change it sees which is primary, and no more.
        primary: domain.canManage || primary ? primary : null,
        // Its record points straight at the Relay, never through the proxy.
        proxied: domain.zoneName ? false : null,
        remove: domain.canManage
          ? { disconnects: false, label: `Remove ${domain.address}` }
          : null,
        removeBlocked: null,
        status: domainStatusPresentation(domain),
        type: portProtocolLabels[primaryPort?.protocol ?? "tcp"],
      })
    }
    list.push(...web.rows)
    return list
  }, [
    canWrite,
    instance.id,
    instance.ports,
    instance.publicHost,
    joinPrimaryId,
    joins,
    pendingPrimary,
    portsBusy,
    primaryPort,
    running,
    tunnels.rows,
    web.rows,
  ])

  // What the callbacks act on: everything as it is when they're called.
  const latest = React.useRef({ joins, tunnels, web })
  React.useEffect(() => {
    latest.current = { joins, tunnels, web }
  })
  const instancePorts = React.useRef(instance.ports)
  React.useEffect(() => {
    instancePorts.current = instance.ports
  })

  const add = React.useCallback(() => setDialog({ mode: "add" }), [])
  const edit = React.useCallback((id: string) => {
    // A name nothing serves yet is pointed somewhere by adding its route.
    const held = isHeldRow(id) ? latest.current.web.findHeld(id) : null
    setDialog(
      held
        ? { mode: "add", start: { form: "domain", name: held.hostname } }
        : { id, mode: "edit" }
    )
  }, [])
  const { mutate: makePrimaryJoin } = makeJoinPrimary
  const makePrimary = React.useCallback(
    (id: string) => {
      if (isTunnelRow(id)) return tunnelActions.makePrimary(id)
      const domain = latest.current.joins.find(
        (candidate) => `${joinPrefix}${candidate.id}` === id
      )
      if (domain) makePrimaryJoin(domain)
    },
    [makePrimaryJoin, tunnelActions]
  )
  const remove = React.useCallback(
    (id: string) => {
      const current = latest.current
      if (isWebRouteRow(id)) return current.web.remove(id)
      if (isHeldRow(id)) {
        const hostname = current.web.findHeld(id)
        if (hostname) setRemoval({ hostname, kind: "held" })
        return
      }
      if (isTunnelRow(id)) {
        const route = current.tunnels.find(id)
        if (!route) return
        if (!route.name.generated) return tunnelActions.removeAlias(id)
        const membership = current.tunnels.memberships.find(
          ({ member, tunnel }) =>
            tunnel.id === route.tunnel.id &&
            member.memberId === route.member.memberId
        )
        if (membership) setRemoval({ kind: "tunnel", membership })
        return
      }
      if (id.startsWith(joinPrefix)) {
        const domain = current.joins.find(
          (candidate) => `${joinPrefix}${candidate.id}` === id
        )
        if (domain) setRemoval({ domain, kind: "join" })
        return
      }
      const allocation = instancePorts.current.find(
        (candidate) => `${portPrefix}${candidate.id}` === id
      )
      if (allocation) setRemoval({ allocation, kind: "port" })
    },
    [tunnelActions]
  )
  const check = React.useCallback((id: string) => {
    const found = latest.current.web.checks.get(id)
    if (found?.kind === "certificate")
      latest.current.web.checkCertificate(found.hostname)
    else if (found?.kind === "adopt") setAdopting(found.hostname)
  }, [])
  const sync = React.useCallback(
    () =>
      Promise.all([
        queryClient.invalidateQueries({
          queryKey: queryKeys.relay.webRoutes(instance.relayId, instance.id),
        }),
        queryClient.invalidateQueries({ queryKey: ["domains"] }),
        queryClient.invalidateQueries({ queryKey: queryKeys.tunnels }),
        invalidateRelaySnapshots(queryClient),
      ]),
    [instance.id, instance.relayId, queryClient]
  )
  const source = React.useMemo(
    () =>
      routesSource(rows, {
        error: web.error ?? tunnels.error,
        loading: web.loading || tunnels.loading,
        retry: () => void sync(),
      }),
    [rows, sync, tunnels.error, tunnels.loading, web.error, web.loading]
  )
  const closeDialog = React.useCallback(() => {
    setDialog(null)
    if (editGamePort)
      void navigate({
        replace: true,
        search: (previous) => ({ ...previous, edit: undefined }),
      })
  }, [editGamePort, navigate])
  const closeRemoval = React.useCallback((open: boolean) => {
    if (!open) setRemoval(null)
  }, [])
  const addInTunnel = React.useCallback(
    (tunnel: TunnelOverview) =>
      setDialog({
        mode: "add",
        start: {
          form: "tunnel",
          name: `${tunnelLabel(instance.name, null)}.${tunnel.domains[0]}`,
        },
      }),
    [instance.name]
  )
  const disconnectTunnel = React.useCallback(
    (membership: TunnelMembership) =>
      setRemoval({ kind: "tunnel", membership }),
    []
  )
  const { mutate: restartServer } = restart
  const { mutate: connectDatabase } = connect
  const { mutate: disconnectDatabase } = disconnect

  const needsRestart = web.pendingApply || pendingPrimary !== undefined
  return (
    <NetworkPage
      apply={
        needsRestart
          ? {
              disabled: !permissions.powerRestart || !relayConnected,
              icon: <RotateCcw />,
              label: "Restart to apply",
              pending: restart.isPending,
              onClick: () => restartServer(),
            }
          : null
      }
      canAdd={canWrite}
      rail={
        <>
          <InfoRailCard icon={<Network />} title="Network">
            <InfoFact label="Internal address">
              <InfoCopyValue
                label="internal address"
                value={`server-${instance.id}`}
              />
            </InfoFact>
            <InfoFact label="Relay">
              <RelayLink name={instance.relayName} relayId={instance.relayId} />
            </InfoFact>
            {instance.publicHost ? (
              <InfoFact label="Public host">
                <InfoCopyValue
                  label="public host"
                  value={instance.publicHost}
                />
              </InfoFact>
            ) : null}
          </InfoRailCard>
          <ConnectedDatabasesCard
            canWrite={canWrite}
            connected={connected}
            pending={connect.isPending || disconnect.isPending}
            relayId={instance.relayId}
            warnings={warnings}
            onConnect={connectDatabase}
            onDisconnect={disconnectDatabase}
          />
          <TunnelsRailCard
            canConnect={canWrite}
            member={instance}
            routes={tunnels}
            onAddIn={addInTunnel}
            onDisconnect={disconnectTunnel}
          />
        </>
      }
      searchStore={searchStore}
      table={
        <RoutesTable
          canAdd={canWrite}
          searchStore={searchStore}
          showPrimary
          source={source}
          onAdd={add}
          onCheck={check}
          onEdit={edit}
          onMakePrimary={makePrimary}
          onRemove={remove}
        />
      }
      onAdd={add}
      onSync={sync}
    >
      {dialog ? (
        <ServerRouteDialog
          // A new dialog each time, so it starts from what was asked for.
          key={dialog.mode === "edit" ? dialog.id : (dialog.start?.name ?? "")}
          canEditPublicPort={permissions.networkPublicPortWrite}
          instance={instance}
          joinDomains={joinDomains}
          joins={joins}
          members={members}
          state={dialog}
          suffixes={suffixes ?? noSuffixes}
          tunnels={tunnels}
          web={web}
          onClose={closeDialog}
          onSavePorts={updatePorts.mutateAsync}
        />
      ) : null}
      {removal?.kind === "port" ? (
        <ConfirmDialog
          action="Remove port"
          error={updatePorts.error ? updatePorts.error.message : null}
          pending={updatePorts.isPending}
          title="Remove port"
          onConfirm={() =>
            updatePorts.mutate(
              instance.ports
                .filter(({ id }) => id !== removal.allocation.id)
                .map(({ id, internalPort, name, protocol }) => ({
                  id,
                  internalPort,
                  name,
                  protocol,
                })),
              { onSuccess: () => setRemoval(null) }
            )
          }
          onOpenChange={closeRemoval}
        >
          {removal.allocation.name} stops being reachable on port{" "}
          {removal.allocation.externalPort}.
        </ConfirmDialog>
      ) : null}
      {removal?.kind === "tunnel" ? (
        <DisconnectTunnelDialog
          membership={removal.membership}
          onOpenChange={closeRemoval}
        />
      ) : null}
      <React.Suspense fallback={null}>
        {removal?.kind === "join" ? (
          <DeleteDomainDialog
            domain={removal.domain}
            onOpenChange={closeRemoval}
          />
        ) : null}
        {removal?.kind === "held" ? (
          <ReleaseHostnameDialog
            hostname={removal.hostname}
            onOpenChange={closeRemoval}
          />
        ) : null}
        {adopting ? (
          <AdoptRecordDialog
            hostname={adopting}
            resource={resource}
            onOpenChange={(open) => {
              if (!open) setAdopting(null)
            }}
          />
        ) : null}
      </React.Suspense>
    </NetworkPage>
  )
}

const noSuffixes: ReadonlyArray<DomainSuffix> = []

function ServerRouteDialog({
  canEditPublicPort,
  instance,
  joinDomains,
  joins,
  members,
  state,
  suffixes,
  tunnels,
  web,
  onClose,
  onSavePorts,
}: {
  canEditPublicPort: boolean
  instance: InstanceWorkspaceInstance
  joinDomains: ReadonlyArray<string>
  joins: ReadonlyArray<ManagedDomainOverview>
  members: ReadonlyArray<TunnelMember>
  state: RouteDialogState
  suffixes: ReadonlyArray<DomainSuffix>
  tunnels: TunnelRoutes
  web: WebRoutes
  onClose: () => void
  onSavePorts: (ports: Array<RelayInstancePortInput>) => Promise<unknown>
}) {
  const queryClient = useQueryClient()
  const editingId = state.mode === "edit" ? state.id : null
  // What's being edited, as it was when the dialog opened.
  const [editing] = React.useState(() => {
    if (!editingId) return null
    if (isTunnelRow(editingId)) {
      const route = tunnels.find(editingId)
      return route ? { kind: "tunnel" as const, route } : null
    }
    if (isWebRouteRow(editingId)) {
      const route = web.findRoute(editingId)
      return route ? { kind: "website" as const, route } : null
    }
    if (editingId.startsWith(joinPrefix)) {
      const domain = joins.find(
        (candidate) => `${joinPrefix}${candidate.id}` === editingId
      )
      return domain ? { domain, kind: "join" as const } : null
    }
    const allocation = instance.ports.find(
      (candidate) => `${portPrefix}${candidate.id}` === editingId
    )
    // Only the game port can be edited without having one: that assigns it.
    return allocation || editingId === `${portPrefix}primary`
      ? { allocation: allocation ?? null, kind: "port" as const }
      : null
  })
  const available = React.useMemo(
    () =>
      orderForms(
        tunnels.manageable.length > 0
          ? ["port", "domain", "tunnel"]
          : ["port", "domain"],
        "port"
      ),
    [tunnels.manageable.length]
  )
  const [form, setForm] = React.useState<RouteForm>(() =>
    editing
      ? editing.kind === "tunnel"
        ? "tunnel"
        : editing.kind === "port"
          ? "port"
          : "domain"
      : state.mode === "add" && state.start
        ? state.start.form
        : (available[0] ?? "port")
  )
  const start = state.mode === "add" ? state.start : undefined
  const target = React.useMemo(
    (): TargetInstance => ({
      address: `server-${instance.id}`,
      identity: { id: instance.id, kind: "server", relayId: instance.relayId },
      name: instance.name,
      services: [],
    }),
    [instance.id, instance.name, instance.relayId]
  )
  const primaryPort = instance.ports.find(({ kind }) => kind === "primary")
  const editingJoin = editing?.kind === "join" ? editing.domain : null
  const join = React.useMemo((): JoinAddresses | null => {
    // A new one needs a game port to go to and a domain to go under; one
    // being renamed already has both, whatever has changed since.
    if (
      !editingJoin &&
      (!primaryPort || joinDomains.length === 0 || !instance.publicHost)
    )
      return null
    return {
      domains:
        editingJoin && !joinDomains.includes(editingJoin.domain)
          ? [...joinDomains, editingJoin.domain]
          : joinDomains,
      editing: editingJoin
        ? { domain: editingJoin.domain, label: editingJoin.vanityLabel }
        : null,
      port: {
        id: "primary",
        internalPort: primaryPort?.internalPort ?? editingJoin?.port ?? 0,
        meta: primaryPort
          ? `${primaryPort.externalPort} · ${portProtocolLabels[primaryPort.protocol]}`
          : "Not configured",
        name: "Game port",
      },
      save: ({ domain, label }) =>
        ensuringPromise(
          async () => {
            if (!editingJoin) {
              await createInstanceDomain({
                data: {
                  domain,
                  instanceId: instance.id,
                  primary: false,
                  relayId: instance.relayId,
                  vanityLabel: label,
                },
              })
              return
            }
            if (!label) throw new Error("Enter the address.")
            await updateInstanceDomain({
              data: {
                domain,
                id: editingJoin.id,
                primary: editingJoin.primary,
                vanityLabel: label,
              },
            })
          },
          // One that failed can leave a row to retry or remove.
          () =>
            void queryClient.invalidateQueries({
              queryKey: queryKeys.domains.settings,
            })
        ),
    }
  }, [
    editingJoin,
    instance.id,
    instance.publicHost,
    instance.relayId,
    joinDomains,
    primaryPort,
    queryClient,
  ])

  return (
    <RouteDialog
      editing={editing !== null}
      form={form}
      forms={available}
      name={instance.name}
      onForm={setForm}
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
    >
      {form === "port" ? (
        <ServerPortPane
          key="port"
          allocation={editing?.kind === "port" ? editing.allocation : null}
          canEditPublicPort={canEditPublicPort}
          instance={instance}
          recovering={editing?.kind === "port" && editing.allocation === null}
          onCancel={onClose}
          onDone={onClose}
          onSavePorts={onSavePorts}
        />
      ) : form === "domain" ? (
        <DomainPane
          key="domain"
          editing={editing?.kind === "website" ? editing.route : null}
          instance={target}
          join={editing?.kind === "website" ? null : join}
          kind="server"
          servicePorts={noPorts}
          start={start?.form === "domain" ? start.name : ""}
          suffixes={suffixes}
          web={web}
          onCancel={onClose}
          onDone={onClose}
        />
      ) : (
        <TunnelPane
          key="tunnel"
          editing={editing?.kind === "tunnel" ? editing.route : null}
          instance={target}
          members={members}
          routes={tunnels}
          start={start?.form === "tunnel" ? start.name : ""}
          onCancel={onClose}
          onDone={onClose}
        />
      )}
    </RouteDialog>
  )
}

/**
 * The Port form, as a game server's ports always were: its name, the port
 * inside the container, the one on the Relay, and its protocol. The Relay
 * reserves the public port while the dialog is open.
 */
function ServerPortPane({
  allocation,
  canEditPublicPort,
  instance,
  recovering,
  onCancel,
  onDone,
  onSavePorts,
}: {
  /** The port being edited; none for a new one. */
  allocation: RelayInstancePortAllocation | null
  canEditPublicPort: boolean
  instance: InstanceWorkspaceInstance
  /** Whether it's the game port, being given back to a server without one. */
  recovering: boolean
  onCancel: () => void
  onDone: () => void
  onSavePorts: (ports: Array<RelayInstancePortInput>) => Promise<unknown>
}) {
  const adding = allocation === null && !recovering
  const gamePort = recovering || allocation?.kind === "primary"
  const pendingPrimary = recovering ? instance.pendingPrimaryPort : undefined
  const [name, setName] = React.useState(allocation?.name ?? "")
  const [protocol, setProtocol] = React.useState<RelayInstancePortProtocol>(
    allocation?.protocol ?? pendingPrimary?.protocol ?? "tcp"
  )
  const [internalPort, setInternalPort] = React.useState<string | null>(
    allocation
      ? String(allocation.internalPort)
      : pendingPrimary
        ? String(pendingPrimary.internalPort)
        : null
  )
  const [error, setError] = React.useState<string | null>(null)
  const [pending, setPending] = React.useState(false)
  // A new port's is reserved as the dialog opens; the game port's only once
  // someone who may choose it types another.
  const leased = adding || (allocation?.kind === "primary" && canEditPublicPort)
  const lease = usePortLease({
    enabled: leased,
    initialPort:
      allocation?.kind === "primary" ? allocation.externalPort : undefined,
    instanceId: instance.id,
    protocol,
    relayId: instance.relayId,
  })
  const portInputs = instance.ports.map(
    ({ id, internalPort: port, name: portName, protocol: portProtocol }) => ({
      id,
      internalPort: port,
      name: portName,
      protocol: portProtocol,
    })
  )

  const submit = async () => {
    const draft = relayInstancePortInputSchema.safeParse({
      id: allocation?.id ?? (recovering ? "primary" : undefined),
      // A new port's follows its public one until another is typed.
      internalPort: Number(internalPort ?? lease.portValue),
      name: gamePort ? "Default Server" : name,
      protocol,
    })
    if (!draft.success) {
      const field = draft.error.issues[0]?.path[0]
      setError(
        field === "name"
          ? "Name the port."
          : field === "internalPort"
            ? "Enter an internal port from 1 to 65535."
            : (draft.error.issues[0]?.message ?? "That port can't be saved.")
      )
      return
    }
    setError(null)
    setPending(true)
    const problem = await attempt(async () => {
      const reserved = leased ? await lease.commitForSubmit() : null
      const port = reserved
        ? {
            ...draft.data,
            externalPort: reserved.externalPort,
            leaseId: reserved.id,
          }
        : draft.data
      await onSavePorts(
        allocation
          ? portInputs.map((existing) =>
              existing.id === allocation.id ? port : existing
            )
          : recovering
            ? [port, ...portInputs]
            : [...portInputs, port]
      )
    }, "The port wasn't saved.")
    setPending(false)
    if (problem) setError(problem)
    else onDone()
  }

  return (
    <RoutePane
      editing={!adding}
      error={error ?? lease.error}
      form="port"
      pending={pending}
      // Its public port is still being reserved.
      submitDisabled={leased && lease.pending}
      onCancel={onCancel}
      onSubmit={() => void submit()}
    >
      <div className="grid gap-x-3 gap-y-4 sm:grid-cols-[minmax(0,1fr)_8.5rem_8.5rem_9rem]">
        <LabelField
          autoFocus
          label="Name"
          placeholder={gamePort ? "Default Server" : "Voice chat"}
          value={gamePort ? "Default Server" : name}
          onChange={(value) => {
            if (!gamePort) setName(value)
          }}
        />
        <Field label="Internal port">
          <PortInput
            placeholder="24454"
            value={internalPort ?? lease.portValue}
            onChange={setInternalPort}
          />
        </Field>
        <Field label="Public port">
          <PortInput
            disabled={!leased || !canEditPublicPort || lease.pending}
            readOnly={!leased || !canEditPublicPort}
            value={
              leased
                ? lease.portValue
                : allocation
                  ? String(allocation.externalPort)
                  : ""
            }
            onBlur={() => {
              // What goes wrong shows as the lease's own error.
              if (leased && canEditPublicPort && lease.lease)
                forkPromise(lease.commit)
            }}
            onChange={lease.setPortValue}
          />
        </Field>
        <ProtocolField
          labels={portProtocolLabels}
          protocols={protocols}
          value={protocol}
          onChange={setProtocol}
        />
      </div>
    </RoutePane>
  )
}
