import * as React from "react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { Network, Rocket } from "lucide-react"
import {
  APP_SERVICE as APP_SERVICE_NAME,
  appTailscaleMemberId,
  webPortCandidates,
} from "@workspace/contracts"
import type { AppPort } from "@workspace/contracts"

import { showToast } from "@workspace/ui/components/sonner"

import { useAppRunsCompose } from "@/components/app/app-compose"
import { useAppHeld } from "@/components/app/app-held"
import {
  appAddresses,
  appContainers,
  appRelayAvailable,
  appServiceAddress,
  appServices,
  showAppOperationError,
  type App,
} from "@/components/app/app-presentation"
import { useAppWorkspace } from "@/components/app/app-workspace-context"
import { useAppDeployState } from "@/components/app/use-app-deploy-state"
import {
  vanityDomainChoices,
  type DomainSettings,
} from "@/components/domains-shared"
import { heldBy } from "@/components/held-mark"
import { InfoCopyValue, InfoFact, InfoRailCard } from "@/components/info-page"
import {
  ConnectedDatabasesCard,
  type ConnectedDatabase,
} from "@/components/network/connected-databases"
import {
  Field,
  PortInput,
  validPort,
  type DomainSuffix,
} from "@/components/network/fields"
import {
  ConfirmDialog,
  NetworkPage,
  RelayLink,
} from "@/components/network/network-page"
import {
  appPortNames,
  hostPort,
  portProtocolLabels,
} from "@/components/network/ports"
import {
  attempt,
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
import {
  DomainPane,
  isHeldRow,
  isWebRouteRow,
  useWebRoutes,
  type WebRoutes,
} from "@/components/network/web-routes"
import type { TunnelOverview } from "@/components/tunnel/tunnel-data"
import { createDataTableSearchStore } from "@/lib/data-table-search"
import { instanceInventoryScope } from "@/lib/instance-inventory"
import {
  appConfigQueryOptions,
  domainSettingsQueryOptions,
  queryKeys,
} from "@/lib/query-options"
import {
  changeInstancePort,
  deployInstanceAgain,
  type InstancePortChange,
} from "@/lib/instance-actions"
import { updateAppNetwork } from "@/server/apps"
import {
  updatePrimaryWebRoute,
  type ResourceWebHostname,
} from "@/server/domains"

// An App's Network page: its domains, the ports it publishes, and its
// services' names in tunnels, as one Routes table.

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
// A saved port's row, by the name a change gives it (`8080-tcp`, or with
// its internal port too where another is saved at the same public port and
// protocol, which can't deploy). Two saved alike share a name, and the
// second's row says which it is.
const portRowIds = (ports: ReadonlyArray<AppPort>) => {
  const seen = new Set<string>()
  return appPortNames(ports).map((name, index) => {
    const id = `${portPrefix}${name}`
    if (seen.has(id)) return `${id}#${index}`
    seen.add(id)
    return id
  })
}
/** A saved port, with the name that changes or removes it. */
interface NamedPort {
  name: string
  port: AppPort
}
// The saved port a row is, by its name.
const rowPort = (
  ports: ReadonlyArray<AppPort>,
  id: string
): NamedPort | undefined => {
  const name = id.slice(portPrefix.length).split("#")[0] ?? ""
  const port = ports[appPortNames(ports).indexOf(name)]
  return port && { name, port }
}
const protocols = ["tcp", "udp"] as const
const noSavedPorts: ReadonlyArray<AppPort> = []
const noSuffixes: ReadonlyArray<DomainSuffix> = []
const noNumbers: ReadonlyArray<number> = []

function selectSuffixes(data: DomainSettings): Array<DomainSuffix> {
  return vanityDomainChoices(data).map(({ domain }) => ({
    empty: null,
    note: "DNS by Kiln",
    suffix: domain,
    tunnel: false,
  }))
}

type Removal =
  | { hostname: ResourceWebHostname; kind: "held" }
  | ({ kind: "port" } & NamedPort)
  | { kind: "tunnel"; membership: TunnelMembership }

export function AppNetworkPage() {
  const { app } = useAppWorkspace()
  // Another App's routes start fresh, its open dialog included.
  return <AppNetwork key={`${app.relayId}:${app.id}`} app={app} />
}

function AppNetwork({ app }: { app: App }) {
  const queryClient = useQueryClient()
  const [searchStore] = React.useState(() => createDataTableSearchStore())
  const [dialog, setDialog] = React.useState<RouteDialogState | null>(null)
  const [removal, setRemoval] = React.useState<Removal | null>(null)
  const [adopting, setAdopting] = React.useState<ResourceWebHostname | null>(
    null
  )
  const config = useQuery(appConfigQueryOptions(app.relayId, app.id))
  const held = useAppHeld(app)
  // A repository's Compose file publishes its own ports, like a pasted one.
  const compose = useAppRunsCompose(
    app,
    config.data?.config.sourceType ?? "image"
  )
  const available = appRelayAvailable(app)
  const canManage = available && app.permissions.includes("app.manage")
  const canWrite =
    available && app.permissions.includes("instance.network.write")
  const canPorts = canManage && !compose && config.data !== undefined
  const savedPorts = config.data?.config.ports ?? noSavedPorts

  const services = React.useMemo(() => appServices(app), [app])
  const defaultService = services[0] ?? APP_SERVICE_NAME
  const resource = React.useMemo(
    () => ({
      relayId: app.relayId,
      resourceId: app.id,
      resourceType: "app" as const,
    }),
    [app.id, app.relayId]
  )
  const members = React.useMemo((): Array<TunnelMember> => {
    // A Compose App names its services in its file, so until it runs there
    // are none to connect.
    const named =
      services.length > 0 ? services : compose ? [] : [APP_SERVICE_NAME]
    return named.map((service) => ({
      memberId: appTailscaleMemberId(app.id, service),
      name: named.length > 1 ? `${app.name} · ${service}` : app.name,
      relayId: app.relayId,
      relayName: app.relayName,
      service,
    }))
  }, [app.id, app.name, app.relayId, app.relayName, compose, services])
  const web = useWebRoutes(resource, {
    canWrite,
    defaultService,
    enabled: true,
    kind: "app",
    primary: true,
  })
  const tunnels = useTunnelRoutes({
    canPrimary: true,
    canRename: available && app.permissions.includes("instance.tunnel.rename"),
    members,
  })
  const tunnelActions = useTunnelRouteActions(tunnels)
  const { data: suffixes } = useQuery({
    ...domainSettingsQueryOptions(),
    select: selectSuffixes,
  })

  // One port at a time, by its name (`appPortNames`); the server keeps an
  // App's rules and refuses what breaks them in its own words.
  const savePort = useMutation({
    mutationFn: (change: InstancePortChange) =>
      changeInstancePort(
        { id: app.id, kind: "app", relayId: app.relayId },
        change
      ),
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: queryKeys.apps.config(app.relayId, app.id),
      })
      showToast({
        message: "Ports saved. Deploy to publish them.",
        type: "success",
      })
    },
  })
  const deploy = useMutation({
    mutationFn: () =>
      deployInstanceAgain({ id: app.id, kind: "app", relayId: app.relayId }),
    onError: (error) => showAppOperationError("Deploy failed", error),
    onSuccess: () => {
      showToast({ message: "Deploy queued", type: "success" })
      return queryClient.invalidateQueries({ queryKey: queryKeys.apps.all })
    },
  })
  // Asked during a build, it applies once that ends; once asked, it waits.
  const queued = useAppDeployState(app.id)?.queuedId != null
  const network = useMutation({
    mutationFn: (change: { connected: boolean; databaseId: string }) =>
      updateAppNetwork({
        data: { appId: app.id, relayId: app.relayId, ...change },
      }),
    onError: (error) =>
      showAppOperationError("Could not update databases", error),
    onSuccess: (_database, change) =>
      Promise.all([
        queryClient.invalidateQueries({
          queryKey: instanceInventoryScope({
            id: change.databaseId,
            kind: "database",
            relayId: app.relayId,
          }),
        }),
        queryClient.invalidateQueries({
          queryKey: instanceInventoryScope({
            id: app.id,
            kind: "app",
            relayId: app.relayId,
          }),
        }),
      ]),
  })
  const primary = useMutation({
    mutationFn: (routeId: string) =>
      updatePrimaryWebRoute({
        data: { appId: app.id, relayId: app.relayId, routeId },
      }),
    onError: (error) =>
      showToast({
        description: error.message,
        message: "Could not change the primary domain",
        type: "error",
      }),
    onSuccess: (next) =>
      queryClient.setQueryData(
        queryKeys.relay.webRoutes(app.relayId, app.id),
        next
      ),
  })

  const live = React.useMemo(
    () =>
      app.containers.flatMap((container) =>
        container.ports.map((port) => ({ ...port, service: container.service }))
      ),
    [app.containers]
  )
  const running = app.containers.some((container) => container.running)
  // What it publishes differs from what's saved: its next deploy applies it.
  const stalePorts =
    running &&
    !compose &&
    config.data !== undefined &&
    (savedPorts.some((port) => !published(live, port)) ||
      live.length !== savedPorts.length)
  // The App's own address reaches its ports too, unless it goes through
  // Cloudflare's proxy, which carries web traffic only.
  const portHost = web.names?.hostnames.find(
    (held) =>
      held.generated && held.status === "active" && held.proxied === false
  )?.hostname
  const choosing = primary.isPending ? primary.variables : null

  const rows = React.useMemo((): Array<RouteRow> => {
    const list: Array<RouteRow> = [...tunnels.rows]
    const portRow = (
      port: AppPort,
      id: string,
      label: string,
      editable: boolean
    ): RouteRow => ({
      address: portHost
        ? hostPort(portHost, port.hostPort)
        : String(port.hostPort),
      busy: false,
      checks: false,
      destination: `Port ${port.containerPort}`,
      destinationCopy: String(port.containerPort),
      edit: editable,
      id,
      kind: "port",
      label,
      primary: null,
      proxied: null,
      remove: editable
        ? { disconnects: false, label: `Remove port ${port.hostPort}` }
        : null,
      removeBlocked: null,
      status: published(live, port)
        ? { label: "Open", tone: "success" }
        : running
          ? {
              detail: "Deploy this App to publish it.",
              label: "Pending deploy",
              tone: "warning",
            }
          : { label: "Stopped", tone: "neutral" },
      type: portProtocolLabels[port.protocol],
    })
    // A Compose App publishes the ports its file lists, which only the
    // file changes.
    if (compose)
      live.forEach((port, index) =>
        list.push(
          portRow(port, `${portPrefix}live-${index}`, port.service, false)
        )
      )
    else {
      const ids = portRowIds(savedPorts)
      savedPorts.forEach((port, index) => {
        const row = portRow(port, ids[index]!, "", canPorts)
        // A port its Kiln file publishes is the file's: a deploy would put
        // it back, so it isn't offered to change here.
        list.push(
          held?.ports.includes(`${port.containerPort}/${port.protocol}`)
            ? {
                ...row,
                edit: false,
                held: held.by,
                remove: null,
                removeBlocked: heldBy(held.by),
              }
            : row
        )
      })
    }
    for (const row of web.rows) {
      const shown =
        choosing && row.primary !== null
          ? { ...row, primary: row.id === `route:${choosing}` }
          : row
      // A route its Kiln file set is the file's: a deploy would put it
      // back, so it isn't offered to change here.
      list.push(
        held && row.kilnFile
          ? {
              ...shown,
              edit: false,
              held: held.by,
              remove: null,
              removeBlocked: heldBy(held.by),
            }
          : shown
      )
    }
    // A primary address its Kiln file names is the file's to change.
    return held?.primary
      ? list.map((row) => ({ ...row, canMakePrimary: false }))
      : list
  }, [
    app,
    canPorts,
    choosing,
    held,
    compose,
    live,
    portHost,
    running,
    savedPorts,
    tunnels.rows,
    web.rows,
  ])

  // What the callbacks act on: everything as it is when they're called.
  const latest = React.useRef({ savedPorts, tunnels, web })
  React.useEffect(() => {
    latest.current = { savedPorts, tunnels, web }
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
  const { mutate: makeRoutePrimary } = primary
  const makePrimary = React.useCallback(
    (id: string) => {
      if (isTunnelRow(id)) return tunnelActions.makePrimary(id)
      const route = latest.current.web.findRoute(id)
      if (route) makeRoutePrimary(route.id)
    },
    [makeRoutePrimary, tunnelActions]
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
      const port = rowPort(current.savedPorts, id)
      if (port) setRemoval({ kind: "port", ...port })
    },
    [tunnelActions]
  )
  const check = React.useCallback((id: string) => {
    const found = latest.current.web.checks.get(id)
    if (found?.kind === "certificate")
      latest.current.web.checkCertificate(
        found.hostname,
        found.accountRefused
      )
    else if (found?.kind === "adopt") setAdopting(found.hostname)
  }, [])
  const sync = React.useCallback(
    () =>
      Promise.all([
        queryClient.invalidateQueries({
          queryKey: queryKeys.relay.webRoutes(app.relayId, app.id),
        }),
        queryClient.invalidateQueries({ queryKey: ["domains"] }),
        queryClient.invalidateQueries({ queryKey: queryKeys.tunnels }),
        queryClient.invalidateQueries({
          queryKey: queryKeys.apps.config(app.relayId, app.id),
        }),
        queryClient.invalidateQueries({
          queryKey: instanceInventoryScope({
            id: app.id,
            kind: "app",
            relayId: app.relayId,
          }),
        }),
      ]),
    [app.id, app.relayId, queryClient]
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
  const closeDialog = React.useCallback(() => setDialog(null), [])
  const closeRemoval = React.useCallback((open: boolean) => {
    if (!open) setRemoval(null)
  }, [])
  const addInTunnel = React.useCallback(
    (tunnel: TunnelOverview) =>
      setDialog({
        mode: "add",
        start: {
          form: "tunnel",
          name: `${tunnelLabel(app.name, services.length > 1 ? defaultService : null)}.${tunnel.domains[0]}`,
        },
      }),
    [app.name, defaultService, services.length]
  )
  const disconnectTunnel = React.useCallback(
    (membership: TunnelMembership) =>
      setRemoval({ kind: "tunnel", membership }),
    []
  )
  const { mutate: changeNetwork } = network
  const connectDatabase = React.useCallback(
    (databaseId: string) => changeNetwork({ connected: true, databaseId }),
    [changeNetwork]
  )
  const disconnectDatabase = React.useCallback(
    (databaseId: string) => changeNetwork({ connected: false, databaseId }),
    [changeNetwork]
  )
  const connected = React.useMemo(
    (): Array<ConnectedDatabase> =>
      app.savedDatabaseIds.map((databaseId) => ({
        databaseId,
        note:
          app.containers.length > 0 &&
          !app.connectedDatabaseIds.includes(databaseId)
            ? "Joins on its next deploy"
            : undefined,
      })),
    [app.connectedDatabaseIds, app.containers.length, app.savedDatabaseIds]
  )
  const forms = React.useMemo(
    () =>
      orderForms(
        [
          ...(canWrite ? (["domain"] as const) : []),
          ...(canPorts ? (["port"] as const) : []),
          ...(canManage && members.length > 0 && tunnels.manageable.length > 0
            ? (["tunnel"] as const)
            : []),
        ],
        "domain"
      ),
    [canManage, canPorts, canWrite, members.length, tunnels.manageable.length]
  )
  const { mutate: deployNow } = deploy

  return (
    <NetworkPage
      apply={
        (web.pendingApply || stalePorts) && canManage
          ? {
              disabled: queued,
              icon: <Rocket />,
              label: queued ? "Deploy queued" : "Deploy to apply",
              pending: deploy.isPending,
              onClick: () => deployNow(),
            }
          : null
      }
      canAdd={forms.length > 0}
      rail={
        <>
          <InfoRailCard icon={<Network />} title="Network">
            {/* The name each service answers to on the App's own network. */}
            {appAddresses(app).map(({ address, service }) => (
              <InfoFact
                key={address}
                label={service ? `${service} service` : "Internal address"}
              >
                <InfoCopyValue label="internal address" value={address} />
              </InfoFact>
            ))}
            {app.network ? (
              <InfoFact label="Docker network">
                <InfoCopyValue label="Docker network" value={app.network} />
              </InfoFact>
            ) : null}
            <InfoFact label="Relay">
              <RelayLink name={app.relayName} relayId={app.relayId} />
            </InfoFact>
          </InfoRailCard>
          <ConnectedDatabasesCard
            canWrite={canManage}
            connected={connected}
            pending={network.isPending}
            relayId={app.relayId}
            onConnect={connectDatabase}
            onDisconnect={disconnectDatabase}
          />
          <TunnelsRailCard
            canConnect={canManage && members.length > 0}
            member={app}
            routes={tunnels}
            onAddIn={addInTunnel}
            onDisconnect={disconnectTunnel}
          />
        </>
      }
      searchStore={searchStore}
      table={
        <RoutesTable
          canAdd={forms.length > 0}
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
        <AppRouteDialog
          // A new dialog each time, so it starts from what was asked for.
          key={dialog.mode === "edit" ? dialog.id : (dialog.start?.name ?? "")}
          app={app}
          compose={compose}
          forms={forms}
          members={members}
          savedPorts={savedPorts}
          state={dialog}
          suffixes={suffixes ?? noSuffixes}
          tunnels={tunnels}
          web={web}
          onClose={closeDialog}
          onSavePort={savePort.mutateAsync}
        />
      ) : null}
      {removal?.kind === "port" ? (
        <ConfirmDialog
          action="Remove port"
          error={savePort.error ? savePort.error.message : null}
          pending={savePort.isPending}
          title="Remove port"
          onConfirm={() =>
            savePort.mutate(
              { action: "remove", port: removal.name },
              { onSuccess: () => setRemoval(null) }
            )
          }
          onOpenChange={closeRemoval}
        >
          {app.name} stops publishing port {removal.port.hostPort} on its next
          deploy.
        </ConfirmDialog>
      ) : null}
      {removal?.kind === "tunnel" ? (
        <DisconnectTunnelDialog
          membership={removal.membership}
          onOpenChange={closeRemoval}
        />
      ) : null}
      <React.Suspense fallback={null}>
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

function published(live: ReadonlyArray<AppPort>, port: AppPort): boolean {
  return live.some(
    (candidate) =>
      candidate.hostPort === port.hostPort &&
      candidate.containerPort === port.containerPort &&
      candidate.protocol === port.protocol
  )
}

function AppRouteDialog({
  app,
  compose,
  forms,
  members,
  savedPorts,
  state,
  suffixes,
  tunnels,
  web,
  onClose,
  onSavePort,
}: {
  app: App
  compose: boolean
  forms: ReadonlyArray<RouteForm>
  members: ReadonlyArray<TunnelMember>
  savedPorts: ReadonlyArray<AppPort>
  state: RouteDialogState
  suffixes: ReadonlyArray<DomainSuffix>
  tunnels: TunnelRoutes
  web: WebRoutes
  onClose: () => void
  onSavePort: (change: InstancePortChange) => Promise<unknown>
}) {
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
    const port = rowPort(savedPorts, editingId)
    return port ? { kind: "port" as const, port } : null
  })
  const start = state.mode === "add" ? state.start : undefined
  const [form, setForm] = React.useState<RouteForm>(() =>
    editing
      ? editing.kind === "tunnel"
        ? "tunnel"
        : editing.kind === "port"
          ? "port"
          : "domain"
      : (start?.form ?? forms[0] ?? "domain")
  )
  const services = React.useMemo(() => appServices(app), [app])
  const target = React.useMemo(
    (): TargetInstance => ({
      address: app.hostname,
      identity: { id: app.id, kind: "app", relayId: app.relayId },
      name: app.name,
      // An App of one service has nothing to choose between, and its
      // route names none. A Compose App's are its file's to name, so even
      // its one is chosen, and named.
      services:
        services.length > 1 || compose
          ? services.map((name) => ({
              address: appServiceAddress(app, name),
              name,
            }))
          : [],
    }),
    [app, compose, services]
  )
  // What each service publishes, and what it only says it listens on that
  // could be a website's.
  const ports = React.useMemo(() => {
    const byService = new Map<string, Array<number>>()
    for (const container of appContainers(app))
      byService.set(container.service, [
        ...new Set([
          ...(byService.get(container.service) ?? []),
          ...container.ports.map(({ containerPort }) => containerPort),
          ...webPortCandidates(container.exposedPorts),
        ]),
      ])
    return byService
  }, [app])
  const servicePorts = React.useCallback(
    (service: string | null) =>
      ports.get(service ?? services[0] ?? APP_SERVICE_NAME) ?? noNumbers,
    [ports, services]
  )

  return (
    <RouteDialog
      editing={editing !== null}
      form={form}
      forms={forms}
      name={app.name}
      onForm={setForm}
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
    >
      {form === "port" && !compose ? (
        <AppPortPane
          key="port"
          editing={editing?.kind === "port" ? editing.port : null}
          onCancel={onClose}
          onDone={onClose}
          onSavePort={onSavePort}
        />
      ) : form === "tunnel" ? (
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
      ) : (
        <DomainPane
          key="domain"
          editing={editing?.kind === "website" ? editing.route : null}
          instance={target}
          join={null}
          kind="app"
          typedService={compose && services.length === 0}
          servicePorts={servicePorts}
          start={start?.form === "domain" ? start.name : ""}
          suffixes={suffixes}
          web={web}
          onCancel={onClose}
          onDone={onClose}
        />
      )}
    </RouteDialog>
  )
}

/**
 * The Port form: the port inside the container, the one it's published on,
 * and its protocol. Its next deploy publishes it.
 */
function AppPortPane({
  editing,
  onCancel,
  onDone,
  onSavePort,
}: {
  /** The saved port being edited, with its name; none for a new one. */
  editing: NamedPort | null
  onCancel: () => void
  onDone: () => void
  onSavePort: (change: InstancePortChange) => Promise<unknown>
}) {
  const [containerPort, setContainerPort] = React.useState(
    editing ? String(editing.port.containerPort) : ""
  )
  const [hostPortValue, setHostPortValue] = React.useState(
    editing ? String(editing.port.hostPort) : ""
  )
  const [protocol, setProtocol] = React.useState<AppPort["protocol"]>(
    editing?.port.protocol ?? "tcp"
  )
  const [error, setError] = React.useState<string | null>(null)
  const [pending, setPending] = React.useState(false)
  // Until one is typed, it's published on the port it listens on.
  const publicPort = hostPortValue || containerPort

  const submit = async () => {
    const internalPort = Number(containerPort)
    const externalPort = Number(publicPort)
    if (!validPort(internalPort) || !validPort(externalPort)) {
      setError("Ports must be between 1 and 65535.")
      return
    }
    setError(null)
    setPending(true)
    const port = { externalPort, internalPort, protocol }
    const problem = await attempt(
      () =>
        onSavePort(
          editing
            ? { action: "update", port: editing.name, ...port }
            : { action: "add", ...port }
        ).then(() => null),
      "The port wasn't saved."
    )
    setPending(false)
    if (problem) setError(problem)
    else onDone()
  }

  return (
    <RoutePane
      editing={editing !== null}
      error={error}
      form="port"
      pending={pending}
      onCancel={onCancel}
      onSubmit={() => void submit()}
    >
      <div className="grid gap-x-3 gap-y-4 sm:grid-cols-3">
        <Field label="Internal port">
          <PortInput
            placeholder="8080"
            value={containerPort}
            onChange={(value) => {
              setError(null)
              setContainerPort(value)
            }}
          />
        </Field>
        <Field label="Public port">
          <PortInput
            value={publicPort}
            onChange={(value) => {
              setError(null)
              setHostPortValue(value)
            }}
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
