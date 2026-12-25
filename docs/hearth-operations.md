# Hearth operations

Every change Hearth makes is an **operation**: one definition that says what
it takes, who may run it, what it changes, and the work itself. One pipeline
runs every operation the same way, so a new feature writes only its own
logic, and conflicts, durability, audit, realtime updates and tracing come
with it. The code is in `apps/web/src/operations`.

Hearth runs as one process (see
[Relay browser sessions](relay-browser-sessions.md)), so its lanes live
in memory, like each Relay's (see [Relay operations](relay-operations.md)).

## Defining one

```ts
export const addInstanceDomain = operation<CreateInstanceDomainInput>()({
  name: "domain.add",
  // What it's doing, for whoever its locks turn away.
  doing: "Changing this game server's domains",
  // Who may run it, and what the run needs; an Effect.
  authorize: ({ input, user }) => loadWritableInstance(user, input),
  // What it changes, as lane keys.
  locks: ({ input }) => [exclusive(dnsKey(input))],
  run: ({ input, user, context }) => createInstanceDomainEffect(...),
  audit: ({ input }) => ({ kind: "instance", id: input.instanceId, relayId: input.relayId }),
  publish: ({ input }) => publishDomainChange(input),
})
```

`doing` can be worked out from what `authorize` found, as an operation
that learns what it changes only then does (`doing: (input, context) => …`).

What every instance has is one operation for every kind: `instance.power`,
`instance.deploy`, `instance.limits.update`, `instance.rename` and
`instance.delete` take an instance's ID, find its kind in the instance
directory, and ask that kind's verb who may and what the change holds
(`apps/web/src/lib/instance-verbs`; see
[Instances](instances.md#how-a-shared-capability-is-built)). Add a verb
there, not an operation per kind.

A server function or CLI endpoint runs it for the person it signed in, in
its handler (CLI endpoints: see [CLI API](cli-api.md)):

```ts
.handler(async ({ data }) =>
  runOperationPromise(addInstanceDomain, data, {
    user: await requireEligibleResourceUser(),
  })
)
```

## The pipeline

Every run goes through the same steps, in one `Operations.<name>` span:

1. **Authorize.** `authorize` checks the actor may run it and loads what the
   run needs (`Operations.authorize` span). Nothing is locked yet.
2. **Take its lanes.** Its locks are admitted to Hearth's lanes, the same
   kernel the Relays run (`@workspace/operations`): each key is a lane,
   shared or exclusive, and work on different keys runs at once.
   - A **person's** operation is refused at once when work on a whole is in
     its way, replacing or removing it, naming what: "Deleting this game
     server is in progress. Try again once it's done." Behind work on a
     part, the same kind of everyday change, such as another power action,
     it waits its turn, up to 30 seconds, then is refused the same way. One
     that conflicts with nothing runs.
   - **Hearth's own** work, a schedule, worker or reconciler, waits its
     turn, and is authorized again once it has, since what it read may have
     changed. One that waits over 30 seconds logs what it waits behind. A
     person's that waited is authorized again too. If what it found then
     needs locks it doesn't hold, it takes its turn again with them rather
     than run without.
   - An operation run **inside another** runs under its parent's locks and
     takes none of its own. It may only need what its parent holds: the same
     keys, or parts of a whole its parent holds exclusively. Needing more is
     a bug and fails at once, rather than deadlock: declare those locks on
     the outer operation. Inside means anything the operation's run reaches,
     including promise code through `promiseEffect` and the effects it starts
     with `runAppEffect`. Work it only wakes and doesn't wait for, such as
     Relay authorization delivery, starts with `outsideOperation` and takes
     its own lanes. Work an operation must wait for, but that needs locks
     its parent doesn't hold, such as a followed App's deployment making
     the databases its Kiln file adds, starts the same way, as an operation
     marked `continuation`: it waits only for what holds its locks, never
     for what waits in line, which may be waiting for its parent in turn.
     Its locks must not overlap its parent's.
3. **Run.** Once it starts it finishes, even if the person leaves; one still
   waiting is withdrawn.
4. **After.** Whatever the outcome, `publish` sends realtime updates. The
   audit event is written off the request's path, best effort: a failed
   audit or publish is logged and never turns a change that went through
   into an error.

Every request it sends a Relay names it (`parent`), and the Relay keeps
that in the request's audit record. An operation that Activity names
(`activityForOperation` in `apps/web/src/lib/activity.ts`) is shown there
by its own audit record once it succeeds, unless its `changed` says from
its answer that it changed nothing, and its Relay requests aren't
shown beside it, so it reads the same for every kind whatever requests
carried it: an App's port change reaches its Relay only as the volumes its
configuration names, a game server's as its port allocations. Its record
tells an open Activity page once it's written. To name another, add it
there. See
[What Activity shows](relay-operations.md#what-activity-shows).

Errors keep their type for the caller. A refusal is `OperationBusyError`,
whose message is what the person sees.

### Durable operations

`durableOperation` defines one that survives a restart, with the same
`doing` and `locks`. Its `run` is an Effect workflow: steps (`Activity`)
whose results are stored, waits that outlive a restart (`DurableClock`), and
Relay changes sent at most once (`relayCommand`).

- `startDurableOperation` takes its lanes as any operation does
  (`awaitTurn`): a person waits behind the same kind of change and is
  refused by work on a whole, Hearth's own waits. Its `authorize` is checked
  first, before an idempotency key can hand back an operation, and again
  once it has waited. Then it's recorded (its input, locks and who asked),
  its workflow starts, and it returns its ID.
- Its locks are held until the workflow ends, however long that is, across
  restarts. They're the ones its definition declares. When Hearth starts, it takes back the locks
  of every durable operation still running before it admits anything else
  or resumes their workflows, retrying until MySQL answers. Meanwhile a
  person is told after 15 seconds that Hearth is still starting.
- Most durable operations take no locks. One that only does its own work,
  such as sending an invitation's email or deleting a tunnel,
  is kept to one run by its idempotency key, and holding a lock while it
  waits days between retries would only get in the way. Deleting a
  resource holds it whole, so nothing else changes it until the deletion
  ends (see [Restore and deletion safety](backups.md#restore-and-deletion-safety)).
  Deleting a game server, an App or a database is asked for through
  `instance.delete`, which takes no lanes of its own: once its kind's verb
  finds the person may and has confirmed it, it starts the deletion, which
  takes the instance whole in lanes of its own.
- An idempotency key makes starting it again return the same operation,
  for as long as its record is kept: 30 days after it ends.
- `queueDurableOperation` queues one for Hearth to run when its turn
  comes, for work no one waits on: it's recorded `waiting` and returns its
  ID at once, takes its turn in its lanes as Hearth's own work however long
  that takes, and is taken up again after a restart. Queued with a `key`,
  what's asked while it waits joins it, by its definition's `join`, rather
  than queueing another; it gives up the key as it starts, so what's asked
  then queues one behind it. Asks during the same work make one run after
  it, and the pipeline, not the feature, keeps what was asked. A
  definition's `ready` says whether one can start when its turn comes, as
  when what it needs is there; one that can't gives its turn back, still
  waiting, joinable and holding no lanes, and is tried again within a
  minute. One still waiting can be cancelled (`cancelQueuedOperation`),
  leaving its place in line at once.
- It finishes or fails with a message; there's no paused state.
- Hearth's own work that's only worth doing now, such as a poll that asks
  again every minute, can be `onlyIfFree`: turned away, rather than
  waiting, when anything is in its way, so such work never piles up.

Hearth runs as one process, and a deploy stops the old one before the new
one starts. The Relays order their own work, such as a backup, in their own
lanes; Hearth's lanes order what Hearth does.

### Lane keys

A key names a whole (`instance:<relay>/<id>`) or a part of one, after `#`
(`instance:<relay>/<id>#dns`). Taking a part also takes its whole shared,
so taking the whole exclusively, as deleting it does, waits for or turns
away every part.

An everyday change mustn't turn away another everyday change. Each takes
the least that keeps it safe (`resourceOperation`'s `lock`):

- **The whole, exclusive**, only to replace or remove it: deleting,
  wiping, restoring, importing.
- **A part, exclusive**, for one kind of change applied on the Relay and
  saved in Hearth in turn, which another of its kind mustn't interleave
  with: `#power`, `#config`, `#name`, `#ports`, and a database's
  `#credentials` and `#connections`. Wiping a database replaces it, so it
  holds the whole.
- **The whole, shared**, for everything the Relay or the database already
  keeps in order: file writes, port reservations, an App or game server
  joining a database, a database's data requests and exports.

A database's export, import or data request reads its password once
admitted and holds its `#credentials` shared while it sends it, so a
rotation waits for it. File changes hold what the files belong to
(`fileRootKey`): a game server, the App whose folder they are, or the
Relay's `#host-files`.

Work a change reaches that takes locks of its own is declared on the
change, so it runs inside it: a start, a port change and a startup change
each provision the game server's domains, so each also takes its `#dns`.
Features declare what they change and leave ordering to the lanes; they
don't keep queues, markers or timestamps of their own.

Whole keys that aren't resources follow the same rule: a backup takes
`#name` to rename it and `#task` to cancel it, a GitHub sync `#settings` to
change it and `#files` to write them, a schedule `#settings` to save it,
which running it now takes shared, a tunnel `#settings` to save
its members, connect to it, connect it to Tailscale, sync it or rewrite its
DNS and `#gateways` to act on every gateway, a GitHub connection `#installation`
for what GitHub reports, a Cloudflare connection `#settings` to save it.
A backup destination's save takes `#settings`, which reserving a backup to
it takes shared, so each waits for the other. An edit to Hearth's own database holds
`hearth` shared; importing into it, or restarting or repairing Kiln's
services, holds it whole. Deleting any of them takes it
whole, as redeploying a game server or a database does. An account
(`user:<id>`) and a CLI request (`cli-device:<id>`) stay whole on purpose:
sign-ins wait for nothing while an administrator changes the account, and a
request is answered once.

| Key                                 | Changes                                                |
| ----------------------------------- | ------------------------------------------------------ |
| `instance:<relay>/<id>`             | A game server; `app:`, `database:`, `volume:` likewise |
| `instance:<relay>/<id>#dns`         | Its DNS records and web routes                         |
| `instance:<relay>/<id>#icon`        | Its icon; `user-icon:<id>#picture` a person's picture  |
| `instance:<relay>/<id>#power`       | Starting, stopping or restarting it                    |
| `#config`, `#name`, `#ports`        | Its startup, its name, its ports                       |
| `user:<id>`                         | An account and its access                              |
| `user:<id>#session:<id>`            | One of its browser sessions, signing it out            |
| `user:<id>#cli-credential:<id>`     | One of its linked CLIs, unlinking it                   |
| `cli-device:<id>`                   | A CLI's request to be linked, by its ID, not its code  |
| `email:<hash>`                      | Access for an address, before or without an account    |
| `domain:<hash>`                     | A domain managed outside Kiln: adding or removing it   |
| `relay:<id>`                        | A Relay; removing or pairing it takes it whole         |
| `relay:<id>#settings`               | Its name, pausing and connection settings              |
| `relay:<id>#proxy`                  | Its proxy                                              |
| `relay:<id>#connections`            | Its pairing invitations and connected clients          |
| `relay:<id>#host-files`             | Its host files mount                                   |
| `relay:<id>#process`                | Restarting it or its host, and starting updates on it  |
| `relay:<id>#docker-cleanup`         | A cleanup of its Docker someone asked for              |
| `relay:<id>#authorization`          | What a Relay holds of who may do what                  |
| `relay:<id>#database-connections`   | Apps' database connections handover                    |
| `relay:<id>#version`                | The version Hearth has recorded for a Relay            |
| `cloudflare-connection:<id>`        | A Cloudflare connection                                |
| `hearth`                            | Hearth: its update, backups, services and database     |
| `hearth#settings`                   | Kiln's settings: saving one, sending them to Relays    |
| `hearth#log-drain`                  | The log drain: saving it, and telling Relays of it     |
| `hearth#kiln-watch`                 | What Relays watch of Kiln: telling them, testing it    |
| `hearth#milestones`                 | The setup milestones its usage telemetry has seen      |
| `backup:<id>`                       | A backup: changing it, or restoring from it            |
| `backup-storage:<id>`               | A backup destination; `#settings` saving it            |
| `<resource>#backup-policy`          | What its backups keep, leave out, and where they go    |
| `github-sync:<id>`                  | A GitHub sync: changing it, or writing a file for it   |
| `github-connection:<id>`            | A GitHub connection; what reads through it, shared     |
| `schedule:<id>`                     | A schedule: deleting it; `#settings` saving or running |
| `tag:<id>`                          | Editing a tag, changing membership or targeting it     |
| `<resource>#tags`                   | Changing an instance's tags                            |
| `tunnel:<id>`                       | A tunnel; `#settings` its members and DNS              |
| `gateway:<id>`                      | A tunnel's gateway: its power, or deploying it again   |
| `instance-group:<id>`               | A group of instances: who is in it, and its name       |
| `instance:<relay>/<id>#group`       | The group it's in: joining or leaving one              |
| `brick-catalog:<id>`                | A Brick catalog: deleting it; `#visibility` publishing |
| `brick-library:<user>#contents`     | A person's catalogs and custom Bricks: adding them     |
| `brick-catalogs#names`              | The names Bricks go by: adding or publishing a catalog |
| `file-activity:<relay>/<root>#pins` | A file root's pinned files, under their limit          |
| `alert-channel:<id>`                | An alert channel: deleting it; `#settings` saving it   |
| `alert-channels`                    | Adding an alert channel, one at a time                 |
| `user-settings:<id>#notifications`  | A person's notification settings                       |
| `workspace:<id>`                    | A workspace: its people, its name, what it may use     |
| `workspace:<id>#icon`               | Its icon                                               |
| `workspace-plans`                   | The plans workspaces are on, all together              |
| `provisioning-tokens`               | Making or deleting a connector's token                 |
| `workspace-ref:<ref>`               | A connector's workspace, by the connector's name       |
| `workspace-allowance-ref:<ref>`     | A connector's allowance, likewise                      |
| `platform-appearance#default`       | The appearance new people start with                   |
| `recovery-code`                     | Kiln's recovery code: showing it, and marking it saved |
| `resource-migration:<id>`           | A game server's copy; `#task` cancelling it            |
| `instance:<relay>/<id>#migration`   | Copying it, one copy at a time                         |

A game server's move holds it whole until the move ends; a duplicate
holds it shared and its `#migration`, and its `#power` and `#dns` when it
stops it. Either holds the copy whole and both Relays shared. Asking for
the old server's deletion, or removing a copy that didn't finish, queues a
deletion that runs once the copy ends. See
[Moving and duplicating](resource-migrations.md#how-it-runs).

A move takes the tag lanes and affected schedules' `#settings` only at
handover. The `resource.migration.tags` continuation waits for active runs,
then commits the new membership, schedule targets and pending Relay updates
with the finish checkpoint. If that fails, the original keeps its tags.

A backup or restore holds what its data belongs to: the game server or
database, or the volume. A run of several
(`backup.run.create`) holds each thing chosen.

An App's changes take its parts too: `#config` for its configuration and
limits, `#name`, `#power`, and `#deploy` for starting a deployment. Its image
update settings hold it shared.

Creating an App with a database holds that database too: a new one whole, by
the ID it settles first, and an existing one's `#connections`, with its
`#credentials` shared while they're copied into the App's environment. A new
database is created as an operation of its own inside the App's, under those
locks.

An image check is a read: it asks the registry with no lane held and
records what it found holding the App shared, so it conflicts with nothing
but replacing or removing the whole App. What it found counts only while it still describes
the App, judged where it's used (`currentImageUpdate`): it asked about the
image the App names now, and no deployment has started since. Checks keep
no state of their own; when each App was last asked is what it recorded.

An App deploys the same way whatever asked: each ask queues the App's
deployment (`app.deploy`) under the App, or joins the one waiting there, and
the deployment holds the App's `#deploy` until its Relay says the build
ended. One of an App that follows its
[Kiln file](app-deployments.md#the-kiln-file) holds its `#config` and `#dns`
too, and applies the file under them. Its locks follow what was asked, so
what's asked while one waits is asked again to hold what the waiting one
does (`asWaiting`), in the step that joins it. See
[App deployments](app-deployments.md#how-deployments-queue).

A GitHub sync's run holds the sync's `#files`, and its `#settings`, target
and connection shared. See [GitHub sync](github-sync.md#when-a-sync-runs).

## Tracing and metrics

- **Spans.** `Operations.<name>` wraps a run, with `operation.id`,
  `operation.name`, `operation.initiator` (`person`, `system`),
  `operation.parent_id`, `operation.locks`, `operation.wait_ms`,
  `operation.outcome` and, when refused, `operation.blocked_by`. A run
  turned away before it starts, by `authorize` or by Hearth still starting,
  gets its outcome and metrics too, though it writes no audit event. Its
  children are `Operations.authorize` and the work's own spans. A durable
  run is `Operations.<name>` with `operation.durable`, linked to the
  `Operations.start` span of the request that started it; Effect's workflow
  engine adds a span per step.
- **Logs.** Every log line inside a run carries `operation.id` and
  `operation.name`.
- **Metrics.** `hearth.operation.duration` (by `operation.name` and
  `operation.outcome`) and `hearth.operation.wait.duration` (by
  `operation.name`) histograms, and `hearth.operation.refused` by
  `operation.name`. Durable operations add `hearth.operations.duration` and
  `hearth.operations.finished` by `operation.kind`.

## Adding an operation

1. Define it with `operation<Input>()({ ... })`, and run it from the
   server function's handler with `runOperationPromise`. Keep `run` to the
   feature's own logic.
2. Name every key it changes: a part (`#dns`) for a change to one part of a
   resource, the whole for a change to all of it. Declare on the outer
   operation every lock the work it reaches needs.
3. Make it durable only when it has steps that must survive a restart.
   Write each step so it's safe to run again.
4. Run Kiln's promise code from an operation through `promiseEffect`, so
   what it starts stays inside the operation. Pass it the person the
   operation runs for: it mustn't read the request's session itself.
   Ask a Relay as the operation's `subject` (`asking` gives the person and
   it), never as the person's ID: one run for a CLI credential names it
   (`cli/<credential>/<user>`), and the Relay's audit and Hearth's record
   the change as the CLI's. A durable operation runs as Hearth's own, with
   nothing of the request that started it, so it keeps what it needs to ask
   as whoever did: a deletion keeps the credential with who asked, and who
   kept the resource instead; a deployment keeps how its person asked
   beside who they are. Its steps name them to the Relay with
   `relayCommand`'s `subject`, read as each is sent. What Kiln asks for
   itself, as a push, a poll or an update of its own, names no one; what
   it does for an App's owner, as applying the Kiln file a deployment
   follows, runs as an operation of theirs and names them.
5. Every mutating server function runs an operation.
   `server/auth-coverage.test.ts` checks each `POST` server function reaches
   `runOperationPromise`, `startDurableOperation` or `queueDurableOperation`.
   A read is `GET`, unless its input is too large or too secret for a URL
   (`readsOverPost`); sessions, keystrokes and capability signing change
   nothing an operation orders (`notOperations`). Each exception gives its
   reason. The same test reads the CLI API's definition: every endpoint
   that isn't a `GET` must run an operation, unless it's in
   `cliEndpointsNotOperations`, as console input is.

For a step several features share that must not interleave with itself,
such as a DNS update, `inLanes(name, doing, locks, effect)` runs it as an
operation of whatever runs it.

## Configuration history

A rename or resource limit save records the changed fields under the same
operation ID as Activity. Hearth keeps a separate sequence for each resource,
Relay and settings section. The first entry and each subsequent block of 50
entries include the state before the block. Version zero is the original state.
History starts on the first tracked change and stays in Hearth's database,
independently of audit retention.

The Activity link on Info selects the instance and its Relay. The Configuration
toggle narrows the current Activity results to settings changes, including
changes without rollback. For older versions, the history menu beside Change
scope reads the selected instance's revisions directly. It works even when
the relevant audit events have dropped out of the results.

Only display names and numeric limits belong in these revisions. App configuration
and game server startup edits can put allowlisted categories and variable counts
in Activity. Keep variable names, values, command text, files and raw request
bodies out of both records.

Hearth commits local App and database renames with their revisions. For a
Relay write, Hearth stages the change under the operation lane and confirms it
after success. The next save checks any unfinished proposal against the state it
reads. Unconfirmed entries are hidden. If the current settings differ from the
last confirmed version, Hearth records the difference as an external change
at the time it was detected. A restore that discovers this difference stops
there so the person can review the new version and retry.

A restore selects fields from a historical version. Hearth derives their values,
checks the current version and live settings, then applies the change through
the same authorized operation as an ordinary edit. A restore appends a revision.
It keeps newer changes to other fields and leaves earlier versions available.

An instance reader can see its saved values. As in Activity, a game server
reader can see the author and source. App, database and Relay history hides
those details without Relay audit access. Opening Relay history itself takes
audit or configuration access.

Startup saves preserve the game server's current or pending numeric limits.
The separate startup limits permission check covers Brick templates and
their inputs. Changes outside the tracked operations, such as applying
service limits from a Kiln file, appear when Hearth next detects them.

### Extending history

A section defines its own field identities and maps them back to a validated
operation. Each change has a path, a before value and an after value. For App
limits, `web/cpuMillis` identifies the CPU limit for the service named `web`.
A null value means there is no limit. A snapshot contains the same paths and
values, so reading a version needs at most 50 changesets.

For future sections, use a stable identity such as an App port's public port
and protocol (`8080-tcp/containerPort`). A change of identity would remove
the old entry and add a new one together. Only support partial restores where
the existing operation can safely apply and validate the selection.

For environments and startup variables, the only stored detail today is a
count such as `{"fields":[],"variables":2}` in the audit event. Such an event
has no restorable fields. Restoring secret values would require separately
protected versioned secrets with explicit access and retention rules.
