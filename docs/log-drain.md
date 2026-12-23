# Log drain

Docker keeps a container's logs on the Relay's disk, and drops them at the
[size limit](#size-limit) and when the container is replaced. A log drain
sends every Relay's logs to Loki, which keeps them for as long as it's set to.
It's one optional setting for the installation, under **Kiln › Platform admin
› Settings › Logs**.

## Where it can go

- **An App.** One from Kiln's OpenTelemetry Collector or Loki Brick needs
  nothing more: Kiln knows its service, port and protocol, and reads the
  collector's `INGEST_TOKEN` itself. Its page also offers **Log drain · Send
  logs here** to platform administrators. Any other App works if it takes
  Loki's push API without credentials: name its service and port.
- **A Loki address**, such as Grafana Cloud or a Loki of your own, with a
  username and password, a bearer token, or neither, and a tenant ID if it
  has tenants. The address may include `/loki/api/v1/push` or leave it out.

The [Observability stack](observability.md)'s collector is the App to choose
with more than one Relay. The Relay that runs an App reaches it over the
App's private network, and others at its web route to that port. Only the
collector asks for a token, so it's the one that may have a public address:
anyone could write to a Loki App at one. Give Loki a route only on a domain
that's private to your Relays.

Hearth checks every 30 seconds whether what each Relay should be told has
changed, such as an App's address, its token, or an instance's name.

## What's sent

Each Relay always sends the logs of its game servers, Apps and databases, and
of Kiln's own containers except the collector. Two switches add the rest,
both on to begin with:

- **Other containers**: those on the Relay's Docker host that Kiln doesn't
  manage, such as another platform's or another Kiln's. A Relay that shares its Docker host
  with another (`KILN_RELAY_RESOURCE_NAMESPACE`) never sends these.
- **System logs**: the machine's own, from journald and the `.log` files
  directly in `/var/log`, leaving out those syslog copies from the journal,
  such as `auth.log`. A machine without a journal has all of them read, with
  `syslog`, `messages` and `secure`. Finding them needs
  [host access](relay-runtime.md#host-access), so a Relay without it sends
  containers alone and the page says so.

A new drain starts with what Docker and journald still have from the past
week. Loki refuses older lines as it's set up by default. Log files start
with what's written from then on: their lines have no time of their own, so
old ones would look new. That first read is heavy on the disk of a Relay with
long logs.

Logs hold whatever a container prints, secrets included. Choose a
destination as trusted as the Relays.

## Finding logs

The names are the same over either protocol:

| Label                 | What it holds                                                  |
| --------------------- | -------------------------------------------------------------- |
| `service_name`        | The name of the instance, container, systemd unit or log file  |
| `service_instance_id` | The instance's [ID](instance-ids.md)                           |
| `service_namespace`   | `game-server`, `app`, `database`, `kiln`, `docker` or `system` |
| `container_name`      | An App's service, or the container's name                      |
| `host_name`           | The Relay's name                                               |
| `level`               | journald's priority, on system logs                            |

For example, `{service_namespace="app", service_name="Website"}` in Grafana's
Explore. An instance that's renamed goes on under its new name, with the same
`service_instance_id`.

Over OTLP, Loki makes labels of some and keeps the rest, `host_name` among
them, as structured metadata. Filter by those after the braces, which works
over either protocol: `{service_name="Website"} | host_name="Oslo"`.

## How it works

Hearth keeps the drain in one row of `log_drain`, encrypted whole with its
keyring. It sends each Relay the part it needs (`relay.log-drain.write`) as
the Relay connects and whenever that changes, and only to a Relay of this
installation. The page never gets a saved credential back. Saving without
typing it again keeps it only while the address has the same origin, so it
can't be sent somewhere it wasn't given for.

The Relay keeps what it was sent in `log-drain/` in its data folder, readable
by root alone, so logs go on being sent while Hearth is away. A worker keeps
one container, `kiln-log-drain`, as the drain says. It runs Grafana Alloy
with 512 MiB of memory, a read-only filesystem and no capabilities, except
to read the machine's `/var/log` for system logs. It has Docker's socket,
which Alloy needs to read logs. Nothing reaches Alloy from outside its
container.

- New credentials and names are picked up without a restart.
- A new destination starts over with what Docker still has.
- While the destination is down, Alloy keeps its place and tries again, for as
  long as Docker still has the lines. What it was sending is lost if it
  restarts meanwhile.
- The Observability stack's collector takes logs before Loki has them, and
  holds them in memory. If its Loki is down for more than a few minutes, some
  are lost, though the Relay counts them as sent.
- A destination that refuses the credentials makes Alloy drop those lines.
  Once they're corrected the Relay starts over, and Loki keeps one of a line
  it's sent twice.

The page asks each Relay every few seconds how it's doing. The Relay reads
that from Alloy's own metrics: what was sent, what was refused, and how the
last requests were answered. The counts start again with the collector. Alloy
counts every line of a batch as refused though Loki kept the rest of it, as
it does when a line it already has comes again an hour or more late.

Turning the drain off removes the collector, its place, and the credentials
from Hearth and every Relay. A Relay that's away does so when it connects.
What was already sent stays in Loki.

## Size limit

Docker's default sets no limit, so one noisy container can fill the disk.
Kiln gives each container it creates `KILN_CONTAINER_LOG_LIMIT`, 100 MB by
default, as five files that Docker rotates. Change it on the same page: an
amount such as `50m` or `1g`, or `docker` to leave Docker's own settings,
which may have no limit.

- Docker fixes a container's log settings as it's created. A new limit
  reaches a game server, App or database the next time it's recreated or
  redeployed, and so does the first limit after updating to a Kiln that has
  one.
- It applies under Docker's `json-file` and `local` drivers. `journald` has
  the machine's own limit, and other drivers send logs elsewhere.
- A Compose service that sets `logging` itself keeps what it says. A public
  database's gateway always keeps 30 MB.
- The installer gives the Relay's own container 100 MB, and an update gives
  it today's setting. Under `compose.yaml` it has the 100 MB written there.
- Containers Kiln didn't create are left alone. Set `log-opts` in Docker's
  `daemon.json` for those.
