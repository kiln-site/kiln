# Move or duplicate an instance

Copy a workload to a new ID and verify it before retiring the original.

## Prepare

Check destination capacity, permissions, ports, storage, names and [backups](/backups). Record connected clients and external DNS. Open **Info → Move or duplicate** on a game server, App or database.

- **Duplicate** keeps the original and can use the same Relay.
- **Move** uses another Relay and leaves the original stopped.

Review which permissions, activity, domains and linked backups will carry over.

## Move a game server or App

```sh
kiln move '<id>' '<target-relay-id>' --no-wait
kiln moves info '<migration-id>'
```

Check the migration notes. A timeout leaves the move running. `kiln moves cancel <migration-id>` can arrive too late. Inspect both instances.

## Move a database

Stop all writers first. Keep them stopped until clients use the new credentials and you verify data. The flag only confirms you stopped them.

```sh
kiln database move '<database-id>' '<target-relay-id>' --writers-stopped
```

> [!WARNING]
> Redis and Valkey moves create an empty destination and require `--allow-empty` in the CLI. The original may be the only copy.

## Copy a volume

On the Relay’s **Volumes** page, choose **Move or duplicate** on the volume row. Stop writers first. Both modes leave the original volume and its consumers in place. Verify the copy, then [mount it](/volumes) in the destination App.

## Switch over

Verify files, domains, permissions, schedules and backups. Schedules you can’t edit can still target the original. Volume schedules stay with the volume. An App may need another deploy. Update external DNS and clients, then test from outside. Keep the stopped original until the new copy is proven.
