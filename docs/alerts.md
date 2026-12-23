# Alerts

An alert is something wrong for as long as it is. It opens when Kiln notices,
and resolves when it's over. That is what sets it apart from a notification,
which says that something happened: an alert is a state, kept in the `alert`
table while it lasts and for 90 days after, and a
[notification](notifications.md) is one way of hearing about it.

There are two scopes, and a kind of alert belongs to one of them
(`apps/web/src/lib/alerts.ts`):

- **`instance`**: about a game server, App or database, or a schedule of them,
  for whoever can see it.
- **`kiln`**: about Kiln itself, for those who run it.

| Kind                         | Opens when                                                    | Resolves when                          |
| ---------------------------- | ------------------------------------------------------------- | -------------------------------------- |
| `instance.unhealthy`         | It fails its [health check](health.md), or is down, a minute  | It has been healthy for a minute       |
| `instance.unreachable`       | An App is [down](uptime.md) for its visitors                  | It can be reached again                |
| `instance.deploy-failed`     | Its newest deployment failed                                  | A newer one succeeds                   |
| `instance.backup-failed`     | Its newest backup, or one of its copies, failed               | A newer one is complete                |
| `schedule.failed`            | A schedule's newest run failed, wholly or in part             | A newer one succeeds                   |
| `relay.disk-low`             | A Relay's host stays low on disk space for five minutes       | It has clearly more for five minutes   |
| `relay.memory-low`           | A Relay's host stays low on memory for five minutes           | It has clearly more for five minutes   |
| `relay.offline`              | Hearth can't reach an enabled Relay for two minutes           | It's connected again                   |
| `kiln.unreachable`           | A [Relay](kiln-watch.md) finds Kiln not working for a while   | It has worked for a minute             |
| `kiln.update-failed`         | The newest update of Hearth or a Relay failed                 | It runs that version                   |
| `kiln.backup-failed`         | The newest backup of Kiln, or of a shared volume, failed      | A newer one is complete                |
| `kiln.backup-cleanup-failed` | A Relay failed to delete the same backup three times in a day | None failed that often in the last day |

A backup of Kiln that is overdue, and a disk limit that is reached, are only
notifications (`kiln.backup-overdue`, `resource.disk-limit`).

## How they are found

A **source** (`AlertSource`, `apps/web/src/alerts/worker.server.ts`) watches
one thing. Each time, it reads everything that is wrong rather than following
what changed, so a Hearth that was away catches up with one look. It says two
things: the **conditions** it found, each with a key naming what is wrong with
what, and, for a key it no longer finds, the **outcome**:

- `recovered`: it works again.
- `ended`: it's over without that, as when someone stopped or deleted it.
- `unknown`: it can't tell for now.

`decideAlerts` (`apps/web/src/alerts/decisions.ts`) compares that with the open
alerts. It holds the rules every source shares:

- Something has to stay wrong, and later stay right, for as long as the
  source's `patience` says, so an App that flaps neither opens an alert each
  time nor closes one.
- What isn't known changes nothing. An alert stays open while its Relay is
  away, and a container that is briefly `starting` between restarts still
  counts as wrong from when it first was.
- A deployment or backup that failed 30 days ago and wasn't tried since no
  longer counts.
- A condition that isn't news keeps its alert open without opening one, so a
  Hearth that starts watching doesn't tell of failures from weeks ago.

Low is less than a tenth of what the host has, but never more than 20 GiB of
disk space or 2 GiB of memory, since a tenth of a large disk is still plenty. A
quarter more than that is clearly more. The disk is the one that holds the
Relay's instances, and memory counts what programs could still get. What such an
alert says is rounded, so it isn't saved again with every reading.

A schedule has one alert, however many targets and Relays it failed on, which
names the first target and why. Each Relay runs its part by itself, so any one
failing there counts. A run that was missed, or had nothing to do, says nothing
either way. Turning a schedule off ends its alert, and a failure from before it
was last saved isn't news. Kiln's own automations run often and try again by
themselves, so one has to fail twice in a row. Each look asks every Relay how
its schedules do now, by the runs it keeps itself, rather than going by the
history Hearth has, which can be behind. While a Relay can't say, nothing
changes.

Each source runs in a fiber of its own, so a slow or failing one holds up no
other. Looking exports no traces; opening and ending an alert does, and
`hearth.alerts` counts both.

To add a kind: add its notification to `lib/notifications.ts` with
`alertFields`, its scope to `alertScopes`, and a source to the list
`hearth.ts` starts. If it should be emailed unless someone turns that off, add
it to `emailedByDefault` in `lib/notification-preferences.ts`.

## Who hears

Everyone who can read the instance, unless they turned the kind off, for
everything or for that instance on its Info page. An App's failed deployment
is an alert like any other's, but `app.deployed` already tells of it, so it
notifies no one again. Whoever started a failed deployment isn't told of it.

A failed backup of a volume only one App uses is that App's alert. Its Relay
says which Apps use a volume, so nothing changes while it can't.

One failure can open several alerts: an App whose Relay went away can't be
reached either. A condition names the alerts that explain it (`toldBy`), and
whoever was told of one of those isn't told again. The alert itself still
opens, for the record. A schedule's names none: a backup or deployment it made
that failed has an alert of its own too, but that one can be older, of one of
many targets, or turned off, so having it doesn't mean knowing of the schedule.
Both are usually in one email.

A schedule's alert is for whoever can see the schedule: with `schedule.read` on
every target, or only platform administrators when it follows a tag. One of
Kiln's own, or that targets no instance, is a `kiln` alert.

A `kiln` alert about a Relay names it as its `resource`: those who can read
the Relay see and hear that it's offline, or its host low on disk space or
memory, and those who can update it the rest, since why an update failed is for
them alone. One that names no Relay is about Hearth or all of Kiln, and only platform
administrators see it or hear of it. A Relay that is updating isn't offline.

When an instance or a Relay recovers, those who were told hear that too, in place of what
they were told. A deployment, backup or schedule that works again only clears it.

Deleting an instance or a Relay removes its alerts.

Hearth finds and sends all of these, so it can't say itself that it's down.
[Its Relays do](kiln-watch.md), and Hearth records that once it's back. A
[heartbeat](heartbeat.md) has a monitor outside Kiln say so too.

**Monitoring → Alerts** lists the open and the ended ones, everything each
person can see. Those who can see a Relay can look at the two scopes apart.

## Channels

A **channel** hears of alerts on behalf of whoever is there: a Discord channel,
or any address that takes a webhook. Platform administrators add them beside
the list, and each hears of every alert or only one scope's. Preferences are a
person's own, so none of them apply. `toldBy` does: a channel told of an alert
isn't told of another it explains. One still waiting to be sent explains
nothing yet: better both than neither.

A channel is added from one pasted address. Its service is known from the
address, and Hearth says hello there before saving it, so a channel that's
saved has been reached. The address is a secret: it is stored encrypted, never
shown again, and never quoted in an error or a log.

What a channel should hear is a row in `alert_delivery`, written in the same
transaction that opens, changes, ends or deletes the alert, and holding what the
alert said. One worker, `Alerts.deliver`, sends what's due:

- A row that changes while it's being sent stays due (`revision`).
- One that fails is tried again for about a day and a half, and holds up only
  its own channel. One the service refuses for good isn't. The channel shows why
  until something gets through.
- A new alert is tried at once even so, unless the service asked for quiet
  (`quiet_until`), at most a day.
- An address that's gone (`deleted`) is sent nothing until a test gets through.
- A channel hears only of its own scope. When that changes, or an alert's does,
  as when its schedule is given other targets, what it was told and no longer
  gets ends there, saying only what was last said (`told`).
- Each channel gets a few of its rows sent in a pass, so a slow service with
  many to hear doesn't keep others waiting.
- An alert that's over before a channel heard of it is never sent.
- A new channel isn't told of what was already open.
- An outage of Kiln's own, recorded once it's back, isn't sent.

It can send twice when Hearth stops between a service taking a message and the
row saying so.

A **connector** (`AlertConnector`, `apps/web/src/alerts/channels`) is all that's
particular to a service. To add one: name its type in `alertChannelTypes` and
recognize its address in `readChannelUrl` (`lib/alert-channels.ts`), then add its
connector to `connectors.server.ts`. One that can change a message it sent gives
`revise`; otherwise only an alert opening and ending are sent, each on its own.

A Discord channel can **mention** roles and people, chosen for each severity
(`alertSeverity`, `lib/alerts.ts`): `critical` for what doesn't work now,
`warning` for the rest. Only a new message mentions them. A webhook can't look up
names, so people paste an ID once and name it. Kiln keeps it (`alert_mention`)
for every channel to choose from (`alert_channel_mention`), and deleting it
removes it from them all. A test shows whom the IDs belong to without notifying
them.

A failure names its `problem`, one of `alertChannelProblems`, whose brief label is
what a channel's row shows, so it always fits on one line. Its `message` says in
full what happened and what to do, on hover and when the channel is opened.

- **Discord** keeps one message per alert, laid out with
  [its components](https://docs.discord.com/developers/components/reference),
  and edits it as the alert changes and ends. An edit pings nobody. Discord's
  notifications say nothing of what components do, only "Sent an image", so a
  message is posted as words (`send`), which they show, and made a card at once
  (`revise`). If that fails, only that is tried again. Names and
  errors are escaped and can mention no one. A card shows the instance's own
  icon, or its kind's when it has none or only an SVG or ICO, which Discord can't
  show. Cards are as wide as their longest line, so each has a blank one, longer
  than the rest is allowed to be, and all come out alike. Discord refuses a link button
  to a host without a dot, such as `http://kiln:3000`, so then the same links
  are sent as text.
- **Webhook** posts signed JSON as
  [Standard Webhooks](https://www.standardwebhooks.com) describes. People build
  on what it sends, which the
  [public guide](../apps/marketing/content/notifications.md) documents, so only
  add to it. It reaches public HTTPS addresses only, like everything Hearth
  opens for someone (`lib/public-https.server.ts`). One that checks signatures
  refuses the hello, as it doesn't have the secret yet, so it's added anyway and
  shows that failure until something gets through.
