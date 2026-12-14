## Move to another Relay

```sh
kiln move <id> <relay-id>                # waits until it ends
kiln move <id> <relay-id> --name "web 2" # the copy's name there
kiln database move <id> <relay-id> --writers-stopped
kiln move <id> <relay-id> --no-wait      # starts it and returns
kiln app move <id> <relay-id> --timeout 2h
kiln moves info <migration-id>
kiln moves cancel <migration-id>
```

A database is copied while it runs, so **stop what writes to it before
moving it** (stop the App that uses it, say): what's written to the old one
after its copy starts isn't carried.

`move` moves a game server, an App or a database to another Relay, as
Hearth's Move dialog does with nothing in it changed: the Relay by its
12-character ID (`kiln relays list`), the copy under the same name unless
`--name` gives another. A move makes a copy with a **new ID**: it stops the
old one, copies its data and hands the copy the old one's domains, access,
linked backups, schedules and activity, each where the caller may. An App's
copy is deployed there first when the old one runs and uses no database;
otherwise it isn't, and a `Note:` says to deploy it (`kiln deploy <new-id>`)
once its settings are checked, such as which database it connects to.
The old one stays where it was, stopped, with its ID; delete it with
`kiln delete` once the copy works. A move never deletes it.

Use the migration ID shown at the start or in the JSON response to check
progress or request cancellation. A cancellation request can arrive too
late. Each `kiln moves info <migration-id>` checks once. Repeat until the
move is completed, cancelled or failed. Inspect both instances before
restarting either one.

For databases, stop all writers first and pass `--writers-stopped` to
confirm. Kiln cannot freeze writes. Keep writers stopped through cutover.
Redis and Valkey also require `--allow-empty` because the new database
will have no data. Obtain explicit agreement before accepting an empty copy.

Hearth checks everything before anything stops: an unknown Relay
(`not_found`), the Relay it is on already, a Relay the caller can't create
it on (`not_found`, as an unknown or paused Relay is), a name taken there, a Relay without room for its limits
or data, or one the data can't be sent to are refused (exit 1, or 4), and
nothing changes. A tunnel or a Relay's ID is refused: neither moves.

It waits by default, drawing each step on a terminal (creating the copy,
stopping the old one, copying its data with its progress, starting it,
handing over), then prints `Moved web to new. Its new ID is
c5e7a19d03f2.` and where the old one stays. Any `Note:` the dialog would
show is printed on stderr as the move starts, before it is waited for (a
database's copy holds only what was in it when the copy started, so stop
what writes to it first; a database's copy has its own password and hostname, what
connects to it stays on the old Relay, domains whose DNS you keep yourself,
schedules that stay, and domains that stay with the old one when the caller
may not change its network). A database whose engine Kiln can't dump
(Redis, Valkey) is copied **empty**: the old one, stopped, still holds its
only data, so the CLI says so and offers `kiln power <old-id> start`
instead of `kiln delete`, and `--json` has `emptyCopy: true`. A move that fails or is cancelled exits 1
(`move_failed` or `move_cancelled`) with Hearth's reason on stderr, and the
hint identifies both sides. Check both before restarting or deleting
either. The destination may already own App storage even if deployment
failed. `--timeout` stops only the waiting, exiting 6; the move goes on
in the background, and so it does when the CLI is interrupted. `--no-wait`
returns once it starts, with the new ID it will have. `--json` prints the
move as it ended (`state`, `step`, `source`, `destination`, `error`,
`emptyCopy`, `notes`). Moving takes what moving takes in Hearth: copying the instance,
creating its kind on the new Relay, and stopping it.
