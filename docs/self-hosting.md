# Self-hosting

Kiln needs only Docker, and its installer sets that up too. One Relay in **platform mode** installs the rest of
Kiln on its own host (Hearth, Hearth's MySQL database, and a Valkey cache),
pairs with that Hearth, and keeps them running. Every other machine runs a
plain Relay that you pair from Hearth.

## Requirements

Kiln needs at least 2 GB of memory, and 4 GB or more is recommended. Those
are the machine's whole memory, before any game server, App, or database.

As a starting estimate, Kiln itself takes about 1 GB on a machine that runs
everything: 300 MB for the Relay, 250 MB for MySQL and Valkey together, and
500 MB for Hearth. Only the Relay's figure has been measured so far. A machine
that only runs a Relay needs the Relay's share.

## Install

On the machine that will host Hearth:

```sh
curl -fsSL https://kiln.site/install | sh
```

If Docker isn't installed, the script offers to install it: with Docker's
official script (get.docker.com) on Debian, Ubuntu, Fedora, CentOS, RHEL,
Raspberry Pi OS, and SLES, from Docker's CentOS packages on Rocky, AlmaLinux,
and Oracle Linux, and with the system's package manager on Alpine and Arch. It
starts Docker and enables it at boot, uses `sudo` when your user can't reach
Docker's socket, and checks Docker by its version (20 or newer) and by running
`hello-world` before installing Kiln. Without a terminal to ask on, it installs
Docker only with `--yes`; `--skip-docker-install` stops instead. On macOS,
install Docker Desktop first.

The script asks its questions first, so the rest runs unattended: whether to
install Docker, and where people will open Hearth. Kiln is served over HTTPS
by default:

- **Traefik** (`--proxy traefik`, the default). The Relay runs Traefik on ports
  80 and 443 in front of Hearth. Press Enter for `https://<public IP>`, with a
  six-day Let's Encrypt certificate for the address that Traefik renews, or
  type a domain that already points at the machine for `https://<domain>`.
- **Coolify** (`--proxy coolify`, chosen on its own when `coolify-proxy` is
  running, except when [moving Kiln under this machine's
  Relay](#moving-under-a-platform-relay)). Hearth gets labels for Coolify's
  Traefik and its Let's Encrypt resolver. Coolify's resolver can't issue for
  an address, so type a domain; pressing Enter keeps `http://<public IP>:3000`.
  Coolify's proxy routes Hearth alone: the machine's App domains are served
  only by Kiln's own Traefik.
- **None** (`--proxy none`). When another program already has port 80 or 443
  the script asks before using `http://<public IP>:3000` instead.

Hearth stays published on its own port (3000) either way. It then shows one
line per step with a timer, starts the Relay, waits for Hearth and for HTTPS,
and prints a setup link. Open it to create
the platform administrator. Everything each step ran and printed goes to
`~/kiln-install.log` (or `KILN_INSTALL_LOG`); a failed step names it. Pass
`--yes` to accept the defaults without questions, `--url` to answer the
address question, and `--help` for the rest (`--port`, `--game-host`,
`--nightly`, …). `--env NAME=VALUE` sets a [setting](#settings) on the
Relay's container, such as `RESEND_API_KEY` for email; `--env NAME` takes the
value from the installer's own environment instead, which keeps a secret out
of the process list and shell history (under `sudo`, pass it on with
`sudo --preserve-env=NAME`). Repeat it for each setting. `--data-volume`
names another volume for the Relay's data than `kiln-relay-data`. Running it again downloads the chosen Relay image and
replaces the running Relay, keeping its settings and data (or leaves it as it
is when it can't), then prints the installation's status and setup link.
`--env` and `--data-volume` change nothing then. To change the container's
environment, recreate it as in [Changing a Relay's address](#changing-a-relays-address).

The installer and Kiln send telemetry to QuartzDev by default. As
it runs, the installer reports each step it finishes or fails at, the
operating system and architecture, and which options were chosen, so Kiln can
see where installs fail. It never sends names, addresses, domains, paths, or
anything typed in, the install log keeps a copy of each event, and sending
never slows or stops the install. `--no-telemetry`, `DO_NOT_TRACK=1`,
`KILN_TELEMETRY=0`, or `OTEL_SDK_DISABLED=true` stops it, and also starts
the Relay it installs with `DO_NOT_TRACK=1`, so Kiln on that machine sends
none either (a platform Relay passes it on to Hearth). The script sends its
events to the site that served it, so a fork's site gets its own, and the
copy in the repository sends nothing unless `KILN_TELEMETRY_URL` says where.
Only an installation ID Kiln generated is sent, never one set with
`KILN_INSTALLATION_ID`. See [Telemetry](telemetry.md) for everything that's
sent and the other ways to stop it.

The script runs one container, `kiln-relay`, on the `kiln-relay-data`
volume, with the machine's filesystem mounted at `/host` so the Relay's
Files page can browse and edit it. Anyone with `relay.files.write` on that
Relay can then change any file on the machine, which the installer says
when it finishes. `--no-host-files` only skips that first mount: someone
with `relay.files.mount` can still mount it later from the Files page or
with `kiln relay mount-host-files <relay-id>`. [`compose.yaml`](../compose.yaml) runs the same container with
Compose, for those who keep their services there: copy `.env.example` to
`.env`, set `KILN_URL`, then

```sh
docker compose up -d
docker exec kiln-relay kiln-relay platform setup-url
```

The second prints the setup link the installer would. Either way the Relay
installs and updates the rest; don't run Hearth, its database, or the Relay
by hand, since that drifts from what Kiln sets up and supports.

`kiln-relay-data` is the installation: it holds the Relay's state, Kiln's
generated secrets, and the record of what the Relay installed. Kiln's own
backups carry what a new machine needs of it (see [Recovery](#recovery)).

### Adding machines

In Hearth, open **Relays** and choose **Add Relay**. It shows a command to
run on the new machine:

```sh
curl -fsSL https://kiln.site/install | sh -s -- --join 'https://kiln.example.com/#kj1.<code>'
```

The link carries Hearth's address and a code that lasts 30 minutes (**New
command** in the dialog makes another and retires the old). The Relay opens
no ports and connects to Kiln itself (below), so it's added seconds after you
confirm it, on any network. Once it's added, Kiln looks for
[a public route](#public-routes), and moves the Relay to one if the internet
reaches the machine.

To choose instead: `--proxy hearth` keeps the Relay connecting to Kiln and
never looks for a route. `--proxy traefik` runs the Relay's own Traefik on
ports 80 and 443 from the start, and the installer waits for its certificate
before the Relay announces itself. When Let's Encrypt can't reach the machine
there, the Relay connects to Kiln instead. `--proxy none` uses port 4100 and
the Relay's own certificate. A Relay release that can't connect to Kiln, or a
Hearth on `localhost`, gets the choice the installer made before: Traefik when
ports 80 and 443 are free, else port 4100.

Once the Relay announces itself, the installer prints a link to confirm it
in Hearth, which opens the dialog on that Relay, and its fingerprint, which
the dialog shows too. Whoever opened the dialog can confirm it from the
CLI instead, with the command the installer prints beside them:
`kiln relays confirm <join-id> --fingerprint <fingerprint>`, which adds it
only if the Relay that answered has that fingerprint. Confirming takes an
optional name; left blank, the
Relay gets the next free default name (K100, then K101, and so on). The
machine must be able to reach Hearth at `KILN_URL`. Hearth needn't be able
to reach the machine: when it can't, the dialog says so, and the Relay
pairs through its announcements and connects to Hearth itself. Hearth holds
each announcement until it has news for the Relay, and answers the Relay's
reply only once it saved the Relay, which then connects at once: adding it
takes about a second after confirming. For another
address, such as a domain or an internal address,
add `--relay-host <address>` to the command; for another SFTP port, add
`--sftp-port <port>`; to keep the machine's filesystem out of the Relay, add
`--no-host-files`. The installer stops before starting anything when a
port it needs is taken, and names what has it. A machine whose Relay data
is already there keeps the way it was reached.

The install command is the supported way to add a machine: it sets up the
Relay's container, volume, and settings the way Kiln expects and keeps them
that way across updates, so a machine set up by hand can drift from what
Kiln supports.

- **Pairing link** pairs a Relay that's already running without a join:
  run `docker exec kiln-relay kiln-relay pair create` on it and paste what
  it prints.
- On a machine that already runs a Relay, the install command joins that
  Relay instead (`kiln-relay pair join '<link>'`), and Hearth reconnects it
  if it already has it.

Joining needs the Relay's own HTTPS (the default). The link's secret never
leaves the two machines: the Relay proves it holds it, and Hearth answers
in kind, so the dialog asks first when Hearth's address is plain HTTP,
where someone on the network could still get in the way.

#### Relays Hearth can't reach

Open **Connections** on a Relay to see which route is active. **Dial in**
means Hearth opens the connection to the Relay at `/v1/socket`. **Dial out**
means the Relay connects to Hearth at `/api/relays/control`. Both carry
traffic in both directions. Select a route on the map to see its address.
Latency is the round trip of a WebSocket ping on the live connection.

Drag the handles or use their arrow keys to set priority. Kiln tries enabled
routes in order when connecting. At the dial-out step, Hearth gives the
Relay eight seconds to connect once per outage. The Relay retries
independently and can still connect after that wait. **Add route**
adds an alternate TLS address for this same Relay. The address must match
the certificate presented by the Relay or its proxy. The two built-in
routes follow the Relay's address and Hearth's dial URL. Disable either
with its switch. Changes apply immediately. Changing the preferred route
or dial-out permission can interrupt an active connection.

Discovered addresses come from the Relay’s advertised addresses and observed
connections. Check the port before adding one. A shared address in
`100.64.0.0/10` may belong to Tailscale or another network using that range.
Kiln never probes blocked endpoints for discovery.

Red routes show the last observed failure. For example, HTTP 521 with a
Cloudflare hop means the edge responded but couldn’t connect to the origin.
Check where the Relay listens and which port Cloudflare targets. A Relay
can report dial-out failures over a working dial-in connection. A timeout
alone doesn’t identify which firewall or access rule is responsible.

A platform administrator can restrict a Relay to **Dial in only** or
**Dial out only**. The restriction applies even when a manager changes the
order. This controls what Hearth opens or accepts for the paired connection.
It leaves the Relay's listeners and firewall unchanged. With dial out only,
Hearth skips public route checks and uses the Relay's tunnel for console,
desktop, files and backups sent through Hearth.
Use a join link to pair it again. Disabling dial out tells the Relay to
forget its target. To switch from dial in only to dial out only, allow both
directions and put dial out first. Once dial out is active, restrict
the direction.

These settings apply to a paired Relay. Initial enrollment can still check
an address, and browsers may have direct connections. Hiding Hearth’s IP
also requires a protected dial endpoint.

When Hearth can't reach a joining Relay, it also puts the Relay in
`hearth` proxy mode. Its consoles, file uploads and downloads, and backup
downloads then go through Hearth: Hearth asks the Relay, over its
connection, to open a tunnel back to Hearth for each one, and passes the
traffic through unchanged. That traffic counts against Hearth's bandwidth.
Websites and game ports on such a machine still need a port forwarded, or a
Relay that browsers and players can reach to enter through.

#### Public routes

A Relay that connects to Kiln works anywhere, but its consoles and files
cross Hearth, and it can't serve App domains or game server web routes. So
Kiln checks whether the internet reaches a Relay it just added, and the
**Check for a public route** button on the Relay's page does the same at any
time, as after forwarding ports. The Relay stays connected through Hearth
throughout:

1. Its Traefik starts on ports 80 and 443, answering only a random path, and
   joins the Relay's network to reach it. The Relay itself changes nothing,
   not even its networks, since joining one can drop its connection to
   Hearth. A port already in use ends it here.
2. Hearth asks for that path at the Relay's address from outside. The answer
   is a secret Hearth gave the Relay over its connection, so anything else
   that holds port 80 at that address, as another machine on the same router
   does, fails. Nothing has asked Let's Encrypt for anything yet, so this uses
   none of its limit on failed validations.
3. Traefik asks for the Relay's certificate, and Hearth reads the path again
   over HTTPS, trusting only a public certificate.
4. The Relay saves Traefik mode and restarts once to change its listener's
   protocol. Game servers, Apps, and databases keep running. Its control
   connection doesn't change: it keeps connecting to Hearth, which saves
   where browsers now reach it when it reconnects.

If any step before the last fails, Traefik is removed and the Relay carries
on as it was, with no restart. The Relay that runs Kiln needs no route of its
own: the Traefik in front of Hearth already serves its domains. Relays with
private addresses aren't tried, and neither is one installed with
`--proxy hearth` unless someone asks from its page. A Relay whose port 4100 is published can't use its Traefik, so it
needs the install command run again first. Kiln looks once, when the Relay is added, and doesn't look again by
itself, since moving a Relay restarts it.

Kiln doesn't watch a route afterwards: a Relay whose route stops working
stays in Traefik mode. Consoles and usage fall back to Hearth; file transfers
and websites need the route back.

Set `KILN_RELAY_DIAL_URL` on Hearth when Relays should connect to another
address than `KILN_URL`. Hearth doesn't ask Relays to connect when
`KILN_URL` is on `localhost`.

#### Changing a Relay's address

After an IP change, a Relay can be connected while new websites still get
DNS records pointing at the old address. Check both ends before switching
traffic.

- **Hearth's connection.** `kiln relay info <relay-id>` shows where Hearth
  reaches the Relay. If that address changed, use **Edit connection** or
  `kiln relay update <relay-id> --hostname relay.example.com`. Add `--port`
  if the port changed. This updates Hearth's saved address only.
- **The Relay's public address.** On an added machine, `KILN_RELAY_HOST`
  (`--relay-host` at install) is the address the Relay advertises for
  itself. Web DNS and game servers use it too unless `KILN_RELAY_GAME_HOST`
  (`--game-host`) overrides it. For example, a private control address can
  stay private while `KILN_RELAY_GAME_HOST` points at a public IP. Use a
  hostname or IP without a scheme, port or path.
- **On the Relay running Hearth**, keep `KILN_RELAY_HOST` as its internal
  Docker hostname. The public address defaults to the host in `KILN_URL`.
  Set `KILN_RELAY_GAME_HOST` to override it. If the URL people use to reach
  Hearth changes too, update [Kiln's address](kiln-settings.md#kilns-address).

Check the running container on the Relay's machine, using its actual name.
Keep the full inspection private because it can contain credentials.

```sh
docker inspect kiln-relay --format '{{range .Config.Env}}{{println .}}{{end}}' |
  grep -E '^KILN_RELAY_(MODE|HOST|GAME_HOST|RESOURCE_NAMESPACE)='
docker inspect kiln-relay --format '{{.Config.Image}} {{json .HostConfig.RestartPolicy}}'
docker inspect kiln-relay --format '{{json .HostConfig.PortBindings}}'
docker inspect kiln-relay --format '{{json .Mounts}}'
```

If the container's address needs changing, plan a brief interruption to
Relay access. A restart or another run of the installer keeps its existing
environment, even with `--relay-host` or `--game-host`.

1. Identify the **existing mount at `/data`**. It holds this Relay's identity,
   pairing and state. Stop here if you can't identify it. Keep the same
   image, name, namespace, labels, networks, port bindings (including SFTP),
   Docker socket and other mounts, including the access and propagation of
   `/host` if present. Keep the other settings and change only the affected
   host values. An external TLS certificate must cover the new Relay name.
2. For [this repository's Compose deployment](../compose.yaml), edit
   `.env` and run `docker compose up -d kiln-relay` from its original
   directory. For a standalone container, prepare a `docker run` command
   matching the existing configuration. Record its restart policy, disable
   automatic restart on the old container (`docker update --restart no kiln-relay`),
   then stop it and rename it for rollback. Start the replacement under
   the original name with the same data mount. Never run two Relays on
   that data or pair a new Relay for this change.
3. Check that the original Relay reconnects under the same ID and its
   instances reappear. To roll back in Compose, undo the edit and run
   the same command again. For a standalone container, disable automatic
   restart on the failed replacement and stop it before restoring the old
   container's name, restart policy and service. Remove the unused container
   once everything works, keeping all volumes.
4. In **Infrastructure → Domains**, choose **Sync DNS records** to refresh
   records Kiln manages. Update external DNS separately. Verify the
   [destination and certificate](domains.md#moving-a-live-website) for each
   hostname before retiring the old address.

#### Installation IDs

A Relay takes the installation ID of the first Hearth that pairs it and
keeps it. Another Hearth pairing the same Relay, as when two Kiln
installations share one machine, is asked whether to replace the Relay's ID
with its own or keep it. The ID decides whose Kiln services and backups the
Relay finds; it doesn't separate anything else, since every Hearth paired
with full access can manage the Relay. Each Kiln's recovery code stays its own:
the Relay shows it only to that Kiln's Hearth, on the same machine, and keeps it
when its ID is replaced. `KILN_INSTALLATION_ID`, or a Relay
that installed Kiln itself, fixes the ID.

Several Hearths can manage the same Relay, but this isn't recommended: each
Hearth orders only its own changes, so two changing the same thing at once,
such as a tailnet both reach, can leave it wrong until the next
change.

### The CLI

To manage Kiln from a terminal, install the `kiln` command on your own
computer (Linux or macOS), then sign in with your Kiln's address:

```sh
curl -fsSL https://kiln.site/install | sh -s -- --cli
kiln login https://kiln.example.com
```

It needs no Docker. See [the CLI's README](../apps/cli/README.md#install) for
where it goes, `--nightly`, and other ways to install it.

### Coding agents

From a project directory on Linux or macOS, install the [Kiln skill](../.agents/skills/kiln-cli/SKILL.md)
without installing Docker or keeping a CLI binary:

```sh
curl -fsSL https://kiln.site/install | sh -s -- --skill
```

This downloads and verifies the CLI, runs `kiln skill install`, then removes
the temporary download. Add `--cli` to install both, or `--global` to put the
skill in your home directory. If you already have Kiln's CLI, run
`kiln skill install` directly to use its bundled version offline.
See [skill locations and updates](../apps/cli/README.md#install-the-agent-skill).

## Platform mode

`KILN_RELAY_MODE` is `node` (the default) or `platform`. Platform mode adds
to what a Relay does; it still runs game servers, Apps, and databases.

On its first start in platform mode the Relay writes
`/data/platform/installation.json` before it creates anything. The record
holds the installation ID, every secret Kiln needs (Hearth's database
passwords, Better Auth's secret, the Relay bootstrap token, the setup code,
and the platform backup key), the images it chose, and the settings below. A
Relay interrupted partway through installing picks up where it stopped with
the same secrets and volumes.

Then, every 30 seconds, it makes sure these exist and run, on a Docker network
of their own:

| Container           | Image                           | Notes                                                                                |
| ------------------- | ------------------------------- | ------------------------------------------------------------------------------------ |
| `kiln-hearth-mysql` | `mysql:8.4`                     | Data in the `kiln-hearth-mysql` volume                                               |
| `kiln-hearth-cache` | `valkey/valkey:9.1.2-alpine`    | In memory only                                                                       |
| `kiln-hearth`       | Hearth with the Relay's own tag | Published on `KILN_PLATFORM_HEARTH_BIND:KILN_PLATFORM_HEARTH_PORT`; pairs on startup |

The Relay joins that network under its own host name (`kiln-relay` unless
`KILN_RELAY_HOST` says otherwise), the name its certificate is issued for, and
Hearth connects to it there. Browsers reach the Relay through Hearth
(`KILN_RELAY_PROXY=hearth`), so the Relay publishes no port of its own besides
SFTP. With `KILN_RELAY_RESOURCE_NAMESPACE`, every name above is prefixed with
it.

With `KILN_PLATFORM_PROXY=traefik` and an `https://` `KILN_URL` on the default
port, the Relay also runs `kiln-traefik` on ports 80 and 443 and joins it to
that network. It routes the host in `KILN_URL` to Hearth with a Let's Encrypt
certificate: from the six-day profile, and served by default, when the host
is an IP address, since browsers send no name for one. The Relay itself
stays in `hearth` proxy mode, so Hearth keeps reaching it on Kiln's network,
and the same Traefik serves the machine's App domains and game server web
routes and gets public databases' certificates, as a Relay's own Traefik
does. If the ports are taken, the Relay logs it and Hearth is still at its
own port.

Containers carry Kiln's `io.kiln.installation` and `io.kiln.resource` labels,
which platform backups and Kiln's updates find them by, plus
`io.kiln.platform.role` and a hash of their settings.

### Settings

Set these on the Relay. Everything else is generated.

| Variable                           | Default                                         | Meaning                                                                                                   |
| ---------------------------------- | ----------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `KILN_URL`                         | Required on first start                         | Where people open Hearth. From then on it's [a setting](kiln-settings.md#kilns-address).                  |
| `KILN_PLATFORM_HEARTH_PORT`        | `3000`                                          | Host port for Hearth                                                                                      |
| `KILN_PLATFORM_PROXY`              | `none` (Compose: `traefik`; the installer asks) | `traefik` runs Traefik on 80 and 443 for an https `KILN_URL`; `coolify` labels Hearth for Coolify's proxy |
| `KILN_RELAY_ACME_CA_SERVER`        | Let's Encrypt                                   | Another ACME directory for Traefik, such as Let's Encrypt's staging one                                   |
| `KILN_PLATFORM_HEARTH_BIND`        | `0.0.0.0`                                       | Host address for Hearth's port                                                                            |
| `KILN_RELAY_GAME_HOST`             | The host in `KILN_URL`                          | Where players connect to game servers and where Kiln points web DNS                                       |
| `KILN_PLATFORM_HEARTH_IMAGE`       | Hearth with the Relay's tag                     | First start only; Kiln's updates change it afterwards                                                     |
| `KILN_PLATFORM_DATABASE_IMAGE`     | `mysql:8.4`                                     | First start only; a database engine is never swapped under its data                                       |
| `KILN_PLATFORM_CACHE_IMAGE`        | `valkey/valkey:9.1.2-alpine`                    | First start only; `none` runs Hearth without a cache                                                      |
| `KILN_RELAY_RESERVED_MEMORY`       | 1 GiB, or 2 GiB in platform mode                | Memory left for Kiln and the OS, such as `3g`.                                                            |
| `KILN_RELAY_WORKLOAD_MEMORY_LIMIT` | `true`                                          | `false` runs workloads with no shared memory ceiling.                                                     |
| `KILN_RELAY_CONTAINER`             | Found and proven                                | The Relay's own container, where it can't find it (Podman, Docker in Docker)                              |
| `KILN_INSTALLATION_ID`             | Generated                                       | First start only                                                                                          |
| `BETTER_AUTH_SECRETS`              | Generated                                       | First start only; for moving an existing Hearth here                                                      |
| `KILN_PLATFORM_BACKUP_KEY`         | Generated                                       | First start only; encrypts platform backups                                                               |

These are passed on to Hearth when set on the Relay: `KILN_ENABLE_SIGNUPS`,
`KILN_HEARTBEAT_URL`, `KILN_MARKETING_URL`, `KILN_PROFILE_SIGNING_FILE`,
`KILN_SUPER_USER_EMAIL`, `KILN_SUPER_USER_PASSWORD`,
`RESEND_API_KEY`, `RESEND_FROM_EMAIL`, `SMTP_HOST`, `SMTP_PORT`,
`SMTP_USERNAME`, `SMTP_PASSWORD`, `SMTP_FROM_EMAIL`, `MCLOGS_API_URL`, `BETTER_AUTH_URL`,
`BETTER_AUTH_TRUSTED_ORIGINS`, `TZ`, `DO_NOT_TRACK`, `OTEL_EXPORTER_OTLP_ENDPOINT`,
`OTEL_EXPORTER_OTLP_HEADERS`, `OTEL_LOGS_EXPORTER`, `OTEL_METRICS_EXPORTER`,
`OTEL_RESOURCE_ATTRIBUTES`, `OTEL_SDK_DISABLED`, `OTEL_TRACES_EXPORTER` and
`OTEL_TRACES_SAMPLER_ARG`.

For [Apple profile signing](private-https.md#optional-apple-profile-signing),
the path is inside Hearth. Provision the identity in the existing Hearth
data volume before setting the variable. Keep a separate protected copy.
Platform backups exclude that volume.

Most of these are also [Kiln's settings](kiln-settings.md). For those, the
value set here is only the first one: once Hearth has started with it, change
it in **Kiln › Platform admin › Settings**, and what's set here no longer counts.

Hearth checks all of its settings as it starts. One it can't use, such as a
port that isn't a number, stops it with an error naming the variable, rather
than failing the first request that needs it. A blank value counts as unset.

Changing a setting means recreating the Relay's container with the new
environment. On its next pass the Relay recreates Hearth with the new
settings, keeping the image Kiln's updates moved it to. The database and cache
are recreated only if their own settings change, which after the first start
they don't.

### Safeguards

- **It installs only on a new Relay.** A Relay that has paired with a Hearth or
  adopted an installation ID keeps running as a plain Relay and logs why.
  Switching an existing Relay to platform mode never creates a second
  installation.
- **Turning platform mode off doesn't remove anything.** A Relay that installed
  Kiln but starts without `KILN_RELAY_MODE=platform` leaves Hearth and its
  database alone and logs that it does.
- **It never replaces lost data with an empty database.** Once the database has
  existed, a missing `kiln-hearth-mysql` volume stops the Relay from going on
  until an operator runs `kiln-relay platform recover`.
- **It joins only itself to Kiln's network.** It takes the container Docker
  mounts its hostname from as a candidate, then has Docker confirm that
  container holds a file it just wrote to the root of its own filesystem,
  which no container sharing its network or volumes has. It never goes by name or
  hostname, and joins nothing when it can't prove it.
- **It touches only its own containers.** A container, volume, or network with
  one of its names that isn't labeled for its installation stops it with a
  message instead.
- **It leaves updates alone.** The Relay changes a container only while
  holding the same lock, taken the same way, that Kiln's updater takes to
  replace it, so a pass never recreates, starts, or stops a container
  mid-update, and an update waits for a repair to finish.
- **Maintenance holds.** While `stop-hearth` holds Hearth stopped, passes keep
  it stopped, restarts and Kiln's updates refuse to start it, and `stop-hearth`
  itself fails rather than claim success while an update still holds Hearth.
  A restore runs only in maintenance, holding Hearth's update lock throughout.
- **One change at a time.** The running Relay and `kiln-relay platform`
  commands take an exclusive lock in the data volume that the kernel holds
  for the process and releases if it dies, so nothing ever times out or is
  taken over.
- **Only the Hearth it installed manages them.** Restart and repair requests
  are accepted only from a Hearth client that paired through an invitation the
  Relay made for its own Hearth. Another Hearth paired with the same Relay can
  run game servers there but can't touch Kiln's services or read their logs.
- **Setup needs the setup code.** Hearth starts with `KILN_SETUP_TOKEN`, and
  only someone with the setup link can create the first administrator, so
  publishing a new Hearth doesn't race strangers to it.
- **A paused Relay leaves them alone.** Its passes wait in its
  [operation lanes](relay-operations.md) like any other change. Docker's
  restart policy still restarts a container that exits.

None of this limits someone with access to the Docker socket, which is root on
the host.

## In Hearth

Platform administrators manage Kiln itself from its own pages (see
[Kiln's pages](#kilns-pages)). With a Relay that installed them, they restart
Hearth, its database and its cache, and repair them (the same pass the Relay
runs every 30 seconds). Ones deployed with Compose or Coolify appear
read-only, labeled with what manages them, when a Relay runs on their host.
Hearth updates from the Updates dialog as with Compose.

## Memory for Kiln and the OS

Each Relay keeps some of its machine's memory away from game servers, Apps,
and databases, so they can't take what Kiln and the OS need. Hearth only
assigns memory limits up to what's left, and on Linux with systemd the Relay
also holds them to it together.

| Machine                                 | Left free by default |
| --------------------------------------- | -------------------- |
| Relay only                              | 1 GiB                |
| Hearth, MySQL, and Valkey there as well | 2 GiB                |
| Under twice those                       | Half the machine     |

These are starting estimates. A machine running other software needs more:
set `KILN_RELAY_RESERVED_MEMORY` on the Relay to a size like `3g`.

The Relay's Node card shows the limit in force. See
[Relay runtime](relay-runtime.md#workload-memory-limit) for how it works, what
it covers, and how to turn it off with `KILN_RELAY_WORKLOAD_MEMORY_LIMIT=false`.

## On the Relay's host

`kiln-relay platform` works without Hearth:

| Command                  | Does                                                                       |
| ------------------------ | -------------------------------------------------------------------------- |
| `status`                 | Shows the installation and each service                                    |
| `setup-url`              | Prints the setup link                                                      |
| `repair`                 | Runs a pass now, even while the Relay is paused                            |
| `stop-hearth`            | Holds Hearth stopped; the database and cache keep running                  |
| `start-hearth`           | Lets Hearth run again                                                      |
| `recover --confirm <id>` | Starts an empty database after its volume was lost, holding Hearth stopped |
| `restore <backup>`       | Puts a platform backup back, here or on a new machine                      |
| `environment`            | Prints the record's settings for Hearth, one `NAME=VALUE` line each        |
| `pair`                   | Prints an invitation for the installed Hearth, such as after a restore     |
| `set <NAME> [<value>]`   | Changes one of [Kiln's settings](kiln-settings.md) and restarts Hearth     |

Run them with `docker exec kiln-relay kiln-relay platform <command>`. If the
Relay itself won't start, run them from a recovery container on the same
volume:

```sh
docker run --rm -it --entrypoint kiln-relay \
  --volume /var/run/docker.sock:/var/run/docker.sock \
  --volume kiln-relay-data:/data \
  ghcr.io/kiln-site/relay:latest platform status
```

`environment` prints the settings the record holds for Hearth, such as
`RESEND_API_KEY`, which a [platform backup](backups.md) carries, and nothing else
on standard output, so its output can be the Relay container's `--env-file`.
The running Relay passes on its own container's settings in their place, so run
it on a restored volume before the Relay's first start, and start the Relay with
them. It reads only the record and needs no Docker socket. A value with a line
break can't go in an environment file: it's left out and named on standard
error. Without a record it fails, printing nothing.

## Recovery

Kiln's **recovery code** (`kiln-rk-…`) is its platform backup key, the one
thing to keep apart from Kiln. A [platform backup](backups.md) carries
everything else a new machine needs, however Kiln was installed, so that backup
and the code restore Kiln. Without the code, Kiln's backups can't be read. Save
it after installing, and keep it apart from the backups.

Anyone with the code and a backup can read everything that backup holds. The
code also opens incremental backups
[without Kiln](backups.md#opening-a-backup-without-kiln).

### Saving it from Hearth

Right after the first administrator account is created, Hearth asks for the
recovery code to be saved before opening the app, and until a platform
administrator says it's saved, a notification stays on every page; its
**Save** opens the code on **Kiln → Platform admin → Security**
(`/kiln/security?recoveryCode=save`, or `/setup/recovery` while nobody has
saved it). Hearth reads the code from the Relay hosting Kiln each time and
never stores it. It shows it masked, with three ways to keep it:

- **Copy** it into a password manager or anywhere else.
- **Download**: `kiln-recovery-code-<installation-id>.txt`.
- **Save in 1Password**: 1Password's own button, shown only when its browser
  extension is installed. It saves an API Credential item: the installation ID
  as its key name, the code as its credential, and Hearth's address as its
  hostname.

Showing it asks for a fresh code from the administrator's authenticator app, or
one of their backup codes, so an administrator must turn on two-factor
authentication in their account settings first. Setting Kiln up doesn't: the
administrator may see it without one for their first 30 minutes, while theirs is
the only account and nobody has said they saved it.
Five wrong codes in 15 minutes pause the checks. Each showing, and each
"I've saved it", is recorded in the audit log, never the code itself.

The Security card also says whether a backup the code restores exists away
from this machine: a platform backup of a Kiln on MySQL with a copy on a backup
destination. Kiln's daily schedule keeps its backups on this machine's disk,
which doesn't survive losing it; add a destination to keep one elsewhere.

### Restoring on a new machine

First, if the lost machine might come back, turn it off and keep it off. Both
would be the same Kiln, writing to the same backup folders, and its Hearth
still holds the credentials your other Relays accept.

Then download Kiln's newest platform backup (`backup-<id>.kiln`) from its backup
destination, such as your S3 bucket's console, onto a machine without Kiln,
and run the installer with it:

```sh
curl -fsSL https://kiln.site/install | sh -s -- --restore ./backup-<id>.kiln
```

It's an ordinary install that takes its data from the backup, so give it the
options the lost one was given, such as `--url`, `--port` or `--bind`, and the
same `--namespace`, which Hearth reaches its Relay by. It starts the Relay with
the settings Hearth had, such as email, from the backup (see
[`environment`](#on-the-relays-host)); an `--env` given wins over the backup's. It asks for the recovery
code, or reads `KILN_RECOVERY_CODE`. Keep the address Kiln had, and point its
DNS at the new machine. With Compose, use the lost machine's Compose file and
environment, and restore into the Relay's volume before its first start:

```sh
docker compose run --rm --entrypoint kiln-relay --env KILN_RELAY_CONTAINER= \
  --volume "$PWD/backup-<id>.kiln:/restore.kiln:ro" \
  kiln-relay platform restore /restore.kiln
chmod 600 .env
docker compose run --rm -T --entrypoint kiln-relay \
  kiln-relay platform environment >> .env
docker compose up -d
```

The last `run` adds Hearth's settings from the backup to `.env`, which already
holds the lost machine's, and is a starting point to check by hand, not a
finished file: remove the older line of any name that's now there twice, and
compare the values with what Hearth had. Compose reads `$` in `.env` as the
start of a variable and ` #` as the start of a comment, so put a value that has
either in single quotes, or it reaches Hearth changed. They hold secrets, such
as an email API key, and what that command prints also goes to Docker's log
for its one-off container. Where Docker or a [log drain](log-drain.md) sends logs off the
machine, give the service `logging: { driver: none }` for that run, or copy the settings from
the lost machine's environment instead.

**If it fails, run it again.** Each run puts everything back from the start, and
Hearth stays stopped until one finishes. A wrong code or a damaged backup stops
it before anything is written. Once Kiln's Relay is running, the backup is back
and what's left is [an ordinary install](#install): run the installer without
`--restore` to see how it's doing, and `docker logs kiln-relay` for why Hearth
isn't up.

A Kiln that Coolify or something else ran comes back as one the installer runs,
on the database image it had, which must be MySQL. So this is also how to move
one under the installer: see [Moving under a platform
Relay](#moving-under-a-platform-relay).

It's the same Kiln on the same Relay: the same installation ID, secrets and
recovery code, so other Relays reconnect and its backups stay listed. Keep the
address, too: other Relays accept Kiln's pages, and some look for Kiln, at the
one they were added at. If it changes, add each of them again from Hearth. Kiln
→ Info says when it was restored, and from how old a backup. Everyone signs in
again, and access is as it was in the backup: revoke again what was revoked
since, such as users, invitations or CLI links. Game servers, Apps and databases
that ran on the lost machine come back from their own backups. Settings Hearth
had, such as email, come back with it; other settings of the lost Relay's
container, such as `KILN_RELAY_RESERVED_MEMORY`, are given again with `--env`.

A backup taken after the first [private HTTPS](private-https.md) setup
contains the Hearth root and its encrypted signing key. Anyone with that
database and the matching encryption secrets could certify any HTTPS site
for devices that trust this Hearth. The platform backup and recovery code
together provide the same access. Store them separately. Check the
root fingerprint after a restore, especially when recovering an older backup.

If you use [Apple profile signing](private-https.md#optional-apple-profile-signing),
reinstall the identity from your separate protected copy and set
`KILN_PROFILE_SIGNING_FILE` on the replacement Relay. With the setting
present and the file missing, Apple downloads return HTTP 503.

### Restoring on the same machine

While Hearth works, restore one of Kiln's backups from **Backups**, and undo it
from Kiln's System page.

Otherwise, this puts a backup back into the Kiln already here, also when its
database volume was lost:

```sh
docker cp backup-<id>.kiln kiln-relay:/data/restore.kiln
docker exec -it kiln-relay kiln-relay platform restore /data/restore.kiln
```

It stops Hearth, saves what's in the database as a platform backup in the
Relay's `/data/platform`, restores the backup, and lets Hearth run. The Relay's
schedules become those in the backup; one made since on another Relay stays
there until that Relay is set up again. To undo it, restore the backup it
saved; the command prints how. `--without-undo` replaces a database that can't
be saved first.

Where something else runs Hearth, such as Coolify, stop Hearth there first, use
that Relay's container name, and start Hearth again afterwards. A backup made
with another recovery code, as on a machine since lost, asks for it, and Kiln
keeps that code from then on.

#### Moving Kiln under the Relay that serves it

A Relay started with `KILN_RELAY_MODE=platform` doesn't restore beside a Kiln
something else runs: given a backup of the Kiln it serves, made while it served
it, `restore` makes it that Kiln's platform Relay instead. Run it from a
one-off container on the Relay's data volume, as the recovery container above,
with that variable set, and add `--move`: it then stops, changing nothing,
unless the data there is of the Relay that made the backup, where otherwise
a wrong volume would get Kiln restored onto it as on a new machine, without
the Relay's Apps and databases. It refuses while Hearth runs anywhere with
Kiln's secrets, or while another container, such as the Relay's own, runs on
the volume, saying which; stop them and run it again. It refuses too when the
Relay is started with another `KILN_RELAY_RESOURCE_NAMESPACE` than it had when
it made the backup, since it finds what it runs by that name, or when it can't
tell which container it runs in, so which volume is its own; set
`KILN_RELAY_CONTAINER` to the container's name then. It opens the backup with
the key the Relay keeps for that Kiln, and asks for the recovery code on
standard input only when that key doesn't open it.

The Relay keeps everything in its data that the backup doesn't carry: its
identity, the Hearths paired with it, and its Apps, databases, routes and their
backups. Its schedules become those in the backup, as in any restore. It
creates Kiln's own database and restores the backup into it, so the old
database and its volume stay as they were, a way back. It forgets the old
Hearth's containers, so neither it nor Kiln's backups take them for Kiln's
services anymore, and sets the proxy mode saved in `/data/proxy.json` to the one
it's started with (`KILN_RELAY_PROXY`, `hearth` unless set), keeping the Traefik
image and ACME email chosen there and what was there as
`/data/proxy.json.before-platform`: run the Relay with the same
`KILN_RELAY_PROXY` afterwards. The installation record is written last, so if
it fails, run it again. Hearth starts once the Relay runs in platform mode.

Hearth's settings then come from the Relay's container, so start it with what
[`environment`](#on-the-relays-host) prints. The installer does all of this:
see [Moving under a platform Relay](#moving-under-a-platform-relay). Apps' domains are served by the
Traefik in front of Hearth only with `KILN_PLATFORM_PROXY=traefik`; with
`coolify`, Coolify's proxy routes Hearth alone, and nothing serves Apps'
domains.

## Kiln's pages

Platform administrators open Kiln itself from the **Kiln** button beside
**Updates** in Infrastructure, like any other instance:

- **Info** shows Hearth, its database, its cache, and the Traefik in front of
  them, with Repair, a Restart for each, and the `kiln-relay platform`
  commands to run on the host when Hearth itself is down. Its **Data** section
  exports Hearth's database as SQL, imports such an export back, and opens its
  backups; the rail's **Backups** line counts them. An import puts back
  every table's rows in one transaction, so it takes effect whole or not at
  all, and requests wait on it meanwhile. It takes only a whole, unchanged
  export (Kiln seals each with a SHA-256 of its contents; up to 32 MB) from the same version of Kiln, whose tables have the
  same shape, and only when a Kiln backup from the last day exists to come
  back to.
- **Viewer** browses and edits Hearth's tables through the Relay, with the
  login Hearth itself uses.
- **Logs** follows each container's output live.
- **Terminal** opens a shell in the database, the cache, or the Traefik the
  Relay runs. Hearth's image has no shell.

Restarts and shells are only for an installation the Relay installed, from the
Hearth it installed. A Traefik that Coolify or something else runs shows as
managed elsewhere: its logs, but no restart or shell.

## Installs that run Hearth by hand

Kiln once documented running Hearth, its database, its cache, and a Relay as
separate Compose services or Coolify resources. Set up new installs with the
installer or `compose.yaml` instead, which run one platform Relay that sets
up and updates the rest. Installs made the old way keep working, and Kiln's
own pages (the **Kiln** button beside **Updates** in Infrastructure) show
their Hearth, database, cache, and any Traefik in front of them read-only:
their logs, but no restarts or shells.

Hearth runs on MariaDB 10.11 or newer as well as MySQL 8.4, so an install made
the old way can keep a MariaDB database. Kiln's checks run on MySQL 8.4 and
MariaDB 11.8. Its platform backups still run `mysqldump`, which newer MariaDB
images don't include.

A Relay on the same Docker host finds them by Kiln's labels
(`io.kiln.installation` and `io.kiln.resource`, which Kiln's old Compose file
set), or else from Hearth itself. Each time Hearth connects it names the container it
runs in, proven with an HMAC keyed by its `BETTER_AUTH_SECRETS`, which the
Relay checks against that container's environment. The Relay then finds the
database and cache that Hearth's `DB_HOST` and `CACHE_HOST` name on a Docker
network Hearth shares with them, so Hearth, MySQL, and Valkey deployed as
separate Coolify resources show up without any labels. Kiln's backups use the
same containers. The Relay saves which ones they were, so it can still
restore a backup after Coolify removes Hearth's container to stop it, and it
refuses while any container with Hearth's `BETTER_AUTH_SECRETS` runs.

### From Kiln's old compose.yaml

`compose.yaml` used to be that stack, and now runs one platform Relay
instead, so it isn't an upgrade of an install started from the old file.
Pulling it and running `docker compose up -d` leaves the old stack running:
the new Relay is a service of another name (`kiln-relay`), and it stops on
the ports the old one holds. Remove the container it made with
`docker rm -f kiln-relay`, then either:

- **Keep running it as before.** Save the old file and use it from now on:

  ```sh
  git show 18b90d3:compose.yaml > compose.legacy.yaml
  docker compose -f compose.legacy.yaml up -d
  ```

- **Move it under a platform Relay**, as below.

### Moving under a platform Relay

On a machine of its own, a Kiln run the old way moves like any other: back it
up, stop the old deployment, and [restore the backup on the new
machine](#restoring-on-a-new-machine).

On the machine it already runs on, the Relay that served it becomes its
platform Relay, keeping its data: its Apps, databases, game servers, routes and
their backups stay as they are, and Hearth keeps the settings it had, such as
email. It's the same Kiln on the same Relay, so other Relays reconnect by
themselves. The steps below are for Coolify, which ran Hearth, MySQL, Valkey
and a Relay as separate resources, with `coolify-proxy` routing every domain;
anything else that ran them is stopped the same way, wherever it runs them.

#### Before you start

1. **Update Kiln** from the Updates dialog, so its Relay is on this release.
   The Relay keeps Hearth's settings for its backups from when Hearth next
   connects to it.
2. **Download the installer**, before anything is stopped: once Hearth or the
   proxy is down, what serves kiln.site may be too.

   ```sh
   curl -fsSL https://kiln.site/install -o kiln-install.sh
   ```

3. **Note the old Relay's container, its volume and its settings.** Coolify
   removes a container when it stops it. The volume is what the installer
   needs, and without the container it can't read the settings it takes
   from it (see [Move](#move)):

   ```sh
   docker ps --no-trunc --filter label=io.kiln.component=relay \
     --format '{{.Names}}  {{.Mounts}}  {{.Ports}}'
   docker inspect <old-relay> --format '{{range .Config.Env}}{{println .}}{{end}}' |
     grep -E '^KILN_RELAY_(RESOURCE_NAMESPACE|GAME_HOST|HOST|SFTP_PORT|RESERVED_MEMORY|WORKLOAD_MEMORY_LIMIT)='
   ```

4. **Back Kiln up** from the Kiln button beside Updates, then Backups, and
   download the backup onto the machine as `backup-<id>.kiln`. If it can't be
   downloaded, it's in the Relay's volume as `/data/backups/<backup-id>.zip`:

   ```sh
   docker cp <old-relay>:/data/backups/<backup-id>.zip ./backup-<id>.kiln
   ```

   or, once Coolify has removed the container, from its volume:

   ```sh
   docker run --rm -v <volume>:/data busybox cat /data/backups/<backup-id>.zip > backup-<id>.kiln
   ```

   Change nothing in Hearth from then on, and leave the other Relays alone:
   what changes after the backup is lost.

#### Stop the old deployment

In Coolify, **stop** the Hearth resource and the Relay's resource, and the
MySQL and Valkey ones if you like. Don't **delete** any resource, or the
server: Coolify can delete a resource's volumes with it, and the Relay's volume
is the data Kiln moves onto, the old database's the way back. Game servers,
Apps and databases keep running meanwhile; their consoles, files and SFTP wait
for the Relay.

Then stop **Coolify's proxy** from the server's Proxy page in Coolify:
stopped any other way, Coolify starts it again. Only Kiln's own Traefik, on
ports 80 and 443, serves the machine's App domains, so it needs them. Every
domain `coolify-proxy` routed, Coolify's own apps' too, stops answering here.
To keep Coolify's proxy anyway, as for apps Coolify still runs, move with
`--proxy coolify`: it then routes Hearth alone, and nothing serves the Relay's
App domains.

#### Move

```sh
sh kiln-install.sh --restore ./backup-<id>.kiln --url https://kiln.example.com --proxy traefik
```

Keep Kiln's address in `--url`. As any install does, Kiln also listens on its
own port, 3000 unless `--port` says, on every address of the machine: add
`--bind 127.0.0.1` if the old Hearth was reached only through the proxy, since
the backup doesn't say which address it had. The installer looks for the stopped Relay
whose data it moves onto: with exactly one there, it says which, with its
volume, and asks to go ahead (`--yes` goes ahead). If Coolify removed the
container, or there are several, name the volume with
`--data-volume <volume>`. With `--restore`, a volume named that way must be
there, and must hold the data of the Relay that made the backup: the restore
stops, changing nothing, on any other, where it would otherwise bring Kiln back
as on a new machine, without the Relay's Apps and databases. For the same
reason, when it finds no Relay's container but game servers, Apps or databases
one made, it stops until the volume is named, and the namespace too if that
Relay had one and none was given. A running Relay, or anything running on the
volume, stops it until you stop that. A Relay added with `--node` is named
`kiln-relay`, the name Kiln's own takes, so the installer says to stop and
rename it first.

The old Relay's `KILN_RELAY_RESOURCE_NAMESPACE` must be the installer's
`--namespace`. It says so when the old container is there to read; without it,
the restore checks the namespace the backup recorded, and says which to give.
A `--namespace` no Relay here has restores Kiln beside the Relays running here
instead, as a Relay of its own on a new volume; a stopped Relay is always taken
as the one to move under, so remove one that isn't first. Without the old
Relay's container the installer can't take its other settings, so give them as
you noted them. It needs `--sftp-port`, since it won't guess whether to open a
port: the host port the old Relay published SFTP on, as `ADDRESS:PORT` if on
one address, or `none` if it didn't publish it. Give `--game-host` and
`--env KILN_RELAY_RESERVED_MEMORY=…` too if it had them; it asks before going
on (`--yes` goes on). Then it:

1. Takes from the old Relay's container what it was started with, unless an
   option gives it, and says what it took: where players connect to game
   servers (`KILN_RELAY_GAME_HOST`, else `KILN_RELAY_HOST`), its published
   SFTP port, on the address it was published on if it was on one, and
   `KILN_RELAY_RESERVED_MEMORY` and `KILN_RELAY_WORKLOAD_MEMORY_LIMIT`. An old
   Relay that didn't publish SFTP stays that way unless `--sftp-port` is
   given.
2. Stops every Relay container that ran on the volume from starting again with
   Docker (`docker update --restart no`), before anything changes, so a
   restart of Docker or the machine partway can't run two Relays on the
   volume. It says which restart policy each had, and stops if Docker can't
   confirm the change.
3. Restores the backup onto the volume, which makes that Relay Kiln's platform
   Relay ([what it changes](#moving-kiln-under-the-relay-that-serves-it)). It
   opens the backup with the key the Relay keeps, and asks for the recovery
   code, or reads `KILN_RECOVERY_CODE`, only if that doesn't open it.
4. Reads Hearth's settings from the restored backup, adds what `--env` gave,
   which wins, and starts `kiln-relay` on the volume with them. They go to the
   container through a private file it removes, never the log.
5. Waits for Kiln's database and Hearth, then for HTTPS.

If it fails, run it again. If it refuses before restoring, nothing changed but
the old Relay's restart policy: start what you stopped again in Coolify, which
makes its containers anew, or fix what it said.

Keeping the volume keeps its path on the host, so Compose Apps that bind-mount
under it need nothing redone. Hearth is down from when you stop it until the
installer finishes. App domains are down from when Coolify's proxy stops until
Kiln's Traefik has their certificates, which it requests afresh from Let's
Encrypt as it starts serving them, usually within minutes. Everyone signs in
again.

#### Check it worked

- Sign in at Kiln's address. Kiln → Platform admin → System shows Hearth, its database,
  its cache and Traefik as this Relay's, with Restart buttons.
- Update the Relay from the Updates dialog, which shows the platform Relay can
  replace itself.
- Each App answers on its domain with a valid certificate, such as with
  `curl -I https://app.example.com`, and game servers' consoles and SFTP work.
- `docker logs kiln-relay` says why when something doesn't.

Never start the old Relay's container or resource again: it would be a second
Relay on the same data. The installer names it when it finishes.

#### Clean up

Once Kiln has run well for a while, delete the old Hearth and Valkey resources
in Coolify, and the old MySQL resource with its volume when you no longer want
the way back. Leave the old Relay's resource stopped, or delete it with its
volumes kept: its volume is this Relay's data now. The Relay keeps the proxy
settings it had as `/data/proxy.json.before-platform` for going back, and
reads them no more, so they can go too. If Coolify runs nothing else here, it can
go as well, once you've checked that its uninstaller leaves the Relay's volume.

#### Going back

The old database is as it was when Hearth stopped, so going back loses what
was done in Kiln since the move. The Relay's data needs two files put back:
the move gave it Kiln's installation record and changed its saved proxy mode.
The following steps delete `kiln-hearth-data`, including any Apple profile
signing key. Save the signing bundle securely before continuing. Substitute
the Relay's volume for `<volume>` and prefix each name with any `--namespace`.

```sh
# The Relay first, so it doesn't start the rest again.
docker rm -f kiln-relay
docker rm -f kiln-hearth kiln-hearth-cache kiln-hearth-mysql kiln-traefik
# Kiln's new database, which holds the backup and what's been done since,
# Hearth's cache and optional signing identity, and Kiln's network.
docker volume rm kiln-hearth-mysql kiln-hearth-data
# Moved with --proxy coolify, Coolify's proxy is on Kiln's network.
docker network disconnect kiln-platform coolify-proxy 2>/dev/null || true
docker network rm kiln-platform
docker run --rm -v <volume>:/data busybox sh -c '
  mv /data/platform/installation.json /data/platform/installation.json.moved-back
  if [ -f /data/proxy.json.before-platform ]; then
    mv /data/proxy.json.before-platform /data/proxy.json
  else
    rm -f /data/proxy.json
  fi'
```

Then, in Coolify, start the old MySQL and Valkey, the Relay's resource, and
Hearth, and start Coolify's proxy from the Proxy page. If the old Relay's
container is still there rather than recreated, give it back the restart
policy the installer said it had, which its log has too, such as with
`docker update --restart unless-stopped <old-relay>`. It runs as
before: it keeps the schedules from the backup, which were the old Hearth's,
and takes again the record of the old Hearth's containers, which the move
forgot, when that Hearth connects. Its Apps, databases and routes stayed on its volume
throughout, and Coolify's proxy serves their domains again. To try the move
again later, take a new backup first.

With Compose, an old stack from [Kiln's old compose.yaml](#from-kilns-old-composeyaml)
on this machine moves the same way: `docker compose stop` it, which keeps the
Relay's container for the installer to find, and run the installer; `compose.yaml`
doesn't run the result. Docker starts a stopped container again as it restarts
when its restart policy is `always`, which would run the old Hearth beside the
new one. Kiln's old `compose.yaml` used `unless-stopped`, which doesn't; if
yours says `always`, turn it off for the old stack before moving, with
`docker update --restart no $(docker compose ps -aq)`. Running the platform Relay from `compose.yaml` instead
is done by hand, with none of the installer's checks or the settings it takes
from the old Relay: make its volume the old Relay's (an external volume of that
name), keep the old Relay's `KILN_RELAY_RESOURCE_NAMESPACE`, game host and
SFTP port in it, restore with `platform restore /restore.kiln --move` and add
Hearth's settings to `.env` as in [Restoring on a new
machine](#restoring-on-a-new-machine), with `KILN_PLATFORM_PROXY=traefik` and
no `KILN_RELAY_PROXY`, and start it.
