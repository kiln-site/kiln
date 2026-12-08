# Kiln settings

Kiln's **Settings** tab (Kiln › Info › Settings) holds every setting Hearth
and its Relays read from their environment. Platform administrators change
them there, for Hearth, for every Relay, or for one Relay, and search them by
name, variable or description. Nobody needs to edit an environment variable
after Kiln is installed.

Environment variables only seed the settings. On its first start, Hearth
copies each editable setting's variable into Kiln, once, and a Relay keeps
its container's values as its initial ones. From then on the variables are
ignored: a setting runs with what's saved in Kiln, else, on a Relay, its
initial value, else Kiln's default, and resetting one goes back to that. The
catalog of settings, with what each means and when it applies, is
`packages/contracts/src/kiln-settings.ts`.

## Hearth's settings

Hearth keeps its settings in its database (`kiln_setting`, scope `hearth`),
so they're in every Kiln backup. A secret, such as `RESEND_API_KEY`, is
encrypted with Hearth's keyring and never shown again. As Hearth starts, it
encrypts again under the keyring's newest key any saved secret, Hearth's or a
Relay's, still under an older one, so the older key can be retired. A secret
the keyring can no longer decrypt is left out until it's saved again or
reset.

Before any of Hearth's code reads a setting, `apps/web/src/lib/saved-settings.ts`
reads the saved ones and puts them in place of their variables in Hearth's
process environment, so every reader, Hearth's settings and its telemetry
alike, sees the saved value. It needs only what is never saved there: the
database's own settings and the keyring. The first time it finds the table,
it copies in every editable setting's variable that's set and isn't saved
already, and marks Hearth seeded (`kiln_setting_seed`); after that, an
editable setting without a saved value takes Kiln's default, whatever its
variable says. Hearth's address is the one exception, below.

Each setting says when a change applies:

- **At once**, such as public sign-up or the CLI's sign-in lifetime: Hearth
  reads it on its next use.
- **When Hearth restarts**, such as its address, sign-in origins, email and
  telemetry, which Hearth reads as it starts. The page lists what's waiting
  and, with a Relay that hosts Kiln, offers to restart Hearth.

Hearth checks a change against all its other settings before saving it, and
refuses one it couldn't start with. If saved settings stop loading or can't
be read, as after a variable changed under them, Hearth sets them all aside,
starts from its environment alone, and says why on the page, so they can be
fixed there.

### Hearth's address

Hearth's address (`KILN_URL`) is the one saved, else its `KILN_URL` variable,
else `http://<public IP>:<port>`, else `http://127.0.0.1:<port>`. Hearth
finds its public IP once as it starts, by asking OpenDNS as a Relay does,
and its port is `PORT` (3000 by default). Its variable stays a fallback,
rather than being copied in once, because a Relay that hosts Kiln sets it on
every start from the address it routes.

Sign-in always works at Hearth's public IP and at `127.0.0.1` and
`localhost` on its port, beside its address, so a saved address that's wrong
can't lock everyone out. Each is trusted only for a request sent to it:
another service can answer at the same IP on another port, so its pages
aren't trusted for requests sent to Hearth's address. With an `https://` address, Hearth's sign-in cookies
are Secure, which browsers keep only over HTTPS or on the machine itself: the
plain-HTTP public IP then can't hold a session, while `127.0.0.1` (through an
SSH tunnel, say) can. Passkeys only work at the address itself.

Hearth's address is sent with every Relay's settings. The
Relay that installed this Hearth routes it once it restarts, and one that's
away gets it when it connects; any other Relay ignores it. With Kiln hosted
on a Relay, the page offers to restart that Relay, which routes the new
address and restarts Hearth with it. A Relay that dials Hearth, rather than
Hearth reaching it, learns the new address only once it's connected again,
so keep the old address routing to Hearth until those Relays have
reconnected, or give them a lasting one with `KILN_RELAY_DIAL_URL`. It's the only
saved setting the Relay passes on to the Hearth it hosts: Hearth's container
otherwise gets the Relay's container's variables, never the Relay's own saved
settings.

## Relays' settings

Hearth keeps Relays' settings too: those for every Relay (scope `relays`) and
those for one (`relay:<id>`), which replace every Relay's for that one. On
every connect and every change, Hearth sends a Relay all of its settings at
once (`relay.settings.write`), and the Relay keeps them in
`/data/settings.json`. As it starts, before it reads anything else, the
Relay puts them in place of its container's variables, so they apply even
before Hearth answers. A Relay's settings apply when it restarts; the page
offers to restart it, and its game servers, Apps and databases keep running.

On its first start, a Relay keeps what its container sets for every editable
setting in that file as its initial values, shown as **Initial** on the
page, and reads those from then on in place of its container's variables.
One-off commands, such as a restore, only read them. Telemetry credentials
among its initial values go only to its initial collector: once Hearth names
a collector, the Relay sends only the headers Hearth gives with it.

A Relay checks the settings it's sent against what it would start with and
refuses ones it couldn't, loading external certificate files as it would at
start, and matching them to its host once it's known; for one Relay, Hearth saves a change only once the Relay
takes it. A Relay that isn't connected gets its settings when it connects;
Hearth sends them in the same lanes as a save, so an older set never lands
after a newer one. If saved settings stop loading on a Relay, or it fails to
start with them, as when its certificate doesn't match the host it
discovers, it sets them aside, starts from its container's variables alone
so it can still reach Hearth to be fixed, and reports why. They stay aside
until different settings are saved for it; the same ones sent again, as on
every connect, leave them aside.

A Relay paired with more than one Hearth keeps what the last one sent,
except that a Hearth with nothing saved for it leaves another's settings
alone, and only the Hearth it installed gives the address it routes. Its
proxy mode, Traefik image and ACME email are changed under **Proxy** on the
Relay's Info page, which tries a switch before making it.

## When saved settings cut something off

Hearth always accepts sign-in at its public IP and its machine's own
address, so sign in there and fix its address on the page. A Relay whose
saved settings load but keep it from reaching Hearth can be started without
them: set `KILN_IGNORE_SAVED_SETTINGS=true` on its container and restart it.
It starts from its container's variables alone and says so on the page. Fix
the setting there, remove the variable, and restart again.

Hearth can't yet serve HTTPS at its public IP itself; a Let's Encrypt
certificate for it, on the Relay that hosts Kiln, is planned.

## Set where Kiln starts

Some settings can't be saved in Kiln, and the page shows them read-only:

- What's needed before Hearth can read its saved settings: its database and
  cache, its keyring (`BETTER_AUTH_SECRETS`), and `KILN_ENVIRONMENT`.
- What never changes after the first start, such as installation IDs, the
  platform backup key, and a Relay's data folder, join link and mode.
- Ports Docker publishes where the Relay's container is created, and how a
  Relay that hosts Kiln publishes Hearth (its proxy, port and bind address),
  since changing those recreates Hearth's container.
- Where a Relay's tools are in its image, and the images it installs Kiln
  from, which are chosen once.
- What a Relay allows: host access, new instances, and development SFTP
  sign-in, and the image its remote desktops run with the machine's display.
  These are the Relay's machine's to decide, so Hearth can't widen its own
  access.
- Only used to create the first administrator: `KILN_SUPER_USER_*` and
  `KILN_SETUP_TOKEN`.
