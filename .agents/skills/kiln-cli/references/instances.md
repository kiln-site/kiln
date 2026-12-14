## Resolve an instance

Discover targets instead of guessing identifiers:

```sh
kiln list
kiln list --kind database --relay <relay-id>
kiln servers list
```

`kiln list` shows every instance you can see, of every kind, with a `KIND`
column; `kiln servers list`, `kiln apps list`, `kiln databases list` and
`kiln tunnels list` show one kind. Copy the value from the `ID` column: the
instance's ID, 12 lowercase hex characters. Every instance command takes it
alone:

```text
<instance-id>
```

Instance IDs are unique across every Relay, so Hearth finds the Relay that
runs the instance itself. Don't pass a Relay ID with it, part of an ID, or the
display name; anything but a full ID is refused before any request.

In `kiln list`, `unknown` (`state: null` in JSON) means Hearth has no
current report for that instance. This can happen while its Relay
reconnects after a restart. Check again with `kiln list --relay <relay-id>`
before deciding whether to take a power action.

Generic verbs take any instance's ID: `kiln info`, `power`, `deploy`,
`rename`, `limits`, `move`, `delete`, `logs`, `console`, `files` and `ports`. The
kind nouns are the same verbs with the kind checked: `kiln server info <id>`,
`kiln app deploy <id>`, `kiln database limits <id> ...`, `kiln app ports
list <id>`. An ID of another kind is refused (`not_found`), saying what it
is. `kiln servers create`, `kiln apps create` and `kiln databases create`
make one of each kind. A game server has commands no other kind has:
`kiln server brick`, `kiln server startup` and `kiln server console`; a
game server and an App have `ports`; a database has
`kiln database connections`, `connect`, `disconnect`, `import` and `query`.
`kiln domains` takes any instance's ID that has domains: a game server's,
an App's or a database's.

## Inspect an instance

Inspect safe metadata, limits, state, and current resource usage:

```sh
kiln info <id>
kiln server info <id>
```

`kiln info` shows any kind: a game server (its limits and its CPU, memory
and disk usage), an App (its deployment and containers, a queued deployment
not started yet, each service's saved limits, the volumes it uses with their
sizes, and for one that deploys from a repository, the repository, its
branch, the file it builds and whether each push deploys), a database (its
engine, limits and its data volume's size once its Relay has measured it),
a tunnel (its domains and gateways), or a gateway.

For an App, use `kiln info <id> --json` or `kiln app config <id> --json`
to check what deployed. Read `deployed.commitSha` for the full Git revision
and `deployed.images[]` for each container's service, image reference
(`image`), Docker image ID (`imageId`), registry digest (`imageDigest`) and
`running` flag. A local Dockerfile build can have an image ID and no
registry digest. A missing value is null. If `deployed` is null, Kiln
couldn't confirm a deployment against the Relay's containers.

The `deployment` in `info` describes the Relay's latest attempt. Its
`commitSha` can differ from the deployed commit after a failure or during a
rollout. The saved branch and image can also change before a deploy.

Every kind shows its page in Hearth as `Panel: <url>`, and `--json` answers
it as `panelUrl`: the profile's Hearth URL with `/server/<id>`, `/app/<id>`,
`/db/<id>` or `/tunnel/<id>` (a gateway's tunnel). Hearth also opens any
instance's page from `<hearth>/<id>` or a guessed path such as
`<hearth>/apps/<id>`.

A game server, an App or a database also lists its domains, one line each,
such as `play.example.com (primary, join)`; `kiln domains list` has the
detail. `--json` answers `domains` null when they couldn't be read. A game
server, an App or a database in a group shows `Group: <name> (<group-id>)`, and
`--json` answers it as `group` (`{ id, name }`, or null for none). An App's volumes are
`unknown` when its Relay can't say; `kiln mounts list <app-id>` shows where
each is mounted, and `kiln volumes info` one volume.

A game server or a database shows the Brick it was made from: `Brick: <id>`
and `Brick source: <url>`, the URL it was read from, which names the commit
Kiln's catalog was at then; `--json` answers them as `brickId` and
`brickSource` (null for one read from the Relay's disk, or a database made
before Bricks). The same Brick at a later commit of its catalog is still that
Brick, so a move or a version change finds it.

The response omits Brick variables, container identifiers, internal paths,
and secrets. For custom Brick sources, credentials, query parameters, and
fragments are removed from the displayed URL.

## Change any instance

These verbs take any instance's ID, and each is also under its kind's noun
(`kiln server power <id> ...`, `kiln app deploy <id>`,
`kiln database limits <id> ...`), which checks the kind first. A kind
without the verb is refused by Hearth, which says what it lacks (exit 1):

```sh
kiln power <id> start
kiln power <id> stop
kiln power <id> restart
kiln power <id> kill
kiln deploy <id>
kiln deploy <id> --no-cache
kiln rename <id> "New name"
kiln limits <id> --memory 6GiB --cpu 2
kiln limits <id> --disk none
kiln limits <app-id> --service web --memory 1GiB
```

`kiln power <id> <action> --wait [--timeout 10m]` waits until it took
effect: `start` and `restart` until it is running (a restart, a new run),
`stop` and `kill` until stopped. It exits as `kiln wait` does (below), and
`--json` adds the reached `status`. `--timeout` covers only the wait: an
action whose wait timed out was still sent, and may yet take effect. Prefer
it to `power` followed by `wait`, which can return at once on the state from
before the request.

Treat `kill` as destructive and reserve it for an explicit request or an
instance that cannot stop normally. Each prints the instance's name and its
state, beside what it was asked to be where that differs, such as
`Stop requested for Survival. State: failed (desired stopped).` A tunnel's
`power` or `deploy` lists how it went on each gateway, and exits 1
(`gateway_failed`, after the answer) when it failed on any. `deploy`
pulls a game server's or a database's image anew and replaces its container,
leaving it running or stopped as it was asked to be; an App's deployment is
queued and follows on its own, and `--no-cache` rebuilds every layer.
Hearth keeps one waiting deployment per App. If a deployment
is still queued, a manual `kiln deploy` updates that request. If a deploy
is already running, it continues and the latest request runs next.

`limits` changes only the limits it names; at least one of `--memory`,
`--cpu` (cores, such as `1.5`) or `--disk` is required, and `none` removes
that limit. Memory limits must be at least `64MiB` (`4G` means `4GiB`), CPU
limits at least `0.1` cores, disk limits at least `0.1GiB`. A game server
takes new limits the next time it starts; `kiln info` shows the ones saved.
An App's limits are each of its services' memory and CPU: name the service
with `--service` when it has more than one, and Hearth names them when it
isn't said. Changing limits needs `instance.limits.write`. More than the
node can give is refused as `invalid_request`, with what it has available
in the message.

A game server's name is at most 32 characters; other kinds say what a name of
theirs may be when they refuse one.

Permanently delete an instance and its data only after verifying the full
target:

```sh
kiln delete <id> --confirm <name> --storage <local|destination-id>
kiln delete <id> --confirm <name> --no-backup
kiln server delete <id> --confirm <name> --storage local
```

`--confirm` takes the instance's name exactly as `kiln info <id>` shows it,
the same confirmation Hearth asks for. Then either `--storage`, where the
final backup goes (`local` for the Relay, or a destination's 12-character
ID), or `--no-backup` to delete it without one; one of them is required.
A final backup is never skipped: Hearth refuses one it can't take, saying
why, and deletes nothing. An App has none (its data is on its volumes), nor
does a database whose engine has no dumps (Redis, Valkey) or that its Relay
holds nothing of; delete those with `--no-backup`.
These are checked before anything is sent. The CLI then asks for the account
password without echoing it; pipe it with `--password-stdin` when there's no
terminal (`--password-stdin` is refused when standard input is a terminal,
which would show the password). With `--json` there is no prompt:
`--password-stdin` is required, or the command is refused (exit 2) before
anything is asked or sent. A wrong name or password deletes nothing (exit 4). After five
wrong passwords in 15 minutes, the account's password checks are refused
(`rate_limited`) until the oldest ages out; don't retry in a loop. Deletion
requires full CLI access and `instance.delete`, plus `backup.create` for a
final backup: the instance is frozen and backed up in full first, then
deleted. A deletion that outlasts Hearth's wait goes on in the background:
the CLI says so and exits 0, and the instance's page in Hearth shows how it
ends. One that stops, such as when the final backup fails, deletes nothing
and shows on that page, to try again or keep it.

## Wait for or watch an instance

```sh
kiln wait <id>                          # until it is running
kiln wait <id> --state stopped --timeout 2m
kiln server wait <id>
kiln watch <id>                         # one line per change, until interrupted
```

For an App, `--json` shows `pendingDeployment` while Hearth has a deployment
queued (`queued`) or in progress (`started`). Both can be true. While the
Relay still reports a previous result, `deployment` is null and the App
shows `starting`, even if its old containers are running.

`wait` blocks until the instance reaches `--state` (`running`, the
default, or `stopped`) and prints `Survival is running.` (or its status
with `--json`). You can run `kiln app wait <id>` immediately after
`kiln deploy <id>`. While Hearth has a deployment queued or in progress,
the previous run cannot end the wait. An App can still be `running` after a
failed deployment if the old containers stayed up. Check `deployment.state`
in `kiln info <id> --json` to confirm success, and check each service if
they must all be running. A game server is `running` once
its Brick's ready line (such as Paper's `Done (`) appeared or its health
check passed, or after two minutes without either. `--timeout` defaults to 10m. It exits 1
(`instance_failed`) when the instance fails instead and 6 (`timeout`) with
the last state seen, and reconnects on its own when the stream drops.

`watch` prints a line for each change of state, deployment or containers,
such as `10:42:07  starting: Waiting for readiness`, and `--json` prints each
status as one JSON line, with `state` null while its Relay can't say. Both
work for every kind but a tunnel (follow a gateway); a gateway is read from
its own Relay.

## Groups

A group keeps game servers, Apps and databases together, on any Relay: a
Brick makes one for an App and its database, or you make one. An instance
is in one group at most, so one put in a group leaves any group it was in,
and a group ends when its last member leaves. Members are named by their
instance IDs alone; a group by its own 12-character ID.

```sh
kiln groups list
kiln group info <group-id>
kiln group create "Survival" <server-id> <database-id>
kiln group add <group-id> <instance-id>...
kiln group remove <group-id> <instance-id>
kiln group split <group-id> <instance-id>... --name "Staging"
kiln group rename <group-id> "New name"
kiln group delete <group-id> --confirm "<group name>"
kiln group delete <group-id> --confirm "<group name>" --delete <instance-id>
```

`groups list` shows each group with a member you may read, and how many
members it has, with how many you may not see. `group info` lists the
members you may read (kind, name, Relay ID and ID) and, for a group a Brick
made, the Brick's address without credentials, query or fragment. `--json`
adds `canRename` and `canDelete`, and each member's `canRemove`. A group
none of whose members you may read is `not_found`.

`create`, `add`, `split` take up to 64 instance IDs at a time, and each
answers with the group after the change. Grouping an instance takes the
permission that renames it (`instance.configuration.write` for a game
server, `app.manage` for an App, `database.delete` for a database), so
each needs that for every instance it names, and `remove` for the one it
takes out. `rename` takes it for every member. A tunnel, a gateway or a
Relay is refused: only game servers, Apps and databases join a group.
`split` moves some members into a new group named by `--name`; what a
Brick that made the group keeps stays with the old one, and moving every
member ends it. Group names are 1 to 120 characters.

`delete` asks the group's name with `--confirm`, exactly as `group info`
shows it, and the account password as `kiln delete` does (prompted without
echo, or `--password-stdin`; with `--json`, `--password-stdin` is
required). Its members stay, in no group, except each named with
`--delete` (repeatable), which is permanently deleted with it without a
final backup; their deletions go on in the background, each shown on its
page in Hearth. It takes the delete permission of every member. An ID
that isn't a member you can see is refused (`invalid_request`) before
anything is deleted. A wrong name or password deletes nothing (exit 4).

All changes need a full-access credential.
