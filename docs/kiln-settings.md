# Kiln's settings

**Kiln › Info › Settings** lists the settings of one Kiln installation:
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
off, as `OTEL_SDK_DISABLED=true` does, whatever the table says.

Importing a Kiln export replaces the table with the export's. Hearth reads it
again and sends it to its Relays.

## Saving one

Before a value is saved, Hearth checks it with the setting's own rule and
with the same check it runs on every setting as it starts, so nothing is
saved that Hearth couldn't start with. Then it writes the row, uses the value
from the next read, and sends the settings to every connected Relay. Open
Settings pages follow the table live.

Some settings are read only as a process starts: sign-in's trusted origins,
email, and telemetry. The page marks those **Restart to apply** until Hearth,
or the Relay named, has restarted.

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
