## Relays and activity

List only the Relays available to the authenticated account:

```sh
kiln relays list
```

Copy the Relay ID (12 lowercase hex characters) from that output when another
command requires it. It has no count of game servers; `kiln list --relay
<relay-id>` lists what runs on one.
Inspect safe Relay/node metadata and resource capacity with:

```sh
kiln relay info <relay-id>
kiln relay info <relay-id> --instances
```

The account must have Relay-level read access. An instance-only grant does not
grant access to node metadata. Compare these values after a change of public IP.

- **Hearth connection** (`address`) is the hostname and port Hearth dials.
- **Advertised host** (`advertisedHost`) is the host the Relay advertises for
  SFTP, or null in JSON while it hasn't reported one.
- **Managed web DNS target** (`webDnsTarget`) is where Kiln intends to point
  managed web records. Its `host` comes from the Relay's public host
  (`source: "relay"`), then a game server's public host (`"instance"`), then
  Hearth's connection hostname (`"connection"`). A paused Relay has a null
  target. This command doesn't look up records at the DNS provider.

The addresses may differ, for example when Hearth connects over a private
network. `relay update --hostname` only changes where Hearth connects. If
the DNS target is stale, check `KILN_RELAY_GAME_HOST` on the Relay. By
default a standalone Relay uses its advertised host (`KILN_RELAY_HOST` or
the host inferred at startup). A Relay hosting Kiln defaults to the host
in Hearth's URL. After correcting the settings, check `relay info` again
once the Relay reconnects, then use **Sync DNS records** on Hearth's Domains page.

Besides live usage, it shows the node's capacity for limits:

- **Assignable memory and disk**: what a new instance or a raised limit can
  still get, after what the node holds back for itself.
- **Allocated memory and disk**: the sum of instance limits, running and
  stopped; a stopped instance keeps its room so it can start again.
- **CPU limits**: not reserved; one limit only has to fit the node's cores.

`--instances` lists the instances holding it, only those the account may
read. `--json` answers `capacity`, null when the Relay can't report it.
Before creating an instance or raising a limit, read the assignable memory
rather than guessing from usage.

Rename a Relay, or point Hearth at its new address, as its Edit connection
dialog in Hearth does, such as after the machine gets a new public IP:

```sh
kiln relay update <relay-id> --hostname 203.0.113.7
kiln relay update <relay-id> --port 4100
kiln relay update <relay-id> --name prod-eu-1
```

Give any of `--name`, `--hostname` (a hostname or IP address, no scheme) and
`--port`; the rest stay as they are. It prints what changed and the
Relay's status; Hearth reconnects at the new address by itself. A Relay
that connects to Hearth itself can show `connected` whatever its address,
so check the address is right with `kiln relay info`. The address is saved first, since the Relay takes a new name itself
and can't while Hearth looks for it at its old address: a rename that fails
says the address was still saved. It takes `relay.configure` (Relay owners
and admins). `kiln rename` doesn't take a Relay's ID; use this.

A Relay installed with `--join` waits for someone to confirm it. Its
installer prints a confirm link and the Relay's fingerprint, and the command
to confirm it from here, for the account that opened Add Relay in Hearth:

```sh
kiln relays confirm '<confirm-link-or-join-id>'
kiln relays confirm <join-id> --fingerprint <fingerprint> [--name <name>]
```

Without `--fingerprint` it only shows the Relay that answered: its name,
address, build and fingerprint. With it, it adds the Relay only if the
fingerprint is that Relay's, exactly as the installer printed it, then
waits up to two minutes while Hearth adds it and prints its Relay ID; the
installer finishes on its own. Never pass a fingerprint that didn't come
from the installer's output: it is what proves the Relay is the one on the
machine. Only the account that opened the join can see or confirm it
(another gets `not_found`); it takes Relay creator or platform administrator
access and a full-access CLI link. A link for another Hearth than the
profile's is refused before anything is sent. A join lasts 30 minutes;
after that, open Add Relay again for a new command.

Reading a Relay's volumes' files needs its host's filesystem mounted. Mount
it as the Relay Files page's Mount host files button does:

```sh
kiln relay mount-host-files <relay-id>
```

The Relay restarts with the mount and is offline for a few seconds; its game
servers, Apps and databases keep running, and it puts itself back as it was if
the restart fails. It says when the files were already mounted. It takes
`relay.files.mount` (Relay owners and platform admins by default) and is
refused (`conflict`) on a Relay with host access turned off
(`KILN_RELAY_HOST_ACCESS=false`). Anyone with `relay.files.write` can then
change any file on that host, so mount it only when asked.
