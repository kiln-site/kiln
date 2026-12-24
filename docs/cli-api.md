# CLI API

The CLI talks to Hearth over `/api/cli/v2`, and to nothing else but the
device sign-in (`/api/cli/auth/device`, `/api/cli/auth/token`), a backup's
signed download link and a game server's SFTP.

`/api/cli/v1` is gone. For any method and path under it (one `ANY`
handler) Hearth answers 410 with one error, in the shape a CLI that old
prints, telling it to run `kiln update`; it reads no credential and nothing
else. It is the one thing Hearth keeps for an older CLI, for the reason it
keeps an outdated Relay able to connect: a client too old to know better
must still learn it has to update.

A CLI of another version than Hearth reaches `/api/cli/v2` and may not
speak its API. Nothing is negotiated: a release build of Hearth names its
Kiln version on every answer there (the `kiln-version` header,
`kilnVersionHeader` in contracts), and when a request fails as such a
difference makes one fail (an answer the CLI can't read, a request Hearth
refuses as invalid, an endpoint not found) the CLI's error hint names both
versions and which to update: `kiln update` when Hearth is newer on the
CLI's channel (stable or nightly), the CLI of Hearth's version when the
channels differ. A development build of Hearth names no version.

## Signing in

`kiln login` asks `/api/cli/auth/device` for a code and opens
`/cli/authorize`, where someone signed in to Hearth approves it, then polls
`/api/cli/auth/token` for the credential. The request may carry an
`accountHint`, an email: the link Hearth answers with names it, and the page
chooses that account first among those signed in on the browser. It is only
a hint. The CLI is linked as whichever account approves it, and the token's
answer says which (`account`), so the CLI can say who it signed in as.

## Defined once

The API is defined in `packages/contracts/src/cli-api` with
`effect/http-api`: every endpoint's path, input and answer, and the errors
any endpoint can answer. Hearth builds its handlers from that definition
(`apps/web/src/server/cli-api`) and the CLI derives its client from it, so
neither side writes URLs, request bodies or response parsers by hand.

An answer is a schema written for the CLI: small, stable and safe to show.
It is never a page's internal shape re-exported. Three things keep what the
CLI is shown to what its caller may see, and each does only its part:

- **Fields.** A handler projects each answer field by field, and a field
  that isn't in the schema can't reach the CLI, so environment values,
  passwords, container IDs and host paths stay out. A schema excludes
  fields; it doesn't clean what a field holds.
- **Permission.** What a field holds may depend on what the caller may do:
  a log's lines, a file's contents, why an instance stopped, why a backup's
  task failed. Those come only from the read the page uses for the same
  person, which checks what they may read first.
- **Errors.** A failure's text is never passed on as it is. One mapping
  (`cliRefusal`) answers Hearth's refusals with their words and a Relay's
  refusals with the words it wrote for people, typed by their code
  (`relayRefusals` in `@workspace/contracts`: `not_found` is
  `CliNotFound`, `invalid_input` is `CliInvalid`, `operation_refused`,
  `state_conflict` and a busy Relay are `CliConflict`). A file too large
  to read whole (`file_too_large`) is `CliInvalid` with `reason:
  "too_large"`, so the CLI can offer another way to fetch it without
  reading the words. The Relay gives a
  refusal's code only to words its own code wrote for whoever asked, marked
  where they are written (`refusal` on its Brick and file errors, and
  `RelayRefusalError` for the rest, as limits its node can't give, a port
  in use or a database that must be started first), and
  names a Brick in them by its ID or its name, never by a path on its disk; a parser's
  diagnostic, or a remote's or the system's own text, is its failure
  (`operation_failed`). The one remote whose words are passed on is a
  database refusing SQL someone ran with write access to it, as a syntax
  error (`invalid_input`, `refusal` on its database browser errors): it
  is the answer they asked for, and tells them nothing that SQL couldn't.
  A connection to it that fails stays a failure. Any other Relay failure, whose text may name its paths or
  infrastructure, is reported to telemetry and answered as the Relay's with
  a generic message and the Relay request's ID as `detail`; anything else is
  `CliUnexpected`.

Three middlewares wrap every endpoint:

- `CliAuthentication` reads the credential as a bearer token and gives the
  handler its caller (`cliPrincipal`).
- `CliChanges`, on every endpoint that isn't a `GET`, refuses a read-only
  credential before the handler runs.
- `CliRequests`, around both, names one span per endpoint
  (`CliApi.<group>.<endpoint>`) and turns whatever the endpoint fails with
  into one of eight typed errors (`CliUnauthenticated`, `CliForbidden`,
  `CliNotFound`, `CliConflict`, `CliInvalid`, `CliRateLimited`,
  `CliRelayUnavailable`, `CliUnexpected`), each carrying the request's ID,
  which is drawn for each request and is on its span as
  `kiln.cli.request_id`. Where the CLI needs the cause, the error carries a
  `reason` (`creation_failed`, `too_large`, `relay_failed`). Anything that
  isn't a refusal is reported as an error and answered without its own text.

Each typed error has one HTTP status, set where it is defined: 401, 403,
404, 409, 400, 429, 503 and 500 in that order. None is 502, 504 or a
52x: a CDN in front of Hearth, as Cloudflare, answers an origin's 502 or
504 with a page of its own, and uses 52x for its own failures, and the CLI would
learn only the status, without the message, the request's ID or whether to
retry. So `CliRelayUnavailable` is 503. An answer without a Kiln error,
such as a proxy's page, is `http_<status>` to the CLI, retryable for 502,
503 and 504.

The API runs on Hearth's one runtime: `handleCliApiRequest` answers each
request with the runtime's own services (`appRequestContext`), in the trace
of the request that carries it.

## Adapters, not a second implementation

A handler authenticates nothing, checks no permission, asks no Relay and
takes no lane of its own. It resolves the instance by its ID alone, calls the
read or operation Hearth's pages use for the caller, and shapes the answer.
When a page's read is bound to the browser session, its core takes the
person instead, and the server function resolves the session and passes it.
A failure becomes a typed error through one mapping (`refusals`). An
instance the caller may not read is not found, as one that doesn't exist,
on every endpoint: `locateReadableInstance` decides it once, a tunnel and
its gateways as the Tunnels page shows them (`requireTunnelVisible`).

A followed log (`/instances/:id/logs/stream`) holds a subscription to the
Relay's console for as long as the request lasts: it belongs to the
request's scope, which closes it however the request ends. The Relay
starts each log with its newest lines and sends its older ones after,
newest first; Hearth gathers them into the one batch the CLI is sent first
(`history`, up to `?limit=` lines), drops older lines that come later, and
sends a `reset` only when a new log replaces it, such as a new deployment's
(`followedLog`, `server/cli-api/followed-log.server.ts`). A history
(`/instances/:id/logs`) is a game server's console history; any other
log's is that same first batch, from a subscription opened and closed. An
App's log is its latest deployment's (`?source=deployment`) or a service's
(`?service=`); with neither, Hearth picks as its Logs page does: the
deployment's while one runs or there are no services, else the first
service. `?since=` and `?grep=` (a plain substring, not a pattern) narrow
the lines as `followedLog` gathers them, so `?limit=` counts the lines kept.

Each streamed event carries an opaque `cursor` that the CLI keeps out of
its output. It identifies the log by its stream and start time and the
position by the Relay's line ID. On a broken response body, the CLI opens
a new authenticated request with the same selection and `?after=` set to
the last cursor. Hearth sends the missed lines as `line` events, even if
there are more than `limit`, or acknowledges a quiet log with an empty
`history` at that cursor. If the position is gone, a truncated `history`
signals a possible gap. A different log still starts with a `reset`.
The CLI renews its retry budget after receiving new output or staying
connected for 10 seconds after a quiet acknowledgement. This keeps a
proxy’s idle timeout from exhausting retries on an otherwise healthy log.

An instance's info (`/instances/:id`) reads its parts at once; a part its
Relay can't give in time, as an App's volumes or its domains, is null
rather than holding up the rest. `?details=skip` leaves those parts out,
for a caller that only checks its kind.

For an App, `/instances/:id` and `/instances/:id/config` both return
`deployed` with `app.read`. Hearth matches the ID the Relay assigned the
successful deployment to the deployment label on each container. While a
newer attempt runs or after it fails, Hearth checks its last successful
record on that Relay. Stopped containers still identify their deployment.
A missing match, an unavailable Relay or `?details=skip` on info leaves
`deployed` null.

- `deployed.commitSha` is the full Git commit, null for a build without one.
- `deployed.images` has one entry per matching container, with its `service`,
  `running` flag, Docker image reference (`image`) and local `imageId`.
  `imageDigest` is the registry manifest digest when Docker created the
  container from a pinned reference. A tag alone or a local Dockerfile
  build leaves it null.
- `deployment` on instance info describes the Relay's latest attempt,
  including its own `commitSha`. The top-level `source` and the configuration's
  `image` are saved settings for the next deployment.

A watch (`/instances/:id/watch`) streams an instance's status as NDJSON:
what it is now, then each change, and the same again at least every 20
seconds so a stalled stream can be told from a quiet one. A game server's
is read again when Hearth hears news of it or its Relay; an App's, a
database's and a gateway's every 2 seconds, as their pages poll.

An App's info and watch check the same queued operations and running
deployments as Hearth's Deploy button before reading the Relay. While the
Relay still reports an earlier result, both show `starting` and leave
`deployment` null. Info also reports `pendingDeployment`, with `started`
and `queued` both true if another deployment is waiting behind one in
progress. An unreachable Relay still leaves the App's state unknown.

The watch ends when the instance is deleted or the caller loses access, and
after 5 minutes at most, so the CLI opens it again and its credential is
checked again. `kiln wait` and `kiln watch` read it.

A Relay's info (`/relays/:id`) separates Hearth's connection (`address`)
from the Relay's own `advertisedHost` and the intended `webDnsTarget`.
The target names the host and its [source](domains.md), including when
Hearth falls back to its connection hostname. This read makes no DNS query.
The response includes `capacity` when the Relay is connected and the caller
has `relay.read`, else null. Its totals count every instance and it lists
only those the caller may read.

Files (`/instances/:id/files`) are a game server's and an App's. A
database has none to browse, and is refused by name: its data is reached
through its backups. With `?volume=`, listing and reading open one volume
instead, named among an App's or a Relay's as the Volumes endpoints name
it, through the file roots its pages open: an App's as that App's volume
root, for the App's file permissions, and a Relay's at its mountpoint in
the Relay's own files (`relay:<id>`), for `relay.files.read`, with paths
answered relative to the volume. Its Relay must have host files mounted.
Deleting, moving and making folders name a volume in their JSON body
instead; writing a file stays with an instance's own files. Only an App's
volume is changed; a Relay's is read-only here, since a link left in it
could lead into its host files. While the Relay doesn't know which volumes
the App uses, a volume name is refused (`409`, retryable).

A download (`/instances/:id/files/download`, also with `?volume=`) streams
one file's bytes, with their count in `x-kiln-size`. Hearth fetches it as a
browser's download is fetched (`server/cli-file-transfer.server.ts`): under
a file capability issued for the CLI's credential, signed with a key made
for that one request, through the pass-through that reaches any Relay
Hearth can. The CLI never reaches the Relay itself. The download takes
the same permission as a browser download and ends when that credential
or the person's access is revoked. The capability's subject stays the user
ID. The Relay identifies CLI transfers by the signed login session
(`cli:<credential>`) for its audit. A Relay
Hearth can't reach answers `relay_unavailable` (503), which a retry may
mend, and a download that ends short of its size fails rather than
replacing the local file.

## Changing things

Every endpoint that isn't a `GET` changes something, and each runs the
operation the page that makes the same change runs, for the caller:
`instance.power`, `instance.deploy`, `instance.rename`,
`instance.limits.update`, `instance.delete`, `instance.port.add`,
`instance.port.update` and `instance.port.remove` for any instance's ID;
`instance.create`, `instance.startup.update` and the console's command for
a game server's; `app.create` and `database.create`, with what creating an
App runs after it (see below); `app.config.update`, `app.mounts.change`,
`app.source.save`,
`app.source.autoDeploy`, `app.kilnFile.follow` and `app.kilnFile.unfollow`
for an App's settings; `files.save`, `files.upload-url` and
`files.change` (delete, move, make a folder, as the Files page does) for
the files of a game server or an App; `backup.run.create`, `backup.sync`, the
restore of the backup's kind (`backup.instance.restore`,
`backup.database.restore`, `backup.resource.restore`), `backup.download` and
`backup.delete` for backups; `database.network.update` for a database's
connections and `database.dump.import` for a dump imported into it; `volume.create`, `volume.rename` and `volume.delete` for a
Relay's volumes; `relay.hostFiles.mount` to mount a Relay's host files, as
its Files page does, answering whether it is restarting with them or
already had them; `resource.migration` to move a game server, an App or a
database to another Relay (below); and `cli.credentials.revoke` for the
credential that asks.
Run for a credential, an operation's audit and the Relay's record the
change as the CLI's (`cli/<credential>/<user>`).

A move (`POST /instances/:id/move`) starts the durable `resource.migration`
the Move dialog starts, through the same server-side handler
(`startResourceMoveHandler`, `server/resource-migrations.server.ts`), with
what the dialog chooses when nothing in it is changed: the instance's own
name unless the request gives another, everything it can carry that the
caller may carry, and its copy deployed where the dialog would deploy it.
The request includes two booleans. A database move requires
`writersStopped: true` to confirm the operator has stopped all writers
through cutover. Kiln cannot enforce a write freeze. An engine without
dump support also requires `allowEmpty: true`. On failure check both
instances before recovery, as App storage may already have changed hands.
What the dialog refuses to start, the move refuses before anything stops,
as the start does: the Relay it is on, one the caller can't create it on,
domains its Relay can't list. It answers the move as it stands, its Relays
named, with the notes the dialog would show (`notes`) and whether its copy
starts empty (`emptyCopy`, a database Kiln can't dump), and is readable by
its ID as soon as it's answered: the start records the move before its
workflow does. The move's progress
and end are read by its ID (`GET /migrations/:migrationId`), as the
progress toast reads them: only the caller's own, and another's is not
found. `POST /migrations/:migrationId/cancel` requests cancellation of
the caller's move with a writable credential. Check the final state before
restarting either side. The `resource.migration.request` audit records the
CLI credential. A `resource.migration.cancel` audit records the actor and
migration ID for cancellation requests. The durable workflow keeps the
user ID for permissions and the credential ID for attribution.
Background work such as deployment
continues under its existing identity.

An instance's domains (`/instances/:id/domains`) are a game server's, an
App's and a database's, read, added, changed, removed and starred one at a
time through one instance feature (`server/instance-domains.server.ts`),
which runs the operation that kind's Network page runs:

- `POST /instances/:id/domains/:hostname/certificate` runs
  `webHostname.certificate.check` with network write permission.
  The `action` field accepts `check` (refresh without requesting),
  `retry` (require DNS readiness) or `force` (override readiness once).
  The result includes `asked`, `restarted` and the pending `certificate`
  or null. Times are Unix milliseconds. CLI requests cannot restart the
  shared proxy. Set `deferCertificate` on a new web route to hold issuance
  until a manual retry. DNS changes still apply.
- A game server's join addresses run `domain.add`, `domain.remove` and,
  to star one, `domain.rename` as the page's star does. A hostname left
  out is generated under the first vanity domain the caller may use, as
  the page's dialog chooses; one given goes under the most specific of
  them. Given a port or a redirect, it's a web route instead, which is
  never its primary. A join address is renamed and starred on its page, and
  nothing else of it changes: it goes straight to the game port, never
  through Cloudflare's proxy, so a change to it, or a route's option or the
  proxy asked of one being added, is refused saying so.
- A game server's and an App's web routes are added, changed and removed
  one at a time by `webRoutes.add`, `webRoutes.update` and
  `webRoutes.remove`, and an App's starred by `webRoutes.primary`: the
  operations the Network page runs. Each reads the routes only once it
  holds the instance's `#dns` lane, so a route someone else saved
  meanwhile is kept, and one an App's Kiln file holds is refused. Its rules
  are the operations', and this API only translates. One added names its hostname and
  its port or a redirect; an App's reaches its one service unless the
  request names one, and a Compose App's must. What else the route dialog
  sets (its label, `www`, `httpsRedirect`, `compress`, `stripPrefix`, a redirect and
  Cloudflare's proxy) is taken too; what's left out is what the route's
  schema gives a new route, and its name's proxy stays as it is.
- A change (`PATCH .../domains/:hostname`) names what changes, and Hearth
  refuses one that names nothing before it reads anything: a route's port,
  service and those options, and its redirect, merged into the one it has
  and taking its port away, or null to serve a port again. The route's
  schema refuses what it can't save, as a redirect with a port or a `www`
  mode on a name with no `www` counterpart. An App's primary route can be
  made a redirect, as on the page, and the first route that serves then
  stands in.
- A redirect reaches no service, so one made to serve a port again reaches
  the service it had, or the one the change names. An App's that never
  had one reaches its one service, which a Compose App, running its own
  file or its repository's, has none of: its is named, or the change is
  refused before anything is saved, as adding a route to one is.
- Cloudflare's proxy switches only where Kiln keeps the name's record, as
  the dialog's switch does. A name under a domain managed elsewhere, in no
  zone Kiln has, or whose record Cloudflare already had has none, and
  asking for it is refused rather than left as it was: turned on for a
  route added (`proxyAsked`), either way for a route changed. Only the
  route's own hostname is held to that: its `www` name takes the switch
  where Kiln keeps it. Left out, the route's names follow its hostname
  where Kiln can, as the page's edit leaves them. A name added just now, whose record
  Cloudflare turns out to have had already, is found only once its DNS is
  reconciled: its route is saved without the proxy, and its answer says
  `proxied: null` with the status `external`.
- An App's own generated address, while nothing routes it, and a
  database's public names are removed by `webHostname.release`. Whether
  nothing routes an App's address is asked of its Relay's routes, as
  listing does, so removing one needs its Relay reachable; a route on it
  is removed instead. A
  database's name is added by `database.names.add`, under the same rule as
  a route: its first opens it at the port given, one left out is generated,
  and its last removed closes it. A database has no primary address. A
  change to one moves the port all its names are reached at, by
  `database.names.update`, the operation editing one on its page runs,
  which renames one there too; this API sends no new name, so it renames
  none. It has no route
  options and never goes through Cloudflare's proxy, and asking for either
  is refused saying so.

Each domain is answered with its use: `join`, `web`, `database`, or
`unrouted` for an App's own generated address that no route answers on yet
("Not routed" on its Network page), found as the page finds it: a name
Kiln generated that none of the routes its Relay has serves, `www` names
included. Its DNS `status` is null where Hearth has no DNS record for its
name, as for one under no domain connected to Kiln. Whether
its record goes through Cloudflare's proxy (`proxied`, false for DNS only)
follows the rule its row in the Routes table does: null where Kiln keeps no
record of its own for it.

`POST /instances/:id/domains/sync` (`kiln domains sync <id>`) brings just
that instance's managed DNS records in line with the public address its
Relay reports. It requires a full-access credential and
`instance.network.write` for a game server or App, or
`database.network.public-port.write` for a database. It leaves external
records and manual DNS alone, creates no vanity names and skips renames
and removals in progress. It returns `{ synced }`, the number of hostnames
synced, including those already current. If some records fail, others may
already have changed. Check `kiln domains list <id>` before retrying.
Verify HTTPS separately after DNS changes.

A web route's fields are named as a Kiln file's `routes` name them, so one
read can be written into the file: `targetPort` (null for a redirect),
`service` (null for a redirect, whatever its Relay kept from before it was
one), `path`, its label as `name` (empty when it has none), `www`,
`httpsRedirect`, `compress`, `stripPrefix` and `redirect`. Each is null for anything
else. A database's public port is `port`, null for anything else. Requests
still say `port`, as the CLI's `--port` does, for either.

A database's connections (`/instances/:id/connections`) are read, and one
member connected (`PUT .../connections/:memberId`) or disconnected
(`DELETE`) at a time, from the database's side, by `database.network.update`
as its Network page runs it, which takes the database's network permission
and the member's own. The member is any instance's ID: a game server, an App
or another database on the database's Relay. Another kind's ID as the
database, a tunnel or a gateway as the member, and a member on another
Relay are refused by name, the database itself by the operation, and a
member the caller can't read is not found. Reading them takes the
database's `database.network.read`, as its Network page does, and is
refused (`CliForbidden`) without it rather than answered empty. They are
read from the database's detail in the instance inventory, whose members
are only those the caller may read (`withVisibleDatabaseMembers`); each
change answers with them as the Relay answered it, filtered the same way.
Every member left is listed, named from its own record on the Relay, or
by its ID when it has no name there; naming never fails an answer. A game
server's page disconnects a database through `instance.database.disconnect`
too; the CLI has the database's side alone. A database's credentials,
connection string, and dump export are the pages' alone.

A database import (`POST /instances/:id/import`) takes a streamed dump as
`application/gzip` or raw `application/octet-stream`. The CLI sends gzip
to fit more dumps through proxies that limit the request body. It sends
one request and never resends a failed import. A proxy can still answer
413 when the compressed body exceeds its limit.

Hearth streams the original bytes through the pass-through to a unique
file in the database's dump folder. As on the Settings page, the file
capability requires `database.dump.import` for the caller. Hearth enforces
the Relay's 20 GiB limit on the expanded bytes. It checks the end of the
stream, including the gzip trailer, and matches the Relay's path, byte
count and SHA-256 before running `database.dump.import` once. The Relay
removes the file after the import. The answer includes the database's ID
and the original byte count and SHA-256. Another kind's ID is refused
by name. The CLI checks the start of the dump before sending it, with the
check Hearth's dialog runs (`databaseDumpRefusal` in
`@workspace/contracts`), and the Relay refuses a PostgreSQL custom-format
dump for any other engine in its own words. A failure of the database's
client is the Relay's own, answered without its text. An import refused
before it runs, as while something else holds the database, leaves its
upload in the dump folder, as a page's does. Activity shows the upload
and the successful import separately, both on the database. An upload
alone does not establish that an import ran.

A hostname and a path, in a request to add one or naming one to change,
remove or star, are taken as a web route's are saved: both trimmed, the hostname
lowercased while a path keeps its case, and refused as invalid when they
aren't a hostname or a URL path. One to change, remove or star is named by its
hostname, and by its `path` query where several web routes answer on it:

- A path names the route at that exact endpoint, `/` included, which isn't
  the same as none.
- `none` names the route with no path, answering on the whole hostname. A
  path starts with `/`, so it can't be one. A database's name has no path,
  and is refused with one, `none` included.
- Left out, it names the hostname's only route. Where several answer, it's
  refused as invalid, naming each the way it's typed: "Several web routes
  answer on example.com. Name one by its path: none, /api".

A path to add is a real path or left out, never `none`. A tunnel and
its gateways have no domains of their own, and are refused saying so; a
Relay's ID is not found, as on every instance endpoint.
Renaming an address, taking over an existing record, and platform-wide
domain settings (connections, domains managed elsewhere) are the pages'
alone.

An instance's ports (`/instances/:id/ports`) are read as its Network page
lists them, and added, changed and removed one at a time by
`instance.port.add`, `instance.port.update` and `instance.port.remove`
(`server/instance-verbs.server.ts`), for any kind that has ports of its
own: a game server and an App. Each finds the instance by its ID, and its
kind's verbs (`lib/instance-verbs`) say who may, what the change holds,
and make it, as for power or limits. A database or a tunnel is refused by
name: a database's one public port opens with its first public name, one
of its domains. A port is named as its kind names it: a game server's by
its allocation ID, or by its name where only one port has it; an App's,
which has neither, by its public port and protocol (`8080-tcp`), or by its
public port alone where only one protocol publishes it. A name several
share is refused, listing what names each. A field a kind doesn't take, as
an App's port's name or `both` for its protocol, is refused, never
dropped.

A game server's are read for someone who may read its network. Its
Network page changes them through the same operations, one port at a
time. Each change reads the ports only once it holds the lane every change
of them holds, and saves through one handler
(`server/instance-ports.server.ts`), so a port someone else saved
meanwhile is kept. A save whose answer never came frees that lane while the
Relay may still be saving it, and answering reads with the ports it had, so
each also sends everything it decided from (`expected`): every allocation
in full, public port included, and the game port set aside for the next
restart, or none. The Relay refuses the save inside its own lane
(`state_conflict`) unless all of it is as it has it, and the change reads
them again and is made again, three tries in all, then is refused saying
they kept changing. Each does what the page lets a person do to each kind
of port, and refuses the rest in its words:

- A port added reserves its public port first, the one asked for or one
  its Relay picks, and gives the reservation back when the save fails.
  Choosing one takes `instance.network.public-port.write`; the rest
  `instance.network.write`. It is named, as the page's form asks.
- The page's dialog reserves a public port while it is open, and hands
  that reservation to the change (`lease`: its ID and port) instead of a
  public port. The change saves with it and reserves none of its own, and
  never gives it back: the dialog keeps it after a failed save, so the
  person can try again, and gives it back once as it closes, which does
  nothing once a save has taken it. Adding a port with it takes
  `instance.network.write`, since reserving a port the person typed
  already took choosing one; moving the game port with it takes
  `instance.network.public-port.write`, as asking for one does. The CLI
  sends no reservation.
- Only the game port's public port moves, and its name stays Default
  Server. A game server without one is given it (`primary`), its Relay
  picking the public port; one given while the server runs opens when it
  next restarts, which the change answers as `restartRequired`.
- An update names something to change, which Hearth refuses before it
  reads anything. One that leaves the port as it is is still sent, since
  only the Relay can tell, once an earlier save has finished, that it
  already stands so; it then saves nothing, so the container isn't made
  again, and answers `changed: false`.
- The Relay's answer says whether the save changed anything and whether
  it made the container again; `changed` and `restarting` come from it. A
  save that made the container again and left it desired running answers
  `restarting`: it restarted to apply the change, under way already.
- A game server's addresses follow its game port's public port. Naming
  that port in an update brings them in line even when the save changed
  nothing: an earlier save may have moved it without Hearth hearing back,
  and so without telling DNS.
- Only a port added to the game server is removed; its game port and its
  Brick's are refused.

An App's are read for someone who may read it, and changed by whoever may
configure it (`app.manage`), through the same operations its Network page
runs, one port at a time. Each change merges one port into the ports saved
once it holds the lane `app.config.update` holds, through the same save, as
its variables are merged by name, so a port someone else saved meanwhile
is kept. The page's server function for the rest of its configuration
(`updateAppConfig`) takes no list of ports. Its rules are the server's:

- A port added is TCP unless asked, and published on its internal port
  unless a public port is given, as the page's form starts.
- A host port is published once for each protocol, and an App publishes at
  most 32 ports.
- A port its Kiln file publishes is refused by the save as the page
  refuses it (`CliConflict`), another entry for it at another host port
  included. A Brick holds none of an App's ports.
- A Compose App's ports are its Compose file's, pasted or its
  repository's, and are refused saying so; it lists those it publishes as
  it runs.
- One that leaves the port as it is saves nothing and answers
  `changed: false`.
- Two saved at the same public port and protocol, which an older save
  could leave and which can't deploy, are each listed and named with their
  internal port too (`8080-tcp-80`, `8080-tcp-81`), so one of them is
  changed or removed and the other kept. The name they share picks
  neither, and is refused naming both.

A port listed is open where its Relay publishes it as saved, and otherwise
waits for the App's next deploy (`pending-deploy`) while it runs; with its
Relay away, the ports are still listed, as `unknown`.

Each answers with the instance as the change left it and the port, none
once it's removed, and what is left to do: a game server's
`restartRequired` and `restarting`, and an App's `deployRequired`, since
its ports are published as saved when it next deploys.

An adapter does four things: takes the caller the middleware gave it,
resolves the ID, runs the operation for the caller, and shapes the answer.
It checks no permission, takes no lane, asks no Relay, reads no current
state to merge into, writes no audit and publishes nothing: those are the
operation's. Where the CLI asks differently from a page, the operation
takes both:

- Limits are a patch (one left out stays, null is no limit), merged by each
  kind's verb against what is saved now, under the lane every change of its
  limits holds, so two changes to different limits both land. A page sends
  them all, which is the same patch. An App's are one service's, named by
  `service` when it has more than one; its verb names its services when
  one isn't given. A game server's take effect when it next restarts, so
  what a change and `info` answer are the ones saved.
- A game server's startup variables are merged by `instance.startup.update`
  into the ones its Relay has, under the same kind of lane; another Brick
  starts from its own defaults. A Brick is named by its ID in the caller's
  catalogs or its address; an address none of theirs has is saved as their
  custom Brick first (`customBrick.save`), as the Brick picker does.
- Creating a game server takes an idempotency key the CLI makes once per
  command, so a request sent again creates the same server
  (`createGameServerFor`, which the page uses too). The key is the asker's:
  Hearth reserves the ID under it and gives the Relay a key scoped the same
  way, and checks the Relay answers with the server it reserved. A job the
  Relay kept under a request's bare key, from before keys were scoped, is
  found by the instance reserved for it and continues under the scoped key
  when the same request asks again.
- Creating an App or a database runs what the Add instance dialog runs
  (`createAppFor`, `createDatabaseFor`), with a key made once per command:
  a request sent again reserves the same ID and is refused because the
  name is taken, so it never makes a second one. Its Brick is named as a
  game server's is, among the Bricks of its kind (`GET /bricks`); a
  database's is always one of Kiln's own. An App's database is a new one,
  named after the App unless named, or one on its Relay. An App whose
  Brick builds a file takes where the file is, in the same request: a
  repository, read through one of the caller's GitHub sources (`GET
  /sources`), which saves it as the App's source and deploys its branch
  (`app.source.save`); or the file itself, saved as its Compose file or
  Dockerfile (`app.config.update`) and deployed (`app.deploy.ask`). What
  the dialog picks in the browser is decided by Hearth when it isn't
  sent: the file's path is its Brick's, the branch the repository's
  default, every push deploys, and the source is the caller's one usable
  source, refused before anything is made when they have none or several.
  A repository that source can't find, or whose installation doesn't
  include it, is refused too, before the App or a database for it is made;
  so is one GitHub couldn't be asked about. Past that the App is made
  either way: a source that couldn't be saved or a first
  deployment that couldn't be asked for is answered as `sourceError` or
  `deployError`, a refusal in its own words and anything else only that it
  failed.
- A Brick's variables are sent as the text the command line gave. Whatever
  works a Brick's answers out reads text given to an input that holds a
  number or a boolean as one (`brickAnswers`), for every way of asking, so
  the CLI knows no Brick's inputs and a page's form sends the same values.
- Creating an App from a repository's Kiln file (`POST /apps/kiln-file`)
  runs what the dialog's Follow and Initialize run (`createAppFromKilnFile`),
  with the same key, and the same defaults for the source and the branch.
  The file is read, as the caller, before anything is made: a repository
  the source's installation doesn't include, one without a Kiln file, or
  with one Kiln can't use, is refused, the last two with the file's
  problem. Routes the file says that couldn't be saved are answered as
  `routeError`, and a group that couldn't be made as `groupError`, beside
  `sourceError`. `databases` names, by key, a database already on the Relay
  to use for one the file names; the rest are made. `group: false` keeps
  the App and the databases made with it out of a group.
- Both App creation endpoints take `deploy: false` (`--no-deploy`) to skip
  the initial deployment. Provisioning, database connections and source
  setup still run. For GitHub, Hearth remembers the branch head at creation
  so polling only deploys a new commit. `autoDeploy` controls later pushes
  independently, under `source` for a Brick and at the top level for a
  Kiln file.
- Creating an App, from a Brick or a Kiln file, answers with the ID of
  everything made or connected with it, so a caller finds each again
  without listing: `databases` (each `{ id, key, made }`, in the file's
  order, `key` null for a Brick's App), `volumes` (`{ id, name }`),
  `groupId`, and `routes` (`{ hostname, path }`: the routes its Kiln file
  says, as saved; none when `routeError` says why, and none for a Brick's
  App, whose address Kiln may still give it afterwards). `databaseId` is
  the first of `databases`, or null.
- A Kiln file's problem is answered in Hearth's words alone, which quote
  nothing the file holds. What its parser says of a file it can't read
  quotes the file, a setting it refuses is said with the value written,
  and what GitHub or a Relay says is theirs: a page shows them to whoever
  is fixing the file, and the CLI is told where the problem is and why
  (`KilnFileError`'s `summary`). A `KilnFileError` without one says
  nothing else.
- GitHub's refusal of a repository or a branch the caller named is
  answered only where Hearth has its own words for it (an
  `ExternalServiceError` marked with its `refusal`): `CliNotFound` when
  GitHub can't find it or the GitHub App can't see it, `CliConflict` when
  the App has no access or a file is too large to read, `CliRateLimited`
  when its rate limit was reached (any 429).
  Any other failure of GitHub's, whose message is GitHub's own, and every
  other service's, stays unexpected.
- Whether each push to an App's branch deploys is one change
  (`PATCH /instances/{id}/source`, `app.source.autoDeploy`), made under
  the lane a save of its source holds. Nothing else of the source is
  written, so the repository it names is never looked up again, and
  neither GitHub nor its Relay is asked: it can be turned off while either
  is away. It takes of the caller what the Source dialog's save does,
  configuring the App and the use of the GitHub source it reads through.
  It is refused for an App that deploys from something else now, whose
  saved repository is kept only for that dialog. One whose GitHub source
  was removed from Kiln can have its pushes turned off, and not on. An App's `info` answers the repository,
  the branch and whether pushes deploy.
- An App's environment is changed by variable, names to set with their
  values and names to remove (`PATCH` on `/instances/{id}/environment`),
  by the operation that saves its whole text from the page
  (`app.config.update`), which takes both. It merges them into the
  environment saved when it holds the App's `config` lane, as the row is
  read for update (`changeAppEnvironment` in contracts, the one reading of
  the format that Hearth, the CLI and the Relay share). Only the lines of
  the variables that change are touched: one set to a new value takes the
  place of the first line that set it, as that line ended, one not set yet
  goes after the last line that isn't blank, and every other line, comment
  and order stays, so a variable someone saved meanwhile survives. A
  change that would change nothing (a variable already that value, a name
  not set to remove) runs no operation: nothing is saved, asked of the
  Relay or audited. Two that ask the same change at once may both be
  admitted, and the second then saves nothing. The `PATCH` answers the variables' names with what the
  change did to each it named (`set`, `unchanged`, `removed`, `notSet`);
  it and the read (`GET`) answer names, and which its Kiln file set, never
  a value. A name is told only to someone who may configure the App, as
  the page shows them (`getAppConfigHandler`'s `environmentHidden`), and
  anyone else is `CliForbidden`. A value's schema checks nothing whose
  refusal would quote it: one the format can't read back as it was set (a
  line break of any kind, U+2028 and U+2029 included, or a NUL) is refused
  by the operation, naming the variable, and so is a name the Relay keeps
  for Docker (`PATH`, `HOME`, `DOCKER_*` and the like), which it would
  never set.
- The rest of an App's configuration (`GET` and `PATCH` on
  `/instances/{id}/config`) is the same operation's patch: what it runs (an
  image, a Compose file or a Dockerfile, which becomes what it deploys, as
  the Source dialog switches it), its start command and its health check
  (a command, or an HTTP request as `GET :3000/health`; null removes it). It takes no ports: those are changed one at a time
  through its ports (above), as its Network page changes them. Its answer
  is what the page's read gives, field by field, the ports it publishes
  included: of its Compose file and Dockerfile only their length, and
  nothing of its environment or mounts. `containerSettingsApply` says whether its start command, health
  check and ports are used by what it runs: not while it runs a Compose
  file, saved or from its repository; they stay saved, as on the page.
  What its Brick or its Kiln file holds is refused as the page refuses it
  (`CliConflict`). Mounts are not offered.
- The answers an App gave its Brick (`GET` and `PATCH` on
  `/instances/{id}/brick`) are what **Configure** on its page shows and
  saves (`app.brick.configure`), each by its input's key: `set` with its
  value as text, and `unset` to go back to the Brick's default. They are
  told only to someone who may configure the App. An answer whose input is a
  secret or sensitive is said to be so and never answered with its value.
  `lock` says why one can't change, and changing it is refused
  (`CliInvalid`), as is one the App's input doesn't take, naming the input
  and never quoting the value. `warning` is the recipe's, for a change that
  can't be undone. `changed` is false when every answer already stood.
- Making a repository an App's source (`PUT /instances/{id}/source`) runs
  the Source dialog's `app.source.save`. What the dialog always sends and
  the CLI may leave out is decided there, from the source saved when it
  holds the lane: the GitHub source it reads through (or the caller's one
  usable source), what it builds and where (a Dockerfile at the top for
  one that had none), whether pushes deploy, and its branch while the
  repository is the same (else its default branch). A branch or a path it
  is given is checked by the operation with the dialog's own schemas
  before anything is saved, so no caller saves one a deployment can't use
  (`CliInvalid`). It deploys the branch only when asked, which takes
  `instance.deploy` as the dialog's Save and deploy does.
- Following an App's Kiln file and stopping (`POST` and `DELETE` on
  `/instances/{id}/kiln-file`) runs what the page's Follow and Stop
  following run, both the follow and the deployment it asks for as the
  caller, so its Relay and the audit record the CLI, the route marks it
  takes off a file followed before included. A deployment that couldn't be
  asked for is answered as `deployError`; the App follows either way. A
  GitHub source removed, or one GitHub won't let read the repository, is
  `CliConflict`. Stopping on an App that follows none answers
  `changed: false` and runs nothing, unless another stopped it meanwhile.
- Not offered from the CLI: installing a group Brick, an App's mounts,
  replacing an App's published ports as a whole list (they change one at a
  time, through its ports), detaching an App from its Brick or updating it
  to its Brick's next revision, and creating a tunnel.
- Saving a file creates it when nothing is at its path yet, and the
  folders above it that aren't there (`files.save`, as the editor saves).
- Deleting a backup takes its ID typed again; deleting an instance takes its
  exact name and the account password by default. An empty password
  works only when [policies](security-policies.md) exempt this link.
  A required final backup must include its destination. A final backup that can't be taken (an App's, a database
  whose engine has no dumps, that isn't running or that its Relay has
  nothing of) is refused, by the rule the page's dialog follows too,
  saying so, before anything is frozen; it is never skipped. One that
  outlasts Hearth's wait goes on in the background, which is answered as
  `{ deleted: false, continuing: true }`.
- A backup, or what to back up, is found only as the caller may see it, so
  one they can't answers as one that doesn't exist.

Each change answers with the instance's name and, for a game server, what
it was asked to be (`desiredState`) beside what it is. A tunnel's says how
it went on each gateway, a failure typed and worded as an error would be.

A refusal an operation makes reaches the CLI typed by what it is, never by
its words: a permission it lacks is `CliForbidden`, a verb an instance's
kind doesn't have or a value it doesn't take (`InvalidRequestError`) is
`CliInvalid`, what its state doesn't allow (`StateConflictError`, a Kiln
file, a backup in use) is `CliConflict`, and a lane in use is a retryable
`CliConflict`. An operation that refuses something a person can act on
fails with one of those types rather than a plain `Error`, which the CLI
can only answer as `CliUnexpected`.

Two changes stay open to a read-only credential: signing itself out, and
a backup's download link, which reaches only what reading the backup
would.

## Volumes

A Relay's volumes (`/instances/:id/volumes`) are read by the Relay's ID as
its Volumes page reads them (`relayVolumesFor`), for someone who may read
the Relay, which is located as a Relay rather than an instance; or by an
App's ID as its page reads the volumes it uses (`appVolumesFor`), for that
App's readers, who see only what of each volume the App uses. A volume is
named by its ID, or by its name where only one of those has it; Hearth
resolves the name, and refuses one several share, listing their IDs. A
volume's info adds its newest backup and the newest it can be restored
from, for someone who may read its backups. Both say, as
`referencesKnown`, whether the Relay knows yet which volumes Apps'
settings name; until it does, an App's volumes may lack one it names and
doesn't mount, or still list one it no longer names, so a name not found
among them is a retryable conflict rather than not found, and renaming or
deleting through the App's ID waits, as a retryable conflict, until it
does.

Creating, renaming and deleting run the operations the Volumes page runs
(`volume.create`, `volume.rename`, `volume.delete`). Deleting asks the
volume's name and the account password, through the one check every
deletion makes, and is a durable deletion as an instance's is: frozen,
backed up if asked, then deleted, going on in the background if it outlasts
the request. One an App's settings name or a container mounts is refused.
The Relay's own data volume is listed without an ID and isn't changed. What
an App mounts is changed through the App, never by these endpoints.

An instance's `info` reads its storage as its page does, alongside the
rest: a game server's disk usage and limit, a database's data volume size
as its Relay last measured it, and an App's volumes (`appVolumesFor`), read
at once with what else it answers. A Relay that can't list them within a
few seconds, or doesn't know yet which volumes its Apps name, leaves an
App's volumes unknown, not its `info` refused or slowed.

## Mounts

What an App mounts (`/instances/:id/mounts`) is read as its page reads it,
on the server: the mounts its settings name, its Compose file's own (the
pasted file, or its repository's as its branch has it now), its containers
and its volumes, described once (`lib/app-storage.ts`) by
`server/app-storage.server.ts`. A file's contents aren't answered. A
repository's file that can't be read leaves what it mounts unknown, and
says so, rather than none; a Relay away leaves volumes' names and sizes
unknown.

Its settings' mounts are added, changed and removed one at a time, each
named by its ID (`?id=`), or by where it's mounted, and by its service where
one path is mounted in more than one (`?target=&service=`), by
`app.mounts.change`, the operation its page runs. Only its ID names one of
two that settings saved before that was refused left at one path, one in
every service and one in a service; a change keeps such a pair, so either
can still be changed, but never makes one. Each change is made in the mounts saved
when it runs, so one someone else saved meanwhile is kept. A volume named
by its name is found among its Relay's volumes, which anyone who may change
the App may read: Apps are shared by their Relay's grant. A new volume is made once for the key the CLI sends with it, however
often the change is sent. What its Compose file mounts is changed in the
file. A change applies when the App next deploys.

## Backups

Backups (`/backups`) are listed as the Backups page lists them, newest
first, through `getBackupRunsPageHandler`, so the same permissions decide
which the caller sees and the same filters narrow them. An instance's ID
becomes the page's scope for that target, as `POST /backups` names targets
(`backupTarget`: a game server, a database, or a Relay's Kiln platform), or
for an App its filter for the volumes it uses. A volume is named among a
Relay's or an App's as the Volumes endpoints resolve it. An ID none of
them has now is taken as it is, so a deleted volume's backups are still
found among a Relay's; among an App's, the App's filter still applies, so
only a volume it uses counts.
A kind lists every backup of that kind and stands alone; a status and text
narrow any list.

A backup request names the kind it backs up, and Hearth refuses an ID of
another kind. All of them run `backup.run.create`, the operation the
Backups page runs, which checks permission to back up each target. A volume
is named as the Volumes endpoints name one. An App is each volume it uses,
as its scheduled backup takes them (`appBackupTargetsNow`), refused while
its Relay doesn't know yet which volumes its Apps use or a volume it mounts
is missing, so its backup never leaves data out without saying; the answer
lists every backup it started.

## Registry logins

`/registry-logins` lists, saves, changes and deletes the logins of the
Registries page, through the operations it runs (`registryLogin.create`,
`.update` and `.delete`), so the same people may do each. `list` answers the
logins the caller may use, on read-only links too, and never a password. A
password's schema checks nothing, since a refusal would quote it: Hearth
checks it and says only what is wrong. `PATCH` keeps what it isn't sent, and
a change of username takes a password with it. Changing and deleting answer
`detachedApps`, how many Apps stopped using the login.

Both App creation endpoints take `registryLogins`, the IDs of the logins the
App pulls with. `PATCH /instances/:id/config` takes it too, replacing the ones
it uses in the same save as the rest (`app.config.update`), so a refusal of
either changes neither. The configuration answers `registryLogins` as null to a caller who
can't configure the App. The CLI never picks a login by itself, as the form
does for a typed image.

## Saved variables

`GET /variables` lists the saved variables in the authenticated user's
`valueCatalog`, including on read-only links. It returns only the name,
ID, scope, notes and `{{ var.NAME }}` reference. It never reads the encrypted
value. The reference asks for an input. Pass the selected ID with
`--shared-variable NAME=ID` at App creation to approve it. App-scoped
variables stay with their own App.

## Groups

Groups (`/groups`) are listed as New Backup lists them
(`listInstanceGroupsHandler`), each with the members the caller may read
and left out when they may read none, and one is read as its page reads it
(`readInstanceGroupViewEffect`), with whether the caller may rename or
delete it and take each member out. One none of whose members the caller
may read is not found. A group's Brick is answered as its address without
credentials, query or fragment, never a path. Members are named by their
instance IDs alone: Hearth finds each one's kind and Relay.

Creating (`POST /groups`), adding members (`POST /groups/:id/members`),
taking one out (`DELETE /groups/:id/members/:instanceId`), splitting
(`POST /groups/:id/split`) and renaming (`POST /groups/:id/rename`) run the
operations a group's page runs (`instance-group.create-manual`,
`instance-group.add`, `instance-group.remove`, `instance-group.split`,
`instance-group.rename`), which check each member's permission. A create
or split carries the CLI's idempotency key, so a retry makes one group.
Creating, adding and splitting answer with the group after the change.
Deleting (`DELETE /groups/:id`) runs `instance-group.delete`, asking the
group's name and the account password through the one check every deletion
makes; the members it names in `delete` are deleted with it, each its own
deletion, and one that isn't a member the caller can see is refused before
anything changes. An instance's `info` names the group it is in.

## Adding an endpoint

1. Add it to its group in `packages/contracts/src/cli-api/api.ts`, with an
   answer schema in `schemas.ts`. Mark it `.middleware(CliChanges)` unless
   it is a `GET`.
2. Handle it in `apps/web/src/server/cli-api/handlers.server.ts` with
   `handlers.handle(...)`, calling the page's read or running its operation
   (`runOperation`) for `cliPrincipal`. Ask a Relay as `relaySubject` of it.
3. `apps/web/src/server/auth-coverage.test.ts` reads the definition and
   fails unless every endpoint is authenticated, every one that changes
   something refuses read-only credentials, and every such handler runs an
   operation. An exception goes in `readOnlyCliEndpoints` or
   `cliEndpointsNotOperations` with its reason. An endpoint that deletes
   an instance goes in `confirmedCliDeletions`, and must reach the same
   name and deletion policy checks the pages' deletions do.
