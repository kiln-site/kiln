# Kiln's settings

**Kiln › Info › Settings** lists the environment variables worth changing
while Kiln runs and saves values for them, for the whole installation: Hearth
and every Relay. Platform administrators only.

A saved setting is an environment variable. Each process puts its saved
values over its environment before anything reads a setting, so from then on
it runs exactly as if its container had been started with them. Nothing else
in Kiln knows a value was saved rather than set.

- A saved value wins over a container's. A blank one leaves the setting
  unset, whatever the container says. **Reset** removes the saved value, and
  the container's, or the default, is back.
- A value Hearth or a Relay couldn't start with is refused when it's saved,
  by the same check that would stop it at startup, naming the variable.
- A secret's value is never sent back to the page; it shows only whether one
  is set.

Only what someone would change from a page is listed. A variable that has to
match how a container was started (ports, mounted folders, the database),
that's only read on first start, or that differs by machine stays an
environment variable alone.

## Where a value is kept

Each row shows which of Hearth and the Relays read the variable.

- Hearth keeps the installation's values, for every setting, in its
  database, encrypted with `BETTER_AUTH_SECRETS`, so Kiln's backups carry
  them. It puts the ones it reads over its own environment.
- Each Relay keeps its own copy of the ones Relays read, in `settings.json`
  in its data folder. Saving one sends it to every connected Relay
  (`relay.settings.write`). Hearth sends a Relay nothing when it connects.

When a Relay runs Kiln ([platform mode](self-hosting.md#platform-mode)), it
starts Hearth with `KILN_URL` and routes that address, so that Relay keeps
`KILN_URL` and the page saves it there.

## Relays that differ

A Relay can have something else for a setting: it was started with the
variable set, it was offline when the setting was saved, or it joined later.
That's allowed. The row shows a notice naming the Relays that differ, with
what each has, and **Sync with the installation** gives them the
installation's value, saved over whatever their containers say.

Two places agree on a setting when it comes to the same thing for both, so a
Relay started with the default written out doesn't differ from an
installation that leaves it unset. A secret is compared by a SHA-256 of it,
which is all a Relay is sent when it's asked.

## When a change takes effect

Hearth reads most of its settings as it uses them, so those change at once.
The ones marked **Restart to apply** are read as Hearth starts: its address
and sign-in origins, email, and telemetry. They take effect when Hearth next
starts.

A Relay reads all of its settings as it starts, so each one a Relay reads
waits for **Restart Relay** on that Relay's page. Its game servers, Apps and
databases keep running through one.

## Undoing one without the page

If a saved setting keeps you out of Hearth, such as a wrong `KILN_URL`:

- A Relay's: edit or delete `settings.json` in its data folder
  (`/data` in its container) and restart the Relay.
- Hearth's: delete the row in Hearth's database and restart Hearth. The
  table carries `DB_TABLE_PREFIX`, `kiln_` unless it was changed.

  ```sql
  DELETE FROM kiln_setting WHERE setting_key = 'kiln-environment';
  ```

## Adding a setting

The variables are listed once, in `packages/contracts/src/kiln-settings.ts`,
each marked with what reads it. One that Relays read needs its `fallback` to
be the Relay's real default, since that's what an unset one is compared as.
