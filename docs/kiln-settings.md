# Kiln's settings

**Kiln › Platform admin › Settings** lists the settings of one Kiln installation:
Hearth and every Relay. Each is named for the environment variable it used
to be set with. The list, with what each setting accepts, is
`packages/contracts/src/kiln-settings.ts`. A variable that has to match how a
container was started, is only read on a first start, or differs by machine
isn't in it and stays an environment variable.

## Where they live

The settings are rows of the `installation_setting` table in Hearth's
database, and that table is what Kiln runs with. A row holds the variable's
name and its value: encrypted with Hearth's keyring for a secret, and null for
a setting cleared back to its default. A setting with no row has its default,
which the page shows.

Environment variables do one thing. When Hearth starts and its environment
sets a setting the table has no row for, Hearth adds the row. After that the
row is the setting: changing or removing the variable does nothing, and a
setting cleared on the page stays cleared.

`DO_NOT_TRACK` is the exception. It isn't a setting: set to anything but `0`
or `false` in a container's environment, it turns that container's telemetry
off, as `OTEL_SDK_DISABLED=true` does, whatever the table says. See
[Telemetry](telemetry.md) for what Kiln sends.

Importing a Kiln export replaces the table with the export's. Hearth reads it
again and sends it to its Relays.

## Saving one

Before a value is saved, Hearth checks it with the setting's own rule and
with the same check it runs on every setting as it starts, so nothing is
saved that Hearth couldn't start with. Then it writes the row, uses the value
from the next read, and sends the settings to every connected Relay. Open
Settings pages follow the table live.

Some settings are read only as a process starts: sign-in's trusted origins
and telemetry. The page marks those **Restart to apply** until Hearth,
or the Relay named, has restarted.

## Email

Hearth sends email through Resend once `RESEND_API_KEY` is set, which is
recommended, or else through the SMTP server `SMTP_HOST` names. It comes from
`RESEND_FROM_EMAIL` or `SMTP_FROM_EMAIL`, or `kiln` at Kiln's own domain; a
Kiln opened at an IP address has to set one. A change applies to the next email.
Everything goes through `sendEmail` (`apps/web/src/effect/email.ts`).

## Relays

A Relay reads its settings as it starts, before it can reach Hearth, so it
keeps the installation's in `settings.json` in its data folder. Hearth sends
them (`relay.settings.write`) when the Relay joins, when it's resumed, and
whenever one is saved, and only to a Relay that reports this installation's
ID, since settings can hold a credential. A Relay refuses them from any other
installation's Hearth.

A Relay whose own container sets a setting keeps its own value, and answers
which of its settings differ. Hearth stores each Relay's answer in the
`relay_setting` table, and the page shows a notice on the setting naming the
Relays that differ, with **Sync with the installation**. Syncing tells those
Relays to take the installation's value from then on, whatever their
container sets. A Relay that runs with another value than it last took, until
it restarts, is named under **Restart to apply**.

A Relay checks what it's sent the way it checks its settings starting, and
keeps nothing it couldn't start with. The save still stands in the table;
the page says which Relay didn't take it and why.

## Logs

The page's **Logs** panel also holds the [log drain](log-drain.md), which
isn't a variable: it's saved in a table of its own and sent to Relays apart
from the settings.

## Outages

`KILN_HEARTBEAT_URL` is where Hearth says every minute that it works, for a
monitor outside Kiln to notice when that stops. See
[Heartbeat](heartbeat.md). The same panel shows the
[Relays that watch Kiln](kiln-watch.md), which isn't a setting.

## Kiln's address

`KILN_URL` is where people open Hearth, and it's a setting like the others:
change it on the page. Every Relay keeps it, as the installation has it, in
place of any its own container sets, so `KILN_URL` on a container only counts
on a first start. It can't be cleared.

Hearth reads it as it starts, so the page marks it **Restart to apply**. What
moves with it:

- **Relays** follow it as they're sent it. Each accepts Hearth's pages, for
  terminals and files, from the new address, and still from the last one,
  where Hearth is until it restarts. One that opens its own connection to
  Hearth at Kiln's address opens it at the new one; a dial address set apart
  from Kiln's (`KILN_RELAY_DIAL_URL`) stays.
- **The Relay that runs Kiln** (platform mode) moves Kiln: once it has
  answered Hearth it restarts itself, and as it starts it saves the address
  in the installation's record, starts Hearth with it, and routes it there,
  as it does on a first start. Its game servers, Apps and databases keep
  running. One that can't restart just then, during an update for one, is
  named under **Restart to apply** and moves Kiln when it next restarts.
- **GitHub sources** have their webhooks moved as Hearth starts at the new
  address (see [GitHub sync](github-sync.md#webhooks-or-polling)).
- **A Kiln no Relay runs** (Hearth from Compose or another platform) takes
  the address when Hearth next restarts. Its proxy is yours to point there.

A Relay that was away for a change is sent the address when it next
connects. One that reaches Hearth only by opening its own connection to
Kiln's address can't be, once the old address stops answering: keep the old
address pointing at Kiln until every Relay shows as connected, or join that
Relay again.

Kiln doesn't check that the address reaches it, since a proxy or a forwarded
port of yours may be what serves it. Point the address at Kiln before
changing it; one that doesn't reach Kiln is put back from the
[command line](#without-the-page). Passkeys belong to the host they were
made at, so they stop working when the host changes.

An import or a restore keeps Kiln at the address it's at, rather than the
one in the export or backup, which is where Kiln was when that was made. A
platform backup restored onto a new machine starts Hearth at the `KILN_URL`
given there.

## Without the page

When a setting keeps people out of Hearth, or Hearth is down, change it on
the host of the Relay that runs Kiln:

```sh
docker exec kiln-relay kiln-relay platform set KILN_CLI_DEFAULT_ACCESS_DAYS 30
docker exec kiln-relay kiln-relay platform set BETTER_AUTH_TRUSTED_ORIGINS
```

The first gives the setting a value; the second, with no value, clears it so
its default applies. The value is checked with the setting's own rule and
written to the same row the page writes, by the MySQL client in the
database's own container, so it works while Hearth is down. Hearth is then
restarted to read it, unless `stop-hearth` holds it stopped, and sends it to
its Relays as they reconnect.

A secret can be cleared this way but not set, since Hearth encrypts a secret
as it saves it. Set it on the page afterwards.

`KILN_URL` is the way back from an address nobody can reach:

```sh
docker exec kiln-relay kiln-relay platform set KILN_URL https://kiln.example.com
```

Hearth restarts at the address and sends it to the Relay, which restarts and
moves Kiln as above.

## Private networks

`KILN_RELAY_NETWORK_POOL` applies as soon as a Relay accepts the settings.
Like the panel address, this range stays with the installation on import.
The default, `auto`, honors custom IPv4 address pools and their subnet
sizes reported by Docker's `/info`. Otherwise each Relay allocates /24
bridges from `10.64.0.0/12` for Apps, databases, public database gates and
plain Compose networks. Compose keeps control of networks with custom
names or options. Tunnels keep their own /24s in `10.128.0.0/10`.

On creation the Relay excludes overlapping Docker networks and the host's
main IPv4 routes from `/host/proc/1/net/route`. Allow for policy routing and
remote VPN subnets that aren't visible there when choosing the range.
Docker arbitrates concurrent claims. Removing a network releases its subnet.
An empty App network can belong to an undeployed App, so preserve it until
the App is deleted. A failed Compose build or allocation releases newly
created, unattached project networks.

A private range overrides custom Docker pools. If it fills up, provisioning
stops. With `auto`, a full or entirely routed range falls back to Docker.
Without a readable host route table the Relay also uses Docker's pools.
On Engine 29 and later these fallbacks request /24s from the built-in
pools. The explicit `docker` setting always leaves the size to Docker.
No change rewrites daemon settings or renumbers existing networks.
