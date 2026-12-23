# Uptime

A [health check](health.md) asks an App's containers, on its own Relay, whether
the App works. Uptime asks whether its visitors reach it: DNS, the
certificate, the proxy and the network between are all part of the answer. So
the checks come from outside, from other Relays.

Every App with a web route is checked, unless someone who manages it opts it
out on its uptime settings. Every Relay is too, by [Hearth
alone](#relays).

## A check

Hearth decides what is due and asks; a Relay only asks the address it's given
(`apps/web/src/uptime/app-checks.server.ts`, `relay.uptime.check`,
`apps/relay/src/uptime-check.ts`).

- **What:** the App's primary web route, over HTTPS, with its certificate
  checked. Someone can choose another path. While the App's Relay is away,
  Hearth keeps checking the address it last had.
- **From where:** connected Relays of the App's owner other than its own, three
  unless they chose from one to five, the same ones each time so their latency
  compares. Nobody else's Relay is asked. An App without an owner goes by its
  Relay's. The App's own is never asked: it can't tell
  whether anyone outside its host's network reaches it, and what it can tell, a
  health check does. An App no other Relay may check is `uncovered`.
- **Kiln's Relays fill in:** a platform administrator can have a Relay of Kiln's
  own, one an administrator or nobody owns, check for everyone
  (`relay.uptime_pool`, off by default). It's asked only for as many as an
  App's owner is short of, and not at all once they turn that off. Turning the
  Relay's checks off ends the sharing. Nobody else
  can share a Relay, and one whose owner stops being an administrator is no
  longer shared.
- **Opting a Relay out:** someone who may configure a Relay can turn off its
  uptime checks as they pair it or later (`relay.uptime_checks`, on by
  default). It's then asked about no App. Pairing it again keeps the choice.
- **How often:** each minute, or every 30 seconds to an hour as the App or its owner says,
  and at once when an App is no longer paused. All Apps
  one Relay checks go in the same requests, 40 to each, four at a time. A Relay
  that fails to answer one isn't asked the rest that round.
- **What passes:** any answer under 500, or one exact status when someone set
  it. An error of the proxy's own, for want of the App, fails whatever its
  status. A redirect is an answer and isn't followed.

One of Kiln's Relays is asked for addresses its owner didn't choose, so a Relay
only ever connects to public ones: `publicLookup` picks the address and the connection
goes to that one. A name that leads inside is `unknown`, not down. Whoever runs
a Relay can see the addresses it's asked for, so a path must not hold a secret.

## Settings

Everyone has their own under **Monitoring > Settings**, for all the Apps they
own, on whichever Relay: how many Relays check each, whether Kiln's fill in, how
often, and after how many failures an App is down. They're a row of `setting`
(`uptime`), and count from the next round of checks. An App's own settings say the
last two for that App when they're filled in; blank follows its owner's.

## From checks to a state

`apps/web/src/uptime/decisions.ts` holds the rules:

- An App is down in one check when more than half of the Relays that can tell
  say so. A tie is up: one Relay may have trouble of its own.
- It is `down` after two such checks in a row, or as many as someone chose, and
  has been since the first of them. Each counts in the hour it was asked. A
  failure that doesn't last counts as nothing.
- It isn't down before its address answered once: DNS may not be there yet. It
  is `unknown`, and says why.
- It is `uncovered` while no Relay but its own may check it: its owner has no
  other that checks uptime, and none of Kiln's may fill in. That ends an open
  alert without calling it a recovery. Its owner adds a Relay, lets Kiln's fill
  in where one is shared, or goes without. When all that may check it are only
  away, it's `unknown` instead. Covered again, it's checked at once, and
  goes down if it answered before.
- One that someone stopped is `paused`, as are the Apps of a Relay this Hearth
  or another one paused, and one without a domain, which isn't shown. That isn't downtime.
- Only deleting an App, or opting it out, forgets how it stood. Not finding it
  among those to check says nothing: it may be moving, or its domain be back
  in a minute, and an address that's forgotten can't go down until it answers
  again.

A check belongs to the settings it was made by. Every change of them gets a new
number (`uptime_monitor.revision`, 0 for an App nobody changed), and an answer
counts only while that number is still current. Settings are read once it's known
which Apps there are, right before anyone is asked, so an App that opted out
isn't asked from the next round on; a round that began already finishes.
Changing the path or the expected status also starts over, since what one
address answered says nothing of another.

An App that is `down` opens the [alert](alerts.md) `instance.unreachable`.

For the first half minute after Hearth starts, a Relay that hasn't connected
yet says nothing, about itself or about Apps.

## Relays

What matters of a Relay is whether Hearth reaches it, so only Hearth checks
it, and it asks nothing extra: each control connection is pinged every 15
seconds as it is, and the uptime worker counts, once a minute, whether it
stands and how long the last ping took. There's nothing to set.

The same rules make a state of it, but Hearth knows of a change as it
happens, so it counts that at once: a first miss, a Relay that's back, one
that's paused. It's `down` when it's still away a minute after the miss, so a
connection that drops and returns is never downtime. One that is `paused`, or updating itself, isn't
down. The [alert](alerts.md) `relay.offline` watches the connection itself
and doesn't wait for these counts.

## What is kept

| Table            | Holds                                                          |
| ---------------- | -------------------------------------------------------------- |
| `uptime_monitor` | The settings of the Apps someone changed; the rest have none   |
| `uptime_state`   | How each App and Relay stands, and what each Relay last saw    |
| `uptime_bucket`  | Checks passed and failed, and latency, by the hour and the day |

All three go by the instance's ID, and a Relay's state names itself as its
Relay. Hours are kept for 8 days and days for 400. A moved App's copy gets its settings before
any web routes, and its history and state along with those, or at the end of a
move that leaves them. That the old one was stopped isn't handed over. The copy isn't checked until the move is over. A deleted App's go, and a removed Relay's
with those of its Apps. A check that was under way as one was deleted is
forgotten within a few hours.

## Limits

Hearth runs the checks, so nothing is checked while Hearth is down, and that
time counts as neither up nor down. A state more than five minutes overdue
shows as unknown rather than as it last was, and opens no alert. The share of
checks that passed counts only checks: not those, and not a failure too short
to be called down. An outage of Hearth itself is noticed by [its
Relays](kiln-watch.md), and by a monitor outside Kiln that it sends a
[heartbeat](heartbeat.md).
