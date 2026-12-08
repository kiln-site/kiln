# Kiln's settings

**Kiln › Info › Settings** lists what's worth changing while Kiln runs, for
the whole installation: Hearth and every Relay. Platform administrators only.

Hearth's database holds the settings, one row each in `installation_setting`.
That table is where a setting's value lives:

- A setting is named for the environment variable it's read as. Hearth and
  each Relay put the installation's values in their environment as they
  start, before anything reads a setting, so nothing else in Kiln changes.
- An environment variable only gives a setting its first value. When Hearth
  starts, a setting with no row yet takes what Hearth's container was started
  with, once, unless that's a value the page would refuse. After that the row
  is its value, whatever the container says.
- A setting nobody has given a value has no row, and the page shows its
  default. Clearing one leaves it at its default too.
- A value is checked before it's saved, by the rule the setting is listed
  with, and refused with an error naming the variable.
- A secret is encrypted with `BETTER_AUTH_SECRETS`, and its value is never
  sent back to the page; it shows only whether one is set.
- Kiln's backups and exports carry the table, so a restore or an import
  brings the settings with it.

Only what someone would change from a page is listed. A variable that has to
match how a container was started (ports, mounted folders, the database),
that's only read on first start, or that differs by machine stays an
environment variable alone.

The page is live: a setting someone else changes shows at once.

## Relays

Each row shows which of Hearth and the Relays read the setting.

A Relay reads its settings as it starts, before it can reach Hearth, so it
keeps its own copy of the ones Relays read, in `settings.json` in its data
folder. Hearth sends them (`relay.settings.write`) when a Relay joins, when
a paused one is resumed, and whenever one changes. They hold a credential, so
Hearth asks a Relay which installation it belongs to first, and sends them
only to its own; a Relay paired from another installation gets none, and
would refuse them.

A Relay whose own container sets a setting to something else keeps its own
when it joins, and says so. Hearth keeps what each Relay answered in
`relay_setting`, and the row shows a notice naming the Relays that differ,
with what each has. That's allowed. Two things tell a Relay to take the
installation's value over its container's: changing the setting on the page,
which every connected Relay takes, and **Sync with the installation** on the
notice, for the Relays it names.

Two places agree on a setting when it comes to the same thing for both, so a
Relay started with the default written out doesn't differ from an
installation that leaves it unset.

## When a change takes effect

Hearth reads most of its settings as it uses them, so those change at once.
The ones marked **Restart to apply** are read as Hearth starts: its sign-in
origins, email, and telemetry. They take effect when Hearth next starts.

A Relay reads all of its settings as it starts, so each one a Relay reads
waits for **Restart Relay** on that Relay's page. Its game servers, Apps and
databases keep running through one. `KILN_URL` is the exception: the Relay
that runs Kiln restarts for it by itself, as below.

## Kiln's address

`KILN_URL` is where people open Hearth. Every Relay keeps it, and the Relay
that runs Kiln also acts on it: it starts Hearth with the address and routes
it there. So changing it moves Kiln:

1. Hearth sends the address to the Relay that runs Kiln first. If that Relay
   refuses it, as one that can't restart just then does, nothing is saved and
   no other Relay hears of it.
2. That Relay writes the address to Hearth's row itself, answers, and
   restarts. Its game servers, Apps and databases keep running.
3. Hearth sends the address to every other connected Relay. Each follows it:
   where it dials Hearth, and where Hearth's pages open its terminals and
   files from, move from the old address to the new one.
4. As the Relay that runs Kiln starts, it reads the address it keeps in place
   of its container's, saves it in the installation's record, and recreates
   Hearth with the new address and route.

Hearth is then at the new address only; open it there. Only the Hearth that
Relay installed can move Kiln. If the Relay was offline for the change, it
moves Kiln when it next connects.

A Relay that was away for the move learns the address when it next reaches
Hearth. One that only dials out to Hearth can't, once the old address stops
answering: keep the old address pointing at Kiln until every Relay shows as
connected, or join that Relay again.

The address has nothing after the host: `https://kiln.example.com`, or
`http://203.0.113.10:3000`. It can't be cleared. Kiln doesn't check that the
address reaches it, as it doesn't when it's installed, since a proxy or a
forwarded port of yours may be what serves it. One that doesn't is put back
from the [command line](#without-the-page).

Restoring a platform backup keeps the address the Relay runs Hearth at,
`KILN_URL` on that machine if it's given one, rather than the one in the
backup's settings.

After the first start, `KILN_URL` on the Relay's container no longer changes
anything: the installation's address stands in for it. Change it here, or
from the command line below.

A Kiln that a Relay doesn't run (Hearth started from Compose or another
platform) has no Relay to move it. There the row shows **Restart to apply**,
Hearth takes the address when it next starts, and its proxy is yours to
point at it.

## Without the page

When a setting keeps people out of Hearth, change it on the host of the Relay
that runs Kiln:

```sh
docker exec kiln-relay kiln-relay platform set KILN_CLI_DEFAULT_ACCESS_DAYS 30
docker exec kiln-relay kiln-relay platform set BETTER_AUTH_TRUSTED_ORIGINS
```

The first gives the setting a value; the second, with no value, clears it so
its default applies. The value is checked as the page checks it and written
to the same row, by the MySQL client in the database's own container, so it
works while Hearth is down. Hearth is then restarted to read it, unless
`stop-hearth` holds it stopped. Relays get a setting they read as they
reconnect to Hearth.

A secret can be cleared this way but not set, since Hearth encrypts a secret
as it saves it. Set it on the page afterwards.

`KILN_URL` is the way back from an address nobody can reach:

```sh
docker exec kiln-relay kiln-relay platform set KILN_URL https://kiln.example.com
```

It writes Hearth's row, keeps the address for the Relay, and restarts the
Relay, which moves Kiln as above.

## Telemetry

`OTEL_SDK_DISABLED` turns off every export. `DO_NOT_TRACK=1`, the opt-out
many tools share, does the same when it's set on a container; it isn't a
setting on the page.

## Adding a setting

The settings are listed once, in `packages/contracts/src/kiln-settings.ts`,
each marked with what reads it and the rule a value has to pass. One that
Relays read needs its `fallback` to be the Relay's real default, since that's
what an unset one is compared as. The telemetry settings have none: a
release's build decides what an unset one means, so unset is compared as
unset.
