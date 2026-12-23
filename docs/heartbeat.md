# Heartbeat

Hearth finds every [alert](alerts.md) and sends every
[notification](notifications.md), so it can't tell anyone that it's down.
[Its Relays](kiln-watch.md) can, unless they went down with it. For that,
Hearth says that it's up: while it works, it asks for
`KILN_HEARTBEAT_URL` every minute, and the monitor at that address tells
someone when that stops. Kiln off, its network gone, its database down and a
Hearth that hangs all look the same from there: nothing arrives.

The address comes from a monitor that waits for one, such as Healthchecks.io,
Uptime Kuma's push monitors, Better Stack or Cronitor. It's one of
[Kiln's settings](kiln-settings.md), so it starts working as it's saved. It's
kept as a secret, since anyone who has it could say Kiln is up when it isn't:
neither the page, a log nor an error shows more of it than its host.

## What it vouches for

`apps/web/src/alerts/heartbeat.server.ts` sends it, only if some alert source
was looked at in the last five minutes without failing. That takes Hearth's
workers and its database, so a Hearth that answers but can't find anything
wrong any more is held to be down. One source that keeps failing doesn't stop
it.

It's a `GET` that times out after ten seconds, and any 2xx answer means it
arrived. A failed one is logged once, not each minute, and isn't sent again
before the next is due: a monitor allows for one that's missed. Leave it
about ten minutes, which an update of Hearth or a restart of its host fits in.

**Kiln › Platform admin › Settings** shows below the setting whether it
arrives, when one last did, and why not. That's kept in memory, so it starts
over with Hearth.

It doesn't say whether people can open Kiln: Hearth sends it from the inside,
and goes on while its proxy or its DNS is broken. Relays notice that.
