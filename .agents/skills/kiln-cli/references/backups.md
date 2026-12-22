# Backups and recovery

Check `kiln backups targets` for storage and `kiln backups list <id>`
for available backups. Filter by `--kind`, `--volume`, `--status` or
`--search`. `STARTED BY` names the schedule or person each came from. A
destination ID replaces `local` below. A user-owned
destination exports data and can require download permission.

```sh
kiln backups create server <id> --storage local --mode full
kiln backups create database <id> --storage local
kiln backups create platform <relay-id> --storage local
kiln backups create volume <relay-id> uploads --storage local
kiln backups create app <id> --storage local
```

- Confirm completion and record backup IDs. A queued task can wait for a
  Relay. `kiln backups sync` reconciles catalogs and outstanding work.
- Asking for a backup that's the same as one already waiting to start (same
  target, mode and destination) returns that one's ID, listed in `waiting`,
  and adds none. One already running is left to finish, and the new backup
  starts after it.
- Check full or incremental support for the target. Platform backups are
  full. A database needs a supported dump engine.
- App backups cover volumes individually. They exclude App settings and
  databases. Back up those separately. `--stopped` on an App or volume
  temporarily stops **every App using that data**. Plan for downtime.
- `kiln backup download <backup-id> [<local>]` writes a sensitive local
  copy. Check format support with `--help`. An incremental export can take
  time. Use `--force` only to replace an intended local file.
- `kiln backup restore <backup-id>` replaces game server, database or
  volume data. Verify the original
  target, or use `--to <id>` for a compatible alternate game server or
  database. Stop game servers first. Quiesce database writers for logical
  imports. Keep the safety backup unless explicitly authorized to use
  `--no-safety-backup`. Check completion and data before resuming.
  Platform recovery uses Hearth or the platform restore installer.
- `kiln backup delete <backup-id> --confirm <backup-id>` permanently removes
  a backup. Use the full backup UUID both times. Check retention needs.
