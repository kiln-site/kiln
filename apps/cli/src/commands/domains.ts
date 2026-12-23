import {
  CliDomainHostname,
  CliDomainLabel,
  CliDomainPath,
  CliDomainRedirectTo,
  CliDomainRequest,
  CliDomainWww,
  NO_ROUTE_PATH,
  relayInstanceWebRouteInputSchema,
  relayWebRouteRedirectSchema,
  type CliDomain,
} from "@workspace/contracts"
import { Effect, Option, Schema } from "effect"
import { Argument, Command, Flag } from "effect/cli"

import { asking, Hearth, longRequest, RequestTimeout } from "../api.js"
import { usageError } from "../errors.js"
import { answer, line, lines, tableOr } from "../output.js"
import { instanceId } from "../params.js"

// `kiln domains list|sync|add|update|remove|primary <id>`: a game server's, an
// App's or a database's domains, by the instance's ID alone. Hearth decides
// what each kind's domain is and takes; the CLI names one by its hostname,
// and by its path where several web routes share it.

type Domain = typeof CliDomain.Type

const uses: Record<Domain["use"], string> = {
  join: "join address",
  web: "web route",
  database: "public name",
  unrouted: "unrouted address",
}

const isHostname = Schema.is(CliDomainHostname)
const isPath = Schema.is(CliDomainPath)
const isService = Schema.is(CliDomainRequest.fields.service.schema)
const isPort = Schema.is(CliDomainRequest.fields.port.schema)
const isLabel = Schema.is(CliDomainLabel)
// A redirect's URL as Hearth saves one, so a URL it can't save is refused
// before anything is sent.
const isRedirectTo = (value: string) =>
  Schema.is(CliDomainRedirectTo)(value) &&
  relayWebRouteRedirectSchema.shape.to.safeParse(value).success

// What a new route and a new redirect are when nothing else is asked, as
// the route's schema gives them: a domain's options are shown where they
// differ.
const newRoute = relayInstanceWebRouteInputSchema.parse({
  hostname: "example.com",
  path: null,
  targetPort: 80,
})
const newRedirect = relayWebRouteRedirectSchema.parse({
  to: "https://example.com",
})

const hostnameExpectation = "a hostname, such as play.example.com"

const hostname = Argument.String("hostname").pipe(
  Argument.withDescription(
    "The domain's hostname, as `kiln domains list` shows it"
  ),
  Argument.filter(isHostname, () => hostnameExpectation)
)

const pathFlag = (description: string) =>
  Flag.String("path").pipe(
    Flag.withDescription(description),
    Flag.filter(isPath, () => "a path, such as /api"),
    Flag.optional
  )

const whichPath = pathFlag(
  `The web route's path, where several answer on the hostname; ${NO_ROUTE_PATH} for the one with no path`
)

// As a route is written after its hostname: nothing for the one with no
// path, however it was named.
const routePath = (path: Option.Option<string>) =>
  Option.match(path, {
    onNone: () => "",
    onSome: (at) => (at === NO_ROUTE_PATH ? "" : at),
  })

const query = (path: Option.Option<string>) =>
  Option.match(path, { onNone: () => ({}), onSome: (at) => ({ path: at }) })

// "web route shop.example.com/api to port 3000 of web".
function describe(domain: Domain): string {
  const at = `${domain.hostname}${domain.path ?? ""}`
  const target = domain.redirect
    ? ` redirecting to ${domain.redirect.to}`
    : domain.port !== null
      ? ` on port ${domain.port}`
      : domain.targetPort !== null
        ? ` to port ${domain.targetPort}${domain.service ? ` of ${domain.service}` : ""}`
        : ""
  return `${uses[domain.use]} ${at}${target}`
}

// The port it reaches or is reached at, whichever it has.
const portOf = (domain: Domain) => domain.targetPort ?? domain.port

// Whether Cloudflare proxies its record; "-" where Kiln keeps none.
const proxyOf = (domain: Domain) =>
  domain.proxied === null ? "-" : domain.proxied ? "proxied" : "dns-only"

// A web route's options that differ from a new route's, each written as
// the flag that sets it; its redirect's URL is shown beside where it goes.
// Whether its path is stripped matters only for a route with one.
function optionsOf(domain: Domain): Array<string> {
  const { redirect } = domain
  return [
    ...(domain.name ? [`label=${JSON.stringify(domain.name)}`] : []),
    ...(domain.www !== null && domain.www !== newRoute.www
      ? [`www=${domain.www}`]
      : []),
    ...(domain.httpsRedirect !== null &&
    domain.httpsRedirect !== newRoute.httpsRedirect
      ? [domain.httpsRedirect ? "https-redirect" : "no-https-redirect"]
      : []),
    ...(domain.compress !== null && domain.compress !== newRoute.compress
      ? [domain.compress ? "compress" : "no-compress"]
      : []),
    ...(domain.path !== null &&
    domain.stripPrefix !== null &&
    domain.stripPrefix !== newRoute.stripPrefix
      ? [domain.stripPrefix ? "strip-prefix" : "no-strip-prefix"]
      : []),
    ...(redirect && redirect.permanent !== newRedirect.permanent
      ? [redirect.permanent ? "permanent" : "temporary"]
      : []),
    ...(redirect && redirect.preservePath !== newRedirect.preservePath
      ? [redirect.preservePath ? "keep-path" : "no-keep-path"]
      : []),
  ]
}

// What its certificate still waits for, as Hearth's Network page says it;
// "-" once it has one, or where the Relay's Traefik doesn't get it.
function certificateOf(domain: Domain): string {
  const { certificate } = domain
  if (!certificate) return "-"
  if (certificate.retryAt && certificate.retryAt > Date.now())
    return "limited until " + new Date(certificate.retryAt).toISOString()
  if (certificate.deferred) return "deferred"
  if (certificate.dns && certificate.dns !== "ready")
    return "DNS " + certificate.dns
  if (!certificate.failed) return "verifying"
  return certificate.waitingFor === "dns" ? "waiting for dns" : "failed"
}

// Why it isn't working: its DNS first, then its certificate.
const errorOf = (domain: Domain) =>
  domain.error ?? domain.certificate?.error ?? null

// Where its DNS and certificate stand, when Hearth says.
function statusLines(domain: Domain): Array<string> {
  const certificate = certificateOf(domain)
  return [
    ...(domain.status ? [`Status: ${domain.status}`] : []),
    ...(certificate === "-" ? [] : [`Certificate: ${certificate}`]),
    ...(domain.error ? [`Error: ${domain.error}`] : []),
    ...(domain.certificate?.error
      ? [`Certificate error: ${domain.certificate.error}`]
      : []),
  ]
}

// One domain as a change answers it: how it goes, its options, its DNS.
function detailLines(domain: Domain): Array<string> {
  const options = optionsOf(domain)
  return [
    ...(domain.proxied === null
      ? []
      : [`Proxy: ${domain.proxied ? "through Cloudflare" : "DNS only"}`]),
    ...(options.length > 0 ? [`Options: ${options.join(" ")}`] : []),
    ...statusLines(domain),
  ]
}

const switchFlag = (name: string, description: string) =>
  Flag.Boolean(name).pipe(
    Flag.withDescription(description),
    Flag.withoutNegation,
    Flag.withDefault(false)
  )

const portFlag = (description: string) =>
  Flag.Int("port").pipe(
    Flag.withDescription(description),
    Flag.filter(isPort, () => "a port from 1 to 65535"),
    Flag.optional
  )

const serviceFlag = (description: string) =>
  Flag.String("service").pipe(
    Flag.withDescription(description),
    Flag.filter(isService, () => "a Compose service's name"),
    Flag.optional
  )

// What a web route takes beside where it answers and what it reaches, and
// its name's proxy, for adding one and changing one alike. Each pair of
// switches turns a setting on or off; neither leaves it as it is.
const routeFlags = {
  label: Flag.String("label").pipe(
    Flag.withDescription(
      "A web route's label, shown beside its hostname; empty for none"
    ),
    Flag.filter(isLabel, () => "a label of at most 32 characters"),
    Flag.optional
  ),
  www: Flag.Literals("www", CliDomainWww.literals).pipe(
    Flag.withDescription(
      "What a web route's www counterpart does: none, redirect here, or serve the same"
    ),
    Flag.optional
  ),
  httpsRedirect: switchFlag(
    "https-redirect",
    "Redirect plain HTTP to HTTPS, as a new web route does"
  ),
  noHttpsRedirect: switchFlag(
    "no-https-redirect",
    "Serve plain HTTP as well as HTTPS"
  ),
  compress: switchFlag(
    "compress",
    "Compress what a web route serves, as a new one does"
  ),
  noCompress: switchFlag(
    "no-compress",
    "Send what a web route serves uncompressed"
  ),
  stripPrefix: switchFlag(
    "strip-prefix",
    "Take a web route's path off before the request reaches the port, as a new one does"
  ),
  noStripPrefix: switchFlag(
    "no-strip-prefix",
    "Pass the request's whole path to the port"
  ),
  proxy: switchFlag(
    "proxy",
    "Put its name through Cloudflare's proxy, where Kiln keeps its DNS record"
  ),
  noProxy: switchFlag(
    "no-proxy",
    "Take its name out of Cloudflare's proxy: DNS only"
  ),
  redirectTo: Flag.String("redirect-to").pipe(
    Flag.withDescription(
      "Make it a web route that redirects its visitors to this URL, with no port"
    ),
    Flag.filter(isRedirectTo, () => "an http or https URL"),
    Flag.optional
  ),
  permanent: switchFlag(
    "permanent",
    "Redirect permanently (301), as a new redirect does"
  ),
  temporary: switchFlag("temporary", "Redirect temporarily (302)"),
  keepPath: switchFlag(
    "keep-path",
    "Keep the request's path and query in a redirect, as a new one does"
  ),
  noKeepPath: switchFlag(
    "no-keep-path",
    "Send a redirect's visitors to its URL alone"
  ),
}

type RouteFlags = {
  readonly [
    Key in keyof typeof routeFlags
  ]: (typeof routeFlags)[Key] extends Flag.Flag<infer A> ? A : never
}

// A field of a request, when its flag was given.
const field = <Key extends string, A>(
  key: Key,
  value: Option.Option<A>
): { [K in Key]?: A } =>
  Option.isSome(value) ? ({ [key]: value.value } as { [K in Key]?: A }) : {}

// A setting one switch turns on and the other off, or neither touches.
const choice = (on: boolean, off: boolean, flags: readonly [string, string]) =>
  on && off
    ? Effect.fail(usageError(`Pass ${flags[0]} or ${flags[1]}, not both.`))
    : Effect.succeed(
        on ? Option.some(true) : off ? Option.some(false) : Option.none()
      )

// The route's options and its redirect's, as the flags ask them.
const routeOptions = Effect.fnUntraced(function* (input: RouteFlags) {
  const httpsRedirect = yield* choice(
    input.httpsRedirect,
    input.noHttpsRedirect,
    ["--https-redirect", "--no-https-redirect"]
  )
  const compress = yield* choice(input.compress, input.noCompress, [
    "--compress",
    "--no-compress",
  ])
  const stripPrefix = yield* choice(input.stripPrefix, input.noStripPrefix, [
    "--strip-prefix",
    "--no-strip-prefix",
  ])
  const proxied = yield* choice(input.proxy, input.noProxy, [
    "--proxy",
    "--no-proxy",
  ])
  const permanent = yield* choice(input.permanent, input.temporary, [
    "--permanent",
    "--temporary",
  ])
  const preservePath = yield* choice(input.keepPath, input.noKeepPath, [
    "--keep-path",
    "--no-keep-path",
  ])
  return {
    options: {
      ...field("name", input.label),
      ...field("www", input.www),
      ...field("httpsRedirect", httpsRedirect),
      ...field("compress", compress),
      ...field("stripPrefix", stripPrefix),
      ...field("proxied", proxied),
    },
    // How a redirect goes, without where.
    redirecting: {
      ...field("permanent", permanent),
      ...field("preservePath", preservePath),
    },
  }
})

const redirectHow = "--permanent, --temporary, --keep-path and --no-keep-path"

const list = Command.make(
  "list",
  { id: instanceId },
  asking(({ id }) =>
    Effect.gen(function* () {
      const { api } = yield* Hearth
      const found = yield* api.domains.list({ params: { id } })
      return answer(found, ({ domains }) => {
        // A name Hearth has no DNS record for has neither proxy nor status:
        // say so once, rather than leave the dashes to guesswork. A name
        // another row shows the DNS of, as a join address, isn't one.
        const recorded = new Set(
          domains
            .filter((domain) => domain.status !== null)
            .map((domain) => domain.hostname)
        )
        const outside = [
          ...new Set(
            domains
              .filter(
                (domain) =>
                  domain.status === null && !recorded.has(domain.hostname)
              )
              .map((domain) => domain.hostname)
          ),
        ]
        const listed = tableOr(
          "No domains.",
          [
            "HOSTNAME",
            "USE",
            "PRIMARY",
            "PORT",
            "SERVICE",
            "PATH",
            "PROXY",
            "OPTIONS",
            "STATUS",
            "CERTIFICATE",
            "ERROR",
          ],
          domains.map((domain) => {
            const options = optionsOf(domain)
            return [
              domain.hostname,
              domain.use,
              domain.primary ? "*" : "",
              portOf(domain) === null ? "-" : String(portOf(domain)),
              domain.service ?? "-",
              domain.path ?? "-",
              proxyOf(domain),
              [
                ...(domain.redirect ? [`→ ${domain.redirect.to}`] : []),
                ...options,
              ].join(" ") || "-",
              domain.status ?? "-",
              certificateOf(domain),
              errorOf(domain) ?? "",
            ]
          })
        )
        return outside.length === 0
          ? listed
          : listed +
              line() +
              line(
                `Hearth has no DNS record for ${outside.join(", ")}, so Kiln doesn't manage ${
                  outside.length === 1 ? "its" : "their"
                } DNS.`
              )
      })
    })
  )
).pipe(Command.withDescription("List an instance's domains"))

const sync = Command.make(
  "sync",
  { id: instanceId },
  asking(({ id }) =>
    Effect.gen(function* () {
      const { api } = yield* Hearth
      const result = yield* api.domains
        .sync({ params: { id } })
        .pipe(Effect.provideService(RequestTimeout, longRequest))
      return answer(result, ({ synced }) =>
        line(
          synced === 0
            ? `No managed hostnames to sync for ${id}.`
            : `Synced DNS for ${synced} ${synced === 1 ? "hostname" : "hostnames"} on ${id}.`
        )
      )
    })
  )
).pipe(
  Command.withDescription(
    "Sync one instance's managed DNS records with its Relay's advertised address. Leaves external records alone."
  )
)

const certificate = (action: "check" | "retry") =>
  Command.make(
    action,
    {
      id: instanceId,
      hostname,
      force: switchFlag(
        "force",
        "Retry despite DNS checks. A failed validation can use a Let's Encrypt attempt."
      ),
    },
    asking(({ id, hostname, force }) =>
      Effect.gen(function* () {
        if (action === "check" && force)
          return yield* usageError("--force only applies to domains retry.")
        const { api } = yield* Hearth
        if (force)
          yield* Effect.sync(() =>
            process.stderr.write(
              "Ignoring DNS readiness. A failed validation can count against Let's Encrypt limits.\n"
            )
          )
        const result = yield* api.domains
          .certificate({
            params: { id, hostname },
            payload: { action: force ? "force" : action },
          })
          .pipe(Effect.provideService(RequestTimeout, longRequest))
        return answer(result, ({ asked, certificate: pending }) => {
          if (!pending)
            return line("No pending certificate for " + hostname + ".")
          return lines([
            asked
              ? "Asked for a certificate for " + hostname + "."
              : "No certificate requested for " + hostname + ".",
            "DNS: " +
              (pending.dns ?? "unchecked") +
              (pending.checkedAt
                ? " at " + new Date(pending.checkedAt).toISOString()
                : ""),
            ...(pending.deferred
              ? [
                  "Certificate deferred. Run kiln domains retry " +
                    id +
                    " " +
                    hostname +
                    " when ready.",
                ]
              : []),
            ...(pending.retryAt
              ? ["Retry after " + new Date(pending.retryAt).toISOString()]
              : []),
            ...(pending.error ? [pending.error] : []),
            ...(pending.accountRefused
              ? ["A Relay administrator can restart the proxy from Hearth."]
              : []),
          ])
        })
      })
    )
  ).pipe(
    Command.withDescription(
      action === "check"
        ? "Refresh DNS and certificate status without placing an order"
        : "Retry after a fresh DNS check. --force bypasses DNS readiness only."
    )
  )

const add = Command.make(
  "add",
  {
    id: instanceId,
    hostname: Argument.String("hostname").pipe(
      Argument.withDescription(
        "The hostname; generated for a game server's join address or a database's name when left out"
      ),
      Argument.filter(isHostname, () => hostnameExpectation),
      Argument.optional
    ),
    port: portFlag(
      "A web route's target port (on a game server, makes it a web route), or a database's public port, which its first name needs"
    ),
    service: serviceFlag(
      "The App service a web route reaches; its one service when left out"
    ),
    path: pathFlag("The path a web route answers on; every path when left out"),
    deferCertificate: switchFlag(
      "defer-certificate",
      "Stage a new web hostname until domains retry"
    ),
    primary: switchFlag(
      "primary",
      "Make it the primary address: an App's web route, or a game server's join address, which becomes its connect address"
    ),
    ...routeFlags,
  },
  asking((input) =>
    Effect.gen(function* () {
      const { options, redirecting } = yield* routeOptions(input)
      if (
        Option.isNone(input.redirectTo) &&
        Object.keys(redirecting).length > 0
      ) {
        return yield* usageError(`${redirectHow} go with --redirect-to.`)
      }
      const { api } = yield* Hearth
      const added = yield* api.domains
        .add({
          params: { id: input.id },
          payload: {
            ...field("hostname", input.hostname),
            ...field("port", input.port),
            ...field("service", input.service),
            ...query(input.path),
            ...(input.deferCertificate ? { deferCertificate: true } : {}),
            ...(input.primary ? { primary: true } : {}),
            ...options,
            ...Option.match(input.redirectTo, {
              onNone: () => ({}),
              onSome: (to) => ({ redirect: { to, ...redirecting } }),
            }),
          },
        })
        .pipe(Effect.provideService(RequestTimeout, longRequest))
      return answer(added, (domain) =>
        lines([
          `Added ${describe(domain)}.`,
          ...(domain.primary ? ["It is the primary address."] : []),
          ...detailLines(domain),
        ])
      )
    })
  )
).pipe(
  Command.withShortDescription("Add a domain to an instance"),
  Command.withDescription(
    "Add a domain. A game server's is a join address under a vanity domain it may use, generated when the hostname is left out, or with --port or --redirect-to a web route. An App's is a web route to --port, reaching its one service unless --service names one, or redirecting to --redirect-to. A database's is a public name, generated when left out; its first opens it to the internet at --port. A web route's options left out are a new route's, and its name stays proxied or DNS only as it is. Hearth refuses what a kind's domain doesn't take, such as a route's options or the proxy for a join address or a database's name."
  ),
  Command.withExamples([
    {
      command: "kiln domains add <server-id> play.example.com",
      description: "A game server's join address",
    },
    {
      command: "kiln domains add <server-id> map.example.com --port 8100",
      description: "A web route to a game server's port",
    },
    {
      command:
        "kiln domains add <app-id> shop.example.com --port 3000 --primary",
      description: "An App's web route, made its primary address",
    },
    {
      command:
        "kiln domains add <app-id> www.example.com --redirect-to https://example.com --temporary",
      description: "A web route that redirects elsewhere",
    },
    {
      command: "kiln domains add <app-id> shop.example.com --port 3000 --proxy",
      description: "A web route whose name goes through Cloudflare's proxy",
    },
    {
      command: "kiln domains add <database-id> --port 5432",
      description: "Open a database at a generated name",
    },
  ])
)

const update = Command.make(
  "update",
  {
    id: instanceId,
    hostname,
    path: whichPath,
    port: portFlag(
      "A web route's target port, or the public port a database's names are reached at"
    ),
    service: serviceFlag("The App service a web route reaches"),
    ...routeFlags,
    noRedirect: switchFlag(
      "no-redirect",
      "Make a redirecting web route serve --port again"
    ),
  },
  asking(({ hostname, id, noRedirect, path, port, service, ...input }) =>
    Effect.gen(function* () {
      const { options, redirecting } = yield* routeOptions(input)
      const redirects =
        Option.isSome(input.redirectTo) || Object.keys(redirecting).length > 0
      if (noRedirect && redirects) {
        return yield* usageError(
          `Pass --no-redirect alone, without --redirect-to, ${redirectHow}.`
        )
      }
      const payload = {
        ...field("port", port),
        ...field("service", service),
        ...options,
        ...(noRedirect
          ? { redirect: null }
          : redirects
            ? {
                redirect: {
                  ...field("to", input.redirectTo),
                  ...redirecting,
                },
              }
            : {}),
      }
      if (Object.keys(payload).length === 0) {
        return yield* usageError(
          "Name something to change, such as --port, --www or --proxy."
        )
      }
      const { api } = yield* Hearth
      const changed = yield* api.domains
        .update({ params: { id, hostname }, query: query(path), payload })
        .pipe(Effect.provideService(RequestTimeout, longRequest))
      return answer(changed, (domain) =>
        lines([
          `Changed ${describe(domain)}.`,
          ...(domain.primary ? ["It is the primary address."] : []),
          ...detailLines(domain),
        ])
      )
    })
  )
).pipe(
  Command.withShortDescription("Change one of an instance's domains"),
  Command.withDescription(
    "Change a domain in place: what you pass changes, and the rest stays. A web route takes its port, service, label, www, HTTPS redirect, path stripping, redirect and Cloudflare's proxy; --redirect-to makes it a redirect, which takes its port away, and --no-redirect with --port makes it serve again. The proxy switches only where Kiln keeps the name's DNS record. A database's name takes --port, which moves the port all its names are reached at. A join address changes only on its Network page, by renaming, or with `kiln domains primary`. Where several web routes answer on the hostname, name one with --path: its path, or none for the one with no path."
  ),
  Command.withExamples([
    {
      command: "kiln domains update <app-id> shop.example.com --port 8080",
      description: "Point a web route at another port",
    },
    {
      command:
        "kiln domains update <app-id> example.com --www redirect --no-proxy",
      description: "Redirect www.example.com here, DNS only",
    },
    {
      command:
        "kiln domains update <server-id> map.example.com --path /old --redirect-to https://map.example.com/new",
      description: "Make one route of several a redirect",
    },
    {
      command:
        "kiln domains update <app-id> old.example.com --no-redirect --port 3000",
      description: "Make a redirect serve a port again",
    },
  ])
)

const remove = Command.make(
  "remove",
  { id: instanceId, hostname, path: whichPath },
  asking(({ hostname, id, path }) =>
    Effect.gen(function* () {
      const { api } = yield* Hearth
      const removed = yield* api.domains
        .remove({ params: { id, hostname }, query: query(path) })
        .pipe(Effect.provideService(RequestTimeout, longRequest))
      return answer(removed, () =>
        line(`Removed ${hostname}${routePath(path)}.`)
      )
    })
  )
).pipe(
  Command.withShortDescription("Remove one of an instance's domains"),
  Command.withDescription(
    "Remove a domain, at once and without asking. A join address stops working immediately. Removing a database's last public name closes the database to the internet. Where several web routes answer on the hostname, name one with --path: its path, or none for the one with no path."
  )
)

const primary = Command.make(
  "primary",
  { id: instanceId, hostname, path: whichPath },
  asking(({ hostname, id, path }) =>
    Effect.gen(function* () {
      const { api } = yield* Hearth
      const starred = yield* api.domains
        .primary({ params: { id, hostname }, query: query(path) })
        .pipe(Effect.provideService(RequestTimeout, longRequest))
      return answer(starred, (domain) =>
        lines([
          `${domain.hostname}${domain.path ?? ""} is now the primary address.`,
          ...detailLines(domain),
        ])
      )
    })
  )
).pipe(
  Command.withShortDescription("Make a domain the instance's primary address"),
  Command.withDescription(
    "Make a domain the instance's primary address: a game server's join address or an App's web route. A database has none."
  )
)

export const domains = Command.make("domains").pipe(
  Command.withDescription(
    "An instance's domains: join addresses, web routes and public names"
  ),
  Command.withSubcommands([
    list,
    sync,
    certificate("check"),
    certificate("retry"),
    add,
    update,
    remove,
    primary,
  ])
)
