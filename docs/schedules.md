# Schedules

A schedule runs an ordered list of steps on a cron timetable, on any number
of game servers, databases, and Apps, on Kiln volumes, which it backs up,
and on Kiln itself for its own backups. People make and edit them under **Automations → Schedules**.
Each row shows the next run and **History** shows past results. Hearth
keeps each schedule and sends every Relay the part that runs there; the
Relay runs it on its own clock, so schedules keep running while Hearth is
away.

## What a schedule holds

A name, a cron expression, its targets, up to 32 steps, whether it's
enabled, and **Continue on failure**. Cron takes five fields, or `hourly`,
`daily`, `weekly`, or `monthly`, which Hearth saves as their five-field
forms. A schedule has up to 2,000 targets, and each step can be limited to
some of them.

The target picker is the one New Backup draws
(`apps/web/src/components/target-picker.tsx`): the same rows, groups, and
summary of what is chosen. What differs is what it's given: here an App is
a target itself, where New Backup's App row stands for its volumes. It
lists each group of instances as a row that ticks its members: a quick way
to choose them, and no more. The schedule keeps those members, each a
target of its own, and nothing of the group, so it goes on naming them
whatever becomes of the group, and names no instance that joins it later.
A group is only offered whole: one with a member that can't be chosen, or
that this person can't see, is listed and can't be picked. An App among the
members is still backed up as whatever volumes it uses when the step runs.
A target that's gone stays listed while the schedule names it, so it can be
taken off.

The picker lists each Kiln volume as its Relay does now, asked only while
the editor is open, so a Relay that's away offers none of its volumes; one
the schedule already names keeps its saved name. Adding a volume takes its
Relay online, which says it exists and what it's called.

Steps, each run on every target it supports:

- **Command**: on a game server, typed into its console; on a database, run
  with `sh -c` in its container; on an App, the same in the service the step
  names for it. Hearth asks the App's Relay for its services when the
  schedule is saved.
- **Power**: start, stop, restart, or kill a game server, database, or App.
- **Backup**: a full backup of any target, to the Relay or an S3
  destination, or an incremental one of a game server. An App's backs up every
  volume it uses, and a volume's is of that volume, live or stopped:
  stopped, it stops every App that uses what it backs up, and a database
  beside them is dumped while they're stopped. A volume named beside an App
  that uses it is backed up once, with that App. Kiln's is a platform
  bundle. See [Backups](backups.md#scheduled-backups) for how
  scheduled backups are admitted, named, and cataloged.
- **Wait**: pauses the whole sequence, from milliseconds to days.

**All instances** is one target for every game server, database and App on
every Relay, as they are when the step runs, so it names no instance and
takes in ones made later. Only platform administrators can choose it, and
only **Check for updates** runs on it.

A step on a target it doesn't support, such as a command on Kiln, power on
a volume, or an incremental backup of a database, is recorded as
`skipped_unsupported`; one
limited to other targets as `skipped_policy`. Neither fails the target. A
command or kill reaches a database or App only when the step names it among
its targets, which the editor does when one is selected.

## Who may do what

Schedule permissions are checked on every target a schedule has, through a
grant on its Relay or on the target itself; see
[Access control](access-control.md) for how grants work. Only platform
administrators may schedule Kiln's backups.

- Seeing a schedule takes `schedule.read` on all of its targets.
- Creating one takes `schedule.create`, and each step's own permission on
  each target it reaches: `instance.console.write` for a game server's
  command, and `instance.terminal` for a database's or an App's, which run
  in a shell in its container; `instance.power.<action>` for power,
  whatever the kind;
  `backup.create` for a backup, or `instance.files.read` for an App's. A
  volume, shared by design, takes each of these on its Relay, as backing it
  up by hand does.
- Editing takes `schedule.update` and every step permission of both the
  stored schedule and the new one, so removing a step nobody let you run
  doesn't let you edit around it. An edit made after someone else's is
  refused; refresh and try again.
- Deleting takes `schedule.delete` on every target and no step permission,
  so someone allowed to stop a schedule can do so without being able to run
  what it does.
- **Run now** takes `schedule.execute` and every step permission.

A schedule belongs to whoever created it, and its backups run as theirs
whoever last edited it. A personal S3 destination must be the owner's, and
whoever saves the schedule must own it too or hold
`platform.backups.manage-storage`; it also takes
`backup.download` on each target backed up there. A stopped App or volume backup
stops and starts every App using what it backs up, so saving one
takes `instance.power.stop` on each; the Relay must be online to say which Apps
those are, unless the schedule already had that step.

## When what it targets moves

A move ([Moving and duplicating](resource-migrations.md)) points each schedule
that names the old game server, database or App at its copy, in its targets
and in every step that named it. It's an edit, so it takes what saving it by
hand does, of whoever moved it: `schedule.update` and every step's permission
on all its targets and on the copy, its backup destinations, and stopping what
its stopped backups stop. One they can't save that way stays on the old one,
and the dialog says so, but for that last part, which takes asking the Relays. Its owner, times and
steps don't change; a command goes on naming its App's service, which is
checked as it runs, since a copy may not be deployed yet. Both Relays are sent it in the background, once the copy
is ready. A volume's schedules stay with it, since what uses it does.

## Where it runs

Saving, deleting and running a schedule are operations on its
`schedule:<id>` lane ([Hearth operations](hearth-operations.md)): saves
wait for each other and for a **Run now** being sent, and a deletion turns
away either while it runs.

Saving a schedule raises its revision and sends each Relay with a target
the schedule's steps and that Relay's targets, with each backup step already
admitted per target. Relays it no longer reaches, and every Relay when it's
deleted, are sent its removal. A Relay keeps the newest revision it has
been sent and ignores an older one that arrives late; a removal leaves a
tombstone so a late send can't bring it back. Hearth shows each Relay's
part as pending, applied, or failed with its error, and the next run the
Relay reports.

Whenever Hearth lists schedules for someone, at most once a minute, it asks
each Relay what it holds and what it has run, and sends again any part the
Relay is missing or holds an older version of; the backup sweep does the
same every ten minutes. Until a change arrives, the Relay runs what it last
had, so a change made while a Relay is unreachable, a deletion included,
takes effect when it's back. An incremental backup step carries its
repository's keys and password, which the Relay keeps with the schedule so
its backups run without Hearth. A full backup step to a bucket carries
nothing of the bucket: Hearth takes each one when the Relay says it is due
(see [Backups](backups.md#scheduled-backups)).

Schedules are saved and run in UTC, whatever the Relay's own `TZ`. Hearth
shows their times in each viewer's browser time zone. The editor's Hourly,
Daily, Weekly and Monthly presets take a local time and save the UTC cron it
matches that day, so the local time moves an hour when daylight saving
starts or ends. A custom cron is written in UTC. A Monthly preset offers days
1 to 28, and refuses a local time whose UTC day falls outside them.

A fresh installation starts with a daily **Kiln backups** schedule; see
[Kiln's own backups](backups.md#kilns-own-backups).

## How an occurrence runs

A Relay checks every second for schedules that are due and runs up to 32
occurrences at once; more wait for a free one. Each step runs on all of the
Relay's targets, eight at a time, before the next step starts, so a slow
backup on one game server holds back the next step on the others. Relays
don't wait for each other: each runs its own targets.

Every step is an ordinary Relay operation in the
[operation lanes](relay-operations.md#schedules): Command and Power steps
take the locks the same request from Hearth would, so they wait behind
conflicting work and later work waits for them, and a Backup step joins the
Relay's backup queue as a manual backup does and waits up to six hours for
it to finish. Before any step runs, the Relay notes each target's
power intent. A later power step gives way, recorded as `not_run`, if
someone has changed the target's power or replaced it since, so a schedule's
Start can't undo a Stop someone made during its Wait. A step is also
`not_run` while the Relay is paused, when the target is being deleted, or
when Hearth refused the backup as it would a manual one.

A schedule that sends commands or changes power reserves its targets for the
whole occurrence, Waits included. When a target is still running another such
occurrence, of this schedule or any other, it's recorded as `skipped_overlap`
for this one and the other targets run. A schedule of only backups and Waits
changes nothing on its targets, so it skips one only while its own last
occurrence is still running there; the backups take their turns in the queue.

When two schedules ask for the same backup, one is made and both report how it
went ([Backups that overlap](backups.md#backups-that-overlap)). A step waits
for one already queued, or already running if it started once the step was
due: when the occurrence was scheduled, or when the step before it ended, if
that wasn't a backup. So a schedule that stops a game server before backing it
up never reports a backup begun while it was running. If someone cancels a
backup two schedules wait for, the one that queued it reports it cancelled and
the other makes its own. One that runs out of time fails both.

Backups taken together while Apps are stopped agree only with each other, so a
step shares all of them or none, for all its targets. It takes them as shared
only once every one has ended, and makes a whole batch of its own if any was
cancelled.

A failed step stops that target's later steps, which are recorded as
`not_run`. With **Continue on failure** on, they run anyway, and the target
keeps its first failure as its error. A target that no longer exists has
every step recorded as `skipped_missing` and fails. A Wait runs once for the
occurrence, unless no target can continue.

## Commands in containers

A database's or App's command runs as a one-off Docker exec in the current
container, in the resource's lifecycle lane, so it waits for power changes
and deployments and they wait for it. It has 10 minutes to exit, and the step
keeps its exit code and the last 4 KiB of its output; a non-zero code fails
the step. A missing or stopped container, a service a deployment has since
renamed or removed, or a container without `sh` fails the step without
running the command.

A command is never run twice. Its step is recorded as unknown before it's
sent, and the command isn't sent unless that record is written. A command
that outlives its timeout, loses Docker's stream, or is cut short by a Relay
restart stays `unknown` and is not retried; the target fails, or is
`interrupted` after a restart. Commands run only in schedules; running one
by hand is what the terminal is for.

## Results

Each target finishes as `succeeded`, `noop` (nothing ran), `failed`,
`interrupted`, or `skipped_overlap`. The occurrence is `succeeded`, `noop`,
`partial` when some targets failed, or `failed` when all did. A step
recorded as `not_run` or skipped doesn't fail its target.

A schedule of backup steps alone carries on after its Relay restarts: each
backup has an ID of its own, so asking for it again finds the one the Relay
requeued, and the occurrence ends as its backups do. For a full backup to a
bucket the Relay waits up to 3 minutes for Hearth to reconnect, then asks it
again. An occurrence with any other step, or whose schedule was saved since,
is `interrupted` and never runs again, since a command or power change may
have gone through.

Occurrences that fell due while a Relay was down are not caught up: on
start it records one `missed` run per schedule and runs the next one on
time. Occurrences running when the Relay stopped are marked `interrupted`
and never run again, keeping what they had recorded of their commands.

Hearth collects runs when it lists schedules, as above, right after **Run
now**, and once a minute those a Relay has recorded since the last it has, so a
failed one [opens an alert](alerts.md) without anyone opening the page. While a Relay
is unreachable, Hearth keeps the last next run and history it had, and records
nothing as failed. It keeps the latest 1,000 finished runs of each schedule on
each Relay.

## Run now

**Run now** asks every Relay with a target to run the schedule at once, even
when it's disabled, and reports how many started. A Relay refuses when it
doesn't hold the schedule's current revision or is already running 32
occurrences. A manual run is reserved, ordered, and recorded as a scheduled
one is.

## Storage

- Hearth: `schedule` (with `created_by`, its owner), `schedule_action`,
  `schedule_target`, `schedule_deployment` (per Relay: the revision and
  generation sent and acknowledged, status, error, next run), and
  `schedule_run`, the runs collected from Relays.
- Relay SQLite: `relay_schedules`, what Hearth last sent;
  `relay_schedule_tombstones`; and `relay_schedule_runs`, the 1,000 most
  recently finished runs.

## Live tag targets

Hearth stores the selector in `schedule_tag` and its current matches in
`schedule_target`. A direct selection wins over a derived one. Removing a
tag recomputes the union for the changed instances. Live local backups, starts, stops, restarts and waits can follow tags. Adding a target checks that the
owner is still an active administrator.

Membership, the concrete target set, revision and pending deliveries commit
together. A Relay still receives an ordinary projection or a removal. An
empty selection waits in Hearth, including after the last target is deleted.
A disconnected Relay applies its last projection until it reconnects.

### Kiln's tag schedules

Every installation, new or one that updates, starts with four tags, each
with an ordinary schedule that follows it. Nothing is tagged, so each waits
for its first match: tagging an instance is all it takes.

| Tag              | Schedule       | Does              | When               |
| ---------------- | -------------- | ----------------- | ------------------ |
| `backup:hourly`  | Hourly backups | Live local backup | Every hour at :30  |
| `backup:daily`   | Daily backups  | Live local backup | Daily, 02:00 UTC   |
| `backup:weekly`  | Weekly backups | Live local backup | Sundays, 04:00 UTC |
| `restart:weekly` | Weekly restart | Restart           | Sundays, 05:00 UTC |

Migration 130 marks the installation, and the backup maintenance sweep adds
them once there's an active administrator to own them, which a schedule
following a tag needs. A tag whose name is already taken is left as it is,
with no schedule added for it. The mark is then cleared, so renaming,
changing or deleting any of them sticks. The three backup schedules start with incremental local backups.
Their tags supply [retention defaults](backups.md#tag-retention) of 30 backups,
100 GiB and 30 days. The restart tag has no backup policy.

## Choosing an execution site

Each schedule has one clock. Relay actions keep running independently while
Hearth is away. Actions that need platform credentials or coordinate several
Relays run on Hearth. Wait follows either clock. A single list cannot mix
Relay actions with Hearth actions. Both the editor and the save operation
check this restriction. A change of clock withdraws the old projections.

Hearth keeps its next occurrence on the schedule row. It advances the clock
and inserts a running history entry in one transaction, also checking for
an overlapping run. A late occurrence (one minute or more) or an overlap is
marked missed. An interrupted run is never replayed on startup. Each step
checks the stored revision, the owner's current account and grants before
entering its operation. Run now also checks the caller's permissions.
Hearth waits for busy resources as it does for other scheduled work. A
Hearth restart interrupts any wait, including a wait for a child schedule.
Adding a schedule leaves existing automatic checks and timers in place.

**Deploy** uses the current settings for each selected App, game server or
database. It queues an App deployment or redeploys the instance in place.
It requires the same deploy permission as a manual deployment.

**Check for updates** checks the release feed once for Kiln (Hearth and
all Relays together) or checks the selected instances. It does not install a
Kiln release. Instance update policies, including automatic updates, still
apply.

**Security scan** requests a scan using the existing security scanner. Select
an instance, a Relay and its images, or Kiln to scan everything. The scanner
respects its pause setting. Schedule history records the request, with
findings in Security. Choose **Configure Security Scan** to refresh a Relay's
host software inventory, refresh inventories across Kiln, or check for
a new vulnerability database. Only administrators can target Kiln or
refresh its vulnerability database. New inventories are matched as usual,
and a new database triggers another match of all inventories.

**Docker cleanup** waits for each selected Relay to apply its automatic
cleanup policy. It keeps the grace period and cache limits, leaves manual
destructive options off, and does not replace the Relay’s own timer.
Choose **Configure Docker Cleanup** to limit a pass to unused managed
images, old App deployments or build cache, and optionally require a
minimum disk usage. Cache trimming still requires the Relay's permission
and disk pressure. Custom passes leave stopped containers alone.

**Sync** uses an existing GitHub sync and its saved destination. Select Kiln
and choose a sync in the action row. Administrators can queue it on a timer
in addition to its existing triggers. The Sync page tracks the transfer.

**Run schedule** starts an existing schedule and waits for the exact runs it
started, including on multiple Relays. It requires an administrator and the
Kiln target. A missed, overlapping, partial or failed child fails this step.
The editor rejects circular references. Use this step to coordinate a
Relay-owned schedule from a Hearth schedule. If a Relay disconnects after
starting a run, Hearth retries status checks for up to five minutes without
starting the child again.

**Update Kiln** must be the last step. If another schedule calls it, that
call must also be last, all the way up the chain. It requires a platform
administrator, a supported release build, and an eligible installation.
It checks enabled Relays, pins the newest release on the channel Kiln
follows (`:latest` or `:latest-nightly`), and submits a durable update.
Success means the updater accepted the work. Check Updates for rollout
progress.
If Hearth is being replaced, its new process must report the pinned version
before the remaining Relays can update. The plan expires after 30 minutes.

## Kiln automations

Kiln runs some of its own maintenance as ordinary schedules, marked **Kiln
automation** in Automations → Schedules. Each uses the same actions and
targets you can choose, runs through the same clock and keeps the same
history. The Kiln button beside the search hides them from the list, in
that browser, until it's pressed again. Hearth creates them once the Relay
on Kiln's host is connected, or
when Hearth runs apart from every Relay, on the first enabled Relay. It puts
back what they do and target if that changes, for example when their Relay
is deleted.

Deleting a Relay deletes the schedules that target only its instances and
no tag. A schedule that keeps other targets stops naming the deleted ones in
its steps. **All instances** isn't any one Relay's: it's kept where Kiln's
automations are, and moves with them, or to another enabled Relay when its
Relay is deleted.

Administrators open one in the schedule editor like any other. Only its
timing can change, within the bounds shown under it, and it must repeat
every week: no month, day of the month or `H`. It can be turned off and on
again. It can't be deleted, but it can be run now, duplicated into an
ordinary schedule, or run by another schedule's **Run schedule** step.
Hearth puts back what it does and targets, but leaves it off when someone
turned it off. A Kiln automation acts as
Hearth rather than as any one administrator, so it keeps running when people
leave. After downtime, its one overdue occurrence runs late instead of being
missed, except for Update Kiln, which waits for its next time so an update
never lands outside the window people chose. Hearth keeps its latest 50
runs, apart from the latest 1,000 runs of everyone else's schedules.

| Automation                     | Does                                   | Default          | Bounds              |
| ------------------------------ | -------------------------------------- | ---------------- | ------------------- |
| Kiln release checks            | Check for updates on Kiln              | Every 15 minutes | 15 minutes to a day |
| Update Kiln                    | Update Kiln on Kiln                    | Daily, 00:30 UTC | A day to a week     |
| Instance update checks         | Check for updates on All instances     | Every hour       | An hour to a day    |
| Security inventory             | Refresh software inventory on Kiln     | Daily, 02:30 UTC | 6 hours to a day    |
| Vulnerability database refresh | Refresh vulnerability database on Kiln | Every 6 hours    | An hour to a day    |

**Kiln release checks** refreshes the release feed and tells
administrators of a newer stable release. **Update Kiln** installs a newer
release on the channel Kiln follows on Hearth and every Relay; see
[Versioning and updates](versioning-and-updates.md).
**Instance update checks** asks every Relay Hearth reaches about each
instance that checks for updates, waiting for one still connecting after
Hearth starts; see [Instance updates](instance-updates.md#checks).
The security automations ask the scanner for a new host inventory on every
Relay and for new vulnerability data; see [Security](security.md). While
scans are paused they do nothing.
