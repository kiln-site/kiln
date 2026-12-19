import * as React from "react"
import {
  useMutation,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query"
import { ArrowLeft, ArrowRight, Plus, Route } from "lucide-react"
import { useIsMobile } from "@workspace/ui/hooks/use-mobile"
import { Badge } from "@workspace/ui/components/badge"
import { Button } from "@workspace/ui/components/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@workspace/ui/components/dialog"
import { Input } from "@workspace/ui/components/input"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@workspace/ui/components/select"

import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@workspace/ui/components/tooltip"
import { cn } from "@workspace/ui/lib/utils"
import { CloudflareLogo } from "@/components/brand-logos"
import { DataTableWorkspace } from "@/components/data-table-workspace"
import {
  ConnectionRoutesTable,
  RouteIssue,
  type ConnectionRouteRow,
} from "@/components/relay/relay-connection-routes-table"
import { InfoHint, InfoSection } from "@/components/info-page"
import { MapViewport } from "@/components/infra-map-canvas"
import { ConnectionMapNode } from "@/components/overview-map-cards"
import {
  invalidateRelayRuntimeQueries,
  showRelayError,
  updateRelayCache,
} from "@/components/relay/relay-actions"
import { useRelayPermission } from "@/components/relay/relay-settings"
import { useRelayWorkspace } from "@/components/relay/relay-workspace-context"
import {
  hearthEdgeQueryOptions,
  queryKeys,
  relayControlDialQueryOptions,
} from "@/lib/query-options"
import { relayAddress } from "@/lib/relay-route"
import {
  availableRoutes,
  direction,
  relayRoutesSchema,
  maxControlRoutes,
  routeAddress,
  routeFilter,
  type ControlRoute,
  type DirectionFilter,
} from "@/lib/relay-routes"
import { updateRelay, type getRelayConnection } from "@/server/relays"

type Connection = Awaited<ReturnType<typeof getRelayConnection>>
function network(hostname: string) {
  if (hostname.endsWith(".ts.net") || /^\[fd7a:115c:a1e0:/iu.test(hostname))
    return "Tailscale"
  if (/^100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./u.test(hostname))
    return "Tailscale / CGNAT"
  return null
}

function edgeOf(r: ControlRoute, data: Connection) {
  return data.active?.id === r.id
    ? data.active.cloudflare
    : data.checks[r.id]?.cloudflare
}

function issueDetail(
  issue: string,
  cloud: string | null | undefined,
  route: ControlRoute,
  data: Connection
) {
  if (route.id === "relay") {
    if (issue === "DNS failed")
      return "The Relay couldn’t resolve Hearth’s hostname. Check DNS on the Relay."
    if (issue === "TLS failed")
      return "The Relay couldn’t verify Hearth’s TLS connection. Check the hostname and certificate."
    if (data.dialOut && network(new URL(data.dialOut).hostname))
      return "The Relay couldn’t reach Hearth. Check Tailscale access rules from the Relay to Hearth and the destination port."
    return "The Relay couldn’t reach Hearth. Check outbound access and Hearth’s listener port."
  }
  if (cloud && issue === "HTTP 521") {
    const direct = URL.parse(data.dialIn)
    if (
      direct &&
      data.active?.id === "hearth" &&
      "hostname" in route &&
      direct.port &&
      Number(direct.port) !== route.port
    )
      return (
        "Cloudflare couldn’t reach the origin. This route uses port " +
        route.port +
        " and the working direct route uses " +
        direct.port +
        ". Check Cloudflare’s origin port and firewall access."
      )
    return "Cloudflare couldn’t connect to the origin. Check the listener port and firewall."
  }
  if (cloud && issue === "HTTP 522")
    return "Cloudflare timed out reaching the origin. Check its address and firewall."
  if (cloud && (issue === "HTTP 525" || issue === "HTTP 526"))
    return "Check the TLS certificate on the origin and Cloudflare’s SSL settings."
  if (issue === "DNS failed")
    return "Hearth couldn’t resolve this hostname. Check the DNS record."
  if (issue === "TLS failed")
    return "Check the endpoint’s TLS certificate, hostname and expiry."
  if (issue === "Auth failed")
    return "The connection opened but the Relay didn’t authenticate. Check the pairing."
  if (issue.startsWith("HTTP"))
    return "The endpoint didn’t accept the WebSocket upgrade. Check the proxy path and access rules."
  return "Hearth couldn’t reach this endpoint. Check the address, port and firewall."
}

const names = { hearth: "Dial in", relay: "Dial out" }
const filters = {
  both: "Both directions",
  hearth: "Dial in only",
  relay: "Dial out only",
}

function path(route: ControlRoute, data: Connection) {
  return routeAddress(route, data.dialIn, data.dialOut)
}
function latency(data: Connection) {
  const ms = data.active?.latencyMs
  return ms == null ? null : ms < 1 ? "<1 ms" : ms + " ms"
}

export function RelayConnectionsPage() {
  const { relay } = useRelayWorkspace()
  return <RouteEditor key={relay.id} />
}

function RouteEditor() {
  const { relay } = useRelayWorkspace()
  const { data, isRefetchError, error, refetch } = useSuspenseQuery(
    relayControlDialQueryOptions(relay.id)
  )
  const canEdit = useRelayPermission(relay.id, "relay.configure")
  const client = useQueryClient()
  const [adding, setAdding] = React.useState(false)
  const [hover, setHover] = React.useState<string | null>(null)
  const [selected, select] = React.useState<string | null>(null)
  const save = useMutation({
    mutationFn: ({
      routes,
      filter,
    }: {
      routes: ControlRoute[]
      filter: DirectionFilter
    }) => {
      const [first] = availableRoutes(routes, filter)
      if (!first) throw new Error("Keep at least one allowed route enabled.")
      return updateRelay({
        data: {
          id: relay.id,
          controlDial: direction(first),
          controlFallback: filter === "both",
          controlRoutes: routes,
        },
      })
    },
    onSuccess: async (updated) => {
      updateRelayCache(client, [updated])
      await Promise.all([
        client.invalidateQueries({
          queryKey: queryKeys.relayControlDial(relay.id),
        }),
        invalidateRelayRuntimeQueries(client),
      ])
    },
    onError: (error) =>
      showRelayError(error, "Could not save connection routes"),
  })
  const { routes, filter } = save.isPending
    ? save.variables
    : { routes: relay.controlRoutes, filter: routeFilter(relay) }
  const editable = canEdit && !save.isPending
  const { mutate } = save
  const updateRoutes = React.useCallback(
    (routes: ControlRoute[]) => {
      mutate({ filter, routes })
    },
    [mutate, filter]
  )
  const rows = React.useMemo<ConnectionRouteRow[]>(() => {
    const order = availableRoutes(routes, filter)
    const first = order[0]
    return routes.map((route) => {
      const live = data.active?.id === route.id
      const blocked = filter !== "both" && direction(route) !== filter
      const issue =
        !live && !blocked && route.enabled ? data.checks[route.id]?.issue : null
      const address = path(route, data)
      const url = address ? URL.parse(address) : null
      const cloud = edgeOf(route, data)
      const status = blocked
        ? "Policy blocked"
        : !route.enabled
          ? "Disabled"
          : !url
            ? "Unavailable"
            : live
              ? first === route
                ? "Active"
                : "Active fallback"
              : (issue ?? (first === route ? "Preferred" : "Fallback"))
      return {
        route,
        live,
        blocked,
        cloud,
        status,
        address,
        endpoint: url
          ? url.hostname +
            ":" +
            (url.port || (url.protocol === "wss:" ? "443" : "80"))
          : "No Hearth URL",
        network: url && network(url.hostname),
        latency: live ? latency(data) : null,
        detail: issue ? issueDetail(issue, cloud, route, data) : null,
        last: order.length === 1 && first === route,
      }
    })
  }, [routes, filter, data])
  const toggle = (id: string) => select(selected === id ? null : id)
  const focus = rows.some(({ route }) => route.id === (hover ?? selected))
    ? (hover ?? selected)
    : null
  return (
    <section className="min-h-0 flex-1 overflow-hidden bg-card">
      <div className="mx-auto flex h-full w-full max-w-[90rem] flex-col gap-4 p-3 sm:p-5">
        <RouteMap
          data={data}
          rows={rows}
          focus={focus}
          selected={selected}
          setHover={setHover}
          toggle={toggle}
          isRefetchError={isRefetchError}
        />
        <DataTableWorkspace
          toolbar={
            <InfoSection
              className="shrink-0 border-x-0 border-t-0"
              title="Route priority"
              status={
                <InfoHint
                  label="About route priority"
                  title="How routes connect"
                >
                  <p>
                    Hearth tries enabled dial-in addresses in order. At the
                    dial-out step, Hearth waits up to eight seconds once per
                    outage. The Relay can still connect after that wait.
                  </p>
                  <p>
                    Direction rules control which connections Hearth opens or
                    accepts. They don’t close listening ports or hide Hearth’s
                    IP.
                  </p>
                </InfoHint>
              }
              icon={<Route />}
              action={
                <>
                  {canEdit && data.canRestrict ? (
                    <Select
                      value={filter}
                      onValueChange={(value) =>
                        save.mutate({
                          routes,
                          filter: value as DirectionFilter,
                        })
                      }
                      disabled={!editable}
                    >
                      <SelectTrigger
                        className="w-44 whitespace-nowrap"
                        aria-label="Allowed directions"
                      >
                        <SelectValue>{filters[filter]}</SelectValue>
                      </SelectTrigger>
                      <SelectContent className="min-w-48 whitespace-nowrap">
                        {(["both", "hearth", "relay"] as const).map((value) => (
                          <SelectItem key={value} value={value}>
                            {filters[value]}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  ) : (
                    <Badge variant="outline">{filters[filter]}</Badge>
                  )}
                  {canEdit && (
                    <Button
                      size="sm"
                      disabled={
                        !editable ||
                        routes.length >= maxControlRoutes ||
                        filter === "relay"
                      }
                      onClick={() => setAdding(true)}
                    >
                      <Plus />
                      Add route
                    </Button>
                  )}
                </>
              }
            />
          }
        >
          <ConnectionRoutesTable
            rows={rows}
            editable={editable}
            canEdit={canEdit}
            selected={selected}
            focus={focus}
            setHover={setHover}
            update={updateRoutes}
            error={error}
            retry={refetch}
          />
        </DataTableWorkspace>
        {adding && (
          <AddRoute
            data={data}
            routes={routes}
            onClose={() => setAdding(false)}
            add={(route) => {
              updateRoutes([...routes, route])
              setAdding(false)
              select(route.id)
            }}
          />
        )}
      </div>
    </section>
  )
}

function AddRoute({
  data,
  routes,
  onClose,
  add,
}: {
  data: Connection
  routes: ControlRoute[]
  onClose: () => void
  add: (route: ControlRoute) => void
}) {
  const [error, setError] = React.useState("")
  const { relay } = useRelayWorkspace()
  const primary = URL.parse(data.dialIn)
  const browser = URL.parse(relay.browserOrigin)
  const [hostname, setHostname] = React.useState("")
  const [port, setPort] = React.useState(
    primary?.port || (primary?.protocol === "wss:" ? "443" : "80")
  )
  const candidates = new Set([
    primary?.hostname,
    browser?.protocol === "https:" ? browser.hostname : null,
    data.advertised.publicHost,
    data.advertised.host,
    ...routes.flatMap((r) =>
      edgeOf(r, data) ? [] : [data.checks[r.id]?.address]
    ),
  ])

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
    >
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Add dial-in route</DialogTitle>
          <DialogDescription>
            Use a TLS endpoint for this Relay or its proxy. Check the port and
            certificate before adding a discovered address.
          </DialogDescription>
        </DialogHeader>
        <form
          className="space-y-4"
          onSubmit={(event) => {
            event.preventDefault()
            const fields = new FormData(event.currentTarget)
            const parsed = relayRoutesSchema.safeParse([
              ...routes,
              {
                id: crypto.randomUUID(),
                enabled: true,
                hostname: fields.get("hostname"),
                port: Number(fields.get("port")),
              },
            ])
            if (!parsed.success) {
              setError(
                parsed.error.issues[0]?.message ?? "Enter a valid address."
              )
              return
            }
            const route = parsed.data.at(-1)!
            if (
              routes.some(
                (r) =>
                  path(r, data)?.toLowerCase() ===
                  path(route, data)?.toLowerCase()
              )
            ) {
              setError("That route already exists.")
              return
            }
            add(route)
          }}
        >
          <div className="grid max-h-44 gap-2 overflow-y-auto">
            <span className="type-label text-muted-foreground">
              Discovered addresses
            </span>
            {[...candidates].map((host) => {
              if (!host) return null
              const configured = routes.some(
                (r) =>
                  r.id !== "relay" &&
                  ("hostname" in r ? r.hostname : primary?.hostname) === host
              )
              return (
                <Button
                  type="button"
                  key={host}
                  variant="outline"
                  className="h-auto min-w-0 justify-between gap-2 py-2 text-left"
                  onClick={() => {
                    setHostname(host)
                    setPort(
                      host === browser?.hostname && host !== primary?.hostname
                        ? browser.port || "443"
                        : primary?.port || "443"
                    )
                    setError("")
                  }}
                >
                  <span className="min-w-0 truncate font-mono text-xs">
                    {host}
                  </span>
                  <span className="type-meta text-muted-foreground">
                    {network(host) ??
                      (configured ? "Configured" : "Advertised")}
                  </span>
                </Button>
              )
            })}
          </div>
          <div className="flex gap-3">
            <label className="flex min-w-0 flex-1 flex-col gap-2 text-sm">
              Hostname or IP
              <Input
                name="hostname"
                value={hostname}
                onChange={(event) => setHostname(event.target.value)}
                placeholder="relay.example.com"
                autoFocus
                required
              />
            </label>
            <label className="flex w-24 flex-col gap-2 text-sm">
              Port
              <Input
                name="port"
                type="number"
                value={port}
                onChange={(event) => setPort(event.target.value)}
                min={1}
                max={65535}
                required
              />
            </label>
          </div>
          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit">Add route</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

function ControlStatus({
  data,
  stale,
  hasRouteIssue,
}: {
  data: Connection
  stale: boolean
  hasRouteIssue: boolean
}) {
  if (stale)
    return (
      <RouteIssue
        issue="Unknown"
        detail="Couldn’t refresh the connection. Showing the last known status."
      />
    )
  if (!data.active && data.state.lastError && !hasRouteIssue)
    return <RouteIssue issue="Disconnected" detail={data.state.lastError} />
  return (
    <span className="font-medium text-foreground">
      {data.active
        ? "Connected"
        : data.state.status === "connecting"
          ? "Connecting"
          : "Disconnected"}
    </span>
  )
}

function RouteMap({
  data,
  rows,
  focus,
  selected,
  setHover,
  toggle,
  isRefetchError,
}: {
  data: Connection
  rows: ConnectionRouteRow[]
  focus: string | null
  selected: string | null
  setHover: (id: string | null) => void
  toggle: (id: string) => void
  isRefetchError: boolean
}) {
  const { relay } = useRelayWorkspace()
  const { data: edge } = useSuspenseQuery(hearthEdgeQueryOptions())
  const compact = useIsMobile()
  const active = data.active
  const chosen = rows.find(
    ({ route }) => route.id === (focus ?? active?.id)
  )?.route
  const height = compact ? 256 : Math.max(96, rows.length * 34)
  return (
    <div
      className="flex min-h-0 min-w-0 shrink-0 flex-col"
      style={{
        height: compact ? 320 : 208,
        maxHeight: "min(45%, max(0px, 100% - 11rem))",
      }}
    >
      <MapViewport
        fitKey={relay.id + ":" + height}
        width={compact ? 288 : 970}
        height={height}
      >
        <ConnectionMapNode
          kind="kiln"
          rect={{
            x: 28,
            y: compact ? 0 : (height - 96) / 2,
            width: compact ? 260 : 288,
            height: 96,
          }}
          name="Hearth"
          address={data.dialOut ? new URL(data.dialOut).host : edge.host}
        >
          <span>Control connection</span>
          <ControlStatus
            data={data}
            stale={isRefetchError}
            hasRouteIssue={rows.some((row) => !!row.detail)}
          />
        </ConnectionMapNode>
        <ConnectionMapNode
          kind="relay"
          rect={{
            x: compact ? 28 : 664,
            y: compact ? height - 96 : (height - 96) / 2,
            width: compact ? 260 : 288,
            height: 96,
          }}
          name={relay.name}
          address={
            chosen && "hostname" in chosen
              ? chosen.hostname + ":" + chosen.port
              : relayAddress(relay)
          }
        >
          <span className="font-mono">{relay.id}</span>
          <span className="tabular-nums">{latency(data)}</span>
        </ConnectionMapNode>
        {rows.map(
          (
            { route: r, live, blocked, detail, status, cloud, address },
            index
          ) => {
            const highlight = focus === r.id
            const Arrow = r.id === "relay" ? ArrowLeft : ArrowRight
            return (
              <Tooltip key={r.id}>
                <TooltipTrigger asChild>
                  <button
                    data-map-control=""
                    type="button"
                    aria-label={
                      "Route " + (index + 1) + " · " + names[direction(r)]
                    }
                    aria-pressed={selected === r.id}
                    onClick={() => toggle(r.id)}
                    onFocus={() => setHover(r.id)}
                    onBlur={() => setHover(null)}
                    onMouseEnter={() => setHover(r.id)}
                    onMouseLeave={() => setHover(null)}
                    className={cn(
                      "absolute flex h-8 cursor-pointer items-center justify-center text-muted-foreground transition-opacity outline-none focus-visible:ring-2 focus-visible:ring-ring",
                      live && "text-emerald-500 light:text-emerald-700",
                      !live && (blocked || !r.enabled) && "opacity-50",
                      focus && !highlight && "opacity-35",
                      highlight && "text-primary-ink opacity-100",
                      detail && "text-destructive"
                    )}
                    style={
                      compact
                        ? {
                            left: 28 + (index * 260) / rows.length,
                            width: 260 / rows.length,
                            top: 96,
                            height: 64,
                          }
                        : {
                            left: 316,
                            width: 348,
                            top:
                              height / 2 +
                              (index - (rows.length - 1) / 2) * 34 -
                              16,
                          }
                    }
                  >
                    <span
                      className={cn(
                        "absolute border-current",
                        compact ? "inset-y-0 border-l" : "inset-x-0 border-t",
                        live
                          ? compact
                            ? "border-l-2"
                            : "border-t-2"
                          : "border-dashed"
                      )}
                    />
                    <span
                      className={cn(
                        "relative inline-flex h-6 items-center gap-2 rounded-none border bg-card px-2.5 text-xs font-medium",
                        (highlight || live || detail) && "border-current"
                      )}
                    >
                      {index + 1}
                      {(!compact || rows.length <= 2) && (
                        <> · {names[direction(r)]}</>
                      )}
                      <Arrow
                        className={cn(
                          "size-3.5",
                          compact && "rotate-90",
                          compact && rows.length > 4 && "hidden"
                        )}
                      />
                    </span>
                    {cloud && (!compact || rows.length <= 4) && (
                      <span
                        className={cn(
                          "relative inline-flex h-6 items-center gap-1 border bg-card px-2 text-xs",
                          compact ? "absolute top-0" : "ml-6"
                        )}
                      >
                        <CloudflareLogo className="size-4" />
                        {!compact && <>Cloudflare · {cloud}</>}
                      </span>
                    )}
                  </button>
                </TooltipTrigger>
                <TooltipContent className="flex-col items-start break-all">
                  <div>
                    {status}
                    {live && latency(data) ? " · " + latency(data) : ""}
                  </div>
                  <div className="font-mono">{address}</div>
                  {cloud && <div>Cloudflare · {cloud}</div>}
                  {detail && <div>{detail}</div>}
                </TooltipContent>
              </Tooltip>
            )
          }
        )}
      </MapViewport>
    </div>
  )
}
