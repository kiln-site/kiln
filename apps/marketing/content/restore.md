# Restore data

Verify the backup, target and downtime before replacing any data.

## Recover an instance

1. Find a completed backup in **Backups**. Confirm its time and source. Keep the safety backup.
2. Stop the game server or pause database writers. For a shared volume, account for every consumer.
3. Choose **Restore**. Prefer a separate compatible game server or database for a rehearsal.

```sh
kiln backups list '<server-id>'
kiln backup restore '<backup-id>' --to '<test-server-id>'
```

Check **Runs**, open the world or verify row counts, then resume traffic. Without `--to`, restore replaces the original data. For a private local copy, use `kiln backup download <backup-id>`.

## Recover Hearth

Keep the lost machine off. Download the platform bundle to a fresh machine. Use the original namespace and URL. Enter the recovery code privately.

```sh
curl -fsSL https://kiln.site/install | sh -s -- --restore ./backup-example.kiln
```

Point DNS to the replacement and verify Relays reconnect. Review access changes made since the backup. Recover workloads from their own backups. For an existing installation, follow [same-machine recovery](https://github.com/kiln-site/kiln/blob/main/docs/self-hosting.md#restoring-on-the-same-machine).
