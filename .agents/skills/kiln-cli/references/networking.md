## Domains

`kiln domains` works on a game server's, an App's or a database's
domains, by the instance's ID; a tunnel, a gateway or a Relay has none of
its own.

```sh
kiln domains list <id>
kiln domains sync <id>
kiln domains add <app-id> staged.example.com --port 3000 --defer-certificate
kiln domains check <id> staged.example.com
kiln domains retry <id> staged.example.com
kiln domains add <server-id>
kiln domains add <server-id> play.example.com
kiln domains add <server-id> map.example.com --port 8100
kiln domains add <app-id> shop.example.com --port 3000
kiln domains add <app-id> shop.example.com --port 8080 --service api --path /api
kiln domains add <app-id> shop.example.com --port 3000 --primary
kiln domains add <database-id> --port 5432
kiln domains add <database-id> db.example.com
kiln domains add <app-id> shop.example.com --port 3000 --proxy --label Shop
kiln domains add <app-id> www.example.com --redirect-to https://example.com --temporary
kiln domains update <app-id> shop.example.com --port 8080
kiln domains update <app-id> example.com --www redirect --no-https-redirect
kiln domains update <app-id> shop.example.com --path /api --no-strip-prefix
kiln domains update <app-id> old.example.com --no-redirect --port 3000
kiln domains update <database-id> db.example.com --port 5433
kiln domains remove <id> <hostname>
kiln domains remove <app-id> shop.example.com --path /api
kiln domains primary <id> <hostname>
```

After a Relay changes its public address, `kiln domains sync <id>`
updates the managed DNS records for **one instance**. Verify its Relay's
public address first. The command needs a connected Relay for managed
records, full CLI access and the instance's network write permission
(`database.network.public-port.write` for a database). It skips external
records and names being renamed or removed. It never takes over a record.
`--json` returns `{ synced }`, counting managed hostnames including ones
already up to date. On partial failure, check `kiln domains list <id>`
before retrying. Verify HTTPS separately.

`list` shows each domain's hostname, its use (`join`, `web`, `database`,
or `unrouted` for an App's own generated address no route answers on yet),
a `*` on the primary address, its port (a web route's target port or a
database's public port), an App route's service and a web route's path,
whether its name goes through Cloudflare's proxy (`proxied`, `dns-only`, or
`-` where Kiln keeps no DNS record of its own for it), its options, its DNS
status, its certificate, and its last error. A name with no status is one
Hearth has no DNS record for, as for a name under no domain connected to
Kiln; a line under the table names those. CERTIFICATE is where a web
route's or a public name's HTTPS certificate stands with the Relay's
bundled Traefik. The status shows DNS readiness, a deferral, a retry
deadline, verification or failure. A dash means no pending certificate.
ERROR shows the DNS error or Traefik’s most recent issuance failure.

Use `--defer-certificate` to stage a new web hostname on a bundled
Traefik Relay. DNS management still runs. Check each hostname, including
any www alias, with `kiln domains check <id> <hostname>`. This refreshes
DNS without ordering. Use `kiln domains retry <id> <hostname>` once ready.
For a proxy hiding the origin, independently verify that HTTP challenges
reach this Relay before using `retry --force`. It bypasses DNS only and can
consume a failed validation attempt. Never force through an unexplained
mismatch. Neither command restarts the proxy. For an account refusal a
Relay administrator can confirm a restart from Hearth. All the proxy's
routes may briefly lose service.

OPTIONS shows a redirect's URL (`→ https://…`) and,
written as the flags that set them, only the options that differ from a
new route's: `label="…"`, `www=…`, `no-https-redirect`, `no-strip-prefix`
(on a route with a path), `temporary`, `no-keep-path`. A redirect shows no
port and no service.

`--json` has every field, and a web route's are named as a Kiln file's
`routes` name them, so they are a starting point for one: `targetPort` (null
for a redirect), `service`, `path`, `name` (its label), `www`,
`httpsRedirect`, `stripPrefix`, `redirect` (`to`, `permanent`,
`preservePath`), `proxied` and `primary`. A database's public port is
`port`. Fields that don't apply are null; drop them, and `use`, `status`,
`certificate` (including `dns`, `checkedAt`, `deferred`, `retryAt`, `accountRefused`, `waitingFor`, `failed`, `error`) and `error`, when writing a
Kiln file. It isn't an exact export: `proxied`
is the route's hostname's, while a file's applies to its `www` name too.
For example:

```sh
kiln domains list <app-id> --json | jq '[.domains[] | select(.use == "web")
  | {hostname, targetPort, service, path, name, www, httpsRedirect,
     stripPrefix, redirect, proxied, primary}
  | with_entries(select(.value != null))]'
```

What `add` makes depends on the kind:

- A game server: without `--port`, a join address under a vanity domain the
  account may use, generated when the hostname is left out; `--primary`
  makes it the server's primary address, the one players connect with.
  With `--port`, a web route to that port of the server instead, which is
  never its primary address.
- An App: a web route; the hostname and `--port` are required. It reaches
  the App's one service, and a Compose App's must name one with
  `--service`. `--path` makes it answer on one path only; `--primary` makes
  it the App's primary address.
- A database: a public name, generated when the hostname is left out. Its
  first opens the database to the internet, at the `--port` it needs.

A web route also takes `--label`, `--www none|redirect|serve` (what its
`www` counterpart does; Hearth refuses it for a name with none),
`--no-https-redirect` (serve plain HTTP too), `--no-strip-prefix` (pass
the whole path to the port), and `--redirect-to <url>`, which makes it a
redirect with no port, permanent and keeping the request's path unless
`--temporary` or `--no-keep-path`; on a game server, `--redirect-to` makes
it a web route as `--port` does. `--proxy` puts its name through
Cloudflare's proxy and `--no-proxy` keeps it DNS only; left out, the name
stays as it is. Hearth refuses the proxy for a name Kiln keeps no DNS
record for (under a domain managed elsewhere, in no connected zone, or with
a record Cloudflare already had), and refuses route options and the proxy
for a join address or a database's name.

`update <id> <hostname>` changes one domain in place; what isn't passed
stays. A web route takes `--port`, `--service` (an App's), and every option
above, each with its opposite (`--https-redirect`, `--strip-prefix`,
`--permanent`, `--keep-path`). `--redirect-to` makes it a redirect and
takes its port away; on a redirect, `--temporary` or `--no-keep-path`
alone change how it redirects. `--no-redirect` with `--port` makes it
serve a port again. The proxy switches only where Kiln keeps the name's
DNS record. A database's name takes only `--port`, which moves the port all
its names are reached at. A join address is refused: it is renamed on its
Network page and starred with `primary`. A route an App's Kiln file holds
is refused (`conflict`): change it in the file. An update with nothing to
change is refused before anything is sent.

A join address goes under a vanity domain, and a database's name under a
domain on Hearth's Domains page; Hearth refuses one that isn't, or says
when there's no vanity domain to generate one under. A web route's hostname
under none of them is saved, and pointing its DNS at the Relay is left to
whoever owns it (Hearth's Domains page lists it as Manual DNS).

`remove` asks nothing and has no confirmation: the domain is gone at once.
A join address stops working immediately, and removing a database's last
public name closes it to the internet. `primary` stars a game server's join
address or an App's web route; a database has no primary address. Where
several web routes answer on one hostname, name the one to change, remove
or star with `--path`: its path, or `none` for the route with no path.
Without `--path` Hearth refuses and lists them. Renaming an address,
taking over an existing DNS record, and DNS connections are Hearth's pages'
alone. Changing domains needs a
full-access credential and the network permission that kind's page needs.

## Ports

`kiln ports list|add|update|remove <id>` works on any instance's ports, by
its ID: a game server's or an App's. `kiln server ports` and
`kiln app ports` are the same with the kind checked. Hearth decides what
each kind's port takes and refuses the rest in its words (exit 1,
`invalid_request`); a database's or a tunnel's ID is refused, saying it has
no ports of its own.

```sh
kiln ports list <id>
kiln ports add <server-id> --name "Voice chat" --internal 24454 --protocol udp
kiln ports add <server-id> --name Map --internal 8100 --public 30100
kiln ports update <server-id> "Voice chat" --protocol both
kiln ports update <server-id> primary --internal 25565 --public 25566
kiln ports remove <server-id> "Voice chat"
kiln ports add <app-id> --internal 80 --public 8080
kiln ports update <app-id> 8080-tcp --internal 3000
kiln ports remove <app-id> 8080
```

`list` shows each port's ID, name (a game server's alone), kind
(`primary` for the game port, `brick` for one its Brick opens, `custom` for
one added to a game server, `published` for an App's), its internal and
public port, protocol, the address players reach a game server's at, and
its status: `open`, `stopped`, `pending-restart`, `not-configured`, or for
an App `pending-deploy` (saved since it last deployed) and `unknown` (its
Relay didn't say).

A port to change or remove is named as `list` shows it: a game server's by
its ID (`primary`, `brick-…`, or 8 hex digits), or by its name where only
one port has it; an App's by its public port and protocol (`8080-tcp`), or
its public port alone where only one protocol publishes it. Hearth refuses
a name several share, listing their IDs. A port number is checked (1 to
65535), a name's length and the protocol (`tcp`, `udp`, `both`) before any
request (exit 2); everything else is Hearth's. Two an older save left at one public port and protocol, which can't
deploy, are listed with their internal port too (`8080-tcp-80`,
`8080-tcp-81`); name one that way.

A game server's ports, as its Network page changes them:

- `add` takes `--name` (required for a game server's) and `--internal`;
  `--protocol` is `tcp` unless given. Its public port is the one `--public`
  asks for, or one the Relay picks when left out.
- `update` changes what it's given and keeps the rest; it needs at least
  one of `--name`, `--internal`, `--protocol` or `--public`. One that
  leaves the port as it is saves nothing and restarts nothing. Only the
  game port's public port can move (`--public`), and its name stays
  Default Server. A Brick's port or one added keeps its public port:
  remove an added one and add it again to move it.
- A game server without a game port is given one by `update <id> primary
--internal <port>`; the Relay picks its public port. One given while the
  game server runs opens when it next restarts: the command says so, and
  `--json` answers `restartRequired: true`. Restart it with
  `kiln server power <id> restart` when ready.
- `remove` asks nothing and removes only a port added to the game server.
  Its game port and its Brick's ports are refused.

Any other change applies at once, and a running game server restarts to
apply it: the command says "The game server is restarting to apply the
change.", and `--json` answers `restarting: true` (unlike
`restartRequired`, nothing is left to do).

An App's ports, as its Network page changes them:

- `add` takes `--internal`; an App's port has no name, so `--name` is
  refused. `--protocol` is `tcp` or `udp` (`both` is refused: publish it
  once for each), `tcp` unless given. It is published on `--public`, or
  on its internal port when left out.
- A public port is published once for each protocol, and an App publishes
  at most 32. A port its Kiln file publishes is changed in its repository,
  and a Compose App's ports are its Compose file's; both are refused.
- Every change takes effect when the App next deploys: the command says
  so with the command to run (`kiln deploy <id>`), and `--json` answers
  `deployRequired: true`.

An update that leaves the port as it already is saves nothing and says so
(`changed: false`). Changing ports needs a full-access credential and the
permission the Network page needs: for a game server its network
permission, and choosing a public port (`--public`) the public port
permission too; for an App `app.manage`. Hearth reads the ports as it
changes one, so a port someone else saved meanwhile is kept; if a game
server's ports change between its read and its save, as while an earlier change
is still being saved, it reads them again and makes the change again, a
few times, then refuses (`CliConflict`) saying they kept changing. List
them and retry.
