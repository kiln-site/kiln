import * as React from "react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { Cable, Copy, Network, Unplug } from "lucide-react"
import {
  databaseEngineRuntimes,
  databasePublicConnectionUrl,
  databaseTailscaleMemberId,
  type RelayDatabaseMember,
  type RelayDatabasePublicStatus,
} from "@workspace/contracts"

import { Button } from "@workspace/ui/components/button"
import { showToast } from "@workspace/ui/components/sonner"

import {
  DatabaseNetworkPicker,
  databaseMemberKey,
  useDatabaseMemberCandidates,
  useDatabaseNetworkToggle,
} from "@/components/database/database-network"
import {
  databaseAddress,
  databaseRelayAvailable,
  type ManagedDatabase,
} from "@/components/database/database-presentation"
import { useDatabaseWorkspace } from "@/components/database/database-workspace-context"
import {
  vanityDomainChoices,
  type DomainSettings,
} from "@/components/domains-shared"
import type { IdentityStatusPresentation } from "@/components/identity-name"
import { InfoCopyValue, InfoFact, InfoRailCard } from "@/components/info-page"
import { instanceKindIcons } from "@/components/instance-kind-icon"
import {
  completeDomain,
  DomainField,
  Field,
  normalizeHostname,
  PortInput,
  validPort,
  type DomainSuffix,
} from "@/components/network/fields"
import {
  NetworkPage,
  RelayLink,
  RailCard,
  RailIconButton,
  RailItem,
} from "@/components/network/network-page"
import {
  attempt,
  orderForms,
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
  hostnameProxied,
  hostnameStatus,
  type RouteCheck,
} from "@/components/network/web-routes"
import type { TunnelOverview } from "@/components/tunnel/tunnel-data"
import { useCheckWebCertificate } from "@/components/web-certificate-status"
import { forkPromise } from "@/effect/promise"
import { createDataTableSearchStore } from "@/lib/data-table-search"
import { instanceInventoryScope } from "@/lib/instance-inventory"
import {
  domainSettingsQueryOptions,
  managedDatabaseCredentialQueryOptions,
  queryKeys,
  resourceWebHostnamesQueryOptions,
} from "@/lib/query-options"
import { createDatabaseName, saveDatabaseName } from "@/server/databases"
import type { ResourceWebHostname } from "@/server/domains"

// A database's Network page: its public domains, reached at one port with
// TLS, and its names in tunnels, as one Routes table. One with a public
// domain is open to the internet; adding its first opens it and deleting its
// last closes it.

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

const namePrefix = "name:"
const noSuffixes: ReadonlyArray<DomainSuffix> = []
const noNames: ReadonlyArray<ResourceWebHostname> = []

// Where opening it stands, as its Relay says.
const publicStatuses: Record<
  RelayDatabasePublicStatus["state"],
  Pick<IdentityStatusPresentation, "label" | "pulse" | "tone">
> = {
  failed: { label: "Can't open", tone: "danger" },
  getting_certificate: { label: "Verifying", pulse: true, tone: "info" },
  open: { label: "Open", tone: "success" },
  opening: { label: "Opening", pulse: true, tone: "info" },
  waiting_for_dns: { label: "Waiting for DNS", pulse: true, tone: "warning" },
}

const nextChange = {
  app: "on its next deploy",
  database: "when it next starts or restarts",
  instance: "when it next starts or restarts",
} as const

// What's left before a member is on the network; nothing once it is.
function memberNote(member: RelayDatabaseMember): string | undefined {
  if (member.attached && member.hostnames.length > 0) return undefined
  return `Joins ${nextChange[member.kind]}`
}

const memberIcons = {
  app: instanceKindIcons.app,
  database: instanceKindIcons.database,
  instance: instanceKindIcons.server,
} as const

function selectSuffixes(data: DomainSettings): Array<DomainSuffix> {
  return vanityDomainChoices(data).map(({ domain }) => ({
    empty: null,
    note: "DNS by Kiln",
    suffix: domain,
    tunnel: false,
  }))
}

type Removal =
  | { hostname: ResourceWebHostname; kind: "name" }
  | { kind: "tunnel"; membership: TunnelMembership }

export function DatabaseNetworkPage() {
  const { database } = useDatabaseWorkspace()
  return (
    <DatabaseNetwork
      // Another database's routes start fresh, its open dialog included.
      key={`${database.relayId}:${database.id}`}
      database={database}
    />
  )
}

function DatabaseNetwork({ database }: { database: ManagedDatabase }) {
  const { engine, id, permissions, public: open, relayId } = database
  const queryClient = useQueryClient()
  const [searchStore] = React.useState(() => createDataTableSearchStore())
  const [dialog, setDialog] = React.useState<RouteDialogState | null>(null)
  const [removal, setRemoval] = React.useState<Removal | null>(null)
  const [adopting, setAdopting] = React.useState<ResourceWebHostname | null>(
    null
  )
  const available = databaseRelayAvailable(database)
  // Connecting it to anything is changing its networks; opening it to the
  // internet takes more.
  const canConnect = available && permissions.includes("database.network.write")
  const canOpen =
    available && permissions.includes("database.network.public-port.write")
  const internalPort =
    database.internalPort || databaseEngineRuntimes[engine].port
  const publicPort = open?.port ?? databaseEngineRuntimes[engine].port

  const resource = React.useMemo(
    () => ({ relayId, resourceId: id, resourceType: "database" as const }),
    [id, relayId]
  )
  const members = React.useMemo(
    (): Array<TunnelMember> => [
      {
        memberId: databaseTailscaleMemberId(id),
        name: database.name,
        relayId,
        relayName: database.relayName,
        service: null,
      },
    ],
    [database.name, database.relayName, id, relayId]
  )
  const tunnels = useTunnelRoutes({
    canPrimary: false,
    canRename: available && permissions.includes("instance.tunnel.rename"),
    members,
  })
  const tunnelActions = useTunnelRouteActions(tunnels)
  const names = useQuery(
    resourceWebHostnamesQueryOptions(relayId, "database", id)
  )
  const { data: suffixes } = useQuery({
    ...domainSettingsQueryOptions(),
    select: selectSuffixes,
  })
  const { check: checkCertificate } = useCheckWebCertificate(resource)
  const candidates = useDatabaseMemberCandidates(database)
  const { pendingKey, toggle } = useDatabaseNetworkToggle(database)

  // Each of its names is its own; no route serves them.
  const loaded = React.useMemo(
    () => names.data?.hostnames.filter((row) => row.status !== "removing"),
    [names.data]
  )
  const held = loaded ?? noNames
  const { checks, rows } = React.useMemo(() => {
    const found = new Map<string, RouteCheck>()
    const live: IdentityStatusPresentation = open
      ? {
          ...publicStatuses[open.state],
          ...(open.error ? { detail: open.error } : {}),
        }
      : { label: "Closed", tone: "neutral" }
    const list: Array<RouteRow> = [...tunnels.rows]
    for (const name of held) {
      const rowId = `${namePrefix}${name.id}`
      const { check: rowCheck, status } = hostnameStatus(
        [name.hostname],
        names.data,
        live
      )
      if (rowCheck) found.set(rowId, rowCheck)
      list.push({
        address: `${name.hostname}:${publicPort}`,
        busy: false,
        checks: rowCheck !== null,
        destination: `Port ${internalPort}`,
        destinationCopy: String(internalPort),
        edit: canOpen,
        id: rowId,
        kind: "domain",
        label: "",
        primary: null,
        proxied: hostnameProxied(name.hostname, names.data),
        remove:
          canOpen && name.canRelease
            ? { disconnects: false, label: `Delete ${name.hostname}` }
            : null,
        removeBlocked: null,
        status,
        type: "TLS",
      })
    }
    return { checks: found, rows: list }
  }, [
    canOpen,
    database,
    held,
    internalPort,
    names.data,
    open,
    publicPort,
    tunnels.rows,
  ])

  // What the callbacks act on: everything as it is when they're called.
  const latest = React.useRef({ checks, held, tunnels })
  React.useEffect(() => {
    latest.current = { checks, held, tunnels }
  })
  const add = React.useCallback(() => setDialog({ mode: "add" }), [])
  const edit = React.useCallback(
    (rowId: string) => setDialog({ id: rowId, mode: "edit" }),
    []
  )
  const remove = React.useCallback(
    (rowId: string) => {
      const current = latest.current
      if (isTunnelRow(rowId)) {
        const route = current.tunnels.find(rowId)
        if (!route) return
        if (!route.name.generated) return tunnelActions.removeAlias(rowId)
        const membership = current.tunnels.memberships.find(
          ({ tunnel }) => tunnel.id === route.tunnel.id
        )
        if (membership) setRemoval({ kind: "tunnel", membership })
        return
      }
      const hostname = current.held.find(
        (name) => `${namePrefix}${name.id}` === rowId
      )
      if (hostname) setRemoval({ hostname, kind: "name" })
    },
    [tunnelActions]
  )
  const checkRow = React.useCallback(
    (rowId: string) => {
      const found = latest.current.checks.get(rowId)
      if (found?.kind === "certificate")
        checkCertificate(found.hostname, found.accountRefused)
      else if (found?.kind === "adopt") setAdopting(found.hostname)
    },
    [checkCertificate]
  )
  const sync = React.useCallback(
    () =>
      Promise.all([
        queryClient.invalidateQueries({ queryKey: ["domains"] }),
        queryClient.invalidateQueries({ queryKey: queryKeys.tunnels }),
        queryClient.invalidateQueries({
          queryKey: instanceInventoryScope({ id, kind: "database", relayId }),
        }),
      ]),
    [id, queryClient, relayId]
  )
  const source = React.useMemo(
    () =>
      routesSource(rows, {
        error: names.error ?? tunnels.error,
        loading: names.isPending || tunnels.loading,
        retry: () => void sync(),
      }),
    [names.error, names.isPending, rows, sync, tunnels.error, tunnels.loading]
  )
  const closeDialog = React.useCallback(() => setDialog(null), [])
  const closeRemoval = React.useCallback((isOpen: boolean) => {
    if (!isOpen) setRemoval(null)
  }, [])
  const addInTunnel = React.useCallback(
    (tunnel: TunnelOverview) =>
      setDialog({
        mode: "add",
        start: {
          form: "tunnel",
          name: `${tunnelLabel(database.name, null)}.${tunnel.domains[0]}`,
        },
      }),
    [database.name]
  )
  const disconnectTunnel = React.useCallback(
    (membership: TunnelMembership) =>
      setRemoval({ kind: "tunnel", membership }),
    []
  )
  const forms = React.useMemo(
    () =>
      orderForms(
        [
          ...(canOpen && loaded ? (["domain"] as const) : []),
          ...(canConnect && tunnels.manageable.length > 0
            ? (["tunnel"] as const)
            : []),
        ],
        "domain"
      ),
    [canConnect, canOpen, loaded, tunnels.manageable.length]
  )
  const connectedMembers = React.useMemo(
    () => database.members.filter((member) => member.saved || member.attached),
    [database.members]
  )

  return (
    <NetworkPage
      apply={null}
      canAdd={forms.length > 0}
      rail={
        <>
          <InfoRailCard icon={<Network />} title="Network">
            <InfoFact label="Internal address">
              <InfoCopyValue
                label="internal address"
                value={databaseAddress(database.hostname, database)}
              />
            </InfoFact>
            <InfoFact label="Relay">
              <RelayLink name={database.relayName} relayId={database.relayId} />
            </InfoFact>
            {open ? <InfoFact label="Public port">{open.port}</InfoFact> : null}
          </InfoRailCard>
          <RailCard
            action={
              canConnect ? <DatabaseNetworkPicker database={database} /> : null
            }
            icon={<Cable />}
            title="Connected"
          >
            {connectedMembers.map((member) => {
              const key = databaseMemberKey(member)
              const candidate = candidates.get(key)
              const Icon = memberIcons[member.kind]
              const note = memberNote(member)
              return (
                <RailItem
                  key={key}
                  action={
                    canConnect && candidate?.canChange ? (
                      <RailIconButton
                        disabled={pendingKey !== null}
                        label={`Disconnect ${candidate.item.name}`}
                        onClick={() =>
                          toggle({
                            connected: false,
                            member: { id: member.id, kind: member.kind },
                          })
                        }
                      >
                        <Unplug />
                      </RailIconButton>
                    ) : null
                  }
                  leading={<Icon />}
                  name={candidate?.item.name ?? member.id}
                  note={note ?? "Connected"}
                  value={note ? undefined : member.hostnames[0]}
                />
              )
            })}
          </RailCard>
          <TunnelsRailCard
            canConnect={canConnect}
            member={database}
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
          // A database has no primary address.
          showPrimary={false}
          source={source}
          onAdd={add}
          onCheck={checkRow}
          onEdit={edit}
          onMakePrimary={noPrimary}
          onRemove={remove}
        />
      }
      toolbarExtra={
        open ? <CopyConnectionUrl database={database} open={open} /> : null
      }
      onAdd={add}
      onSync={sync}
    >
      {dialog ? (
        <DatabaseRouteDialog
          // A new dialog each time, so it starts from what was asked for.
          key={dialog.mode === "edit" ? dialog.id : (dialog.start?.name ?? "")}
          database={database}
          forms={forms}
          held={held}
          members={members}
          opened={Boolean(open)}
          port={publicPort}
          state={dialog}
          suffixes={suffixes ?? noSuffixes}
          tunnels={tunnels}
          onClose={closeDialog}
        />
      ) : null}
      {removal?.kind === "tunnel" ? (
        <DisconnectTunnelDialog
          membership={removal.membership}
          onOpenChange={closeRemoval}
        />
      ) : null}
      <React.Suspense fallback={null}>
        {removal?.kind === "name" ? (
          <ReleaseHostnameDialog
            hostname={removal.hostname}
            onOpenChange={closeRemoval}
          />
        ) : null}
        {adopting ? (
          <AdoptRecordDialog
            hostname={adopting}
            resource={resource}
            onOpenChange={(isOpen) => {
              if (!isOpen) setAdopting(null)
            }}
          />
        ) : null}
      </React.Suspense>
    </NetworkPage>
  )
}

function noPrimary() {}

// Copies a connection URL that checks the database's certificate, as many
// clients don't unless they're told to; its password is read as it's
// copied.
function CopyConnectionUrl({
  database,
  open,
}: {
  database: ManagedDatabase
  open: RelayDatabasePublicStatus
}) {
  const queryClient = useQueryClient()
  const [copied, setCopied] = React.useState(false)
  if (!database.permissions.includes("database.credentials.read")) return null
  const host = open.hostnames[0]
  if (!host) return null
  return (
    <Button
      type="button"
      variant="outline"
      onClick={() =>
        forkPromise(
          async () => {
            const login = await queryClient.fetchQuery(
              managedDatabaseCredentialQueryOptions(
                database.relayId,
                database.id
              )
            )
            await navigator.clipboard.writeText(
              databasePublicConnectionUrl({
                databaseName: database.databaseName,
                engine: database.engine,
                host,
                password: encodeURIComponent(login.password),
                port: open.port,
                username: login.username,
              })
            )
            setCopied(true)
            window.setTimeout(() => setCopied(false), 1_800)
          },
          (cause) =>
            showToast({
              description:
                cause instanceof Error ? cause.message : String(cause),
              message: "Could not copy the connection URL",
              type: "error",
            })
        )
      }
    >
      <Copy />
      {copied ? "Copied" : "Connection URL"}
    </Button>
  )
}

function DatabaseRouteDialog({
  database,
  forms,
  held,
  members,
  opened,
  port,
  state,
  suffixes,
  tunnels,
  onClose,
}: {
  database: ManagedDatabase
  forms: ReadonlyArray<RouteForm>
  held: ReadonlyArray<ResourceWebHostname>
  members: ReadonlyArray<TunnelMember>
  /** Whether it has a domain yet: its first opens it, at a port. */
  opened: boolean
  /** The port every one of its domains is reached at. */
  port: number
  state: RouteDialogState
  suffixes: ReadonlyArray<DomainSuffix>
  tunnels: TunnelRoutes
  onClose: () => void
}) {
  const editingId = state.mode === "edit" ? state.id : null
  // What's being edited, as it was when the dialog opened.
  const [editing] = React.useState(() => {
    if (!editingId) return null
    if (isTunnelRow(editingId)) {
      const route = tunnels.find(editingId)
      return route ? { kind: "tunnel" as const, route } : null
    }
    const name = held.find(
      (candidate) => `${namePrefix}${candidate.id}` === editingId
    )
    return name ? { kind: "name" as const, name } : null
  })
  const start = state.mode === "add" ? state.start : undefined
  const [form, setForm] = React.useState<RouteForm>(() =>
    editing
      ? editing.kind === "tunnel"
        ? "tunnel"
        : "domain"
      : (start?.form ?? forms[0] ?? "domain")
  )
  const target = React.useMemo(
    (): TargetInstance => ({
      address: database.hostname,
      identity: {
        id: database.id,
        kind: "database",
        relayId: database.relayId,
      },
      name: database.name,
      services: [],
    }),
    [database.hostname, database.id, database.name, database.relayId]
  )
  return (
    <RouteDialog
      editing={editing !== null}
      form={form}
      forms={forms}
      name={database.name}
      onForm={setForm}
      onOpenChange={(isOpen) => {
        if (!isOpen) onClose()
      }}
    >
      {form === "tunnel" ? (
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
        <DatabaseDomainPane
          key="domain"
          database={database}
          editing={editing?.kind === "name" ? editing.name : null}
          opened={opened}
          port={port}
          suffixes={suffixes}
          onCancel={onClose}
          onDone={onClose}
        />
      )}
    </RouteDialog>
  )
}

/**
 * The Domain form: a name the internet reaches the database at, with TLS,
 * and the port all of its names share. Left empty, Kiln makes a name up.
 */
function DatabaseDomainPane({
  database,
  editing,
  opened,
  port: savedPort,
  suffixes,
  onCancel,
  onDone,
}: {
  database: ManagedDatabase
  editing: ResourceWebHostname | null
  opened: boolean
  port: number
  suffixes: ReadonlyArray<DomainSuffix>
  onCancel: () => void
  onDone: () => void
}) {
  const queryClient = useQueryClient()
  const [domain, setDomain] = React.useState(editing?.hostname ?? "")
  // What the form showed when it opened: an edit is what the person
  // changed from that, not from what's saved since.
  const [shown] = React.useState({ opened, port: savedPort })
  const [port, setPort] = React.useState(String(shown.port))
  const [error, setError] = React.useState<string | null>(null)
  const [pending, setPending] = React.useState(false)
  const suggestions = React.useMemo(
    () => completeDomain(domain, suffixes),
    [domain, suffixes]
  )

  const submit = async () => {
    const hostname = normalizeHostname(domain)
    if (editing && !hostname) {
      setError("Enter a domain, such as db.example.com.")
      return
    }
    if (!validPort(Number(port))) {
      setError("Enter a port from 1 to 65535.")
      return
    }
    const of = { databaseId: database.id, relayId: database.relayId }
    // An edit names only what changed, so a name added or renamed
    // meanwhile stays.
    const change = {
      ...(editing && hostname !== editing.hostname ? { hostname } : {}),
      ...(Number(port) !== shown.port ? { port: Number(port) } : {}),
    }
    if (editing && Object.keys(change).length === 0) {
      onDone()
      return
    }
    setError(null)
    setPending(true)
    const problem = await attempt(async () => {
      await (editing
        ? saveDatabaseName({
            data: { ...of, change, hostname: editing.hostname },
          })
        : // Left empty, one is generated.
          createDatabaseName({
            data: {
              ...of,
              ...(hostname ? { hostname } : {}),
              // A port the person changed is the port they chose. Left
              // as it was shown, it's only where a closed one opens: one
              // opened or moved meanwhile keeps its port.
              ...(Number(port) !== shown.port
                ? { port: Number(port) }
                : shown.opened
                  ? {}
                  : { opensAt: shown.port }),
            },
          }))
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: queryKeys.domains.hostnames(
            database.relayId,
            "database",
            database.id
          ),
        }),
        queryClient.invalidateQueries({
          queryKey: instanceInventoryScope({
            id: database.id,
            kind: "database",
            relayId: database.relayId,
          }),
        }),
      ])
    }, "The domain wasn't saved.")
    setPending(false)
    if (problem) setError(problem)
    else onDone()
  }

  return (
    <RoutePane
      editing={editing !== null}
      error={error}
      form="domain"
      pending={pending}
      onCancel={onCancel}
      onSubmit={() => void submit()}
    >
      <div className="grid gap-x-3 gap-y-4 sm:grid-cols-[minmax(0,1fr)_7.5rem]">
        <DomainField
          autoFocus
          label="Domain"
          placeholder={editing ? "db.example.com" : "Generated if left empty"}
          suggestions={suggestions}
          value={domain}
          onChange={(value) => {
            setError(null)
            setDomain(value)
          }}
        />
        <Field label="Port">
          <PortInput
            value={port}
            onChange={(value) => {
              setError(null)
              setPort(value)
            }}
          />
        </Field>
      </div>
    </RoutePane>
  )
}
