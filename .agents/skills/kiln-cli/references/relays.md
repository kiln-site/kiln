# Relays and activity

`kiln relays list` shows accessible hosts. `kiln relay info <relay-id>
--instances` shows capacity and visible workloads. An instance grant
alone may not expose the Relay. Filter `kiln list --relay <relay-id>`
for the caller's view. Check provisioning, reachability and resources
before creation or migration.

## Pair and configure

1. In Hearth, start Add Relay and run its installer on the intended node.
   Keep join secrets private. Use the account that started pairing.
2. `kiln relays confirm <join-id>` inspects the answering Relay. Compare
   with the fingerprint printed **on the intended node**. Never trust a
   fingerprint solely because the pending Relay supplied it.
3. `kiln relays confirm <join-id> --fingerprint <verified-fingerprint>`
   completes pairing. Check the resulting Relay ID and connectivity.

`kiln relay update <relay-id>` with `--name`, `--hostname` or `--port`
edits where Hearth reaches the Relay or its display name. It does not
upgrade software or publish a port. An address change can persist even
if renaming fails. Recheck the saved address before retrying.

`kiln relay mount-host-files <relay-id>` restarts the Relay with access
to the host filesystem. Only use it when that host access is requested.
Consider the impact on users with Relay file permissions.

## Audit

`kiln activity list --limit 200 --json` shows visible actions, actors and
targets. Check the event's source and outcome. An upload alone does not
prove a database import finished. Missing events can reflect limited access.
