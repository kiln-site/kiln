# Relays watch Kiln

Hearth finds what's wrong with everything else, so when Hearth itself is what
stopped, nobody is left to say so. Its Relays are: they run on their own, some
of them on other machines. So a few of them look whether Kiln works, and push
that to its platform administrators' devices once it doesn't.

A [heartbeat](heartbeat.md) covers what this can't: every Relay being down
with Hearth, as when all of Kiln is one machine that lost power, and hearing
of it by email.

## Which Relays

Hearth chooses (`apps/web/src/server/kiln-watch.server.ts`) among the
connected Relays of its installation that a platform administrator or nobody
owns, since each is given a way to reach administrators' devices:

- The Relay Hearth runs beside always watches. It sees Hearth's container.
- Up to three others do, unless their [uptime checks](uptime.md) are off.

Any other Relay is told not to. A Relay is told as it connects, and a worker
looks every half minute whether what it would be told changed.

## What a Relay looks at

Every 30 seconds (`apps/relay/src/kiln-watch.ts`), unless it's paused:

- **Kiln's address**: it asks `KILN_URL` for `/api/health`, over whichever
  network it has. Hearth's own answer means Kiln works, whatever else is
  wrong. No answer, a bad certificate, a 404 or anything from 500 up means it
  doesn't. Any other answer, such as a sign-in page someone put in front of
  Kiln, doesn't say.
- **Hearth's container**, for the Relay beside it: one that isn't running, or
  fails its health check, isn't working.

An address counts as failing only once it has answered that Relay, since some
Relays can't open it at all: Kiln may be on `localhost`, or on a network
they aren't on. What a Relay can't tell changes nothing.

After three minutes without Kiln working it tells everyone, once
(`kiln-watch-decisions.ts`), unless only the address fails and Hearth still
asks it what it sees: Hearth hears from every watcher, so [it
decides](#what-hearth-makes-of-it). It's over when Kiln has worked for a minute. What
a Relay saw is kept in its data folder, so restarting it tells nobody twice.

**Updates and restarts** aren't outages. Hearth says it's stopping
(`relay.kiln-watch.hold`), and its Relays then wait ten minutes before they
tell anyone, so an update that leaves Kiln down is still told of. A Hearth
that crashes doesn't say so, and gets the three minutes. A Relay also waits
five minutes after it starts itself, as when their host did. Both also hold
back an outage that began before.

## What it sends

A Relay can't sign in to anything, so it can't look up whom to tell. Hearth
leaves it finished messages: one for each device and each of the two things
that can be wrong, encrypted for that device and signed with Hearth's push key
as [any push](notifications.md) is (`sealPush`). The Relay posts them as they
are. It holds neither key, can't read or change them, and can send nothing
else.

They're for the devices of platform administrators who are signed in there and
have **Kiln down** pushed, up to 100. Push services take a signature for 12
hours at most, so Hearth sends new messages every hour. A Hearth that's down
for longer than that was told of long before. A Relay removed from Kiln has
nothing left to send by then either.

Each device is told once by each Relay. The messages share a tag and a topic,
so several Relays are one notification. A push service that can't be reached
is tried again at the next look: it's usually the Relay that's offline then.
**Send a test** on the Settings page sends one the same way.

## What Hearth makes of it

Hearth asks the Relays every half minute what they see.

- **While it runs**, a Relay that can't reach Kiln means its address, its
  certificate or its proxy broke. Once that's still so a minute later, Hearth
  opens the [alert](alerts.md) `kiln.unreachable`, which is also emailed. It
  counts from when the first Relay saw it. At least half of the Relays that
  know the address have to agree, since one alone may have trouble of its own. A tie is
  enough because the Relay beside Hearth may reach an address nobody else can.
- **While a Relay is `recovering`**, Kiln works again but hasn't for a minute.
  The alert stays open, and an outage that's over for one Relay isn't recorded
  as long as enough others still see it.
- **When no Relay answers**, as while Hearth's own network is down, nothing is
  known and the alert stays as it is.
- **After it was down**, it records the outage as an alert that's over, once
  for all Relays that saw it, and tells administrators that Kiln works again
  and for how long it didn't. One that ended over an hour ago is only
  recorded.

An outage counts only if the Relay was online itself: Hearth's container was
seen down, something answered in Kiln's place, or a push got through.

## Limits

- Relays don't send email, or anything to someone without push notifications.
- They can't ask each other. One that loses Hearth altogether, but not the
  internet, says that it can't reach Kiln, naming itself.
- Someone who loses access, or signs out, while Hearth is down can still get
  what it left with its Relays. It says no more than that Kiln is down.
