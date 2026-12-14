## Volumes

A Relay's Docker named volumes keep Apps' data. List them by the Relay's ID,
or the volumes one App uses by the App's ID:

```sh
kiln volumes list <relay-id>
kiln volumes list <app-id>
kiln volumes info <relay-or-app-id> <volume>
```

A volume is named by its 40-character ID or by its name where only one of
those asked among has it; an ambiguous name is refused (`invalid`) with the
IDs in the error's detail. Listing a Relay's takes Relay read access; an
App's takes only App read access, and shows only what of each volume that
App uses. Docker measures sizes, so a list can take a while and says when
some are still unmeasured. Just after a Relay connects, it may not know yet
which volumes Apps' settings name: lists say so, a name not found among an
App's volumes is a retryable `conflict`, and renaming or deleting through
an App's ID is refused (`conflict`, retryable) until it does. `info` shows the Apps that use a volume, the
containers that mount it now, and, for someone who may read its backups,
its newest backup and the newest it can be restored from. The Relay's own
data volume is listed without an ID and can't be changed.

Creating, renaming and deleting need permission to configure the Relay:

```sh
kiln volumes create <relay-id> uploads
kiln volumes rename <relay-or-app-id> <volume> media
kiln volumes delete <relay-or-app-id> <volume> --confirm <name> --storage local
kiln volumes delete <relay-or-app-id> <volume> --confirm <name> --no-backup
```

Deleting asks the volume's name and the account password, as `kiln delete`
does (`--password-stdin` to pipe it, required with `--json`), and takes a
final backup to `--storage` unless `--no-backup` is given. Hearth refuses
to delete one an App's settings name or a container mounts (`conflict`):
remove the mount first.

## Mounts

What an App mounts, by its ID (`kiln app mounts` is the same with the kind
checked):

```sh
kiln mounts list <app-id>
kiln mounts add <app-id> /data --new-volume uploads
kiln mounts add <app-id> /data --volume <volume-id-or-name> --service web
kiln mounts add <app-id> /etc/app.conf --file ./app.conf --read-only
kiln mounts add <app-id> /shared --host /srv/shared
kiln mounts update <app-id> /data --no-read-only
kiln mounts update <app-id> /data --volume media
kiln mounts remove <app-id> /data
kiln mounts remove <app-id> <mount-id>
```

`list` shows its settings' mounts (`FROM settings`) and what its Compose
file mounts itself (`FROM compose`), each with whether Kiln keeps and backs
up what's written there; a file's contents are never shown. `add` takes
exactly one source: `--volume`, `--new-volume`, `--host` or `--file` (a
local UTF-8 text file, or `-` for standard input; one that isn't UTF-8 is
refused). `update` takes at most one source, a change of access
(`--read-only` or `--no-read-only`), or both; `remove` takes neither.
`update` and `remove` name the mount by its path, and by `--service` where
one path is mounted in more than one, or by its ID from `list`'s `ID`
column. Only its ID names the one mounted for every service where older
settings also mount that path in one service; either can be changed or
removed that way. A change applies when the App next deploys
(`kiln deploy <app-id>`). Adding a mount that already stands as asked
changes nothing, so a repeated `add` is safe. A path mounted for every
service can't also be mounted in one service. A mount its Compose file or
its Kiln file sets is changed there. Removing a mount leaves its volume,
with its data.

Every change takes `app.manage`. A new volume also takes `relay.configure`;
a new path on the node `relay.files.write`; an existing volume other Apps
use takes `instance.files.write` on each of them, and one no App uses takes
`relay.configure`.

Read recent activity visible through the account's Relay and instance grants:

```sh
kiln activity list --limit 200
```

Activity is scoped server-side. Missing entries may belong to resources the
current account cannot access. Its `TARGET` column names the instance of
any kind an entry is about. `SOURCE` shows CLI, Web or Kiln system. In
`--json`, system events have `actor.id` set to `system`. For a person,
`source` is `cli` or `web`. A database dump upload and a completed import
are separate events. An upload alone does not confirm that the import ran.
