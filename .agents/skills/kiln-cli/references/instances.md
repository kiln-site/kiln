# Find, operate and group instances

`kiln list` includes visible game servers, Apps, databases and tunnels.
Filter with `--kind` and `--relay` or use `kiln apps list`, `kiln servers list`,
`kiln databases list` or `kiln tunnels list`. Match the resource, Relay and
account. Copy the full ID. An alias, name or prefix is insufficient.

`kiln info <id>` shows current state and a panel link. Use typed commands
such as `kiln app info <id>` to check the kind. A wrong kind can look like
`not_found`. Use `kiln relay info <relay-id>` for a host.

## Tags

Use `kiln tags list` and `kiln list --tag production` to see visible members.
A platform administrator can use `kiln tag create production`, then
`kiln tag add production <instance-id>...` or
`kiln tag remove production <instance-id>...`. Relay and tunnel IDs are valid too.
Membership never spreads to hosted instances or gateways that already exist.
A game server, App or database created later on a tagged Relay starts with the
Relay's tags, whoever creates it; remove one afterwards with `kiln tag remove`.
Check what uses a tag in
Hearth before changing it. A change can affect schedule targets, retention
and variable references. Tags grant no user permissions.

## Changes and readiness

```sh
kiln power <id> restart --wait --timeout 5m
kiln deploy <app-id>
kiln wait <id> --state running --timeout 10m
kiln watch <id> --json
```

Choose just the requested action. `power` takes `start`, `stop`, `restart`
or `kill`. Reserve forceful termination for an authorized hard stop.
A deploy can rebuild or replace workloads. Check kind support and the
current deployment before retrying. For tunnels inspect each gateway's
result. Use a gateway ID for wait, watch and logs.

- `info` is a snapshot. `watch` streams changes, including unknown states
  when a Relay is unavailable. `wait` targets running or stopped. A timeout
  stops waiting, not the work.
- An old App revision can stay running after a failed deployment. Check
  `deployment.state`, commit, services and the [build log](logs.md).
  Verify game readiness in the console if the Brick has no reliable signal.
- `kiln rename <id> <name>` changes the display name. `kiln limits <id>
  --memory 4GiB --cpu 1.5` changes selected limits. `none` removes a limit.
  Game servers support `--disk` and apply limits on start. Apps use
  per-service memory and CPU, with `--service` for multiple services.

## Deletion

Check the exact name, ID, dependent data and [backup](backups.md) first.
`kiln delete <id> --confirm "<exact name>" --storage local` requests a final
backup. A destination ID can replace `local`. If a final backup is unavailable
(e.g. an App or a database without dumps), protect data separately and
require explicit authorization for `--no-backup`. Check App volumes.

Let the user supply the account password privately at the prompt or use
`--password-stdin` with a protected input. For instances that explicitly allow passwordless cleanup, pass
`--no-password` instead. JSON mode requires one of those flags. The default
password policy excludes the newly seeded `temp:instance` tag. Check the actual
policy and only tag disposable instances the user authorized for cleanup.
If enabled, the Agent cleanup policy restricts that exemption to the creating CLI link.
Stronger rules can require a backup, require a code in Hearth, or block deletion.
Check completion in Hearth. Never retry a password blindly.

## Groups

Use `kiln groups list` and `kiln group info <group-id>`. Create with
`kiln group create "Shop" <app-id> <database-id>`. Use `kiln group add`,
`kiln group remove`, `kiln group rename` or `kiln group split` with the group ID. A split moves selected
members into a new group and can dissolve the original.

`kiln group delete <group-id> --confirm "<group name>"` needs the password
and deletion access to every member. Members normally stay. Each member
named with `--delete` is permanently deleted **without a final backup**.
