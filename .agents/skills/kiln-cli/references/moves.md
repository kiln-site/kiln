# Move to another Relay

A move copies a game server, App or database to a new ID. Check source,
target capacity, name conflicts, permissions, storage, DNS, dependencies
and backups first. Tunnels and Relays cannot be moved this way.

**Database cutover:** stop all writers before copying. Keep them stopped
through verification and client reconfiguration. `--writers-stopped` is
an assertion, not a lock. Redis and Valkey require `--allow-empty` and
explicit agreement to an empty destination. The stopped original can be
the only copy of the data.

```sh
kiln move <id> <target-relay-id> --no-wait
kiln database move <database-id> <target-relay-id> --writers-stopped
kiln moves info <migration-id>
kiln moves cancel <migration-id>
```

- Use one move command. `--name` changes the destination name. By default
  the CLI waits. Timeout and interruption leave the move running.
  Cancellation can arrive too late. Inspect both sides and the final state.
- Read migration notes, errors and `emptyCopy`. Check transferred access,
  domains, schedules and backups. External DNS and dependent clients may
  still point at the old host. A copied database gets new credentials.
- Check destination storage even after deployment failure. An App may need
  a separate deploy. Validate the copy before resuming writes. The original
  remains stopped after a successful move. Deleting it is a separate action.
