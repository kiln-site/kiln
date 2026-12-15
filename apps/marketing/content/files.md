# Files and transfers

Edit a configuration file or transfer a plugin without opening a host shell.

## Edit a file

Open **Files**, search the tree and select the file. For Paper, stop the game, back up `server.properties`, edit `motd` and save. Start the game and check the multiplayer list.

Use the NBT editor for `level.dat` and the SQLite editor for local database files. Stop writers and save a copy before editing either.

## Transfer a plugin

CLI paths start at the instance root. Use relative paths. Local game server transfers and `chmod` use SFTP. Verify the Relay host key and transfer one regular file at a time.

```sh
kiln files list '<server-id>' plugins
kiln files download '<server-id>' plugins/example.jar ./previous.jar
kiln files upload '<server-id>' ./example.jar plugins/example.jar
```

Verify the source and destination before replacing a file. Check startup logs after restarting. For a public HTTPS upload URL, the Relay fetches the file directly. Keep credentials out of the URL.

## Manage files

`kiln files read <id> config/app.yml` reads text. `kiln files write <id> config/app.yml ./app.yml` accepts up to 2 MiB. Use `mkdir` and `move` for directories and renames. App and volume downloads use Hearth.

For an App volume, add `--volume <volume-id>` to list, read or download. Paths start at the volume root. Use [GitHub sync](/sync) for repeated copies.
