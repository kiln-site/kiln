import * as React from "react"
import { useQuery } from "@tanstack/react-query"
import { Link } from "@tanstack/react-router"
import { Plus, Unplug } from "lucide-react"

import { Button } from "@workspace/ui/components/button"

import {
  DrawerPopover,
  DrawerPopoverContent,
  DrawerPopoverTrigger,
} from "@/components/drawer-popover"
import { TunnelKindIcon } from "@/components/instance-kind-icon"
import {
  InstancePickerContent,
  type InstancePickerItem,
} from "@/components/instance-picker"
import { PickerCard } from "@/components/instance-picker-field"
import {
  Field,
  Toggle,
  PortInput,
  validPort,
  completeDomain,
  DomainField,
  normalizeHostname,
  type DomainSuffix,
} from "@/components/network/fields"
import {
  ConfirmDialog,
  RailAddButton,
  RailCard,
  RailIconButton,
  RailItem,
} from "@/components/network/network-page"
import { attempt, RoutePane } from "@/components/network/route-dialog"
import type { RouteRow } from "@/components/network/routes-table"
import {
  TargetField,
  type TargetInstance,
} from "@/components/network/target-field"
import { StatusDot } from "@/components/status-indicator"
import { accessCapabilitiesQueryOptions } from "@/lib/query-options"
import {
  gatewayStatus,
  useMakeTunnelNamePrimary,
  useTunnelAliases,
  useTunnelConnection,
  useTunnels,
  useTunnelRename,
  wholeName,
  type TunnelMemberName,
  type TunnelMemberRef,
  type TunnelOverview,
} from "@/components/tunnel/tunnel-data"

// An instance's names in the tunnels it's connected to: rows of its Routes
// table, the Tunnel form that adds them, and the rail's card of the tunnels
// themselves.

/** What of an instance a tunnel connects: all of it, or one App service. */
export interface TunnelMember extends TunnelMemberRef {
  service: string | null
}

/** A name in a tunnel, with what it belongs to. */
export interface TunnelRoute {
  member: TunnelMember
  name: TunnelMemberName
  tunnel: TunnelOverview
}

/** A tunnel something of the instance is connected to. */
export interface TunnelMembership {
  address: string
  member: TunnelMember
  tunnel: TunnelOverview
}

const rowPrefix = "tunnel:"

export function isTunnelRow(id: string): boolean {
  return id.startsWith(rowPrefix)
}

function gatewayOf(tunnel: TunnelOverview, relayId: string) {
  return tunnel.gateways.find((gateway) => gateway.relayId === relayId)
}

/**
 * A name for an instance in a tunnel, made from its own as the server makes
 * one: lowercase, hyphens for spaces, nothing else.
 */
export function tunnelLabel(name: string, service: string | null): string {
  const slug =
    name
      .toLowerCase()
      .replace(/\s+/gu, "-")
      .replace(/[^a-z0-9-]/gu, "")
      .replace(/-+/gu, "-")
      .replace(/^-+|-+$/gu, "")
      .slice(0, 63) || "instance"
  return service && service !== "app" ? `${slug}-${service}` : slug
}

export function useTunnelRoutes({
  canConnect,
  canPrimary,
  canRename,
  members,
}: {
  /** Whether the person may change the instance's network. */
  canConnect: boolean
  /** Whether its kind of instance has a primary address. */
  canPrimary: boolean
  /** Whether the viewer may rename it in tunnels (`instance.tunnel.rename`). */
  canRename: boolean
  members: ReadonlyArray<TunnelMember>
}) {
  const { data, error, isPending } = useTunnels()
  const several = members.length > 1
  const routes = React.useMemo(
    (): Array<TunnelRoute> =>
      data.tunnels.flatMap((tunnel) =>
        tunnel.names.flatMap((name) => {
          const member = members.find(
            (candidate) => candidate.memberId === name.memberId
          )
          return member ? [{ member, name, tunnel }] : []
        })
      ),
    [data.tunnels, members]
  )
  const memberships = React.useMemo(
    (): Array<TunnelMembership> =>
      data.tunnels.flatMap((tunnel) =>
        tunnel.bindings.flatMap((binding) => {
          const member = members.find(
            (candidate) =>
              candidate.memberId === binding.memberId &&
              candidate.relayId === binding.relayId
          )
          return member ? [{ address: binding.address, member, tunnel }] : []
        })
      ),
    [data.tunnels, members]
  )
  const rows = React.useMemo(
    (): Array<RouteRow> =>
      routes.map(({ member, name, tunnel }) => {
        const port = tunnel.bindings.find(
          (binding) => binding.memberId === member.memberId
        )?.httpsPort
        const address = (port ? "https://" : "") + wholeName(name)
        const gateway = gatewayOf(tunnel, member.relayId)
        const { configure, manage } = tunnel.access
        return {
          address,
          busy: false,
          checks: false,
          destination: port
            ? [several ? member.service : null, "HTTPS → " + port]
                .filter(Boolean)
                .join(", ")
            : several && member.service
              ? `${member.service}, every port`
              : "Every port",
          destinationCopy: null,
          edit: canRename && name.generated,
          id: `${rowPrefix}${name.id}`,
          kind: "tunnel",
          label: name.generated ? "" : "alias",
          canMakePrimary: configure,
          primary: canPrimary ? name.primary : null,
          proxied: null,
          remove: (name.generated ? manage && canConnect : configure)
            ? name.generated
              ? {
                  disconnects: true,
                  label: `Disconnect from ${tunnel.name}`,
                }
              : { disconnects: false, label: `Remove ${address}` }
            : null,
          removeBlocked: null,
          status: gateway
            ? gatewayStatus(gateway)
            : { label: "No gateway", tone: "neutral" },
          type: tunnel.name,
        }
      }),
    [canConnect, canPrimary, canRename, routes, several]
  )
  const find = React.useCallback(
    (rowId: string) =>
      routes.find(({ name }) => `${rowPrefix}${name.id}` === rowId) ?? null,
    [routes]
  )
  // The tunnels something here could connect to, or add a name in; one
  // being deleted takes no more.
  const manageable = React.useMemo(
    () =>
      data.tunnels.filter((tunnel) => tunnel.access.manage && !tunnel.cleanup),
    [data.tunnels]
  )
  return {
    canConnect,
    error,
    find,
    loading: isPending,
    manageable,
    memberships,
    rows,
    visible: data.tunnels.length > 0,
  }
}

export type TunnelRoutes = ReturnType<typeof useTunnelRoutes>

/** Makes a name the instance's primary address, or removes an alias. */
export function useTunnelRouteActions(routes: TunnelRoutes) {
  const primary = useMakeTunnelNamePrimary()
  const aliases = useTunnelAliases()
  const { find } = routes
  const makePrimary = React.useCallback(
    (rowId: string) => {
      const route = find(rowId)
      if (route) primary.mutate(route.name)
    },
    [find, primary]
  )
  const removeAlias = React.useCallback(
    (rowId: string) => {
      const route = find(rowId)
      if (route && !route.name.generated) aliases.remove.mutate(route.name)
    },
    [aliases.remove, find]
  )
  return { makePrimary, removeAlias }
}

/** The tunnel a name typed is in, and its label there. */
function parseTunnelName(
  typed: string,
  tunnels: ReadonlyArray<TunnelOverview>
): { domain: string; label: string; tunnel: TunnelOverview } | null {
  const host = normalizeHostname(typed)
  let found: { domain: string; label: string; tunnel: TunnelOverview } | null =
    null
  for (const tunnel of tunnels)
    for (const domain of tunnel.domains)
      if (
        host.endsWith(`.${domain}`) &&
        (!found || domain.length > found.domain.length)
      )
        found = {
          domain,
          label: host.slice(0, -(domain.length + 1)),
          tunnel,
        }
  return found
}

function bound(tunnel: TunnelOverview, member: TunnelMemberRef): boolean {
  return tunnel.bindings.some(
    (binding) =>
      binding.memberId === member.memberId && binding.relayId === member.relayId
  )
}

/**
 * The Tunnel form: a name under a tunnel's domain. Its first in a tunnel
 * connects it there; any after that is an alias.
 */
export function TunnelPane({
  editing,
  instance,
  members,
  routes,
  start,
  onCancel,
  onDone,
}: {
  /** The generated name being renamed. */
  editing: TunnelRoute | null
  instance: TargetInstance
  members: ReadonlyArray<TunnelMember>
  routes: TunnelRoutes
  /** The name it starts with, such as one the rail's picker made. */
  start: string
  onCancel: () => void
  onDone: () => void
}) {
  const connection = useTunnelConnection()
  const aliases = useTunnelAliases()
  const rename = useTunnelRename()
  const [name, setName] = React.useState(
    editing ? wholeName(editing.name) : start
  )
  const [service, setService] = React.useState(
    editing?.member.service ?? members[0]?.service ?? null
  )
  const [error, setError] = React.useState<string | null>(null)
  const [pending, setPending] = React.useState(false)
  const member =
    editing?.member ??
    members.find((candidate) => candidate.service === service) ??
    members[0]
  const tunnels = editing ? [editing.tunnel] : routes.manageable
  const parsed = parseTunnelName(name, tunnels)
  const [https, setHttps] = React.useState(false)
  const [port, setPort] = React.useState("80")
  const canProxy =
    !editing && member?.service && !(parsed && bound(parsed.tunnel, member))
  const privateWeb = canProxy && https
  const fallback = tunnelLabel(instance.name, member?.service ?? null)
  const suggestions = React.useMemo(() => {
    const suffixes: Array<DomainSuffix> = tunnels.flatMap((tunnel) =>
      (editing ? tunnel.domains.slice(0, 1) : tunnel.domains).map((domain) => ({
        empty: `${fallback}.${domain}`,
        note: tunnel.name,
        suffix: domain,
        tunnel: true,
      }))
    )
    return completeDomain(name, suffixes)
    // `tunnels` is made anew each render from what these hold.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [editing, fallback, name, routes.manageable])

  const submit = async () => {
    if (!member) return
    const example = tunnels[0]
      ? `${fallback}.${tunnels[0].domains[0]}`
      : "name.tunnel"
    if (!parsed || !/^[a-z0-9-]+(\.[a-z0-9-]+)*$/u.test(parsed.label)) {
      setError(
        tunnels.length === 0
          ? "There's no tunnel you can add names to."
          : `Enter a name under a tunnel's domain, such as ${example}.`
      )
      return
    }
    if (privateWeb && !validPort(Number(port))) {
      setError("Enter the App’s HTTP port from 1 to 65535.")
      return
    }
    const { domain, label, tunnel } = parsed
    const first = tunnel.domains[0]
    const plain = domain === first && !label.includes(".")
    setError(null)
    setPending(true)
    const problem = await attempt(async () => {
      if (editing) {
        if (!plain) return `Its first name there is one word under .${first}.`
        if (label === editing.name.label) return null
        await rename.mutateAsync({ label, member, tunnel })
        return null
      }
      if (!tunnel.access.configure && (bound(tunnel, member) || !plain)) {
        return "Only a platform administrator can add aliases. Connect with a single name under the first TLD."
      }
      const alias = {
        domain,
        label,
        memberId: member.memberId,
        tunnelId: tunnel.id,
      }
      if (bound(tunnel, member)) {
        await aliases.add.mutateAsync(alias)
        return null
      }
      // Its first name there connects it; one that can't be the first
      // follows as an alias.
      await connection.mutateAsync({
        connected: true,
        ...(privateWeb ? { httpsPort: Number(port) } : {}),
        ...(plain ? { label } : {}),
        member,
        tunnel,
      })
      if (!plain) await aliases.add.mutateAsync(alias)
      return null
    }, "The name wasn't saved.")
    setPending(false)
    if (problem) setError(problem)
    else onDone()
  }

  return (
    <RoutePane
      editing={editing !== null}
      error={error}
      form="tunnel"
      pending={pending}
      onCancel={onCancel}
      onSubmit={() => void submit()}
    >
      <div className="grid gap-x-3 gap-y-4">
        <DomainField
          autoFocus
          badge={parsed?.tunnel.name ?? null}
          label="Name"
          placeholder={
            tunnels[0] ? `${fallback}.${tunnels[0].domains[0]}` : "name.tunnel"
          }
          suggestions={suggestions}
          value={name}
          onChange={(value) => {
            setError(null)
            setName(value)
          }}
        />
        {members.length > 1 ? (
          <TargetField
            disabled={editing !== null}
            instance={instance}
            service={member?.service ?? null}
            onService={setService}
          />
        ) : null}
        {canProxy ? (
          <div className="grid gap-2">
            <Toggle
              label="Private HTTPS only"
              checked={https}
              onCheckedChange={setHttps}
            />
            {https ? (
              <>
                <Field label="Internal HTTP port">
                  <PortInput value={port} onChange={setPort} />
                </Field>
                <p className="text-sm text-muted-foreground">
                  Trust the tunnel CA once on each device
                  {parsed ? (
                    <>
                      {" "}
                      with <code>kiln tunnel trust {parsed.tunnel.id}</code>
                    </>
                  ) : null}
                  .
                </p>
              </>
            ) : (
              <p className="text-sm text-muted-foreground">
                This connects every port to the tunnel.
              </p>
            )}
          </div>
        ) : null}
      </div>
    </RoutePane>
  )
}

/** Chooses a tunnel to connect to, from a picker its button opens. */
const TunnelPicker = React.memo(function TunnelPicker({
  children,
  connectedIds,
  relayId,
  relayName,
  tunnels,
  onSelect,
}: {
  // The button that opens it.
  children: React.ReactElement
  connectedIds: ReadonlySet<string>
  relayId: string
  relayName: string
  tunnels: ReadonlyArray<TunnelOverview>
  onSelect: (tunnel: TunnelOverview) => void
}) {
  const [open, setOpen] = React.useState(false)
  const items = React.useMemo(
    () =>
      tunnels.map((tunnel): InstancePickerItem => {
        const gateway = gatewayOf(tunnel, relayId)
        // Without a gateway there, connecting adds one, which needs the
        // tunnel's Tailscale login.
        const blocked = !gateway && tunnel.integration === null
        const meta = blocked
          ? "Needs its Tailscale login first"
          : gateway
            ? tunnel.domains.map((domain) => `.${domain}`).join(" ")
            : `Adds a gateway on ${relayName}`
        return {
          card: (
            <PickerCard
              icon={<TunnelKindIcon className="size-3.5" />}
              meta={meta}
              metaClassName=""
              name={tunnel.name}
            />
          ),
          disabled: blocked,
          identity: { id: tunnel.id, kind: "tunnel", relayId },
          key: tunnel.id,
          meta,
          name: tunnel.name,
          searchText: tunnel.domains.join(" "),
        }
      }),
    [relayId, relayName, tunnels]
  )
  return (
    <DrawerPopover open={open} onOpenChange={setOpen}>
      <DrawerPopoverTrigger asChild>{children}</DrawerPopoverTrigger>
      <DrawerPopoverContent
        title="Connect to a tunnel"
        align="end"
        className="w-[min(24rem,calc(100vw-2rem))] overflow-hidden p-0"
      >
        <InstancePickerContent
          ariaLabel="Tunnels"
          emptyMessage="No tunnels to connect to"
          favoritesFilter={false}
          filterBar={false}
          items={items}
          selectedKeys={connectedIds}
          onSelect={(item) => {
            const tunnel = tunnels.find(({ id }) => id === item.key)
            if (tunnel) onSelect(tunnel)
            setOpen(false)
          }}
        />
      </DrawerPopoverContent>
    </DrawerPopover>
  )
})

/** The tunnels the instance is in, in the rail, and connecting to another. */
export const TunnelsRailCard = React.memo(function TunnelsRailCard({
  member,
  routes,
  onAddIn,
  onDisconnect,
}: {
  /** Where it runs, for what connecting there takes. */
  member: Pick<TunnelMemberRef, "relayId" | "relayName">
  routes: TunnelRoutes
  onAddIn: (tunnel: TunnelOverview) => void
  onDisconnect: (membership: TunnelMembership) => void
}) {
  const { canConnect, manageable, memberships, visible } = routes
  const { data: canCreate = false } = useQuery({
    ...accessCapabilitiesQueryOptions(),
    select: (capabilities) => capabilities.canCreateTunnels,
  })
  const connectedIds = React.useMemo(
    () => new Set(memberships.map(({ tunnel }) => tunnel.id)),
    [memberships]
  )
  const several =
    new Set(memberships.map(({ member: one }) => one.memberId)).size > 1
  if (!visible && memberships.length === 0 && !canCreate) return null
  return (
    <RailCard
      action={
        canConnect && manageable.length > 0 ? (
          <TunnelPicker
            connectedIds={connectedIds}
            relayId={member.relayId}
            relayName={member.relayName}
            tunnels={manageable}
            onSelect={onAddIn}
          >
            <RailAddButton label="Connect to a tunnel" />
          </TunnelPicker>
        ) : canCreate && manageable.length === 0 ? (
          <Button
            asChild
            aria-label="Add a tunnel"
            className="-mr-1.5"
            size="icon-sm"
            title="Add a tunnel"
            variant="ghost"
          >
            <Link to="/infra/tunnels">
              <Plus />
            </Link>
          </Button>
        ) : null
      }
      icon={<TunnelKindIcon />}
      title="Tunnels"
    >
      {memberships.map((membership) => {
        const { address, member: one, tunnel } = membership
        const gateway = gatewayOf(tunnel, one.relayId)
        return (
          <RailItem
            key={`${tunnel.id}:${one.memberId}`}
            action={
              canConnect && tunnel.access.manage ? (
                <RailIconButton
                  label={`Disconnect from ${tunnel.name}`}
                  onClick={() => onDisconnect(membership)}
                >
                  <Unplug />
                </RailIconButton>
              ) : null
            }
            leading={
              <StatusDot
                status={
                  gateway
                    ? gatewayStatus(gateway)
                    : { label: "No gateway", tone: "neutral" }
                }
              />
            }
            name={
              several && one.service
                ? `${tunnel.name} · ${one.service}`
                : tunnel.name
            }
            note="Address pending"
            value={address || undefined}
          />
        )
      })}
    </RailCard>
  )
})

/** Asks before something leaves a tunnel, taking its names there with it. */
export function DisconnectTunnelDialog({
  membership,
  onOpenChange,
}: {
  membership: TunnelMembership
  onOpenChange: (open: boolean) => void
}) {
  const connection = useTunnelConnection()
  const { member, tunnel } = membership
  const last = !tunnel.bindings.some(
    (binding) =>
      binding.relayId === member.relayId && binding.memberId !== member.memberId
  )
  return (
    <ConfirmDialog
      action="Disconnect"
      error={null}
      pending={connection.isPending}
      title={`Disconnect from ${tunnel.name}?`}
      onConfirm={() =>
        connection.mutate(
          { connected: false, member, tunnel },
          { onSuccess: () => onOpenChange(false) }
        )
      }
      onOpenChange={onOpenChange}
    >
      {member.name} loses its names in {tunnel.name}
      {last
        ? `, and ${tunnel.name}'s gateway on ${member.relayName} is removed too.`
        : "."}
    </ConfirmDialog>
  )
}
