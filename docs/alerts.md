# Alerts

An alert is something wrong for as long as it is. It opens when Kiln notices,
and resolves when it's over. That is what sets it apart from a notification,
which says that something happened: an alert is a state, kept in the `alert`
table while it lasts and for 90 days after, and a
[notification](notifications.md) is one way of hearing about it.

There are two scopes, and a kind of alert belongs to one of them
(`apps/web/src/lib/alerts.ts`):

- **`instance`**: about one game server, App or database, for whoever can see
  it.
- **`kiln`**: about Kiln itself, for those who run it.

| Kind                     | Opens when                                                   | Resolves when                  |
| ------------------------ | ------------------------------------------------------------ | ------------------------------ |
| `instance.unhealthy`     | It fails its [health check](health.md), or is down, a minute | It has been healthy for a minute |
| `instance.deploy-failed` | Its newest deployment failed                                 | A newer one succeeds           |
| `instance.backup-failed` | Its newest backup, or one of its copies, failed              | A newer one is complete        |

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
- A condition that isn't news keeps its alert open without opening one, so a
  Hearth that starts watching doesn't tell of failures from weeks ago.

Each source runs in a fiber of its own, so a slow or failing one holds up no
other. Looking exports no traces; opening and ending an alert does, and
`hearth.alerts` counts both.

To add a kind: add its notification to `lib/notifications.ts` with
`alertFields`, its scope to `alertScopes`, and a source to the list
`hearth.ts` starts.

## Who hears

Everyone who can read the instance, unless they turned the kind off, for
everything or for that instance on its Info page. An App's failed deployment
is an alert like any other's, but `app.deployed` already tells of it, so it
notifies no one again. Whoever started a failed deployment isn't told of it.

A failed backup of a volume only one App uses is that App's alert. Its Relay
says which Apps use a volume, so nothing changes while it can't.

When an instance recovers, those who were told hear that too, in place of what
they were told. A deployment or backup that works again only clears it.

Deleting an instance or a Relay removes its alerts.
