# Command map

Use plural commands to discover resources and singular commands to inspect one ID.

## Find a task

| Task | Example |
| --- | --- |
| [Identity](/cli) | `kiln whoami` |
| [Inventory](/instances) | `kiln list --json` |
| [Relays](/relays) | `kiln relay info <relay-id> --instances` |
| [Bricks](/bricks) | `kiln bricks list --kind app` |
| [Apps](/apps) | `kiln app config <app-id>` |
| [Game servers](/game-servers) | `kiln server info <server-id>` |
| [Databases](/databases) | `kiln database connections <database-id>` |
| [Tunnels](/tunnels) | `kiln tunnels list` |
| [Networking](/domains) | `kiln domains list <id>` |
| [Storage](/volumes) | `kiln mounts list <app-id>` |
| [Files](/files) | `kiln files list <id>` |
| [Backups](/backups) | `kiln backups targets` |
| [Moves](/moves) | `kiln moves info <migration-id>` |
| [Activity](/monitoring) | `kiln activity list --limit 50` |

## Script a check

Replace placeholders with full IDs, such as `a7c39f204bd1`. Keep stderr separate. A timeout can leave work running.

```sh
kiln info '<id>' --json
kiln wait '<id>' --state running --timeout 10m
kiln logs '<id>' --limit 30 --timestamps
```

`watch` and `logs --follow` emit events. Handle history resets on reconnect. See [exit codes](/troubleshooting), the [CLI reference](https://github.com/kiln-site/kiln/blob/main/apps/cli/README.md) and the [HTTP API](https://github.com/kiln-site/kiln/blob/main/docs/cli-api.md).
