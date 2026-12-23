import * as React from "react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { relayInstanceWebRouteInputSchema } from "@workspace/contracts/relay-web-routes"
import {
  primaryWebRoute,
  webRouteHostnames,
  webRouteUrl,
  wwwCounterpart,
} from "@workspace/contracts/web-routes"
import type {
  RelayInstanceWebRoute,
  RelayInstanceWebRouteInput,
} from "@workspace/contracts"

import { Input } from "@workspace/ui/components/input"
import { dismissToast, showToast } from "@workspace/ui/components/sonner"
import { Switch } from "@workspace/ui/components/switch"

import type { IdentityStatusPresentation } from "@/components/identity-name"
import { InfoFact, InfoHint } from "@/components/info-page"
import {
  completeDomain,
  DomainField,
  Field,
  normalizeHostname,
  PortInput,
  type DomainSuffix,
} from "@/components/network/fields"
import {
  attempt,
  errorText,
  LabelField,
  RoutePane,
} from "@/components/network/route-dialog"
import type { RouteRow } from "@/components/network/routes-table"
import {
  TargetField,
  type PortTarget,
  type RedirectTarget,
  type TargetInstance,
} from "@/components/network/target-field"
import {
  WebOptions,
  type WebOptionValues,
} from "@/components/network/web-options"
import {
  certificatePresentation,
  useCheckWebCertificate,
} from "@/components/web-certificate-status"
import { notALoginField } from "@/lib/not-a-login-field"
import {
  queryKeys,
  resourceWebHostnamesQueryOptions,
  webRoutesQueryOptions,
} from "@/lib/query-options"
import {
  compressWebRoutes,
  createWebRoute,
  deleteWebRoute,
  saveWebRoute,
} from "@/server/domains"
import type {
  ResourceWebHostname,
  ResourceWebHostnames,
  SaveWebRouteInput,
  WebHostnameCertificate,
} from "@/server/domains"

// A game server's or an App's websites: domains Kiln's proxy serves over
// HTTPS, as rows of the Routes table, and the Domain form that adds them.

export interface WebRouteResource {
  relayId: string
  resourceId: string
  resourceType: "app" | "instance"
}

const routePrefix = "route:"
const heldPrefix = "held:"
/** A redirect that leads somewhere other than one of the instance's routes. */
const elsewhere = "elsewhere"

/** What an edit changes of a route; the rest stays as it's saved then. */
type RouteEdit = SaveWebRouteInput["change"]

/**
 * One change to an instance's routes, as the page asks it: each runs its
 * own operation, which reads the routes once it holds them.
 */
type RouteChange =
  | {
      kind: "add"
      /** Where Undo puts a removed route back; after the rest otherwise. */
      position?: number
      proxied?: boolean
      route: RelayInstanceWebRouteInput
      /** Whether the route Undo puts back went through Cloudflare's proxy. */
      wasProxied?: boolean
    }
  | {
      change: RouteEdit
      id: string
      kind: "update"
      /** The route as the edit leaves it, for the table while it saves. */
      route: RelayInstanceWebRouteInput
    }
  | { id: string; kind: "remove" }
  | {
      /** Every route it serves, but one its App's Kiln file holds. */
      compress: boolean
      held: boolean
      kind: "compress"
    }

export function isWebRouteRow(id: string): boolean {
  return id.startsWith(routePrefix)
}

export function isHeldRow(id: string): boolean {
  return id.startsWith(heldPrefix)
}

function routeAddress(route: Pick<RelayInstanceWebRoute, "hostname" | "path">) {
  return `${route.hostname}${route.path ?? ""}`
}

// Two URLs for the same place, as a browser would read them: a bare host
// and one with its lone slash are one place, and anything after that is
// compared as written.
function sameUrl(left: string, right: string): boolean {
  const read = (value: string) =>
    URL.canParse(value) ? new URL(value).href : value
  return read(left) === read(right)
}

// A URL as it reads: all of it, less the lone slash after a bare origin,
// which is the same place either way.
function shownUrl(value: string): string {
  if (!URL.canParse(value)) return value
  const { origin } = new URL(value)
  return value === `${origin}/` ? origin : value
}

/** What it takes to check a row's status again. */
export type RouteCheck =
  | { hostname: string; kind: "certificate" }
  | { hostname: ResourceWebHostname; kind: "adopt" }

const certificateSeverity = (certificate: WebHostnameCertificate) =>
  certificate.failed ? (certificate.waitingFor === "certificate" ? 3 : 2) : 1

/**
 * How a name stands: its certificate first, then its DNS record, and
 * `live` once nothing is in the way.
 */
export function hostnameStatus(
  hostnames: ReadonlyArray<string>,
  names: ResourceWebHostnames | undefined,
  live: IdentityStatusPresentation
): { check: RouteCheck | null; status: IdentityStatusPresentation } {
  const waiting = (names?.certificates ?? [])
    .filter((certificate) => hostnames.includes(certificate.hostname))
    .sort(
      (left, right) => certificateSeverity(right) - certificateSeverity(left)
    )[0]
  const record = names?.hostnames.find((row) => row.hostname === hostnames[0])
  // A record Kiln can take over comes first: until it points here, no
  // certificate check will pass.
  const adoptable = record?.status === "external" && record.canAdopt
  if (waiting && names && !adoptable)
    return {
      check: names.canChange
        ? { hostname: waiting.hostname, kind: "certificate" }
        : null,
      status: certificatePresentation(waiting, names.canChange),
    }
  switch (record?.status) {
    case "pending":
      return {
        check: null,
        status: { label: "Creating DNS", pulse: true, tone: "info" },
      }
    case "external":
      return {
        check: record.canAdopt ? { hostname: record, kind: "adopt" } : null,
        status: {
          detail: `A DNS record Kiln didn't make is already there.${
            record.canAdopt ? "\nClick to let Kiln manage it." : ""
          }`,
          label: "Existing record",
          tone: "warning",
        },
      }
    case "removing":
      return {
        check: null,
        status: {
          detail: record.lastError ?? undefined,
          label: "DNS delete failed",
          tone: "danger",
        },
      }
    case "error":
      return {
        check: null,
        status: {
          detail: record.lastError ?? undefined,
          label: "DNS error",
          tone: "danger",
        },
      }
    default:
      return { check: null, status: live }
  }
}

/** Whether Cloudflare proxies a name's record; null where it holds none. */
export function hostnameProxied(
  hostname: string,
  names: ResourceWebHostnames | undefined
): boolean | null {
  const record = names?.hostnames.find((row) => row.hostname === hostname)
  return record && record.status !== "external" ? record.proxied : null
}

export function useWebRoutes(
  resource: WebRouteResource,
  {
    canWrite,
    defaultService,
    enabled,
    kind,
    primary,
  }: {
    canWrite: boolean
    /** The service an App's route reaches when it names none. */
    defaultService: string
    enabled: boolean
    kind: "app" | "server"
    /** Whether a website can be the instance's primary address. */
    primary: boolean
  }
) {
  const queryClient = useQueryClient()
  const { relayId, resourceId, resourceType } = resource
  const state = useQuery({
    ...webRoutesQueryOptions(resource),
    enabled,
  })
  const names = useQuery({
    ...resourceWebHostnamesQueryOptions(relayId, resourceType, resourceId),
    enabled,
  })
  const save = useMutation({
    mutationFn: (change: RouteChange) => {
      const of = { relayId, resourceId, resourceType }
      switch (change.kind) {
        case "add":
          return createWebRoute({
            data: {
              ...of,
              route: change.route,
              ...(change.position === undefined
                ? {}
                : { position: change.position }),
              ...(change.proxied === undefined
                ? {}
                : { proxied: change.proxied }),
              ...(change.wasProxied === undefined
                ? {}
                : { wasProxied: change.wasProxied }),
            },
          })
        case "update":
          return saveWebRoute({
            data: { ...of, change: change.change, id: change.id },
          })
        case "remove":
          return deleteWebRoute({ data: { ...of, id: change.id } })
        case "compress":
          return compressWebRoutes({
            data: { ...of, compress: change.compress },
          })
      }
    },
    onSuccess: (next) => {
      queryClient.setQueryData(
        queryKeys.relay.webRoutes(relayId, resourceId),
        next
      )
      return queryClient.invalidateQueries({
        queryKey: queryKeys.domains.hostnames(
          relayId,
          resourceType,
          resourceId
        ),
      })
    },
  })
  const { check: checkCertificate } = useCheckWebCertificate(resource)

  const saved = state.data?.routes
  const pendingApply = state.data?.status === "pending_restart"
  // While a change saves, the table shows what was asked for, and the
  // route it changes is busy.
  const asked = save.isPending ? save.variables : undefined
  const shown = React.useMemo(():
    | ReadonlyArray<RelayInstanceWebRouteInput>
    | undefined => {
    if (!saved || !asked) return saved
    switch (asked.kind) {
      case "add": {
        const at = Math.min(asked.position ?? saved.length, saved.length)
        return [...saved.slice(0, at), asked.route, ...saved.slice(at)]
      }
      case "update":
        return saved.map((route) =>
          route.id === asked.id ? { ...asked.route, id: route.id } : route
        )
      case "remove":
        return saved.filter((route) => route.id !== asked.id)
      case "compress":
        return saved.map((route) =>
          switchesCompression(route, asked.held)
            ? { ...route, compress: asked.compress }
            : route
        )
    }
  }, [asked, saved])
  const busyId =
    asked?.kind === "update"
      ? asked.id
      : asked?.kind === "add"
        ? asked.route.id
        : undefined
  const primaryRoute =
    primary && saved && !state.data?.primaryTunnelName
      ? primaryWebRoute(saved, state.data?.primaryRouteId ?? null)
      : null
  // One change at a time, so the table shows each as it saves.
  const idle = canWrite && saved !== undefined && !save.isPending
  const { checks, rows } = React.useMemo(() => {
    const found = new Map<string, RouteCheck>()
    const list: Array<RouteRow> = []
    if (!shown) return { checks: found, rows: list }
    const live: IdentityStatusPresentation =
      state.data?.status === "pending_restart"
        ? {
            detail: state.data.message,
            label: kind === "app" ? "Pending deploy" : "Pending restart",
            tone: "warning",
          }
        : state.data?.status === "blocked"
          ? {
              detail: state.data.message,
              label: "Unavailable",
              tone: "danger",
            }
          : { label: "Live", tone: "success" }
    shown.forEach((route, index) => {
      const id = route.id
        ? `${routePrefix}${route.id}`
        : `${routePrefix}new-${index}`
      const address = `${route.hostname}${route.path ?? ""}`
      const counterpart = wwwCounterpart(route.hostname)
      const target = route.redirect
        ? shown.find(
            (candidate) =>
              candidate.redirect === null &&
              sameUrl(webRouteUrl(candidate), route.redirect?.to ?? "")
          )
        : undefined
      const { check: rowCheck, status } = hostnameStatus(
        webRouteHostnames(route),
        names.data,
        live
      )
      if (rowCheck) found.set(id, rowCheck)
      list.push({
        address,
        busy: route.id === undefined || route.id === busyId,
        checks: rowCheck !== null,
        destination: route.redirect
          ? `→ ${target ? routeAddress(target) : shownUrl(route.redirect.to)}`
          : kind === "app"
            ? `${route.service ?? defaultService}:${route.targetPort}`
            : `Port ${route.targetPort}`,
        destinationCopy: route.redirect
          ? route.redirect.to
          : kind === "app"
            ? `${route.service ?? defaultService}:${route.targetPort}`
            : String(route.targetPort),
        canMakePrimary: idle,
        edit: idle && route.id !== undefined,
        id,
        kind: "domain",
        ...(route.kilnFile ? { kilnFile: true as const } : {}),
        label: [
          route.name,
          counterpart && route.www === "serve" ? `also ${counterpart}` : "",
          counterpart && route.www === "redirect"
            ? `${counterpart} redirects here`
            : "",
        ]
          .filter(Boolean)
          .join(" · "),
        primary:
          primary && route.redirect === null
            ? primaryRoute !== null && primaryRoute?.id === route.id
            : null,
        proxied: hostnameProxied(route.hostname, names.data),
        remove:
          idle && route.id !== undefined
            ? { disconnects: false, label: `Remove ${address}` }
            : null,
        removeBlocked: null,
        status,
        type: "HTTPS",
      })
    })
    // A name it holds that nothing serves yet, such as a new App's own.
    const served = new Set(shown.flatMap((route) => webRouteHostnames(route)))
    for (const held of names.data?.hostnames ?? []) {
      if (!held.generated || held.status === "removing") continue
      if (served.has(held.hostname)) continue
      const id = `${heldPrefix}${held.id}`
      const { check: rowCheck } = hostnameStatus(
        [held.hostname],
        names.data,
        live
      )
      if (rowCheck) found.set(id, rowCheck)
      list.push({
        address: held.hostname,
        busy: false,
        checks: false,
        destination: "Not pointed anywhere",
        destinationCopy: null,
        edit: idle,
        id,
        kind: "domain",
        label: "",
        primary: null,
        proxied: hostnameProxied(held.hostname, names.data),
        remove:
          idle && held.canRelease
            ? { disconnects: false, label: `Delete ${held.hostname}` }
            : null,
        removeBlocked: null,
        status: { label: "Not routed", tone: "neutral" },
        type: "HTTPS",
      })
    }
    return { checks: found, rows: list }
  }, [
    busyId,
    defaultService,
    idle,
    kind,
    names.data,
    primary,
    primaryRoute,
    shown,
    state.data?.message,
    state.data?.status,
  ])

  const findRoute = React.useCallback(
    (rowId: string) =>
      saved?.find((route) => `${routePrefix}${route.id}` === rowId) ?? null,
    [saved]
  )
  const findHeld = React.useCallback(
    (rowId: string) =>
      names.data?.hostnames.find(
        (held) => `${heldPrefix}${held.id}` === rowId
      ) ?? null,
    [names.data]
  )
  const { mutate: changeRoutes } = save
  // Undo acts on the routes as they are when it's clicked, not as they were
  // when the toast appeared. Leaving the page takes its Undo away, since
  // the routes can change elsewhere after that.
  const latest = React.useRef({ pending: save.isPending, saved })
  React.useEffect(() => {
    latest.current = { pending: save.isPending, saved }
  }, [save.isPending, saved])
  const undoToasts = React.useRef(new Set<number | string>())
  React.useEffect(() => {
    const toasts = undoToasts.current
    return () => {
      for (const toast of toasts) dismissToast(toast)
      toasts.clear()
    }
  }, [])
  // No question asked: the toast that follows puts it back where it was,
  // added again with its ID, so an App's primary address is the one it was,
  // named or the first that serves, and saying whether it was proxied, since
  // its DNS record may be gone by then. Its operation decides what of that
  // it takes.
  const remove = React.useCallback(
    (rowId: string) => {
      const route = findRoute(rowId)
      if (!saved || !route) return
      const position = saved.indexOf(route)
      const wasProxied = hostnameProxied(route.hostname, names.data) === true
      const { kilnFile: _mark, ...restored } = route
      const restore = () => {
        const current = latest.current
        if (current.pending) {
          showToast({
            message: "Undo once the current change has saved",
            type: "warning",
          })
          return
        }
        if (current.saved?.some((candidate) => candidate.id === route.id))
          return
        changeRoutes(
          { kind: "add", position, route: restored, wasProxied },
          {
            onError: (cause) =>
              showToast({
                description: errorText(cause, ""),
                message: "Could not restore the domain",
                type: "error",
              }),
          }
        )
      }
      changeRoutes(
        { id: route.id, kind: "remove" },
        {
          onError: (cause) =>
            showToast({
              description: errorText(cause, ""),
              message: "Could not remove the domain",
              type: "error",
            }),
          onSuccess: () => {
            const toast = showToast({
              action: {
                label: "Undo",
                onClick: () => {
                  undoToasts.current.delete(toast)
                  restore()
                },
              },
              // Long enough to notice a mistaken removal.
              duration: 10_000,
              message: `Removed ${routeAddress(route)}`,
              onAutoClose: () => undoToasts.current.delete(toast),
              onDismiss: () => undoToasts.current.delete(toast),
            })
            undoToasts.current.add(toast)
          },
        }
      )
    },
    [changeRoutes, findRoute, names.data, saved]
  )
  const switchCompression = React.useCallback(
    (change: { compress: boolean; held: boolean }) =>
      changeRoutes(
        { ...change, kind: "compress" },
        {
          onError: (cause) =>
            showToast({
              description: errorText(cause, ""),
              message: "Could not change compression",
              type: "error",
            }),
        }
      ),
    [changeRoutes]
  )
  return {
    canChange: names.data?.canChange ?? false,
    checkCertificate,
    checks,
    // Either read failing leaves the table short of something.
    error: state.error ?? names.error,
    findHeld,
    findRoute,
    loading: enabled && (state.isPending || names.isPending),
    names: names.data,
    pendingApply,
    primaryTunnelName: state.data?.primaryTunnelName ?? null,
    remove,
    rows,
    change: save.mutateAsync,
    compresses: state.data?.compresses ?? false,
    idle,
    routes: shown,
    saved,
    saving: save.isPending,
    switchCompression,
  }
}

export type WebRoutes = ReturnType<typeof useWebRoutes>

// A redirect serves nothing to compress, and a route its App's Kiln file
// set changes only there.
const switchesCompression = (
  route: Pick<RelayInstanceWebRoute, "kilnFile" | "redirect">,
  held: boolean
) => route.redirect === null && !(held && route.kilnFile)

/**
 * The Network card's one switch for whether its web routes are compressed.
 * Each route has its own setting, so this only turns them all alike.
 */
export function CompressionFact({
  heldBy,
  web: { compresses, idle, routes, switchCompression },
}: {
  /** The Kiln file its App follows, when it follows one. */
  heldBy?: string | undefined
  web: WebRoutes
}) {
  const serving = routes?.filter((route) => route.redirect === null) ?? []
  if (!compresses || serving.length === 0) return null
  const held = heldBy !== undefined
  const switched = serving.filter((route) => switchesCompression(route, held))
  const count = serving.filter((route) => route.compress).length
  const checked = (switched.length > 0 ? switched : serving).every(
    (route) => route.compress
  )
  return (
    <InfoFact label="Compression">
      {count > 0 && count < serving.length ? (
        <span className="truncate text-muted-foreground">Some routes</span>
      ) : null}
      <InfoHint label="About compression" title="Compression">
        <p>
          Kiln compresses pages, scripts and data on their way out, so they load
          faster. Images, video and archives are sent as they are.
        </p>
        <p>
          This switches every web route here. Edit a route to switch it alone.
        </p>
        {held && switched.length < serving.length ? (
          <p>Routes set by {heldBy} are changed there.</p>
        ) : null}
        <p>
          Cloudflare can still compress what goes through its proxy when this is
          off.
        </p>
      </InfoHint>
      <Switch
        aria-label="Compress every web route"
        checked={checked}
        disabled={!idle || switched.length === 0}
        onCheckedChange={(compress) => switchCompression({ compress, held })}
      />
    </InfoFact>
  )
}

/** A game server's join addresses, which the Domain form can also add. */
export interface JoinAddresses {
  /** The domains an address can be put under. */
  domains: ReadonlyArray<string>
  /** The address being renamed. */
  editing: { domain: string; label: string } | null
  /** The game port they go to. */
  port: PortTarget & { internalPort: number }
  save: (address: {
    domain: string
    label: string | undefined
  }) => Promise<void>
}

interface Draft extends WebOptionValues {
  /** Whether compression was switched by hand. */
  compressChosen: boolean
  domain: string
  name: string
  /** Whether Cloudflare's proxy was switched by hand. */
  proxyChosen: boolean
  redirectId: string | null
  service: string | null
  /** Whether it names the game port, rather than going into the container. */
  join: boolean
  targetPort: string
}

/**
 * The Domain form. What the domain goes to decides what it is: into the
 * container makes it a website, a game server's game port makes it a join
 * address, and another website makes it a redirect there.
 */
export function DomainPane({
  editing,
  instance,
  join,
  kind,
  servicePorts,
  start,
  suffixes,
  typedService = false,
  web,
  onCancel,
  onDone,
}: {
  /** The website being edited. */
  editing: RelayInstanceWebRoute | null
  instance: TargetInstance
  join: JoinAddresses | null
  kind: "app" | "server"
  /** The ports a service is known to listen on, most likely first. */
  servicePorts: (service: string | null) => ReadonlyArray<number>
  /** A domain it starts with, such as a name held but not yet served. */
  start: string
  /**
   * Whether the service is typed: a Compose App names its services in its
   * file, so before it has run there are none to choose between.
   */
  typedService?: boolean
  /** The domains Kiln keeps the DNS for, to offer names under. */
  suffixes: ReadonlyArray<DomainSuffix>
  web: WebRoutes
  onCancel: () => void
  onDone: () => void
}) {
  // Its routes as they were when the form opened: what it offers to
  // redirect to, and what an edit is compared against, don't move under the
  // person while they fill it in.
  const [opened, setOpened] = React.useState(web.saved)
  if (opened === undefined && web.saved !== undefined) setOpened(web.saved)
  const saved = opened ?? noRoutes
  const others = React.useMemo(
    () => saved.filter((route) => route.id !== editing?.id),
    [editing?.id, saved]
  )
  const redirectTargets = React.useMemo((): Array<RedirectTarget> => {
    const targets = others
      .filter((route) => route.redirect === null)
      .map((route) => ({ address: routeAddress(route), id: route.id }))
    // One that already leads somewhere else keeps leading there.
    const to = editing?.redirect?.to
    if (
      to &&
      !others.some(
        (route) => route.redirect === null && sameUrl(webRouteUrl(route), to)
      )
    )
      targets.push({ address: shownUrl(to), id: elsewhere })
    return targets
  }, [editing?.redirect?.to, others])

  const [draft, setDraft] = React.useState<Draft>(() => {
    const service =
      editing?.service ??
      instance.services.find(({ name }) => servicePorts(name).length > 0)
        ?.name ??
      instance.services[0]?.name ??
      null
    const to = editing?.redirect?.to
    return {
      compress: editing?.compress ?? true,
      compressChosen: editing !== null,
      domain: join?.editing
        ? `${join.editing.label}.${join.editing.domain}`
        : (editing?.hostname ?? start),
      httpsRedirect: editing?.httpsRedirect ?? true,
      // A game server's domain is most often its join address.
      join:
        join !== null && editing === null && (join.editing !== null || !start),
      name: editing?.name ?? "",
      path: editing?.path ?? "",
      permanent: editing?.redirect?.permanent ?? true,
      preservePath: editing?.redirect?.preservePath ?? true,
      proxied: false,
      proxyChosen: false,
      redirectId: to
        ? (others.find(
            (route) =>
              route.redirect === null && sameUrl(webRouteUrl(route), to)
          )?.id ?? elsewhere)
        : null,
      service,
      stripPrefix: editing?.stripPrefix ?? true,
      targetPort: editing?.targetPort
        ? String(editing.targetPort)
        : String(servicePorts(service)[0] ?? ""),
      www: editing?.www ?? "none",
    }
  })
  const [error, setError] = React.useState<string | null>(null)
  const [pending, setPending] = React.useState(false)
  const change = React.useCallback((values: Partial<Draft>) => {
    setError(null)
    setDraft((current) => ({ ...current, ...values }))
  }, [])
  const changeOptions = React.useCallback(
    (values: Partial<WebOptionValues>) =>
      change({
        ...values,
        ...("compress" in values ? { compressChosen: true } : {}),
        ...("proxied" in values ? { proxyChosen: true } : {}),
      }),
    [change]
  )

  const hostname = normalizeHostname(draft.domain)
  const redirect = draft.join
    ? undefined
    : redirectTargets.find(({ id }) => id === draft.redirectId)
  // How its name goes through Cloudflare's proxy unless it's switched, as
  // its save leaves it: a name its instance holds stays as it is, and a
  // new one follows the name the route had through the proxy.
  const held = web.names?.hostnames.some(
    (row) => row.hostname === hostname && row.status !== "removing"
  )
  const knownProxied = held
    ? hostnameProxied(hostname, web.names)
    : editing && hostnameProxied(editing.hostname, web.names) === true
      ? true
      : null
  // Kiln keeps no record for a name that's staying as it is, so it has no
  // proxy to switch.
  const unmanaged =
    editing !== null && editing.hostname === hostname && knownProxied === null
  const proxied = draft.proxyChosen ? draft.proxied : (knownProxied ?? false)
  // Until it's switched, a new one starts off only while the rest are all
  // off, as they are now: they can load or be switched with the form open.
  const serving = web.routes?.filter((route) => route.redirect === null) ?? []
  const compress = draft.compressChosen
    ? draft.compress
    : serving.length === 0 || serving.some((route) => route.compress)
  const options = React.useMemo(
    () => ({ ...draft, compress, proxied }),
    [compress, draft, proxied]
  )
  const suggestions = React.useMemo(
    () =>
      completeDomain(
        draft.domain,
        draft.join && join
          ? join.domains.map((domain) => ({
              empty: null,
              note: "Join address",
              suffix: domain,
              tunnel: false,
            }))
          : suffixes
      ),
    [draft.domain, draft.join, join, suffixes]
  )

  const chooseService = React.useCallback(
    (service: string | null) => {
      setError(null)
      setDraft((current) => ({
        ...current,
        join: false,
        redirectId: null,
        service,
        // Its port follows the service, unless one was typed for this route.
        targetPort:
          !current.targetPort ||
          current.targetPort === String(servicePorts(current.service)[0] ?? "")
            ? String(servicePorts(service)[0] ?? "")
            : current.targetPort,
      }))
    },
    [servicePorts]
  )

  const submitJoin = async (addresses: JoinAddresses) => {
    if (!hostname) {
      // Left empty, Kiln makes one up.
      const domain = addresses.editing?.domain ?? addresses.domains[0]
      if (!domain) return "There's no domain to put a join address under."
      await addresses.save({ domain, label: undefined })
      return null
    }
    const domain = addresses.domains
      .filter((candidate) => hostname.endsWith(`.${candidate}`))
      .sort((left, right) => right.length - left.length)[0]
    if (!domain)
      return `A join address goes under ${listed(addresses.domains)}.`
    const label = hostname.slice(0, -(domain.length + 1))
    if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(label))
      return "Use lowercase letters, numbers and single hyphens before the domain."
    await addresses.save({ domain, label })
    return null
  }

  const submitWebsite = async () => {
    // One change at a time, so the table shows each as it saves.
    if (web.saving) return "Another change is still saving."
    const chosen = redirect
      ? redirect.id === elsewhere
        ? editing?.redirect?.to
        : others
            .filter((route) => route.id === redirect.id)
            .map((route) => webRouteUrl(route))[0]
      : undefined
    // The place it already led stays written as it was saved.
    const led = editing?.redirect?.to
    const to = chosen && led && sameUrl(chosen, led) ? led : chosen
    // Said before it's sent; the save refuses it all the same.
    if (kind === "app" && typedService && !redirect && !draft.service?.trim())
      return "Enter the service this domain reaches."
    const route = {
      compress,
      hostname,
      httpsRedirect: redirect ? true : draft.httpsRedirect,
      name: draft.name.trim(),
      // A redirect from a path under the domain keeps matching that path.
      path: draft.path.trim() || null,
      redirect:
        redirect && to
          ? {
              permanent: draft.permanent,
              preservePath: draft.preservePath,
              to,
            }
          : null,
      stripPrefix: draft.stripPrefix,
      targetPort: redirect ? null : Number(draft.targetPort) || null,
      www: redirect && draft.www === "serve" ? "redirect" : draft.www,
      // An App of one service names none; the save gives it its own.
      ...(kind === "app" && draft.service?.trim()
        ? { service: draft.service.trim() }
        : {}),
    }
    // Said in the form's words before it's sent; the save checks the route
    // as its own.
    const parsed = relayInstanceWebRouteInputSchema.safeParse(route)
    if (!parsed.success) {
      const field = parsed.error.issues[0]?.path[0]
      return field === "hostname"
        ? "Enter a domain, such as example.com."
        : field === "targetPort"
          ? "Enter a port from 1 to 65535."
          : field === "path"
            ? "Start the path with / and leave out spaces."
            : (parsed.error.issues[0]?.message ?? "That route can't be saved.")
    }
    if (!redirect && parsed.data.targetPort === null)
      return "Enter the port the domain serves."
    // Only a switch the person turned is asked for, as they left it: left
    // alone, the save carries the route's as it is, and never refuses it.
    // A switch turned while another name was typed says nothing of a name
    // that has none to turn.
    const switched = draft.proxyChosen && !unmanaged ? draft.proxied : undefined
    if (!editing) {
      await web.change({
        kind: "add",
        route: parsed.data,
        ...(switched === undefined ? {} : { proxied: switched }),
      })
      return null
    }
    const change = routeEdit(editing, parsed.data, switched)
    if (Object.keys(change).length > 0)
      await web.change({
        change,
        id: editing.id,
        kind: "update",
        route: parsed.data,
      })
    return null
  }

  const submit = async () => {
    setError(null)
    setPending(true)
    const problem = await attempt(
      () => (draft.join && join ? submitJoin(join) : submitWebsite()),
      "The domain wasn't saved."
    )
    setPending(false)
    if (problem) setError(problem)
    else onDone()
  }

  const joining = draft.join && join !== null
  // Nothing of a Compose App says what it runs before it has, so the
  // service a website reaches is typed. Its other websites can still be
  // redirected to, which keeps the picker.
  const typesService = typedService && !redirect
  const picksTarget =
    !typedService || redirect !== undefined || redirectTargets.length > 0
  const serviceField = (
    <Field
      className={picksTarget ? "sm:col-span-3" : "sm:col-span-2"}
      label="Service"
    >
      <Input
        {...notALoginField}
        className="h-12 font-mono"
        placeholder="web"
        value={draft.service ?? ""}
        onChange={(event) => change({ service: event.target.value })}
      />
    </Field>
  )
  const fixedKind = editing !== null || join?.editing != null
  return (
    <RoutePane
      editing={fixedKind}
      error={error}
      form="domain"
      pending={pending}
      onCancel={onCancel}
      onSubmit={() => void submit()}
    >
      <div className="grid gap-x-3 gap-y-4 sm:grid-cols-[11rem_minmax(0,1fr)_7.5rem]">
        {joining ? null : (
          <LabelField
            value={draft.name}
            onChange={(name) => change({ name })}
          />
        )}
        <div
          className={
            joining ? "min-w-0 sm:col-span-3" : "min-w-0 sm:col-span-2"
          }
        >
          <DomainField
            autoFocus
            label="Domain"
            placeholder={
              joining && join
                ? `play.${join.domains[0] ?? "example.com"}`
                : "example.com"
            }
            suggestions={suggestions}
            value={draft.domain}
            onChange={(domain) => change({ domain })}
          />
        </div>
        {typesService && !picksTarget ? serviceField : null}
        {picksTarget ? (
          <div className="min-w-0 sm:col-span-2">
            <TargetField
              // A website stays a website, and a join address a join address.
              disabled={join?.editing != null}
              instance={instance}
              portId={joining && join ? join.port.id : null}
              ports={join && editing === null ? [join.port] : undefined}
              redirectId={redirect?.id ?? null}
              redirectTargets={join?.editing ? undefined : redirectTargets}
              service={typedService ? null : draft.service}
              onPort={() => change({ join: true, redirectId: null })}
              onRedirect={(redirectId) => change({ join: false, redirectId })}
              onService={
                // Back to serving; the service typed stays as typed.
                typedService
                  ? () => change({ join: false, redirectId: null })
                  : chooseService
              }
            />
          </div>
        ) : null}
        <Field label="Port">
          <PortInput
            // A port has its own, and a redirect goes to a route.
            disabled={joining || redirect !== undefined}
            placeholder={
              redirect
                ? undefined
                : String(servicePorts(draft.service)[0] ?? 8080)
            }
            value={
              joining && join
                ? String(join.port.internalPort)
                : redirect
                  ? ""
                  : draft.targetPort
            }
            onChange={(targetPort) => change({ targetPort })}
          />
        </Field>
        {typesService && picksTarget ? serviceField : null}
      </div>
      {joining ? null : (
        <WebOptions
          compresses={web.compresses}
          counterpart={hostname ? wwwCounterpart(hostname) : null}
          hostname={hostname || null}
          proxyBlocked={
            unmanaged ? "Kiln doesn't manage this domain's DNS" : null
          }
          redirectAddress={redirect?.address ?? null}
          values={options}
          onChange={changeOptions}
        />
      )}
    </RoutePane>
  )
}

const noRoutes: ReadonlyArray<RelayInstanceWebRoute> = []

/**
 * What an edit changes of a route, field by field: the save changes only
 * those, so what someone else changed meanwhile stays.
 */
function routeEdit(
  before: RelayInstanceWebRoute,
  after: RelayInstanceWebRouteInput,
  proxied: boolean | undefined
): RouteEdit {
  const changed = <Key extends string, Value>(
    key: Key,
    value: Value | undefined,
    was: unknown
  ) => (value === undefined || value === was ? {} : { [key]: value })
  // A redirect it already was changes by what changed of it, as the save
  // merges it; one it becomes is sent whole.
  const redirects =
    after.redirect && before.redirect
      ? {
          ...changed("to", after.redirect.to, before.redirect.to),
          ...changed(
            "permanent",
            after.redirect.permanent,
            before.redirect.permanent
          ),
          ...changed(
            "preservePath",
            after.redirect.preservePath,
            before.redirect.preservePath
          ),
        }
      : after.redirect
  const redirect =
    redirects === null
      ? before.redirect === null
        ? undefined
        : null
      : Object.keys(redirects).length === 0
        ? undefined
        : redirects
  return {
    ...changed("hostname", after.hostname, before.hostname),
    ...changed("path", after.path, before.path),
    ...changed("name", after.name, before.name),
    ...changed("www", after.www, before.www),
    ...changed("httpsRedirect", after.httpsRedirect, before.httpsRedirect),
    ...changed("compress", after.compress, before.compress),
    ...changed("stripPrefix", after.stripPrefix, before.stripPrefix),
    ...changed("service", after.service, before.service),
    ...changed("targetPort", after.targetPort ?? undefined, before.targetPort),
    ...(redirect === undefined ? {} : { redirect }),
    ...(proxied === undefined ? {} : { proxied }),
  }
}

function listed(domains: ReadonlyArray<string>): string {
  return domains.length <= 1
    ? (domains[0] ?? "a domain Kiln manages")
    : `${domains.slice(0, -1).join(", ")} or ${domains.at(-1)}`
}
