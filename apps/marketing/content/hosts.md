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

A Relay's **Terminal** controls the host. Use the [instance terminal](/terminal) for work inside a container. **Files** can expose the host filesystem. Grant it sparingly. With host file access, **Info → Database** opens the Relay’s own SQLite file in **Files**.

`kiln relay mount-host-files <relay-id>` restarts the Relay with host files mounted. Check access first. Use **Volumes** for named storage or [Desktop](/desktop) for a graphical session.

## Change an address

Use **Info** for the Relay's address and proxy settings. `kiln relay update <relay-id> --name east` changes the display name. Hostname and port options change where Hearth connects. Verify connectivity after each change, then check [DNS records](/domains).

## Pause or remove a Relay

Under **Infrastructure → Relays**, choose **Pause** to suspend management. Game servers keep running. Choose **Resume** to manage them again.

**Remove** disconnects Hearth and leaves workloads and files on the node. Move Apps using remote storage first and wait for pending revocations. Review the optional DNS cleanup and backup history removal. Forgetting backups leaves the files but removes Kiln’s ability to restore them.
