## Backups

Discover every server, database, and platform target that the active account
can back up:

```sh
kiln backups targets
```

Volumes and Apps aren't listed there; `kiln volumes list <relay-id>` and
`kiln apps list` name them.

List visible backups, newest first, and copy the complete UUID from the
`ID` column. Narrow the list as the Backups page does: an ID lists a game
server's or database's backups, a Relay's lists its Kiln platform's, and an
App's lists those of the volumes it uses. `--volume` with a Relay's or an
App's ID lists one volume's, named by its ID or by a name only one of its
volumes has. With a Relay's ID, a volume's ID also finds a deleted volume's
backups; with an App's, only a volume it uses counts.
`--kind server|database|platform|volume` lists every backup of a kind, and
can't be given with an ID. `--status active|available|failed` and `--search <text>` (a
backup's name or ID, its target's name or ID, or its Relay's) narrow any of
them. `--limit` caps how many are read, 50 by default and at most 1,000.

```sh
kiln backups list --limit 200
kiln backups list <server-id> --status available
kiln backups list <app-id>
kiln backups list <relay-id> --volume uploads
kiln backups list --kind database --status failed
```

The `TARGET` column is `kind:id`: `instance`, `database`, `platform`, `app`
(an App's folder), or `volume`, whose ID is a Kiln volume's or
`<App ID>/<name>` for one an App's Compose project declares, up to 200
characters.

The `DEST` column consolidates the logical backup's destinations, such as
`local+s3`; it does not repeat a backup once per destination. The `MODE`
column is `incremental` (restic snapshots) or `full` (portable zip archives,
or gzipped tar archives for Apps and volumes). Below the table, each backup
whose latest finished task reports an error gets a line with the reason.
When the cause is known, such as a storage provider's cap being reached, the
line says what happened and where to fix it, followed by the Relay's own
message.

Create a manual backup with a reference from `backups targets`: a game
server's or database's ID, or for the platform, its Relay's ID. Without
`--mode`, a target gets its usual backup: incremental restic snapshots for
servers and databases, stored on the Relay or an S3 destination. Pass
`--mode full` for a portable zip, or a database's gzipped dump. The
platform's backups are always full. `--storage` is required, and takes
`local` for the Relay or a destination's 12-character ID. A backup without
`--name` is named `CLI backup`. Hearth refuses an ID of another kind than
the command names, saying which kind it is.

A volume is backed up by its Relay's ID, or an App's that uses it, and its
ID or name, as `kiln volumes list` shows them. An App is backed up as each
volume it uses, a backup of its own, as its scheduled backup takes them;
the answer lists every backup ID. Hearth refuses an App's backup while its
Relay doesn't know yet which volumes it uses, or while a volume its
settings mount is missing on its Relay, rather than leave that data out.
`--stopped`, for a volume or an App, stops every App that uses what's
backed up while it's read and starts them again; it needs permission to
stop each. Without it, a volume is read live. Neither backs up an App's
settings, which stay in Hearth.

```sh
kiln backups create server <instance-id> --storage local --name "Before update"
kiln backups create server <instance-id> --storage <destination-id>
kiln backups create server <instance-id> --mode full --storage local
kiln backups create database <database-id> --storage local --name "Before migration"
kiln backups create platform <relay-id> --storage local --name "Before Hearth update"
kiln backups create volume <relay-id> uploads --storage local
kiln backups create app <app-id> --storage local --stopped
```

Hearth reconciles its backup list with a Relay when it connects. To do it
now, cataloging what the Relays hold and sending them what they haven't
taken:

```sh
kiln backups sync
```

Restore a game server, database or volume backup by UUID, including
incremental snapshots. A full safety backup is created first, on the Relay,
unless explicitly disabled. Game servers must be stopped; managed databases
remain online for their logical import:

```sh
kiln backup restore <backup-id>
kiln backup restore <backup-id> --no-safety-backup
kiln backup restore <backup-id> --to <instance-id>
```

`--to` restores into another game server or database of the backup's kind,
as when the one it was taken of is gone. It takes permission to download the
backup and to restore the destination, and the safety backup is of the
destination. Kiln's own (platform) backups are restored from Hearth, not the
CLI.

Download through a temporary signed URL, which the CLI never prints, not
even with `--json` (which prints where the file went and its size). The
backup filename is used when the local path is omitted. An incremental
backup is put together into one file first; the command waits until it is
ready, for up to 30 minutes, and running it again picks up the same export.
`--format` picks which: `zip` (a server's default), `tar.gz` or `tar.zst`,
or for a database `sql.gz` (its default), `sql.zst` or `zip`; a volume's
default is `tar.gz`:

```sh
kiln backup download <backup-id>
kiln backup download <backup-id> --format tar.zst
kiln backup download <backup-id> ./before-update.zip --force
```

Both download commands, `backup download` and `files download`, save the
same way: into a temporary file beside the destination, readable by its
owner alone (0600), which takes the destination's name only once it is
whole, so an interrupted download leaves what was there and no temporary
file. An existing file is replaced only with `--force`; otherwise the
command refuses (`local_file_exists`, exit 2) before downloading anything.
Without `--force` the file takes its name with a hard link, which fails if
another program saved one there meanwhile; on a filesystem without hard
links the command refuses instead (`hard_links_unavailable`, exit 2), and
`--force` saves it there, replacing any file at that name.

Downloading is open to read-only credentials. Permanently remove a retained
or failed backup only after confirming the exact UUID:

```sh
kiln backup delete <backup-id> --confirm <backup-id>
```

Create, sync, restore, and delete require a full-access CLI credential and
the matching backup permission. Relay owns the durable single-worker queue,
so a successful reservation can report that it will resume after Relay
reconnects.
