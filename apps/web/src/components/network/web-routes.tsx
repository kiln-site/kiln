import * as React from "react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import {
  primaryWebRoute,
  relayInstanceWebRouteInputSchema,
  relayInstanceWebRouteInputsSchema,
  webRouteHostnames,
  webRouteUrl,
  wwwCounterpart,
} from "@workspace/contracts"
import type {
  RelayInstanceWebRoute,
  RelayInstanceWebRouteInput,
} from "@workspace/contracts"

import { Input } from "@workspace/ui/components/input"
import { dismissToast, showToast } from "@workspace/ui/components/sonner"

import type { IdentityStatusPresentation } from "@/components/identity-name"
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
import { updateWebRoutes } from "@/server/domains"
import type {
  ResourceWebHostname,
  ResourceWebHostnames,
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
    mutationFn: ({
      proxy,
      routes,
    }: {
      proxy?: { hostnames: Array<string>; proxied: boolean }
      routes: Array<RelayInstanceWebRouteInput>
    }) => {
      const parsed = relayInstanceWebRouteInputsSchema.safeParse(routes)
      if (!parsed.success)
        throw new Error(
          parsed.error.issues[0]?.message ?? "Those routes can't be saved"
        )
      return resourceType === "app"
        ? updateWebRoutes({
            data: {
              proxy,
              relayId,
              resourceId,
              resourceType,
              routes: routes.map((route) => ({
                ...route,
                service: route.service ?? defaultService,
              })),
            },
          })
        : updateWebRoutes({
            data: {
              proxy,
              relayId,
              resourceId,
              resourceType,
              routes: routes.map(({ service: _service, ...route }) => route),
            },
          })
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
  // While a change saves, the table shows what was asked for.
  const shown = save.isPending ? save.variables.routes : saved
  const primaryRoute =
    primary && saved && !state.data?.primaryTunnelName
      ? primaryWebRoute(saved, state.data?.primaryRouteId ?? null)
      : null
  // Every save replaces the whole list, so one waits for the last.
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
        busy: route.id === undefined,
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
  const { mutate: saveRoutes } = save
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
  // No question asked: the toast that follows puts it back.
  const remove = React.useCallback(
    (rowId: string) => {
      const route = findRoute(rowId)
      if (!saved || !route) return
      const index = saved.indexOf(route)
      const restore = () => {
        const current = latest.current
        if (!current.saved || current.pending) {
          showToast({
            message: "Undo once the current change has saved",
            type: "warning",
          })
          return
        }
        if (current.saved.some((candidate) => candidate.id === route.id)) return
        const routes = [...current.saved]
        routes.splice(Math.min(index, routes.length), 0, route)
        saveRoutes(
          { routes },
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
      saveRoutes(
        { routes: saved.filter((candidate) => candidate !== route) },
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
    [findRoute, saveRoutes, saved]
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
    save: save.mutateAsync,
    saved,
    saving: save.isPending,
  }
}

export type WebRoutes = ReturnType<typeof useWebRoutes>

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
  const saved = web.saved ?? noRoutes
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
      change("proxied" in values ? { ...values, proxyChosen: true } : values),
    [change]
  )

  const hostname = normalizeHostname(draft.domain)
  const redirect = draft.join
    ? undefined
    : redirectTargets.find(({ id }) => id === draft.redirectId)
  // Kiln keeps no record for a name that's staying as it is, so it has no
  // proxy to switch.
  const record = web.names?.hostnames.find((row) => row.hostname === hostname)
  const knownProxied =
    record && record.status !== "external" ? record.proxied : null
  const unmanaged =
    editing !== null && editing.hostname === hostname && knownProxied === null
  const proxied = draft.proxyChosen ? draft.proxied : (knownProxied ?? false)
  const options = React.useMemo(() => ({ ...draft, proxied }), [draft, proxied])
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
    // Saving sends every route, so not before they're all here, nor while
    // another save is changing them.
    if (!web.saved) return "Its routes are still loading."
    if (web.saving) return "Another change is still saving."
    const to = redirect
      ? redirect.id === elsewhere
        ? editing?.redirect?.to
        : others
            .filter((route) => route.id === redirect.id)
            .map((route) => webRouteUrl(route))[0]
      : undefined
    if (kind === "app" && typedService && !redirect && !draft.service?.trim())
      return "Enter the service this domain reaches."
    const route = {
      hostname,
      httpsRedirect: redirect ? true : draft.httpsRedirect,
      id: editing?.id,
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
      // An App of one service names none; the save fills its own in.
      ...(kind === "app" && draft.service?.trim()
        ? { service: draft.service.trim() }
        : {}),
    }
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
    const proxyChoice = unmanaged
      ? undefined
      : draft.proxyChosen
        ? draft.proxied
        : proxied || undefined
    await web.save({
      proxy:
        proxyChoice === undefined
          ? undefined
          : { hostnames: webRouteHostnames(parsed.data), proxied: proxyChoice },
      routes: editing
        ? saved.map((candidate) =>
            candidate.id === editing.id ? parsed.data : candidate
          )
        : [...saved, parsed.data],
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

function listed(domains: ReadonlyArray<string>): string {
  return domains.length <= 1
    ? (domains[0] ?? "a domain Kiln manages")
    : `${domains.slice(0, -1).join(", ")} or ${domains.at(-1)}`
}
