# Relay runtime

This document describes how the Relay runs on a host: how it talks to Docker,
how Docker checks its health, and how to read its memory use. The Relay runs on
every node, so its idle cost is paid once per host.

## One executable

Every entry into the Relay's image runs `/usr/local/bin/kiln-relay`
(`apps/relay/src/kiln-relay.ts`). With no role it's the Relay, and the
commands it doesn't know as roles, such as `platform`, `pair` and the
settings commands, go to the Relay's own command line. A role runs one job
on its own, with no Relay:

| Role                        | Run by                                                                        |
| --------------------------- | ----------------------------------------------------------------------------- |
| `updater`                   | The Relay, from the new release's image, to replace itself or Hearth.         |
| `replace`                   | The installer, to replace a Relay already installed with the image it pulled. |
| `backup-password`           | People, to read an incremental backup's password from Kiln's recovery code.   |
| `host-files-helper`         | The Relay, to recreate itself with the host's files mounted.                  |
| `security-inventory-helper` | The Relay, to inventory the host or an image with Syft.                       |
| `tar-restore-helper`        | The Relay, for each step of swapping a restored volume in.                    |
| `database-browser-worker`   | The Relay, as a child process, for the database browser's SQLite jobs.        |

A helper container runs the Relay's own image with
`Entrypoint: ["/usr/local/bin/kiln-relay"]` and its role first in `Cmd`
(`relayRoleCommand` in `apps/relay/src/relay-executable.ts`). In development
the Relay runs from its source in a stock Node image, so its helpers run
`node --import tsx src/kiln-relay.ts <role>` there instead. Roles run with
zod set jitless, so nothing compiles code from strings.

The Node image still has `dist/src/updater.mjs` beside the executable: a
Relay from before this release starts the new release's updater by that
path. The AOT image's executable takes that path as the `updater` role.

### AOT image

The Dockerfile's `runtime-aot` target compiles the Relay ahead of time with
Bun (`bun compile --aot`) into that one executable, on distroless `cc`
(glibc) without Node. It's the Dockerfile's last stage, so the Relay image
Kiln publishes; the Node `runtime` target is left for the update test below.
Bun compiles only for the machine it runs on, so each architecture builds
natively. Build and run it:

```sh
docker build -f apps/relay/Dockerfile -t kiln-relay .
docker run -d --name kiln-relay \
  -v /var/run/docker.sock:/var/run/docker.sock -v kiln-relay-data:/data \
  kiln-relay
```

How it differs from the Node image:

- The Bun it's compiled with is a canary, pinned by digest in the
  Dockerfile's `aot-build` stage.
- sharp stays a package on disk in `/app/node_modules`, beside its libvips,
  which Bun can't embed; the executable loads it from there. Every other
  package is compiled in.
- The executable refuses to compile code from strings
  (`--disallow-code-generation-from-strings`), so zod runs jitless.
- The database browser's worker is the executable started again in its
  role, not a script Node forks.
- `relay.memory.external`, `relay.memory.array_buffers`,
  `relay.memory.heap_physical`, the V8 heap spaces, contexts and garbage
  collections aren't exported: Bun doesn't measure them as V8 does. It
  exports JavaScriptCore's heap instead, as `relay.memory.jsc.*`. Telemetry's
  `process.runtime.name` (`bun` or `nodejs`) and `process.runtime.version`
  tell the two apart.

The Relay AOT image workflow (`.github/workflows/relay-aot.yml`) builds it on
both architectures and runs `scripts/relay-aot`: the Relay boots against a
fake Docker API and becomes healthy with sharp loaded, each role runs, the
database browser's worker reads and writes SQLite, and, in a Docker daemon of
its own, the AOT image's updater replaces a Relay from the Node image.

## Snapshot loop

The Relay keeps one snapshot sampler running at all times, even without a
Hearth connection, so crash recovery never depends on Hearth. Each sample lists
Kiln's containers, inspects them, and samples resources for running servers.
The next sample starts 2 seconds after the previous one finishes, so a slow
Docker daemon spaces samples out instead of stacking requests. Listing and
inspecting share one 30 second budget per sample.

On-demand samples skip the 2 second gap. A request for a snapshot reuses one
taken in the last 2 seconds, or else joins the sample in progress or starts
one. After a change, such as creating or renaming a game server, the Relay
waits for any sample in progress, then samples again.

Disk usage for each server directory is measured separately, at most once a
minute.

## Docker access

The Relay talks to the Docker Engine API over the mounted socket
(`/var/run/docker.sock`), through one client, `apps/relay/src/docker-engine.ts`.
Everything but app Compose projects and Dockerfile builds uses it: the snapshot
loop, power actions, console logs and streams, container terminals, readiness
probes, resource stats, crash recovery, image pulls, container, network, and
volume creation, databases, Tailscale stacks, Traefik and Coolify discovery,
the update check, self-updates, and the host's operating system for the
node's details. That lookup runs in the background with a short timeout, so a
slow daemon never holds up a snapshot. Console input and tab completion attach to
the container over the same socket directly, because they hold the attach
connection open themselves.

Power actions for game servers the Relay discovers but doesn't own, such as a
Compose service labeled for Kiln, act on that container through the API and
leave its restart policy alone.

An idle Relay starts no processes. Every 10 seconds it checks each Tailscale
stack's forwarding rules, but runs `iptables` only after the stack's container
changes, inside that container through an API exec.

Hearth's update check runs only while the Updates dialog is open, refetching on
focus or reconnect once its result is 30 seconds old. Each check asks every
Relay the user can update to inspect its own container and, for platform
administrators, Hearth's, both by hostname. A Relay that can't inspect a
hostname directly, such as a remote Relay asked for Hearth's, lists its running
containers and inspects each to find it.

What callers can rely on:

- Daemon errors carry the HTTP status and the text
  `Error response from daemon: <message>`.
- Force-removing a missing container succeeds. Starting a running container or
  stopping a stopped one succeeds.
- A non-zero exec exit code fails the call.
- An error Docker reports inside a log, exec, or pull stream fails the call.
- One-shot reads, such as exec output and readiness logs, stop as soon as they
  pass their size limit. Line-by-line reads, such as console history, followed
  console streams, and an app's last log lines, have no total limit, but each
  line is cut off past 1,048,576 characters. Console history and deployment
  logs keep their newest 5,000 lines within 16 Mi characters.
- Execs that read stdin, for database import and export, database backups, the
  SQL browser, platform dump and restore, and password rotation, stream over a
  connection Docker upgrades.
- Pulls send credentials for the image's registry only, from the Docker
  config file (see [Private registries](#private-registries)).
- Containers, networks, and volumes are created from Relay's own description
  of them. The request carries only what Relay sets, and Docker fills in its
  defaults. Labels are stored with what they label, so a Relay after an
  update reads the ones an earlier version wrote.

Self-updates use the API end to end: the Relay pulls and verifies the image and
launches the update helper, which replaces the container and rolls it back as
[Versioning and updates](versioning-and-updates.md#container-replacement)
describes.

API paths are unversioned, so the daemon answers in its own API version.

### Compose and buildx

The Relay runs only two Docker executables, both for app deployments:

| Executable       | Used for                                                                                                        |
| ---------------- | --------------------------------------------------------------------------------------------------------------- |
| `docker-compose` | Compose Apps. Docker has no API for Compose.                                                                    |
| `docker-buildx`  | Dockerfile Apps: BuildKit, `.dockerignore`, and `--progress plain` logs. Compose uses it for `build:` services. |

Dockerfile builds run buildx from its path in the image on Docker's own
builder (`BUILDX_BUILDER=default`), so the image always lands in Docker.

The Relay image ships no `docker` CLI, so builds and Compose deploys don't
start it. (Compose still starts buildx for `build:` services.) It ships Compose v5.5.1 at
`/usr/local/bin/docker-compose` and buildx v0.37.2 at
`/usr/local/libexec/docker/cli-plugins/docker-buildx`, both pinned by checksum
for amd64 and arm64.

### Adding Docker calls

Use the Engine API client for anything the daemon does: inspecting and
listing, creating, starting, and stopping containers, execs, logs, pulls,
networks, and volumes. The `docker` CLI only turns its arguments into these
requests, so calling the API directly skips a process per call and gives
callers the daemon's own status and error.

Run a standalone Docker binary only for work the client does itself, where
the API would mean rebuilding Docker's tooling. Compose and BuildKit builds are
those cases today: Compose has no API, and buildx handles the build context,
`.dockerignore`, and BuildKit's session. Never start the `docker` CLI for
either; it only wraps the binaries.

### Private registries

A private image is pulled with a login from one of two places.

**The App's own logins.** Hearth keeps them (see
[Registry logins](app-deployments.md#registry-logins)) and sends them with each
deployment of the App and each check of its image, as it sends a GitHub deployment's checkout token,
and the Relay uses them for that request alone
(`apps/relay/src/registry-auth.ts`):

- Pulls and digest lookups go through Docker's API, which takes the login in
  the request's header. No file is written.
- Compose and buildx only read logins from a Docker config file. Each
  deployment that runs them gets a config of its own, in a folder only the
  Relay can read (`registry-logins/` in its data directory), named to that
  process alone by `DOCKER_CONFIG`. The folder is removed when the deployment
  ends, however it ends, and a Relay that stopped partway removes it when it
  starts.

Never write a login into a shared config file: Apps deploy at the same time,
and one could pull with another's. For the same reason an image two Apps
name is looked up once for each login.

Docker's config holds one login for each registry host, so an App can use one
login for each too. Different Apps can use different logins for one host.

**The Relay's Docker config.** `$DOCKER_CONFIG/config.json`, or
`/root/.docker/config.json` in the Relay image, is used for any registry the
App has no login for, and for game servers, databases, and Kiln's own images.
It is the format `docker login` writes, so one login covers images, Compose
services, and `FROM` lines. Only `auths` entries with the credentials inline
are used. Credential helpers (`credsStore`, `credHelpers`) are programs the
image doesn't ship.

Running `docker login` on the host doesn't reach the Relay: Docker keeps logins
on the client, not in the daemon, and the Relay's container has its own
filesystem. On many hosts, such as Docker Desktop, the login sits in the system
keychain instead of the file. Mount a config file with inline `auths` into the
Relay container and point `DOCKER_CONFIG` at its directory.

### Container logs

`DockerEngine.createContainer` limits the logs of every container it creates
to `KILN_CONTAINER_LOG_LIMIT` (`apps/relay/src/container-logs.ts`), and
Compose Apps get the same in their project. One that Kiln limited is labelled
`kiln.log-limit`, so creating it again from what Docker says of it, as an
update does, takes today's limit and not the one it was made with. See
[Size limit](log-drain.md#size-limit).

## Docker cleanup

Kiln removes what it leaves on Docker once it's done with it
(`apps/relay/src/docker-cleanup.ts`):

- Work that replaces a container removes the old one itself: a deployment
  its App's previous containers, a database change its old container, and
  a game server's recreation for ports or routes the container it set
  aside. A removal Docker refuses is recorded in the Relay's SQLite state
  and tried again by each cleanup pass until the container is gone, in its
  owner's lifecycle lane, so it never removes one mid-change.
- An update's helper runs in its own process and can't record what it
  couldn't remove. A pass removes an exited `io.kiln.update-helper`
  container of an update this Relay recorded as finished, and a stopped
  `<name>-kiln-backup-<time>` container the helper set aside, once a
  running container has the original name and the set-aside one is a
  Hearth or Relay container of this installation (`io.kiln.component`, and
  `io.kiln.installation` absent or this one's). While an update this Relay
  recorded is starting or running, or any update helper on the host hasn't
  exited, a pass leaves both alone, since a helper rolling back needs the
  container it set aside. Only a container an update this Relay recorded
  replaced counts as set aside, or, from before updates were recorded, a
  helper or set-aside container named as Kiln's updater names them that has
  been stopped for a day (by Docker's `FinishedAt`), which no update ever
  is. Other containers named `kiln-…`, such as game servers, aren't these. Update records live in the Relay's data
  volume, so this holds for an update a restarted Relay or the helper
  carries on; while any record can't be read, a pass leaves updates'
  leftovers and Hearth's and the Relay's images alone. An update writes its
  records in their turn after any cleanup deciding which images to remove
  (`relay.update.record`, holding `relay:docker-cleanup` shared), so
  cleanup either sees the update or is done before it pulls.

Images are removed by unforced removal only, so Docker keeps any a
container uses, even a stopped one, and never one Kiln can't tell is its
own:

- **App builds and images.** By default, the two newest successes keep
  every service image. Each App can keep between one and twenty on this Relay.
  The newest failed Dockerfile build gets its own slot for 24 hours. After
  handover, a worker removes older deployment tags individually, checking
  the image ID before each removal. A cache hit can share an ID across
  deployments. Other tags stay. The UTC timestamp in each unrecorded
  tag gives builds a day of grace, even on a cache hit. Deployments can
  run alongside cleanup. Images an App pulled follow the usual unused-image rule
  once outside its retained deployments.
- **Hearth and Relay images.** Only those this Relay's update records name
  (the image each update replaced, as `previousImageId`, the one it put in
  place, and the Relay image its helper ran, as `helperImage`) or its own
  containers ran, so another Kiln installation on the host keeps its own.
  Of those, each pass removes the ones no container uses and no tag names,
  keeping a running update's images and, for each of Hearth and the Relay,
  the image it ran before its latest successful update, for a downgrade.
  Only when no such image is on the host does the newest stand in for it.
  A pass leaves them alone while an update this Relay recorded starts or
  runs.
- **Every other image Kiln ran.** Each pass notes the image of each of
  Kiln's containers (the Relay's own and its services, and every App's,
  database's, and game server's, as the security inventory counts them,
  `kiln-containers.ts`) with the time (`relay_docker_images`). An image
  none of Kiln's containers has used for a day is removed: a deleted game
  server's or database's, an old Traefik or CoreDNS, a turned-off
  service's. A routine pass removes at most 50. An image no Kiln container ever
  ran, such as one a person pulled or one Kiln stopped using before this
  record existed, is never removed automatically.

Named volumes are never removed by cleanup; they go only with the deletion
that owns them. Before builds and on its timer, the Relay measures Docker's
data root through the host mount. Without access, it uses the filesystem
holding Relay data as a proxy. Reserved blocks count as unavailable.
At 85% used, a pressure pass
tries up to 500 eligible images, oldest first, stopping at 75% used. At
95% used it can also skip the day of grace for other unused images Kiln
ran. The App and update protections still apply. A busy lane skips the
pre-build pass and pressure checks back off for ten minutes after a pass.

If still above target, the Relay can ask Docker to prune unused build
cache older than 24 hours toward the same free-space target. This is off
by default because builds share the daemon's cache with other users.
Automatic pruning requires Engine API 1.48 for the free-space bound.
The target is best effort. Docker checks free space on the builder's own
filesystem, which can differ from the Relay's. A user with
`relay.configure` can change these defaults per Relay. Concurrent edits
are checked against the saved policy in the Relay's SQLite metadata.
A running pass finishes with the policy it started with.

A Relay's Info page in Hearth shows its Docker storage
(`relay.docker.storage`, for anyone with `relay.read`): its images, what
Kiln could remove now, unused images no Kiln container ran, BuildKit's
cache, leftover containers, and the latest cleanup since the Relay started.
Someone with `relay.configure` can clean up now (`relay.docker.cleanup`),
which the Relay starts in the background and answers at once; it runs one
such cleanup at a time, and while it runs the storage figures stay those it
last counted and show it running, so Hearth checks for its end every few
seconds without Docker counting layers mid-removal. It removes what a pass
removes, without waiting the day for images no Kiln container
uses, and, if they choose, unused images no Kiln container ran and
BuildKit's unused cache (`POST /build/prune`, the host's own builds' too).
App retention and volume protections stay as above.

A pass runs a minute after the Relay starts and then every hour, and every
ten minutes while the Relay is under disk pressure. Each part of it
waits for nothing. Work in its way leaves
it for the next pass. A container create that finds its image removed
meanwhile pulls it again (`createContainer` in `docker-container-spec.ts`),
so a removal racing a create costs a download, never the create.
Unforced image removal (`removeImage(..., { force: false })`) is refused
while any container, even a stopped one, uses the image.

## Health check

The Relay image's Docker `HEALTHCHECK` runs `kiln-relay-healthcheck`, a small
static Go binary built from `apps/relay/healthcheck`. It requests
`GET /health` from a plain-HTTP listener that the Relay binds only to
`127.0.0.1:KILN_RELAY_HEALTH_PORT` (default `4101`) and succeeds only on
`204 No Content`.

- The health listener serves only `/health`, is never published, and starts
  after the main listener, so `healthy` still means the Relay is serving.
- `/health` also stays available without authentication on `KILN_RELAY_PORT`
  for external monitors.
- The check runs every 10 seconds, and every second during startup, so the
  self-updater sees a replacement become healthy quickly. The faster startup
  interval needs Docker Engine 25 or newer; older engines check every
  10 seconds.
- The Relay refuses to start if `KILN_RELAY_HEALTH_PORT` matches
  `KILN_RELAY_PORT` or `KILN_RELAY_SFTP_PORT`. Relays that share a host network
  namespace need different health ports; otherwise the second Relay stops at
  startup and names the variable to change.
- Update helpers run from the Relay image with no health check, because they
  serve no health endpoint.

The development stack has no native checker. Its Compose health check probes
the same loopback listener with BusyBox `wget`.

## Public databases

A database opened to the internet keeps its private network and the clients
on it. Its public port is held by a gate (`kiln-db-<id>-public`), a container
the Relay starts from its own image running `kiln-database-gate`, a small
static Go binary built from `apps/relay/database-gate`. The gate reads the
start of each connection and refuses a client that doesn't ask for TLS. TLS
ends in the gate, with the certificate for the name the client asked for
(its SNI), each of the database's names having its own; a client that names
none gets the first name's. The gate then passes the connection to the
database on its private network: in the clear to Postgres, Redis and
Valkey, as the database's other clients there reach it, and over TLS of its
own to MySQL and MariaDB, whose logins won't take a password on a
connection they don't see as secure. Connections over the database's
private network or a tunnel don't go through the gate.

- **Certificates.** Hearth sends `database.public.write` with the names in
  the database's Routes table and the port, which takes the client action
  `database.network.public-port.write`, never part of changing its
  networks. The Relay saves them, the one change that request makes; a port
  another container or public database has is refused first. Its loop then
  has the Relay's own Traefik ask Let's Encrypt for a certificate for each
  name, from one router per database listing each as a domain of its own,
  as a route's names are. A name that doesn't resolve yet is left out until
  it does. A name a certificate Traefik already holds covers, a wildcard's
  say, is served by that one. A Relay behind Coolify's proxy, or none, can't
  open one. When an open of a database that wasn't public fails, Hearth
  closes it on the Relay, as the Relay may have saved it before its answer
  was lost, and lets go of the names it claimed: Hearth gives a database
  names only while it's open.
- **Opening.** Once one of its names has a certificate in Traefik's
  `acme.json`, the Relay starts the gate. MySQL and MariaDB are first
  deployed again with TLS turned on, from a certificate the Relay makes for
  the database and writes into a volume of its own (`kiln-db-<id>-tls`, at
  `/kiln-tls`): one restart. The gate checks no name on it, as it reaches
  the database on its private network. Their `root` login is then limited
  to the database's own container, as Kiln uses it. Postgres, Redis and
  Valkey run as they were. A database opened before the gate ended TLS
  itself, which runs with its names' certificate, is deployed again once
  without it, and its old TLS volume removed; one closed then keeps it until
  it's next deployed, its certificate running out within 90 days.
- **Renewal and new names.** The Relay writes each name and its
  certificate, chain then key, into one JSON file in a volume of the gate's
  own (`kiln-db-<id>-certificates`), readable only by the user the gate runs
  as; the gate reads it again when it changes, keeping the last good one
  while it's being written. It serves each name its own, and never gives a
  name that isn't the database's a certificate that would pass for it, as a
  wildcard's could: that name may be another database's, at another port.
  Traefik's store caught partway through being written leaves the gate as
  it is, unless it's at a port, or serves a name, the database no longer
  has: then it's removed until the store reads again. The keys stay with the gate: the database never
  has them, so whoever can read the database's files can't take them, and a
  certificate that names more, or a wildcard's, serves a name as it would a
  route. A renewed certificate, or one for a name added since, is in use at
  the gate's next connection, with no restart.
- **The gate's networks.** It's made on a network of its own, with IPv6, that
  publishes the port, then joins the database's private network, where it
  reaches the database by name for each connection, so it carries on while
  the database is deployed again. It logs each connection with the client's
  address, which is the only place that address is seen: the database sees
  the gate's. Its log is kept to a few megabytes. Clients over a Tailscale
  subnet route arrive from the network's gateway. A gate not on both
  networks, as one a stopped Relay made partway, is made again. Postgres
  clients that send a cancel request without TLS, as psql's Ctrl-C and
  libpq before 17 do, can't cancel a query through it, and a client that
  requires channel binding (`channel_binding=require`) can't connect, as
  its TLS ends at the gate. A client that doesn't send the name it connects
  to gets the first name's certificate: `mysql` and `redis-cli` send it
  only with `--tls-sni-servername` and `--sni`, while `psql` and `mariadb`
  always do.
- **Closing** removes the gate, its certificates and its network before the
  Relay forgets the database was public, so a close that fails leaves it
  public and kept, to close again. MySQL and MariaDB keep TLS until they're
  next deployed, and
  MySQL's and MariaDB's `root` stays local. Hearth closes it when its last
  domain is deleted, from its Routes table or the Domains page, and lets
  its name go once the Relay has; deleting one of several sends the Relay
  the rest first. Deleting the database closes it first, then removes its
  TLS volume once its container is gone; one deleted while the Relay was down is forgotten on
  its next pass. Changing the port of an open one reads as opening until
  its gate is made again there.

The development stack builds the gate into the tools volume with its
`database-gate` Compose service.

## Memory reporting

The Relay reports its own memory, separate from the host totals, as
`relay.memory.*` OpenTelemetry gauges once a minute when metrics export is
configured. Hearth doesn't show it; read it in Grafana. The process and
container gauges come from `packages/telemetry/src/process-memory.ts`, which
takes the prefix: Hearth reports the same set for its own process as
`hearth.memory.*` (see [Hearth's process metrics](#hearths-process-metrics)).

| Reading   | Source                     | Meaning                                                                                                                                 |
| --------- | -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| Process   | `process.memoryUsage()`    | The Relay's own process: resident memory (RSS), JavaScript heap, and native buffers.                                                    |
| Container | cgroup v2 `memory.current` | Everything charged to the Relay container, including page cache.                                                                        |
| Cache     | `memory.stat` `file`       | Page cache charged to the container, mostly from reading files for backups and downloads. The kernel reclaims it under memory pressure. |

Container memory therefore overstates what the Relay holds. To judge the Relay
itself, look at process memory; to judge pressure on the host, look at
container memory minus cache.

Container readings need cgroup v2 and Docker's default private cgroup
namespace. Outside a container, on cgroup v1, or with `--cgroupns=host`, only
the process gauges are exported.

| Metric                                                                                                                         | Meaning                                                                                                                                                                            |
| ------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `relay.memory.rss`, `relay.memory.heap_used`, `relay.memory.heap_total`, `relay.memory.external`, `relay.memory.array_buffers` | The process readings above: resident memory, the JavaScript heap in use and committed, native memory V8 tracks, and the `ArrayBuffer`s and `Buffer`s within it.                    |
| `relay.memory.container.used`, `relay.memory.container.anon`, `relay.memory.container.file`                                    | The container readings above: everything, the anonymous part, and page cache.                                                                                                      |
| `relay.memory.container.kernel`, `relay.memory.container.sock`, `relay.memory.container.shmem`                                 | From `memory.stat`: kernel memory charged to the container (page tables, slab, stacks), network socket buffers, and shared memory and tmpfs, which is part of page cache.          |
| `relay.memory.container.limit`                                                                                                 | The container's memory limit. Absent when it has none.                                                                                                                             |
| `relay.memory.rss.peak`                                                                                                        | The highest resident memory the 2-second snapshots saw since the last report, so a short spike isn't lost.                                                                         |
| `relay.memory.heap_physical`                                                                                                   | How much of the JavaScript heap is resident, V8's own estimate. Node only.                                                                                                         |
| `relay.memory.rss.anon`, `relay.memory.rss.file`                                                                               | Resident memory split, from `/proc/self/smaps_rollup`, into anonymous memory (heaps, stacks, malloc arenas) and file-backed pages, mostly the Relay's executable. Linux only.      |
| `relay.memory.heap.space.used`, `relay.memory.heap.space.committed`                                                            | The V8 heap in use and committed, by `space` (`old`, `new`, `code`, `large_object`, ...). Node only.                                                                               |
| `relay.memory.v8.native_contexts`, `relay.memory.v8.detached_contexts`                                                         | V8 contexts, and those detached but not yet collected. Detached contexts that stay above zero are a leak. Node only.                                                               |
| `relay.memory.gc.count`, `relay.memory.gc.pause_time`                                                                          | Garbage collections and the seconds paused for them, by `gc.kind` (`minor`, `major`, `incremental`, `weakcb`). Node only.                                                          |
| `relay.memory.jsc.heap_size`, `relay.memory.jsc.heap_capacity`, `relay.memory.jsc.extra_memory`                                | Under Bun, from `bun:jsc`: JavaScriptCore's heap in use and its capacity, and the native memory its objects report holding (`ArrayBuffer`s, strings), which both include.          |
| `relay.memory.jsc.objects`, `relay.memory.jsc.protected_objects`                                                               | Under Bun: objects on the heap, and those native code protects from collection.                                                                                                    |
| `relay.memory.jsc.objects.by_type`                                                                                             | Under Bun: objects of the ten most numerous types, by `type`. For diagnosis only: which types are reported can change from one report to the next.                                 |
| `relay.memory.database_browser.workers`, `relay.memory.database_browser.rss`                                                   | The database browser's SQLite worker processes and their resident memory together. They're processes of their own, so container memory counts them and `relay.memory.rss` doesn't. |

Every gauge but `relay.memory.rss.peak` is read at the moment of the report,
so they can be compared with each other. Resident anonymous memory that stays
well above `heap_physical` plus `external` across several reports points at
native allocations V8 doesn't track; under Bun, compare it with
`jsc.heap_capacity`, which already includes `jsc.extra_memory`. Garbage
collections are counted as they happen and added at each report.

## Capacity metrics

Every user of a Relay shares its control connection and its file, transfer,
and terminal limits. With `OTEL_METRICS_EXPORTER=otlp`, Hearth and the Relay
report how full they are, so you can see when one caller crowds out the rest.
Gauges are sampled every ten seconds. Every metric is labelled with
`relay.id`; other labels are small fixed sets, never users, paths, or request
IDs.

| Metric                                                                             | From   | Meaning                                                                                                                                                                               |
| ---------------------------------------------------------------------------------- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `hearth.relay.requests.pending`                                                    | Hearth | Requests Hearth has sent the Relay and is waiting on; it sends at most 32.                                                                                                            |
| `hearth.relay.requests.oldest_age`                                                 | Hearth | How long the oldest of those has waited.                                                                                                                                              |
| `hearth.relay.changes.unsettled`                                                   | Hearth | Changes whose connection dropped before they answered, whose outcome Hearth is still asking for.                                                                                      |
| `hearth.relay.requests.refused`                                                    | Hearth | Requests turned away for lack of room, by `reason`: `hearth_limit` (Hearth's 32) or `relay_limit` (the Relay refused).                                                                |
| `hearth.relay.request.duration`                                                    | Hearth | Time from sending a request to it settling, by `relay.operation` and `outcome` (`ok`, `error`, `timeout`, `cancelled`, `refused`).                                                    |
| `relay.control.requests.in_flight`, `relay.control.requests.oldest_age`            | Relay  | Control requests the Relay is running, summed across Hearth sessions (each may run 32), and how long the oldest has run.                                                              |
| `relay.control.work.orphaned`, `relay.control.work.oldest_orphaned_age`            | Relay  | Work still running after its request ended, such as a read Hearth cancelled that the Relay can't stop, or a change finishing after its Hearth disconnected. It holds no request slot. |
| `relay.control.requests.refused`                                                   | Relay  | Requests the Relay refused, by `reason`: `in_flight_limit` (a session's 32) or `lanes_full` (too many changes waiting in the operation lanes).                                        |
| `relay.control.reverse_requests.pending`                                           | Relay  | Requests the Relay sent Hearth that are waiting for an answer.                                                                                                                        |
| `relay.files.directory_size.scans`, `relay.files.directory_size.pending`           | Relay  | Folder-size scans running and folders waiting for one, by `filesystem` (`instances`, `apps`, `host`).                                                                                 |
| `relay.files.cursors`                                                              | Relay  | Open directory listing and search cursors, by `filesystem` and `kind`.                                                                                                                |
| `relay.browser.transfers.active`                                                   | Relay  | Direct file transfers between browsers and the Relay.                                                                                                                                 |
| `relay.terminals.sessions`, `relay.terminals.viewers`                              | Relay  | Terminal sessions open and the viewers attached to them.                                                                                                                              |
| `relay.control.connections`, `relay.browser.connections`, `relay.sftp.connections` | Relay  | Control websockets (Hearth sessions, authenticated or not), browser websockets, and SFTP connections open. Each holds buffers while open.                                             |
| `relay.console.buffers`, `relay.console.buffered_characters`                       | Relay  | Consoles that browsers follow, each keeping its recent output in memory, and the characters of output they keep together.                                                             |

A frozen Relay can't report, so during an outage Hearth's metrics are the ones
that move. Ten-second samples can miss a spike shorter than that; the refusal
counters and request durations record every request as it happens, though a
request Hearth refuses before sending is only counted, not timed.

## Node metrics

To size what Kiln keeps for itself against what workloads may take, the Relay
also reports what its node spends and who spends it, with the same
`OTEL_METRICS_EXPORTER=otlp`. It samples every fifteen seconds; OOM kills and
exits are counted from Docker's events as they happen. Every metric is
labelled with `relay.id`.

Container metrics carry `kiln.container.group`, one of `relay`, `hearth`,
`mysql`, `valkey`, `relay_services` (Traefik, and each tunnel's Tailscale and CoreDNS),
`game_server`, `app`, `database`, or `other` for every container Kiln doesn't
run, such as Coolify's. Workloads are summed per kind, never labelled per
resource, and every group is written each sample, so one that empties reads
zero.

`hearth`, `mysql`, and `valkey` are Hearth and the database and cache it uses,
whatever their engine (`mysql` includes MariaDB, `valkey` includes Redis) and
however they were deployed. The Relay on their Docker host finds them the way
[Kiln's pages](self-hosting.md#installs-that-run-hearth-by-hand) do, once a
minute, so Hearth, MySQL, and Valkey deployed by Coolify report without any
labels. Only a Relay on their host can see them: without one these groups read
zero on every Relay, and only Hearth's own process metrics below report.

| Metric                                                                                       | Meaning                                                                                                                                                                                |
| -------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `relay.container.count`                                                                      | Running containers in the group.                                                                                                                                                       |
| `relay.container.cpu.time`                                                                   | CPU seconds the group used. Its rate is cores in use.                                                                                                                                  |
| `relay.container.cpu.throttled_time`                                                         | Seconds the group's CPU limits held it back.                                                                                                                                           |
| `relay.container.memory.usage`, `relay.container.memory.anon`, `relay.container.memory.file` | Container memory, page cache included; the anonymous part, which can't be reclaimed without swap; and the page cache, which can.                                                       |
| `relay.container.oom_kills`                                                                  | Times the kernel killed a process in the group for want of memory, whether the container's limit or the node ran out.                                                                  |
| `relay.container.exits`                                                                      | Times one of the group's containers stopped, by `exit.code`. Stops Kiln asks for count too; 137 is a SIGKILL, as an OOM kill sends.                                                    |
| `relay.host.cpu.time`, `relay.host.cpu.cores`                                                | The node's CPU seconds by `cpu.mode` (`user`, `system`, `iowait`, `steal`, `idle`, ...), across all cores, and its core count.                                                         |
| `relay.host.memory.total`, `relay.host.memory.available`, `relay.host.swap.used`             | The node's memory, what it can give out without swapping, and the swap in use.                                                                                                         |
| `relay.host.pressure.stall_time`                                                             | Seconds tasks stalled for `pressure.resource` (`cpu`, `memory`, `io`), by `pressure.scope`: `some` (at least one task waited) or `full` (all did). Its rate is the share of time lost. |
| `relay.host.oom_kills`                                                                       | Processes the kernel killed for want of memory anywhere on the node, Kiln's containers or not.                                                                                         |

Host readings come from `/proc`, which a container shares with its host, so a
Relay in a container reports the whole node. Pressure needs Linux's PSI:
kernel 4.20 or later with it enabled (Debian also needs `psi=1` on the kernel
command line); without it the pressure metric is absent. Counters start from
the Relay's first sample, so a restart loses at most one interval.

### Host info

`relay.host.info` says what kind of machine the node is, so Kiln's
maintainers know what to support. It reads 1, and its attributes carry the
rest. The Relay reports it when it starts, again every hour, and a minute
after a start Docker didn't answer. Docker answers for the host, which a
Relay in a container can't see for itself, and the telemetry layer is built
before the Relay asks Docker anything, so these are a gauge's attributes,
not resource attributes. When one changes while the Relay runs, the series
it replaces reads 0.

| Attribute                                                                             | Meaning                                                                                                                                                                 |
| ------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `os.type`, `host.arch`                                                                | The kernel containers run on (`linux`, `windows`) and the CPU architecture, in OpenTelemetry's values (`amd64`, `arm64`, ...).                                          |
| `os.name`, `os.version`                                                               | The host's distribution, by its os-release ID (`ubuntu`, `debian`, ..., `other`), and its version ID. Absent under Docker Desktop and OrbStack, whose VM it would name. |
| `relay.host.platform`                                                                 | The machine under Docker: `linux`, `macos`, `windows`, or `unknown`.                                                                                                    |
| `relay.host.kernel.version`, `relay.host.cgroup.version`                              | The kernel's major and minor version, and cgroup v1 or v2.                                                                                                              |
| `relay.host.docker.version`, `relay.host.docker.flavor`, `relay.host.docker.rootless` | Docker's version; `docker_desktop`, `orbstack`, `rancher_desktop`, `podman`, `wsl2` (an engine inside WSL2), or `engine`; and whether it runs rootless.                 |
| `relay.host.cpu.count`, `relay.host.memory.size`                                      | CPUs (`1`, `2-3`, `4-7`, ... `64+`) and memory in GiB (`<2`, `2-4`, `4-8`, ... `64+`), as Docker sees them.                                                             |
| `relay.mode`, `relay.host.files_mounted`                                              | `node` or `platform`, and whether the host's files are mounted (see [Host access](#host-access)).                                                                       |
| `relay.update.channel`                                                                | The tag the Relay's own container follows: `latest`, `latest-nightly`, `pinned` (this distribution's image at a version or digest), `external`, or `unknown`.           |

## Hearth's process metrics

With the same `OTEL_METRICS_EXPORTER=otlp`, Hearth reports its own process
from inside it, so these report however Hearth was deployed and whether or
not a Relay shares its host. Its container's numbers are the `hearth` group
above, which also counts child processes such as Grype: expect that group's
CPU to run well above `hearth.cpu.time` while Grype updates its database.

Its memory is the Relay's set of gauges under `hearth.memory.*`, once a
minute, from the same code: every `relay.memory.*` gauge in
[Memory reporting](#memory-reporting) but the database browser's and the
Bun-only ones, with the resident peak sampled every fifteen seconds. The
container gauges report when Hearth runs in a cgroup v2 container of its own.

Hearth's image starts it with `--max-semi-space-size=16`, which caps V8's
`new` space: uncapped, it committed 128 MiB while using at most about
47 MiB. Minor collections are expected to run more often at similar pauses, so
`hearth.memory.heap.space.committed{space="new"}` should stay at or below
about 32 MiB, with garbage collection still well under 1% of the time.

| Metric                                                               | Meaning                                                                                                                                                                                                                                                                                                                                                    |
| -------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `hearth.memory.*`                                                    | Hearth's process and container memory, V8 heap spaces, contexts and garbage collections, as above.                                                                                                                                                                                                                                                         |
| `hearth.cpu.time`                                                    | CPU seconds Hearth's process used. Its rate is cores in use. Sampled every fifteen seconds.                                                                                                                                                                                                                                                                |
| `hearth.server_function.requests`, `hearth.server_function.duration` | Server function calls and the seconds each took, by `kiln.server_function`, the function's file and name such as `relays.ts:getRelays`, and `server_function.caller`: `browser` for the function a browser's `/_serverFn/` request called, `server` for one a page or another function called. The request's span carries the same `kiln.server_function`. |
| `hearth.realtime.subscriptions`                                      | Listeners subscribed to every change Hearth publishes: browsers' realtime, account-status and terminal streams, plus Hearth's own workers (at least one with no browser open). Every fifteen seconds.                                                                                                                                                      |
| `hearth.desktop.connections`                                         | Desktop websockets open between browsers and Relays through Hearth. Every fifteen seconds.                                                                                                                                                                                                                                                                 |
| `hearth.store.entries`                                               | Entries in Hearth's long-lived in-memory stores, once a minute, by `store`: `relay_connections`, `relay_snapshot_instances` (instances in the snapshots Relays pushed), `relay_updates`, `relay_tunnels_waiting`, `desktop_sessions`, `rate_limit_keys` and `brick_icons`.                                                                                 |

## Connection drops

Both ends log each control connection that ends, unsampled, so a drop that
lasts a moment still leaves a record. Both log the same
`kiln.relay.session_id`, the one the Relay's challenge names, so the two
sides of one session can be lined up.

A session the Relay dialed through Cloudflare also carries the request it
went through: `kiln.relay.control.cf_ray`, from the `cf-ray` header of its
upgrade, and `kiln.relay.control.cf_colo`, the Cloudflare data centre at the
ray's end. Hearth reads them from the request and the Relay from Hearth's
answer, each on its own; they usually match, but the session ID is what lines
the two sides up. A ray isn't guaranteed unique, so search by time as well. The
colo is where Cloudflare took the connection, which isn't necessarily what
closed it. Neither side logs the other's address or the Relay's endpoint:
logs are exported, and [telemetry](telemetry.md#what-isnt-sent) sends no
addresses.

| Log                                                               | From   | Says                                                                                                                                                                                                                                                                                                                                                                                                  |
| ----------------------------------------------------------------- | ------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Relay connection dropped`                                        | Hearth | The Relay stopped reading as connected. `kiln.relay.control.close_cause` is `liveness` (silent for three 15-second intervals), `closed`, `error`, `failed` (it failed before it was fully up, such as when its first snapshot never came), `hearth_reconnect`, `hearth_closed` or `replacement_failed`. Also logs the close code and reason, session length, and time since the Relay was last heard. |
| `Relay connection opened`                                         | Hearth | A session authenticated that doesn't follow a drop, so each session leaves one line, this or the next.                                                                                                                                                                                                                                                                                                |
| `Relay connection restored`                                       | Hearth | Connected again after a drop, with `kiln.relay.control.downtime_ms`.                                                                                                                                                                                                                                                                                                                                  |
| `Relay replaced its control connection`                           | Hearth | A connection the Relay dialed took the place of the current one, which isn't a drop.                                                                                                                                                                                                                                                                                                                  |
| `Relay's address changed, so Hearth reconnects`                   | Hearth | The endpoint Hearth opens its connection to changed, so the old connection was closed.                                                                                                                                                                                                                                                                                                                |
| `Hearth's control connection opened`                              | Relay  | A session authenticated, with who opened it and its session ID.                                                                                                                                                                                                                                                                                                                                       |
| `Hearth's control connection closed`                              | Relay  | An authenticated session ended, with its close code and reason, who opened it, and the time since Hearth last answered a ping.                                                                                                                                                                                                                                                                        |
| `Dropped Hearth's control connection: it stopped answering pings` | Relay  | The Relay's 15-second heartbeat got no pong in time and dropped the session.                                                                                                                                                                                                                                                                                                                          |

With `OTEL_METRICS_EXPORTER=otlp`, Hearth also counts drops, so they can be
graphed and alerted on. Both metrics carry `relay.id`,
`kiln.relay.control.close_cause` and `kiln.relay.control.opener`; which
Cloudflare data centre a session went through stays in the logs. Hearth
closing its own connection isn't counted.

| Metric                             | Meaning                                                                                                                                                                   |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `hearth.relay.connection.drops`    | Drops, also by `websocket.close.code` (`none` when the session failed before its socket closed). On `replacement_failed` it's the replacement's code, if it closed first. |
| `hearth.relay.connection.downtime` | Seconds from a drop until the connection was back, recorded as it comes back, labelled with how the dropped one closed.                                                   |

## Workload memory limit

Game servers, Apps, and databases on a node run under one systemd slice,
`kilnworkloads.slice`, with a memory ceiling they share, which leaves the rest
to Kiln and the OS. Its size is the node's memory less a reserve (see
[Memory for Kiln and the OS](self-hosting.md#memory-for-kiln-and-the-os)).
The slice takes no memory itself; it's a ceiling, not a set-aside amount. Each
workload keeps its own limit.

The Relay sets the slice up each time it starts, as a short-lived privileged
container that enters the host, like [host access](#host-access) and under
the same `KILN_RELAY_HOST_ACCESS` setting:

    systemctl set-property kilnworkloads.slice MemoryMax=<bytes> MemorySwapMax=0 CPUWeight=50

The name has no hyphen because systemd reads one as nesting. It needs Docker
on systemd's cgroup driver and cgroup v2, not rootless, and a Relay with no
`KILN_RELAY_RESOURCE_NAMESPACE`, since a namespaced Relay shares its Docker
host. Anywhere else the Relay logs why and runs without it. Hearth's assignable
memory applies either way.

New workloads go in the slice only once the kernel is seen enforcing it: a
probe container has to land in the slice with `memory.max` at the right value.
If that fails on a first setup, the change is undone. If it fails on a node with
a limit already, the limit stays, and new workloads stay out of the slice until
a later start confirms it. The same probe failing never stops the Relay or a
workload starting.

**What it covers.** Only memory charged inside the slice. App builds run in
Docker's daemon, and other software on the host and Kiln's own containers run
outside it, so they aren't held back, and a runaway Kiln container can still
press on workloads. Workloads with no memory limit share what the others
leave, so one can still starve another; the ceiling holds them all together.
The Relay also sets `OomScoreAdj=300` on workloads, which makes them likelier
victims of a node-wide out-of-memory kill but doesn't guarantee it. `CPUWeight=50`
gives everything outside the slice, as a whole, twice the slice's share while
CPUs are contended, and nothing while they aren't.

**Existing workloads** need a new container to enter the slice, and the Relay
never restarts one for it. A game server moves the next time it starts or
restarts, an App on its next deployment, and a database when its container is
next replaced. Until then it runs outside the ceiling, and the Node card counts
it.

**Size changes.** The ceiling stays as high as the memory limits already
assigned, up to the node's memory and rounded down to a whole MiB, so a node
over budget when this arrives keeps what they promise. Bringing those limits
down doesn't bring the ceiling with them. The Node card shows it above its
target until someone lowers it. Raising it takes effect at once, without
restarting anything.

The Relay never lowers a ceiling, because that can kill workloads. Raising the
reserve therefore leaves an existing ceiling as it is, and the Node card shows
it above its target. To lower it, accepting that risk, run this on the host. The
Relay keeps a ceiling set this way, as long as it isn't below the target:

    systemctl set-property kilnworkloads.slice MemoryMax=<bytes>

**Turning it off.** Set `KILN_RELAY_WORKLOAD_MEMORY_LIMIT=false` and restart the
Relay, which removes the limit from the running slice. Workloads stay in the
slice, unlimited. With host access off, or to remove it by hand, run both of
these on the host, since `systemctl revert` alone leaves the kernel enforcing
the old limit:

    systemctl set-property kilnworkloads.slice MemoryMax=infinity MemorySwapMax=infinity CPUWeight=100
    systemctl revert kilnworkloads.slice

Kiln owns the slice's settings: each Relay start sets its swap and CPU weight
again, and raises a ceiling that's below the target. Use
`KILN_RELAY_RESERVED_MEMORY` to change the target.

## Host access

The Relay workspace includes a root terminal on its Docker host, protected by
`relay.terminal`. Set `KILN_RELAY_HOST_ACCESS=false` on the Relay to disable host
access. Its small shell helper is created on first use and removed when host
access is disabled. Each person's session survives page and Hearth reconnects
and closes after the configured terminal idle timeout.

The Files page browses and edits the host's files with the same browser and
editor as game server and App files, protected by `relay.files.read` and
`relay.files.write`. It needs the host's filesystem mounted at `/host`. The
install script mounts it, unless given `--no-host-files`: shared with the
host's later mounts where the host's root is a shared mount, and without them
elsewhere. It lifts SELinux's label where SELinux confines containers, skips
the mount under Docker Desktop, and starts the Relay without it when Docker
won't start it with the mount. On a Relay without it, someone with
`relay.files.mount` (Relay owners and platform admins by default) can turn it
on from the Files page or with `kiln relay mount-host-files <relay-id>`, which
restart the Relay with the mount and put it back as it was if that fails.
With Compose, start it with
`docker compose -f compose.yaml -f compose.host-files.yaml up -d` instead.
On a Mac engine that shares individual folders, use `compose.mac-files.yaml`
as the overlay instead. The Files page can read and edit the shared Mac
directories `/Users`, `/Volumes`, and `/private`. Other entries at the top
level of its view live in a Relay volume.
Recreating the Relay from a Compose file without it removes the mount. Saving a
host file overwrites it in place, as editors do, so its hard links and
containers that bind-mount it see the change. Where Docker is rootless, remaps
users, or SELinux confines the Relay, the Files page says which files it can't
reach. Links with absolute targets resolve inside the Relay's container, so the
Files page refuses to open them.

The Relay's own state, the live `/data/network/relay.sqlite` file, opens from
the Files page when host files are mounted, through Docker's volume directory.
Reading it takes `relay.files.read`, and it holds sensitive configuration.
