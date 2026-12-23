# Telemetry

Kiln's official images send operational telemetry to QuartzDev, who build
Kiln: traces, logs, and metrics that show how Kiln runs, where it fails, and
how it's used. It's tied to a random installation ID rather than to a person,
so it doesn't say who runs Kiln, but everything from one installation can be
linked together. It's on by default and goes to QuartzDev's own
Grafana stack (Prometheus, Loki, and Tempo), not to a third-party service.
The [privacy policy](https://kiln.site/privacy) covers the same ground for
people who don't run Kiln.

Hearth, its browsers, and its Relays export through Effect's OpenTelemetry
support (`packages/telemetry`), configured only by the standard `OTEL_*`
variables. The installer and kiln.site report separately, as described
below.

## Turning it off

For a new installation, run the installer with `--no-telemetry` (or with
`DO_NOT_TRACK=1` in its environment): it then sends nothing itself and starts
its Relay with `DO_NOT_TRACK=1`, which the Relay passes on to the Hearth it
installs, so nothing is sent at all.

On an existing installation, any of these stops what Hearth and its Relays
send:

- **Kiln › Platform admin › Settings**, under **Telemetry**: turn on `OTEL_SDK_DISABLED`.
  Hearth sends it to every Relay, and Hearth and each Relay stop exporting
  once they restart (the page marks it **Restart to apply**).
- `DO_NOT_TRACK=1` (anything but `0` or `false`), the variable many tools
  share, in a container's environment. It isn't a setting, so it applies to
  that container only, whatever the settings say. A platform Relay passes it
  on to Hearth; set it on other Relays' containers too, for example with
  `--env DO_NOT_TRACK=1` when installing.
- `OTEL_SDK_DISABLED=true` in a container's environment, before the setting
  is saved. [Kiln's settings](kiln-settings.md) explains when a variable
  counts.

The installer's own events stop with `--no-telemetry`
(`… | sh -s -- --no-telemetry`), or with `DO_NOT_TRACK=1`,
`OTEL_SDK_DISABLED=true`, or `KILN_TELEMETRY=0` in its environment
(`curl -fsSL https://kiln.site/install | DO_NOT_TRACK=1 sh`). Any of them
also starts the Relay it installs with `DO_NOT_TRACK=1`; a Relay installed
before keeps its settings, and the installer says so.

Each signal can also be turned off alone with `OTEL_TRACES_EXPORTER`,
`OTEL_LOGS_EXPORTER`, or `OTEL_METRICS_EXPORTER` set to `none`.

## Sending it to your own backend

[Install the Observability group](observability.md) to run this stack on a Relay.

Set `OTEL_EXPORTER_OTLP_ENDPOINT` to any OTLP/HTTP collector, and
`OTEL_EXPORTER_OTLP_HEADERS` to its credentials, in **Kiln › Platform admin ›
Settings**. Hearth and every Relay then send everything there instead, and
nothing to QuartzDev. `OTEL_TRACES_SAMPLER_ARG` sets the share of traces
kept, and `OTEL_RESOURCE_ATTRIBUTES` adds attributes to everything. See
[Kiln's settings](kiln-settings.md) for how they're saved and reach Relays.

Prometheus's OTLP receiver turns `service.instance.id` into the `instance`
label, so group Relays by it and join names from `target_info`.
[`docs/grafana/kiln-usage.json`](grafana/kiln-usage.json) is a Grafana
dashboard of what Hearth, its database and cache, and each Relay spend. It
expects a Prometheus data source with the UID `prometheus`, and needs
`kiln.installation_id` and `kiln.relay.name` among the receiver's promoted
resource attributes.

## Where it comes from

- **Hearth** (`service.name=hearth`) sends its traces, logs, and metrics.
- **Relays** (`service.name=relay`) send theirs. A Relay reads its telemetry
  settings from Hearth's, so one change in Settings covers them all.
- **Browsers** (`service.name=hearth-browser`) send errors and traces of
  what people do in Hearth's pages, never metrics. They send them to Hearth
  (`/api/telemetry/v1/*`), which forwards them with its own configuration, so
  they follow Hearth's: when Hearth's telemetry is off, theirs is dropped.
- **The installer** (`curl -fsSL https://kiln.site/install | sh`) sends
  progress events to kiln.site.
- **kiln.site** counts downloads of the install script and copies of the
  install command, and measures how quickly its pages load.

## What's sent

### On every signal

These resource attributes are on everything Hearth and its Relays send.
Browsers' signals carry `service.name`, `service.version`,
`kiln.installation_id`, and `deployment.environment.name`, which Hearth sets
as it forwards them.

- `service.name`, `service.version` (Kiln's version), and
  `vcs.ref.head.revision` (the commit it was built from);
- `process.runtime.name` and `process.runtime.version` (Node.js or Bun);
- `kiln.installation_id`, a random ID made once per installation
  (`apps/web/src/effect/installation.ts`). A Relay reports the one Hearth
  gives it from its next start. It links signals from one installation and
  says nothing about who runs it. An ID set with `KILN_INSTALLATION_ID`,
  which may name its owner or host, is never sent as it is: unless it's a
  random UUID itself, it's sent as `sha256:` and the first 32 hex digits of
  its SHA-256 hash, a one-way pseudonym that still links the installation's
  signals (`telemetryInstallationId` in `packages/telemetry`). A guessable ID
  can still be confirmed by hashing a guess, so a random one is best;
- `deployment.environment.name`: `production` for released images,
  `development` for a stack run from source, and `test` under the test
  runner. A value in `OTEL_RESOURCE_ATTRIBUTES` wins, so set it there to label
  a staging installation;
- on a Relay, `service.instance.id`, the Relay's 12-character instance ID
  (see [Instance IDs](instance-ids.md)), and
  `kiln.relay.name`, the name it's given in Hearth. Hearth gives a Relay its
  name each time it connects, and a new name is reported from its next start;
- on Hearth and a platform Relay, how Kiln was installed:
  `kiln.install.method` (`script`, `compose`, `other`, or `unknown` for an
  installation from before Kiln recorded it), `kiln.install.proxy`
  (`traefik`, `coolify`, or `none`), and, when recorded,
  `kiln.install.restored` and `kiln.install.docker_installed` (whether the
  installer installed Docker). A Hearth already running when its Relay first
  records them isn't restarted for them; it reports them once its container
  is next created.

### Errors

Unexpected errors are error logs carrying `exception.type`,
`exception.message`, `exception.stacktrace`, and an `error.fingerprint` that
groups occurrences, with `kiln.operation` naming what failed. A browser's
also carry `kiln.page.route`, the route template of the page it happened on,
such as `/_app/server/$serverId/files`, never the page's path. Hearth drops
the panel's own address from browsers' stack traces and messages as it
forwards them, keeping each frame's path and line. Expected outcomes, such
as a failed sign-in, aren't reported.

### Traces

Spans of Kiln's operations: server functions, Relay requests, operations and
their lanes, backups, transfers, and the browser actions that start them,
with their durations, outcomes, and IDs. A share is kept, 5% by default
(`OTEL_TRACES_SAMPLER_ARG`), decided per trace, so a browser action, Hearth's
work for it, and the Relay's are kept or dropped together. Browsers' traces
are kept at the same share: Hearth decides by trace ID as it forwards them,
and tells the page the share so the Relay's half matches.

### Metrics

- **Resource use**: Hearth's and each Relay's own memory and CPU
  (`hearth.memory.*`, `hearth.cpu.time`, `relay.memory.*`); each Relay's
  host (`relay.host.cpu.*`, `relay.host.memory.*`, `relay.host.swap.used`,
  `relay.host.pressure.stall_time`, `relay.host.oom_kills`); and the
  containers it runs, totalled by group rather than by container
  (`relay.container.*`, labelled `kiln.container.group`).
- **How Kiln is working**: counts, durations, and queue depths of
  operations, server functions, Relay requests and connections, backups,
  transfers, terminals, file browsing, and SFTP (`hearth.operation.*`,
  `hearth.server_function.*`, `hearth.relay.*`, `relay.operation.*`,
  `relay.control.*`, `relay.backup.*`, `relay.transfer.*`, and others under
  `hearth.` and `relay.`).
- **Relay hosts**: `relay.host.info`, a gauge of 1 whose attributes describe
  the machine a Relay runs on, read from Docker every hour: `os.type`,
  `os.name` (a known distribution, otherwise `other`), `os.version`,
  `host.arch`, `relay.host.platform`, `relay.host.kernel.version`
  (major.minor), `relay.host.cgroup.version`, `relay.host.docker.version`,
  `relay.host.docker.flavor` (`docker_desktop`, `orbstack`,
  `rancher_desktop`, `podman`, `wsl2`, or `engine`),
  `relay.host.docker.rootless`, `relay.host.cpu.count` and
  `relay.host.memory.size` (in buckets), `relay.mode` (`node` or
  `platform`), `relay.host.files_mounted`, and `relay.update.channel`
  (`latest`, `latest-nightly`, `pinned`, `external`, or `unknown`). When one
  changes, the old series drops to 0, so count series equal to 1.
- **Updates**: `relay.update.finished`, counted once per finished Hearth or
  Relay update, with `kiln.update.component` (`hearth` or `relay`),
  `kiln.update.outcome` (`succeeded`, `rolled_back`, or `failed`), and
  `kiln.update.to_version`. It's counted however long the Relay was down
  before it saw the outcome; updates started before Kiln counted them never
  are.
- **Usage**: gauges Hearth refreshes a few minutes after it starts and every
  6 hours, only while metrics are exported:
  - `hearth.installation.relays` (by `state`: connected or disconnected),
    `hearth.installation.users` and
    `hearth.installation.users.with_session` (people with a session used in
    the last 30 days; one who signed out isn't counted), and
    `hearth.installation.instances` (by `kind`: game server, App, database,
    or tunnel);
  - `hearth.installation.feature`, 1 or 0 for each `feature`:
    `backups_scheduled`, `backup_storage_s3`, `schedules`,
    `dns_integration`, `custom_domains`, `github_app`, `github_sync`,
    `github_source`, `cli_credentials`, `push_notifications`,
    `email_delivery`, `instance_groups`, `custom_bricks`, `brick_catalogs`,
    and `two_factor`;
  - `hearth.installation.bricks`, instances per Brick (by `kind` and
    `brick`). Only Bricks from Kiln's own catalog are named; others count as
    `custom` or `unknown`, and Bricks past the top 25 as `other`. With
    `KILN_GIT_REPO` set to another repository, every Brick counts as
    `custom`. A game server's Brick is known only by its ID, so a custom
    Brick reusing an official ID counts as that Brick;
  - `hearth.installation.milestone`, 1 or 0 for each `milestone`:
    `admin_created`, `relay_connected`, `second_relay_joined`,
    `first_instance_created`, and `first_backup_completed` (a backup
    available with a complete copy; a failed one never counts). Hearth saves
    each one it sees reached, so it stays 1 even once what showed it, such
    as the second Relay, is removed;
  - `hearth.installation.age_days`, days since the installation first
    started.

### Installation lifecycle

Hearth logs one event, with `kiln.event=installation.created` and the
`kiln.install.*` attributes, when a new installation first starts. Restarts,
restores from a backup, and installations from before this event existed
never log it, so counting it counts new installations. It's sent at most
once: Hearth stopping in the second or so before the log is exported loses
it, so treat the count as a slight undercount.

### The installer

Unless it's run with `DO_NOT_TRACK=1`, `KILN_TELEMETRY=0`,
`OTEL_SDK_DISABLED=true`, or `--no-telemetry`, the install script sends the
site that served it (kiln.site's `/api/telemetry/install` for Kiln's own)
progress events in the background:
`started`, a `step` event for each step it finishes, and one of `finished`,
`failed` (with the step it stopped at), or `aborted`. Each carries the
`step`, the install `mode`, `os` and `arch`, the install `options` chosen (as
choices such as `join` or `proxy-traefik`, never the values typed, such as
the address), the script's `version` (its commit), how long it has run, and
a random `run` ID made for that run, plus the `installationId` once Kiln has
one, only when Kiln generated it (a random UUID), never one set with
`KILN_INSTALLATION_ID`. kiln.site counts them as `marketing.install.events`
by event, step, mode, OS, architecture and proxy, and logs each one with its
options, without reading or storing the client's IP address or headers. The
script names no destination itself: the site serving it fills in its own
when its deployment sets `KILN_SITE_URL`, so
a fork's site gets its own installs' events and a copy from anywhere else
sends nothing unless `KILN_TELEMETRY_URL` names a destination.

### kiln.site

kiln.site counts downloads of `/install` as `marketing.install.downloads`,
by client type (curl, wget, a browser, or other) read from the User-Agent,
which isn't stored, and without storing IP addresses. Its cookieless, self-hosted web
analytics counts page visits and copies of the install command, and measures
how quickly pages load and respond (their web vitals: TTFB, FCP, LCP, CLS, and
INP, and how long the home page's console takes to work). Each is tagged with
the commit the site was built from.

## What isn't sent

Kiln doesn't intentionally send names, email addresses, hostnames, domains,
IP addresses, file paths, environment or setting values, names people choose
(apart from a Relay's name, `kiln.relay.name`), custom Brick names, file
contents, console output, or other free text. What it adds itself is counts,
enums, versions, booleans, IDs, and sizes in buckets. Logs name a Relay
connection by its Relay and session IDs, never an address; a platform
service by its role (`hearth`, `database`, or `cache`), never its container
name; and a page by its route, never its path. A Relay transfer's span
names the source's scheme, not its address, and an App deployment's names
its commit, not its repository.

Error messages, stack traces, and span attributes come from the code that
failed and can sometimes include an identifier, such as a path or an
address in an error from Docker or the network. Spans of database queries
name the database as `database` and `kiln`, never its configured host or
database name, and carry the query's SQL text, whose values are sent apart
and aren't included. That text names tables with any table prefix Hearth is
configured with. Kiln works to keep personal
data out of them; turn telemetry off, or send it to your own backend, if
that matters for your installation.

## How long it's kept

QuartzDev keeps metrics, logs, and traces only as long as they help fix and
improve Kiln, and doesn't sell telemetry or share it with advertisers or data
brokers.

## Forks and self-built images

The telemetry destination is baked into official images when they're built
from repository variables. Images built from source, and forks' builds, send
nothing to QuartzDev: without a baked or configured endpoint nothing is
exported, and there's no upstream fallback. See
[Publishing an independent distribution](forking.md#repository-settings) for
baking a fork's own destination.
