# Move to another Relay

Copy a workload to a new ID and verify it before retiring the original.

## Prepare

Check destination capacity, permissions, ports, storage, names and [backups](/backups). Record connected clients and external DNS. A move can leave the original stopped.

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
> Redis and Valkey moves create an empty destination and require explicit consent. The original may be the only copy.

## Switch over

Verify files, domains, permissions, schedules and backups. An App may need another deploy. Update external DNS and clients, then test from outside. Keep the stopped original until the new copy is proven.
