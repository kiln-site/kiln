## Remote path rules

Treat all remote paths as relative to the selected instance's files.

- Use `bukkit.yml`, `logs/latest.log`, or `plugins/example.jar`.
- Do not prefix a path with `/`.
- Do not include the host/container prefix `/data`; the CLI already scopes the
  operation to the instance's files.
- Do not use `.` or `..` as a file path. `.` is valid only as the directory
  argument to `files list`, meaning the root, which it lists when the
  directory is left out.

For example, read the root-level Bukkit configuration with:

```sh
kiln files read <id> bukkit.yml
```

## Files

`kiln files` works on the files of a game server or an App by its ID. A
database has no files to browse; every `files` command refuses it
(`invalid_request`), and its data is reached through its backups.
Uploads of local files go over SFTP, which only a game server's files are
served by; downloads go over SFTP for a game server's own files and through
Hearth for anything else. Deleting, moving and making folders go through
Hearth for any of them; `chmod` goes over SFTP, so only a game server's.

List a directory before acting when the requested path is uncertain:

```sh
kiln files list <id> .
kiln files list <id> plugins
```

The table lists folders first, then files, each by name whatever its case;
`--json` keeps the order Hearth answered in.

`list`, `read` and `download` take `--volume <volume-id-or-name>` to read one volume
rather than the instance's own files: with an App's ID, one of the volumes
it uses, as that App's files (`instance.files.read`); with a Relay's ID,
any of its volumes, through the Relay's own files (`relay.files.read`).
Paths stay relative to the volume. A Relay without host files mounted
refuses it (`conflict`); `kiln relay mount-host-files <relay-id>` mounts them.

```sh
kiln files list <app-id> . --volume uploads
kiln files read <relay-id> config/app.json --volume <volume-id>
```

Read text to stdout:

```sh
kiln files read <id> bukkit.yml
```

Use `files read` for text inspection. Use `files download` for binary files or
when preserving exact bytes matters. `files read` prints a file of at most
2 MiB; a larger one is refused (`invalid_request`), and the error names the
`files download` command to fetch it with.

Write a text file from a local file, or from standard input when the
source is `-` or left out:

```sh
kiln files write <id> server.properties ./server.properties
kiln files write <id> whitelist.json -
```

Text writes go through the CLI API and take at most 2 MiB; larger input is
refused before anything is sent. Send a larger file with `files upload`.
A file that isn't there yet is created, along with any folder it goes in
that isn't there yet.

Download one remote file: a game server's own files over SFTP, straight
from its Relay; an App's, or a volume's with `--volume`, through Hearth,
which asks the Relay for it as a browser's download does, for the same
permission (`instance.files.read`, or `relay.files.read` for a Relay's
volume). A folder is refused; download its files one by one.

```sh
kiln files download <id> plugins/example.jar ./example.jar
kiln files download <app-id> exports/report.csv
kiln files download <app-id> photos/cat.jpg --volume uploads
```

If the local destination is omitted, the CLI uses the remote basename in the
current directory. It replaces an existing file only with `--force`, as
`backup download` does.

Upload one regular local file to a game server over SFTP:

```sh
kiln files upload <id> ./example.jar plugins/example.jar
```

If the remote destination is omitted, the CLI uses the local basename in the
root. Folders it goes in that aren't there yet are made first. Uploads and
downloads verify the Relay's advertised SSH host-key fingerprint.

Ask the Relay to download a file directly from an HTTPS URL, into any
instance's files:

```sh
kiln files upload <id> https://example.com/plugin.jar plugins/plugin.jar
```

If the destination is omitted, the CLI uses the URL path's decoded basename.
Supply a destination when the URL has no filename. Relay-side downloads accept
HTTPS only, follow at most five HTTPS redirects, reject credentials embedded in
URLs, block private/loopback/link-local/reserved destinations (including after
DNS resolution and redirects), enforce the 20 GiB transfer limit, and replace
the destination atomically. They require full CLI access,
`instance.files.write` in Hearth, and `instance.files.upload-url` in the Relay
client policy.

Delete, move, make folders and change modes:

```sh
kiln files delete <id> mods/old.jar logs/latest.log
kiln files delete <id> world_nether --recursive
kiln files mkdir <id> mods/fabric
kiln files move <id> fabric-api.jar mods/        # into mods/, keeping its name
kiln files move <id> config.yml config.old.yml   # renames
kiln files chmod <id> 755 start.sh
```

- `delete` takes one or more paths and refuses a folder that isn't empty
  without `--recursive` (`-r`), as a `conflict`. Every path is checked
  first, so a missing path or a folder that isn't empty deletes nothing; after
  any other error, list what's left before trying again. It needs
  `instance.files.delete`; `mkdir` and `move` need `instance.files.write`,
  and `chmod` needs `instance.sftp.connect` and `instance.files.chmod`.
- `mkdir` makes the folders above it too, and an existing folder is fine.
- `move` also renames. `<to>` must not exist yet; one ending in `/` moves
  the file into that folder under its own name. Folders it goes in are made.
- `chmod` takes an octal mode (`755`, `0644`) for one or more paths, not
  recursively.
- `delete`, `mkdir` and `move` take `--volume` for one of an App's volumes,
  by the App's ID, with paths relative to the volume. A Relay's volumes
  can't be changed here.

Folders and files the Relay makes are owned by root; a game server that runs
as another user may not be able to write in a folder `mkdir` made.

After a mutation, verify with the least expensive read operation, such as
`files list` or `files read`. Do not print binary content for verification.
