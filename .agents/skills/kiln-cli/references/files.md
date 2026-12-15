# Files and transfers

Paths are relative to the selected game server, App or volume. Use
`plugins/example.jar`, never `/data/plugins/example.jar`. Avoid absolute
paths and dot segments. Omit the directory or use `.` for the root listing.
For database data see [imports](databases.md) and [backups](backups.md).

```sh
kiln files list <id>
kiln files read <id> config/settings.yml
kiln files write <id> config/settings.yml ./settings.yml
kiln files download <server-id> plugins/example.jar ./example.jar
kiln files upload <server-id> ./example.jar plugins/example.jar
```

- Check the intended path and existing contents before writing. Avoid
  dumping sensitive files. Text writes accept a file or stdin (`-`) up
  to 2 MiB and can create parent directories.
- Game server local uploads, downloads and `kiln files chmod <id> 755 start.sh`
  use SFTP. Transfer one regular file at a time. Verify the Relay host key.
  App and volume downloads use Hearth. Existing local files require `--force`.
- A trusted HTTPS URL as the upload source asks the Relay to fetch it.
  Check destination, public reachability and redirects. Do not include
  credentials. This path can work without an exposed SFTP port.
- `kiln files mkdir <id> mods` creates parents. `kiln files move <id> old new`
  renames or moves into a directory ending in `/`. Check ownership after changes.
  `kiln files delete <id> <path>` with `--recursive` can erase a whole tree.
  Re-list after any failure before retrying.
- For a volume, add `--volume <volume-id-or-name>` to list, read or download
  with an App or Relay ID. Relay access needs host files mounted. Only
  the App context allows volume mkdir, move or delete. Paths start at
  the volume root. See [storage](storage.md).
