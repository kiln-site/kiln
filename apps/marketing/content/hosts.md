# Relay administration

Check a node's capacity, storage and connectivity before adding workloads.

## Inspect a machine

```sh
kiln relays list
kiln relay info '<relay-id>' --instances
kiln volumes list '<relay-id>'
```

Compare CPU, memory and disk use with **Infrastructure → Overview**. A Relay reserves 1 GiB by default, or 2 GiB with Hearth, capped at half the machine. Adjust `KILN_RELAY_RESERVED_MEMORY` if the node runs other software. Check **Logs** for connection failures.

## Host access

A Relay's **Terminal** controls the host. Use the [instance terminal](/terminal) for work inside a container. **Files** can expose the host filesystem. Grant it sparingly.

`kiln relay mount-host-files <relay-id>` restarts the Relay with host files mounted. Check access first. Use **Volumes** for named storage or [Desktop](/desktop) for a graphical session.

## Change an address

Use **Info** for the Relay's address and proxy settings. `kiln relay update <relay-id> --name east` changes the display name. Hostname and port options change where Hearth connects. Verify connectivity after each change, then check [DNS records](/domains).
