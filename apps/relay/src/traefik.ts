import { createHash } from "node:crypto"
import { isIP } from "node:net"

import {
  RELAY_PROXY_TRIAL_PATH,
  webRouteHostnames,
  webRouteHosts,
  webRouteService,
} from "@workspace/contracts"
import type {
  RelayInstanceWebRoute,
  RelayProxySettings,
  WebRouteRedirect,
} from "@workspace/contracts"
import { Effect } from "effect"

import type { RelayConfig } from "./config.js"
import { containerName, type DockerEngine } from "./docker-engine.js"
import { recoverPromise } from "./effect/promise.js"
import type { RelayStoredWebRoute } from "./effect/state.js"
import { appIdFromRouteOwner, relayResourceNames } from "./relay-resources.js"
import type {
  DatabaseCertificateName,
  TraefikCertificateGate,
} from "./web-certificates.js"
import {
  WEB_ROUTE_LABEL_PREFIX,
  WEB_ROUTE_REVISION_LABEL,
  webRouteRecoveryLabels,
} from "./web-route-labels.js"

/**
 * Traefik edge integration: Docker labels for an external Traefik, file
 * configuration for the bundled one, and discovery of an existing proxy.
 */

export interface TraefikLabelProfile {
  certificateResolver: string
  httpEntryPoint: string
  httpsEntryPoint: string
}

export function traefikRouteLabels(
  routes: ReadonlyArray<RelayInstanceWebRoute>,
  profile: TraefikLabelProfile,
  edgeNetwork = "kiln-edge"
): Record<string, string> {
  const labels: Record<string, string> = {
    ...webRouteRecoveryLabels(routes),
    "traefik.enable": routes.length > 0 ? "true" : "false",
  }
  if (routes.length > 0) labels["traefik.docker.network"] = edgeNetwork

  for (const route of routes) {
    const name = traefikRouteName(route.id)
    const priority = String(traefikRoutePriority(route))
    const router = (
      router: string,
      hosts: ReadonlyArray<string>,
      entryPoint: "http" | "https",
      service: string,
      middlewares: ReadonlyArray<string>
    ) => {
      const key = `traefik.http.routers.${router}`
      labels[`${key}.entrypoints`] =
        entryPoint === "https"
          ? profile.httpsEntryPoint
          : profile.httpEntryPoint
      labels[`${key}.priority`] = priority
      labels[`${key}.rule`] = traefikRouteRule(hosts, route.path)
      labels[`${key}.service`] = service
      if (middlewares.length > 0) {
        labels[`${key}.middlewares`] = middlewares.join(",")
      }
      if (entryPoint === "https") {
        labels[`${key}.tls`] = "true"
        labels[`${key}.tls.certresolver`] = profile.certificateResolver
      }
    }
    const redirectRegex = (middleware: string, redirect: TraefikRedirect) => {
      const key = `traefik.http.middlewares.${middleware}.redirectregex`
      labels[`${key}.regex`] = redirect.regex
      labels[`${key}.replacement`] = redirect.replacement
      labels[`${key}.permanent`] = String(redirect.permanent)
    }
    const { aliases, served } = webRouteHosts(route)

    if (route.redirect) {
      const hosts = [...served, ...aliases]
      router(`${name}-https`, hosts, "https", NOOP_SERVICE, [`${name}-to`])
      router(`${name}-http`, hosts, "http", NOOP_SERVICE, [`${name}-to`])
      redirectRegex(`${name}-to`, traefikRedirect(route.redirect))
      // Unused, but without a service of its own Docker's provider makes one
      // from the container's exposed ports, and drops a container with none.
      labels[`traefik.http.services.${name}.loadbalancer.server.port`] = "80"
      continue
    }

    const strip = route.path && route.stripPrefix ? [`${name}-strip`] : []
    router(`${name}-https`, served, "https", name, strip)
    router(
      `${name}-http`,
      served,
      "http",
      name,
      route.httpsRedirect ? [`${name}-redirect`] : strip
    )
    if (route.httpsRedirect) {
      labels[
        `traefik.http.middlewares.${name}-redirect.redirectscheme.scheme`
      ] = "https"
      labels[
        `traefik.http.middlewares.${name}-redirect.redirectscheme.permanent`
      ] = "true"
    }
    labels[`traefik.http.services.${name}.loadbalancer.server.port`] = String(
      route.targetPort
    )
    if (strip.length > 0 && route.path) {
      labels[`traefik.http.middlewares.${name}-strip.stripprefix.prefixes`] =
        route.path
    }
    if (aliases.length > 0) {
      router(`${name}-www-https`, aliases, "https", name, [`${name}-www`])
      router(`${name}-www-http`, aliases, "http", name, [
        route.httpsRedirect ? `${name}-www` : `${name}-www-plain`,
      ])
      redirectRegex(`${name}-www`, traefikCanonicalRedirect(route, "https"))
      if (!route.httpsRedirect) {
        redirectRegex(
          `${name}-www-plain`,
          traefikCanonicalRedirect(route, "http")
        )
      }
    }
  }

  return withWebRouteRevision(labels)
}

export function recoveryRouteLabels(
  routes: ReadonlyArray<RelayInstanceWebRoute>
): Record<string, string> {
  return withWebRouteRevision({
    ...webRouteRecoveryLabels(routes),
    "traefik.enable": "false",
  })
}

export function routeLabelsRequireRestart(
  current: Readonly<Record<string, string>>,
  routes: ReadonlyArray<RelayInstanceWebRoute>,
  desired: Readonly<Record<string, string>>
): boolean {
  if (routes.length > 0) {
    return (
      current[WEB_ROUTE_REVISION_LABEL] !== desired[WEB_ROUTE_REVISION_LABEL]
    )
  }
  const hasManagedRouteLabels =
    current[WEB_ROUTE_REVISION_LABEL] !== undefined ||
    current["traefik.enable"] === "true" ||
    Object.keys(current).some(
      (label) =>
        label.startsWith("traefik.http.") ||
        (label.startsWith(WEB_ROUTE_LABEL_PREFIX) &&
          label !== WEB_ROUTE_REVISION_LABEL)
    )
  return (
    hasManagedRouteLabels &&
    current[WEB_ROUTE_REVISION_LABEL] !== desired[WEB_ROUTE_REVISION_LABEL]
  )
}

function withWebRouteRevision(
  labels: Readonly<Record<string, string>>
): Record<string, string> {
  return {
    ...labels,
    [WEB_ROUTE_REVISION_LABEL]: createHash("sha256")
      .update(
        JSON.stringify(
          Object.entries(labels).sort(([a], [b]) => a.localeCompare(b))
        )
      )
      .digest("hex"),
  }
}

export function traefikStaticConfiguration(
  settings: RelayProxySettings,
  config: Pick<
    RelayConfig,
    "advertisedHost" | "platformEdge" | "proxyMode" | "traefikAcmeCaServer"
  >
): string {
  const email = settings.acmeEmail
    ? `      email: ${JSON.stringify(settings.acmeEmail)}\n`
    : ""
  const directory = config.traefikAcmeCaServer
    ? `      caServer: ${JSON.stringify(config.traefikAcmeCaServer)}\n`
    : ""
  // Let's Encrypt issues certificates for an IP address only from its
  // six-day profile, and without the address as the Common Name. Only a
  // Traefik serving an address gets the resolver, and only one that can
  // load it.
  const ipResolver = traefikIpHost(config, settings.traefikImage)
    ? `  kiln-ip:
    acme:
${email}${directory}      profile: shortlived
      disableCommonName: true
      certificatesDuration: 160
      storage: /var/lib/traefik/acme.json
      httpChallenge:
        entryPoint: web
`
    : ""
  return `entryPoints:
  web:
    address: ":80"
    http:
      redirections:
        entryPoint:
          to: websecure
          scheme: https
          permanent: true
          # Below every route's own router, so a route can serve plain HTTP.
          priority: 1
  websecure:
    address: ":443"

providers:
  file:
    directory: /etc/traefik/dynamic
    watch: true

certificatesResolvers:
  kiln:
    acme:
${email}${directory}      storage: /var/lib/traefik/acme.json
      httpChallenge:
        entryPoint: web
${ipResolver}
api:
  dashboard: false
# Kiln reads why a certificate failed from Traefik's own log, one JSON
# object a line, and only from that: the access log carries what visitors
# send, so it's JSON too, which leaves no line of it to pass for Traefik's.
log:
  level: INFO
  format: json
accessLog:
  format: json
`
}

// A server's container, or the network alias of an app's service.
function routeUpstreamHost(
  resources: ReturnType<typeof relayResourceNames>,
  route: RelayStoredWebRoute
): string {
  const appId = appIdFromRouteOwner(route.instanceId)
  return appId
    ? resources.appAlias(appId, webRouteService(route))
    : resources.instanceContainer(route.instanceId)
}

// Where a route's requests go, as Traefik reaches it.
export function traefikRouteUpstream(
  config: RelayConfig,
  route: RelayStoredWebRoute
): string {
  return route.redirect
    ? route.redirect.to
    : `http://${routeUpstreamHost(relayResourceNames(config), route)}:${route.targetPort}`
}

// Traefik's built-in service for routers whose middleware answers every
// request, such as a redirect.
const NOOP_SERVICE = "noop@internal"

// The one middleware every compressed route shares.
const COMPRESS_MIDDLEWARE = "kiln-compress"

// Traefik compresses part of a file with Brotli or Zstandard but leaves its
// byte range as it was, which breaks a resumed download; with gzip it leaves
// ranges alone. Brotli also takes two or three times the CPU, on a host that
// runs game servers too.
const COMPRESS_ENCODINGS = ["gzip"]

// What shrinks. Anything else is sent as it is: images, video and archives
// are compressed already, and a stream of events or JSON lines has to arrive
// as it's written.
const COMPRESSED_CONTENT_TYPES = [
  "application/atom+xml",
  "application/geo+json",
  "application/graphql-response+json",
  "application/javascript",
  "application/json",
  "application/ld+json",
  "application/manifest+json",
  "application/problem+json",
  "application/rss+xml",
  "application/vnd.api+json",
  "application/wasm",
  "application/x-javascript",
  "application/xhtml+xml",
  "application/xml",
  "font/otf",
  "font/ttf",
  "image/svg+xml",
  "text/css",
  "text/csv",
  "text/html",
  "text/javascript",
  "text/markdown",
  "text/plain",
  "text/x-component",
  "text/xml",
]

interface TraefikRedirect {
  readonly permanent: boolean
  readonly regex: string
  readonly replacement: string
}

// Matches a request's whole URL, capturing its path and query.
const REQUEST_URL_PATTERN = "^https?://[^/]+(/.*)?$"

function traefikRedirect(redirect: WebRouteRedirect): TraefikRedirect {
  return redirect.preservePath
    ? {
        permanent: redirect.permanent,
        regex: REQUEST_URL_PATTERN,
        replacement: `${literalReplacement(redirect.to.replace(/\/$/u, ""))}\${1}`,
      }
    : {
        permanent: redirect.permanent,
        regex: "^.*$",
        replacement: literalReplacement(redirect.to),
      }
}

// Sends a route's www counterpart to its hostname, keeping the path.
function traefikCanonicalRedirect(
  route: RelayInstanceWebRoute,
  scheme: "http" | "https"
): TraefikRedirect {
  return {
    permanent: true,
    regex: REQUEST_URL_PATTERN,
    replacement: `${scheme}://${route.hostname}\${1}`,
  }
}

// Go's regexp expands $ in a replacement; $$ is a literal one.
function literalReplacement(value: string): string {
  return value.split("$").join("$$")
}

function traefikRouteRule(
  hosts: ReadonlyArray<string>,
  path: string | null
): string {
  const host = hosts.map((hostname) => `Host(\`${hostname}\`)`).join(" || ")
  if (!path) return host
  return `${hosts.length > 1 ? `(${host})` : host} && PathPrefix(\`${path}\`)`
}

// Longer paths win over shorter ones and over a whole hostname.
function traefikRoutePriority(route: { readonly path: string | null }): number {
  return route.path ? 100 + route.path.length : 10
}

export function traefikDynamicConfiguration(
  config: RelayConfig,
  routes: ReadonlyArray<RelayStoredWebRoute>,
  settings: RelayProxySettings,
  certificates: TraefikCertificateGate,
  // Public databases' names, which need a certificate and serve nothing.
  databaseNames: ReadonlyArray<DatabaseCertificateName> = []
): string {
  const resources = relayResourceNames(config)
  // Only a Relay in Traefik mode is itself reached through Traefik. Its
  // routes are served there too, and on the Relay that runs Kiln, whose
  // Traefik serves the machine's routes beside Hearth's.
  const relayRouted =
    config.proxyMode === "traefik" && isTraefikHostname(config.advertisedHost)
  const served = traefikServesWebRoutes(config) ? routes : []
  const ipHost = traefikIpHost(config, settings.traefikImage)
  const relayTls =
    relayRouted && ipHost === config.advertisedHost
      ? [
          "      tls:",
          "        certResolver: kiln-ip",
          "        domains:",
          `          - main: ${JSON.stringify(ipHost)}`,
        ]
      : ["      tls:", "        certResolver: kiln"]
  const lines = ["http:", "  routers:"]
  if (relayRouted) {
    lines.push(
      "    kiln-relay:",
      `      rule: ${JSON.stringify(`Host(\`${config.advertisedHost}\`)`)}`,
      "      entryPoints:",
      "        - websecure",
      "      service: kiln-relay",
      ...relayTls,
      "    kiln-relay-browser:",
      `      rule: ${JSON.stringify(
        `Host(\`${config.advertisedHost}\`) && Path(\`/v1/browser\`)`
      )}`,
      "      priority: 100",
      "      entryPoints:",
      "        - websecure",
      "      service: kiln-relay",
      "      middlewares:",
      "        - kiln-relay-browser-admission",
      ...relayTls
    )
  }
  const compresses = traefikCompresses(settings.traefikImage)
  const edge = config.platformEdge
  const ipEdge = edge !== null && ipHost === edge.host
  if (edge) {
    lines.push(
      "    kiln-hearth:",
      `      rule: ${JSON.stringify(`Host(\`${edge.host}\`)`)}`,
      "      entryPoints:",
      "        - websecure",
      "      service: kiln-hearth",
      ...(compresses
        ? ["      middlewares:", `        - ${COMPRESS_MIDDLEWARE}`]
        : []),
      "      tls:",
      `        certResolver: ${ipEdge ? "kiln-ip" : "kiln"}`,
      ...(ipEdge
        ? ["        domains:", `          - main: ${JSON.stringify(edge.host)}`]
        : [])
    )
  }
  const routeConfiguration = traefikFileRoutes(
    resources,
    served,
    certificates,
    compresses
  )
  lines.push(...routeConfiguration.routers)
  // A router of its own is how Traefik asks for a database's names'
  // certificates, one for each, as for a route's; its gate serves them. A
  // name that doesn't resolve yet is left out, as a route's is.
  if (traefikServesWebRoutes(config)) {
    for (const { databaseId, hostnames } of databaseNames) {
      const requested = hostnames.filter((name) => certificates.requests(name))
      if (requested.length === 0) continue
      lines.push(
        `    kiln-database-${databaseId}:`,
        `      rule: ${JSON.stringify(
          requested.map((name) => `Host(\`${name}\`)`).join(" || ")
        )}`,
        "      entryPoints:",
        "        - websecure",
        `      service: ${NOOP_SERVICE}`,
        "      tls:",
        "        certResolver: kiln",
        "        domains:",
        ...requested.map((name) => `          - main: ${JSON.stringify(name)}`)
      )
    }
  }

  lines.push("  services:")
  if (edge) {
    lines.push(
      "    kiln-hearth:",
      "      loadBalancer:",
      "        servers:",
      `          - url: ${JSON.stringify(edge.upstream)}`
    )
  }
  if (relayRouted) {
    lines.push(
      "    kiln-relay:",
      "      loadBalancer:",
      "        servers:",
      `          - url: ${JSON.stringify(`http://${resources.relayEdgeAlias}:${config.port}`)}`
    )
  }
  lines.push(...routeConfiguration.services)

  lines.push("  middlewares:")
  if (compresses) {
    lines.push(
      `    ${COMPRESS_MIDDLEWARE}:`,
      "      compress:",
      "        encodings:",
      ...COMPRESS_ENCODINGS.map((encoding) => `          - ${encoding}`),
      "        includedContentTypes:",
      ...COMPRESSED_CONTENT_TYPES.map((type) => `          - ${type}`)
    )
  }
  if (relayRouted) {
    lines.push(
      "    kiln-relay-browser-admission:",
      "      rateLimit:",
      "        average: 2",
      "        period: 1s",
      `        burst: ${config.browserLimits.pendingHandshakesPerIp}`,
      "        sourceCriterion:",
      "          ipStrategy:",
      "            ipv6Subnet: 64"
    )
  }
  lines.push(...routeConfiguration.middlewares)
  // Used by no router: a new value only changes the configuration, which
  // has Traefik ask again for every certificate it lacks.
  if (certificates.retry > 0) {
    lines.push(
      "    kiln-certificate-retry:",
      "      headers:",
      "        customResponseHeaders:",
      `          X-Kiln-Certificate-Retry: ${JSON.stringify(String(certificates.retry))}`
    )
  }
  // Clients send no server name for an address, so its certificate has to
  // be the one Traefik answers with by default.
  if (ipHost) {
    lines.push(
      "tls:",
      "  stores:",
      "    default:",
      "      defaultGeneratedCert:",
      "        resolver: kiln-ip",
      "        domain:",
      `          main: ${JSON.stringify(ipHost)}`
    )
  }
  lines.push("")
  return `${lines.join("\n")}\n`
}

/**
 * Whether the bundled Traefik serves the Relay's web routes and gets public
 * databases' certificates: in Traefik mode, or on the Relay that runs Kiln,
 * whose Traefik in front of Hearth serves them too while the Relay stays in
 * Hearth mode.
 */
export function traefikServesWebRoutes(
  config: Pick<RelayConfig, "platformEdge" | "proxyMode">
): boolean {
  return (
    config.proxyMode === "traefik" ||
    (config.proxyMode === "hearth" && config.platformEdge !== null)
  )
}

/**
 * Whether a name is Kiln's own. Nothing else may take Hearth's hostname on
 * the Traefik in front of it, where a path route would win over Hearth's.
 */
export function isPlatformHostname(
  config: Pick<RelayConfig, "platformEdge">,
  name: string
): boolean {
  const host = config.platformEdge?.host
  return host !== undefined && dnsName(name) === dnsName(host)
}

function dnsName(name: string): string {
  return name.toLowerCase().replace(/\.$/, "")
}

/** The hostname of Kiln's own a route would take, counting www. */
export function platformHostnameClaim(
  config: Pick<RelayConfig, "platformEdge">,
  route: Parameters<typeof webRouteHostnames>[0]
): string | undefined {
  return webRouteHostnames(route).find((hostname) =>
    isPlatformHostname(config, hostname)
  )
}

/** Whether this Relay could be reached through the bundled Traefik at all. */
export function traefikServesRelay(
  config: Pick<RelayConfig, "advertisedHost" | "platformEdge">,
  image: string
): boolean {
  if (config.platformEdge || !isTraefikHostname(config.advertisedHost)) {
    return false
  }
  return (
    isIP(config.advertisedHost) === 0 ||
    traefikIpHost({ ...config, proxyMode: "traefik" }, image) !== null
  )
}

/**
 * What the bundled Traefik serves during a trial of the Relay's public route
 * (lifecycle.ts): only the trial's own path, on to the Relay's listener at
 * `upstream`. The listener keeps the protocol it has for Hearth, so Traefik
 * doesn't check its certificate, on the private network between them. Until `certificate`,
 * nothing here asks Let's Encrypt for anything, so a route that leads
 * elsewhere costs no failed validation.
 */
export function traefikTrialConfiguration(
  config: RelayConfig,
  settings: RelayProxySettings,
  trial: {
    readonly certificate: boolean
    readonly id: string
    readonly upstream: string
  }
): string {
  const path = `${RELAY_PROXY_TRIAL_PATH}/${trial.id}`
  const ipHost = traefikIpHost(
    { ...config, proxyMode: "traefik" },
    settings.traefikImage
  )
  const lines = [
    "http:",
    "  routers:",
    "    kiln-route-trial:",
    `      rule: ${JSON.stringify(`Path(\`${path}\`)`)}`,
    "      priority: 1000",
    "      entryPoints:",
    "        - web",
    "      service: kiln-relay",
  ]
  if (trial.certificate) {
    lines.push(
      "    kiln-route-trial-secure:",
      `      rule: ${JSON.stringify(
        `Host(\`${config.advertisedHost}\`) && Path(\`${path}\`)`
      )}`,
      "      priority: 1000",
      "      entryPoints:",
      "        - websecure",
      "      service: kiln-relay",
      "      tls:",
      `        certResolver: ${ipHost ? "kiln-ip" : "kiln"}`,
      ...(ipHost
        ? ["        domains:", `          - main: ${JSON.stringify(ipHost)}`]
        : [])
    )
  }
  lines.push(
    "  services:",
    "    kiln-relay:",
    "      loadBalancer:",
    "        serversTransport: kiln-relay",
    "        servers:",
    `          - url: ${JSON.stringify(trial.upstream)}`,
    "  serversTransports:",
    "    kiln-relay:",
    "      insecureSkipVerify: true"
  )
  if (trial.certificate && ipHost) {
    lines.push(
      "tls:",
      "  stores:",
      "    default:",
      "      defaultGeneratedCert:",
      "        resolver: kiln-ip",
      "        domain:",
      `          main: ${JSON.stringify(ipHost)}`
    )
  }
  lines.push("")
  return `${lines.join("\n")}\n`
}

// Routers, services, and middlewares for routes the bundled Traefik serves.
// Plain HTTP falls through to the entry point's redirect to HTTPS unless a
// route serves it, redirects it in one hop, or sends it elsewhere.
function traefikFileRoutes(
  resources: ReturnType<typeof relayResourceNames>,
  routes: ReadonlyArray<RelayStoredWebRoute>,
  certificates: TraefikCertificateGate,
  compresses: boolean
): {
  readonly middlewares: ReadonlyArray<string>
  readonly routers: ReadonlyArray<string>
  readonly services: ReadonlyArray<string>
} {
  const routers: Array<string> = []
  const services: Array<string> = []
  const middlewares: Array<string> = []
  // Traefik asks for a certificate naming a router's hosts, or only the
  // ones `domains` lists. A host whose name doesn't resolve yet is left out,
  // and a router with none serves Traefik's default certificate meanwhile.
  const routerTls = (hosts: ReadonlyArray<string>): Array<string> => {
    const requested = hosts.filter(certificates.requests)
    if (requested.length === 0) return ["      tls: {}"]
    const lines = ["      tls:", "        certResolver: kiln"]
    if (requested.length === hosts.length) return lines
    const [main, ...sans] = requested
    lines.push("        domains:", `          - main: ${JSON.stringify(main)}`)
    if (sans.length > 0) {
      lines.push(
        "            sans:",
        ...sans.map((san) => `              - ${JSON.stringify(san)}`)
      )
    }
    return lines
  }
  for (const route of routes) {
    const name = traefikRouteName(route.id)
    const router = (
      router: string,
      hosts: ReadonlyArray<string>,
      entryPoint: "web" | "websecure",
      service: string,
      routeMiddlewares: ReadonlyArray<string>
    ) => {
      routers.push(
        `    ${router}:`,
        `      rule: ${JSON.stringify(traefikRouteRule(hosts, route.path))}`,
        `      priority: ${traefikRoutePriority(route)}`,
        "      entryPoints:",
        `        - ${entryPoint}`,
        `      service: ${service}`
      )
      if (entryPoint === "websecure") routers.push(...routerTls(hosts))
      if (routeMiddlewares.length > 0) {
        routers.push(
          "      middlewares:",
          ...routeMiddlewares.map((middleware) => `        - ${middleware}`)
        )
      }
    }
    const redirectRegex = (middleware: string, redirect: TraefikRedirect) => {
      middlewares.push(
        `    ${middleware}:`,
        "      redirectRegex:",
        `        regex: ${JSON.stringify(redirect.regex)}`,
        `        replacement: ${JSON.stringify(redirect.replacement)}`,
        `        permanent: ${redirect.permanent}`
      )
    }
    const { aliases, served } = webRouteHosts(route)

    if (route.redirect) {
      const hosts = [...served, ...aliases]
      router(name, hosts, "websecure", NOOP_SERVICE, [`${name}-to`])
      router(`${name}-http`, hosts, "web", NOOP_SERVICE, [`${name}-to`])
      redirectRegex(`${name}-to`, traefikRedirect(route.redirect))
      continue
    }

    const strip = route.path && route.stripPrefix ? [`${name}-strip`] : []
    const serving = [
      ...(compresses && route.compress ? [COMPRESS_MIDDLEWARE] : []),
      ...strip,
    ]
    router(name, served, "websecure", name, serving)
    // Its own HTTP router, so plain HTTP can't fall through to a shorter
    // path's route that serves HTTP.
    router(
      `${name}-http`,
      served,
      "web",
      name,
      route.httpsRedirect ? [`${name}-redirect`] : serving
    )
    if (route.httpsRedirect) {
      middlewares.push(
        `    ${name}-redirect:`,
        "      redirectScheme:",
        "        scheme: https",
        "        permanent: true"
      )
    }
    services.push(
      `    ${name}:`,
      "      loadBalancer:",
      "        servers:",
      `          - url: ${JSON.stringify(`http://${routeUpstreamHost(resources, route)}:${route.targetPort}`)}`
    )
    if (strip.length > 0) {
      middlewares.push(
        `    ${name}-strip:`,
        "      stripPrefix:",
        "        prefixes:",
        `          - ${JSON.stringify(route.path)}`
      )
    }
    if (aliases.length > 0) {
      router(`${name}-www`, aliases, "websecure", NOOP_SERVICE, [`${name}-www`])
      router(`${name}-www-http`, aliases, "web", NOOP_SERVICE, [
        route.httpsRedirect ? `${name}-www` : `${name}-www-plain`,
      ])
      redirectRegex(`${name}-www`, traefikCanonicalRedirect(route, "https"))
      if (!route.httpsRedirect) {
        redirectRegex(
          `${name}-www-plain`,
          traefikCanonicalRedirect(route, "http")
        )
      }
    }
  }
  return { middlewares, routers, services }
}

// The address Traefik serves by IP rather than by name, if any: Hearth's in
// platform mode, or the Relay's own when it's in Traefik mode at an address.
// None for a Traefik too old to load the IP resolver, which then keeps
// serving everything else.
function traefikIpHost(
  config: Pick<RelayConfig, "advertisedHost" | "platformEdge" | "proxyMode">,
  image: string
): string | null {
  if (!traefikLoadsIpResolver(image)) return null
  if (config.platformEdge) {
    return isIP(config.platformEdge.host) !== 0
      ? config.platformEdge.host
      : null
  }
  return config.proxyMode === "traefik" && isIP(config.advertisedHost) !== 0
    ? config.advertisedHost
    : null
}

// The IP resolver's settings load from Traefik v3.6: `profile` came in
// v3.5 and `disableCommonName` in v3.6. An image counts only when its tag
// names v3.6 or later, or it has no tag or `latest`, which is current. A
// digest or other tag could be any version, so it doesn't.
function traefikLoadsIpResolver(image: string): boolean {
  const name = image.slice(image.lastIndexOf("/") + 1)
  const [reference = "", digest] = name.split("@")
  const colon = reference.indexOf(":")
  const tag = colon === -1 ? null : reference.slice(colon + 1)
  if (tag === null) return digest === undefined
  if (tag === "latest") return true
  return tagIsV36(tag)
}

/**
 * Whether a Traefik compresses the routes that ask it to. One too old to
 * know a setting refuses its whole file, and with it every route, so only an
 * image whose tag names v3.6 or later is given these: `latest` may have been
 * pulled long ago.
 */
export function traefikCompresses(image: string): boolean {
  return tagIsV36(/:([^:@/]+)$/u.exec(image)?.[1] ?? "")
}

function tagIsV36(tag: string): boolean {
  const version = /^v?(\d+)\.(\d+)(?:\.|-|$)/u.exec(tag)
  if (!version) return false
  const major = Number(version[1])
  const minor = Number(version[2])
  return major > 3 || (major === 3 && minor >= 6)
}

function traefikRouteName(id: string): string {
  return `kiln-route-${id.replaceAll("-", "")}`
}

function isTraefikHostname(value: string): boolean {
  return /^[A-Za-z0-9.:[\]-]+$/u.test(value)
}

export async function discoverExternalTraefikContainer(input: {
  docker: DockerEngine
  edgeNetwork: string
  resourceNamespace: string | null
  settings: RelayProxySettings
}): Promise<string | null> {
  const { docker } = input
  if (input.settings.mode === "coolify") {
    return firstTraefikContainer(docker, ["coolify-proxy"])
  }
  if (input.resourceNamespace) {
    const attached = await recoverPromise(
      async () =>
        Object.values(
          (await Effect.runPromise(docker.inspectNetwork(input.edgeNetwork)))
            .Containers ?? {}
        ).map((container) => container.Name),
      () => []
    )
    return firstTraefikContainer(docker, attached)
  }

  const candidates = ["coolify-proxy"]
  const ports = await Promise.all(
    [80, 443].map((port) =>
      recoverPromise(
        async () =>
          (
            await Effect.runPromise(
              docker.listContainers({ filters: { publish: [String(port)] } })
            )
          ).map(containerName),
        () => []
      )
    )
  )
  for (const names of ports) candidates.push(...names)
  return firstTraefikContainer(docker, Array.from(new Set(candidates)))
}

async function firstTraefikContainer(
  docker: DockerEngine,
  names: ReadonlyArray<string>
): Promise<string | null> {
  for (const name of names) {
    const inspected = await recoverPromise(
      async () => {
        const container = await Effect.runPromise(docker.inspectContainer(name))
        return `${container.State.Running} ${container.Config.Image}`.toLowerCase()
      },
      () => ""
    )
    if (
      inspected.startsWith("true traefik:") ||
      inspected.startsWith("true traefik@")
    ) {
      return name
    }
  }
  return null
}
