# Instances

An instance is anything Kiln runs: a Relay, a game server, a database, an App,
or a tunnel. Each has one ID (see [Instance IDs](instance-ids.md)).

Kiln is moving every kind onto one foundation. What every kind has is built
once, as an instance feature; a kind adds only what is unique to it. Much of
the code predates this and has a copy of the same feature per kind. This page
says where the foundation stands, what the target is, and the order of the
work. Update it as each step lands.

## Kinds

| Kind        | Comes from    | Notes                                               |
| ----------- | ------------- | --------------------------------------------------- |
| Relay       | The installer | The host node. An instance, but never from a Brick. |
| Game server | A Brick       | Called `instance` in permissions and the protocol.  |
| Database    | A Brick       | One of Kiln's own, of an engine Kiln knows.         |
| App         | A Brick       | One of Kiln's own, for what it deploys.             |
| Tunnel      | Its type      | Its Brick's gateways, one per Relay it reaches      |

In code a kind is spelled one of two ways, both defined once in
`packages/contracts/src/instance-kind.ts`:

- **A kind** (`InstanceKind`: `relay`, `server`, `app`, `database`,
  `tunnel`) is what Hearth's own code, its pages, the CLI and the instance
  directory say. A game server is `server`.
- **A scope type** (`ScopeType`) is the same kind where a record or a wire
  says what something belongs to: permission scopes, lane keys, the Relay
  protocol, and stored rows such as grants, addresses, backups and
  schedules. A game server is `instance` there, and those formats outlive a
  release, so the spelling stays.

`scopeType` and `instanceKind` convert between them. Code takes a kind's
type from that file (`ResourceKind` for the three that live whole on one
Relay, `HostedKind` with tunnels, and their scope spellings) rather than
listing kinds itself, and calls one of the two functions rather than
comparing strings. `Exclude<InstanceKind, "tunnel">` marks what a tunnel
doesn't have yet.

A tunnel connects instances on any Relay to a private network outside them,
through a gateway on each Relay something it connects is on. Its type says
which network: Tailscale is the only one, and others (NetBird, WireGuard,
Cloudflare Tunnel) may follow. See [Tunnels](#tunnels).

## The foundation

Every kind gets these from the platform.

| Capability  | Target                                          | Today                                                                                                                                                                                                                                              |
| ----------- | ----------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Power       | Start, stop, restart and kill, for every kind   | Done for game servers, databases, Apps and tunnels: one Relay request and one permission                                                                                                                                                           |
| Deployments | One redeploy for every kind                     | Done for game servers, databases, Apps and tunnels: one Relay request and one permission                                                                                                                                                           |
| Limits      | One request and one permission for every kind   | Done for game servers, databases and Apps: one Relay request and one permission                                                                                                                                                                    |
| Domains     | Every kind, automatic for an App's web services | One table of addresses, one reconcile and one Routes table for game servers, Apps and databases, tunnel names included                                                                                                                             |
| Terminal    | A shell in every kind, on one path              | Done for game servers, databases, Apps and tunnels: one set of Relay requests, one stream and one permission                                                                                                                                       |
| Logs        | One Logs page, one log store and one permission | Done for game servers, databases, Apps and tunnels                                                                                                                                                                                                 |
| Ports       | One list of taken ports and one Port form       | Done for game servers and Apps: one list, one Port form, and one operation per port change by ID, which both pages and the CLI run, one port at a time                                                                                             |
| Networking  | One page for every kind                         | Done: one Routes table, one Add Route dialog and one rail of networks for game servers, Apps and databases. A game server's and an App's ports and web routes, and a database's public names, change one at a time, by the operations the CLI runs |
| Files       | One file browser and one permission             | Done for game servers and Apps                                                                                                                                                                                                                     |
| Info page   | One page shell                                  | One profile and container section for every kind; a Relay's page is its own                                                                                                                                                                        |
| Move        | Move and duplicate every kind but a tunnel      | Done for game servers, databases, Apps and volumes: one operation, dialog, toast and notification ([Moving and duplicating](resource-migrations.md))                                                                                               |

A Relay implements each in its own way: it can only be restarted, its
deployments are its updates, and its files and its shell are the host's.

Sharing a console, logs or a file is planned as a foundation feature of
Kiln's own, replacing the mclo.gs upload game servers have now.

## Reading instance data

Choose the smallest answer the user can act on. Opening a page or running a
CLI command for one instance should cost about the same on a large fleet as
on a small one.

- **One instance.** Resolve its ID in the instance directory. Authorize the
  viewer before contacting its Relay. For a saved Relay use
  `loadPersistedRelayEffect(id)`, or `activeRelay(id)` when a paused Relay
  must be refused. Credentials belong to the connection and pairing paths.
- **A page of instances.** Use `instanceInventoryQueryOptions` in the browser
  and `readInstanceInventory` in Hearth, including CLI handlers. Ask for
  status, table fields or detail. Inventory groups by Relay and kind, reuses
  pushed observations, and isolates failed Relays. Use `selectRelayIds` for
  the same selection across endpoint, directory and permission queries.
  An empty selection returns nothing.
- **Fleet views.** Use `readRelayDirectory("enabled")` when reaching enabled
  Relays or `readRelayDirectory("all")` when paused ones also belong. Filter
  by access before fan-out. Avoid expanding a scoped request to a fleet
  read and discarding most of the result.
- **Feature data.** Keep a shared Hearth read behind the page and CLI. Give
  the existing Relay request a specific view when it can skip work at the
  source. Apply the scope in SQL and Docker before building the response.
  Use `relayRpc` and the normal [Relay operation plan](relay-operations.md).
  Display reads usually take no locks. Only take a shared lane when a read
  must see a consistent resource during changes.
- **Page timing.** Start independent reads in the route loader after access
  checks. Use `renderRead` to stream slow Relay calls. A local first page
  may be worth awaiting when its effect on first byte has been measured.
  Keep picker-only data out of the initial table. Compare time to usable
  rows, CLI completion, response bytes and work per Relay on populated data.

## What a kind adds

- **Game server**: a console for its output. Its Logs page lists its
  deployments, as a database's and an App's do beside their output.
- **Database**: the viewer in place of files, and import and export. An
  engine without a viewer has neither a viewer nor files.
- **App**: volumes, and its source.
- **Tunnel**: the instances connected through it, and the names they have
  there.

## Permissions

- What every kind has takes one `instance.*` permission. Only what one kind
  alone has keeps that kind's name.
- A grant on a Relay reaches every instance on it. A grant on one instance
  stays on it.
- A Relay's own host keeps `relay.*`: its files and its shell are the
  machine's.

Files, power, deploying, resource limits and saving web routes follow this now. `instance.files.*` is a game
server's files on that game server, and every game server's and App's on a
Relay.
`instance.power.*` is the power of a game server or database it is granted
on, and of every game server, database and App on a Relay; an App's power
is no longer part of `app.manage`. `instance.deploy` deploys again what it
is granted on, and everything on a Relay; it is no longer part of
`app.manage`, nor of changing a game server's configuration.
`instance.limits.write` changes the limits of what it is granted on, and
of everything on a Relay; a database's no longer has a permission of its
own, and an App's is no longer part of `app.manage`.
`instance.network.write` saves the web routes of a game server it is
granted on, and of every game server and App on a Relay; an App's is no
longer part of `app.manage`. `instance.terminal` opens a shell in what it
is granted on, and in everything on a Relay; `app.terminal` and
`database.terminal` are gone, and a game server's owner holds it only when
it's granted. `instance.logs.read` reads the logs of what it is granted
on, and of everything on a Relay; `app.logs.read` and `database.logs.read`
are gone. See [Access control](access-control.md).

In the catalog (`packages/contracts/src/access-permissions.ts`) these are
the `every` family, and `everyInstanceBlocks` says where each can be granted
and which kinds it reaches from a Relay. A capability that moves gets an
entry there.

## How a shared capability is built

Three patterns are in place. Follow them when a capability moves.

- **One Relay request that names the kind.** `instance.action`,
  `instance.deploy`, `instance.limits.write`, `instance.image.check` and
  `resource.freeze` take `{ kind, id, ... }` rather
  than one request per kind. The Relay picks the permission and the work
  from the same `kind`.
- **One place that picks the permission, on each side.** Hearth has
  `fileRootPermission` and `instancePowerPermission`; the Relay has
  `fileRootAction`, `powerAction` and `deployAction`. Callers say what they want to do and
  never choose a key themselves, so merging keys later changes one function
  and migrates stored grants.

- **One Hearth operation that finds the kind.** Power, deploying again,
  limits, renaming and deleting are each one operation and one server
  function for every kind (`instance.power`, `instance.deploy`,
  `instance.limits.update`, `instance.rename`, `instance.delete`;
  `apps/web/src/server/instances.ts`). Adding, changing and removing one
  port are too (`instance.port.add`, `instance.port.update`,
  `instance.port.remove`), with the read that lists an instance's ports,
  for the CLI's API and, through `createInstancePort`, `saveInstancePort`
  and `deleteInstancePort`, both Network pages.
  Whoever asks names the instance by its ID alone: the
  [instance directory](instance-ids.md) says what it is and which Relay it is on, and its kind's verbs
  (`apps/web/src/lib/instance-verbs`) say who may, what the change holds,
  and do it. The directory only says what an ID is; a verb learns from the
  instance's own record or its Relay whether it is still there. A page also
  says the kind and Relay of the instance it shows, and an ID the directory
  holds as another kind's or on another Relay is refused before anything
  changes, so two records that share an ID can't have one changed for the
  other. A kind that
  lacks a verb, as a tunnel has no limits of its own, leaves it out and is
  refused by name. Deleting asks every kind the same confirmation, and its
  kind says who may, whether a final backup is taken first, and what goes
  with it; then it starts the one durable deletion every kind has
  (`resource.delete`). A tunnel is deleted from its own page
  (`tunnel.remove`). A page and the CLI's API ([CLI API](cli-api.md)) run
  the same operations and reads, so each takes the same lanes and tells
  open pages the same way. A tunnel's
  act on every gateway it may, and a gateway is asked by its own ID.

A capability usually moves in two steps: first onto one path with no key
change, then onto one permission with a migration on Hearth and on each
Relay.

Still one function per kind in Hearth: creating an instance, listing them,
and renaming a tunnel, which is part of saving it.

Updates follow the same shape with one more piece, for a newer image and
for a newer revision of an instance's Brick alike. Checking, recording,
notifying and waiting are the same for every kind; what differs (which
instances check, and how one takes an update) is one adapter per kind in
`apps/web/src/lib/instance-update-kinds.server.ts`. See
[Instance updates](instance-updates.md).

## Tags

A tag has a stable UUID. Its name is for display and search. Membership
uses the globally reserved instance ID or a backup UUID. The shared directory
resolves game servers, Apps, databases, Relays and tunnels. Each operation
intersects membership with the kinds and permissions it supports. A tunnel
never expands to its gateways. Access resolves current matches into ordinary
grants for review. Changes to membership do not rewrite grants. Only platform
administrators can change membership or bind a tag to a schedule or saved
variable. Other users see tags on instances they can read. Membership
confers no permissions. Relay memberships require `relay.read` to view and
never expand into hosted members for schedules, backups or variable scopes.
A copy has a new ID and starts untagged.

A new game server, App or database starts with the tags its policies give
it, whoever creates it: see
[Tags on creation](security-policies.md#tags-on-creation). Only new instances
get them, as they're created; existing ones never do. Tunnels get none.

The tag picker says what tagging sets off. Each tag's row shows an icon for
each kind of effect, such as backups, power, backup retention and shared
variables, and says how many effects there are, or "Label only". Hovering
the row, or reaching it with the arrow keys, opens a card with each effect in
full: the schedules that follow the tag, with their steps and timing in the
viewer's time zone, a paused one marked so, the backup limits the tag sets
and the variables it shares, as in "Backs up every day at 2:00 AM" and "Retention
defaults · 30 backups · 100 GiB · 30 days". Escape closes the card,
then the picker. The card holds ten rows; with more effects, its last row
counts the rest. Rows stay two lines, as tall as an instance's.

A picker that knows what it tags shows only the effects that reach it: tag
schedules reach game servers, Apps and databases; retention reaches game
servers, databases and backups; shared variables reach Apps. A tag whose
effects reach none of them says "No effect here". Only administrators, who can
see schedules, are told; the picker reads it when opened, and schedule, tag,
retention and variable changes refresh it. A feature that acts on tags adds
its own kind of effect.

Shared variables scoped to a tag require a matching App at link and deploy
time. Among eligible reference sources a shared tag ranks after the same
group and before the same Relay. A saved reference stays pinned to its source.

## Instance groups

A group keeps instances together: an ID, a name, an icon, and members of any
kind on any Relay. It is its own record, not a feature of one kind:

- A Brick can create one, for an App that comes with a database of its own.
- A person can make one.
- Kiln makes one for its own services (a Relay, Hearth, its cache and its
  database), which people can't edit.

The record is built (`apps/web/src/effect/instance-groups.ts`): a group has
an ID of its own in the instance directory, an instance is in one group at
most, and a group goes when its last member does. Deleting an instance, or
removing its Relay, takes it out of its group.

A Brick or a person makes one:

- Installing a group Brick (`createInstanceGroupFor`) makes its databases,
  then its Apps, keeping them as a group. Each member requires the same
  permissions as a standalone install. If creation fails, the members
  already made stay in the group.
- A group can reference App Bricks from its own catalog. It inherits their
  files and inputs. A missing or invalid App reference prevents the entire
  catalog snapshot from loading. Validate references before publishing.
  A Compose member's `connect` variables can supply an
  address that a standalone install asks for. A connection to a peer App
  joins **the peer's entire network**. The private TCP port supplies its
  address, without limiting which ports can be reached. Trust all services
  sharing that network. Hearth records these connections at install.
  Detaching the Brick or moving the App between groups preserves them.
  Use distinct Compose service names across connected Apps to avoid
  ambiguous DNS aliases on shared networks. If a peer
  is deleted, redeploying skips its missing network and warns in the log.
  Recreating a peer gives it a new ID. Existing consumers cannot take a
  group revision that changes their grants. Reinstall the group to connect
  its members to the new peer.
- A person makes one from instances that already exist, on Groups, on
  Instances, on a member's Info page, or with `kiln group create`
  (`apps/web/src/server/instance-group-change.server.ts`). They can add
  instances to it, remove one, split some off into a group of their own, and
  rename it or give it an icon. Members may be on different Relays. Grouping an
  instance that is in another group moves it, and a group left with no
  members goes. Each change holds the groups it changes and each member's
  `#group` lane, so two changes that move one instance go in turn
  ([Hearth operations](hearth-operations.md#lane-keys)).
- A group has no people of its own. Someone sees the members they may read.
  Grouping an instance takes the permission renaming it does (`app.manage`,
  `database.delete`, or `instance.configuration.write` for a game server);
  renaming a group or changing its icon takes it on every member, removing
  one takes it on that
  one, and deleting the group takes deleting every member.
- Infrastructure → Instances lists every game server, App and database in
  one table, each with its kind's icon and what it was made from under its
  name (a game server's software, an App's Brick, a database's engine), its
  primary address, the group it's in and its owner; it replaces the Game Servers, Apps
  and Databases tabs, whose links open it filtered to their kind (`?kind=`).
  Its filters (kind, status, group or none, Relay, favorites) are kept in the
  address, so `?group=<id>` lists one group's members. Its + adds an instance
  of the kind filtered to. Checking rows floats their actions over the
  table's foot: power, Add to group, and Remove from group.
- By default a group shows the first readable App with an icon, in order of
  joining, then the group symbol. The icon editor can follow a specific
  member or set an image. Both choices use `kiln_icon` with subject kind
  `group` and an empty Relay ID. A member choice stores only a reference.
  The icon index uses the automatic choice for viewers who can't read that
  member. Leaving the group clears the choice, even if the member rejoins.
- Infrastructure → Groups (`/infra/groups`) lists the groups: each one's
  icon, a count of its members by kind, and who made it (its owner). New
  group makes one from a name and the instances checked for it. A group
  opens as a dialog over the table, at `/infra/groups/$groupId`: its icon
  (which opens the icon editor), name, member counts, ID and owner,
  then its members in the Instances table, each with its primary address to
  copy, or open on a second click. Add puts more in it; checking members
  powers them, moves them, splits them off or removes them.
- Choosing a group is the instance picker listing groups
  (`components/instance-groups/group-picker.tsx`): pick one to move
  instances into it, or type a name to make a new group of them. A group's
  Add opens the same picker over instances, ticked for its members.
- New Backup lists a group as a row that ticks what its members keep
  (`getInstanceGroups`): each is still a backup of its own, and the group
  is never backed up itself. See [Backups](backups.md).
- A member's Info rail has a card for its group, listing the rest with their
  state; one in no group has a card that puts it in one. Deleting the group
  from its page deletes the members checked with it; the others stay in no
  group.

A group a Brick made keeps the Brick, its answers, and which of the Brick's
members each instance is, so its Apps can be made again from a newer
revision ([Instance updates](instance-updates.md#brick-revisions)). What an
App was given to reach its database is written at install and again when
the App takes a revision of its Brick; it doesn't follow a password rotated
in between.

Still to come: the group Kiln makes itself for its own services.

## Tunnels

The plan for step 11, and where it stands. A tunnel is one instance, of
kind `tunnel`, made from a tunnel Brick: today's only type is Tailscale,
shown as "Tunnel · Tailscale". It reaches Relays through its gateways, one
on each Relay something it connects is on. You never pick a Relay for it:
you connect a game server, an App's service or a database to it, and Kiln
makes the gateway on that Relay if there is none, or takes it away when
the last thing there leaves. A Tailscale network of before is a tunnel
now, each of its Relays' nodes a gateway. Built: that, the migration,
connecting, power and deploying across its gateways, DNS reloading in
place, names, tunnel names as primary addresses, and its pages. Its
permissions of its own follow.

### What runs

- **A gateway** is a tunnel's part on one Relay: two containers from the
  images its tunnel's Brick pins, Tailscale (`kiln-ts-<key>`, a subnet
  router) and CoreDNS (`kiln-ts-<key>-dns`, in the Tailscale container's
  network namespace, so only its tailnet reaches it). What the tunnel
  connects on that Relay joins the gateway's Docker network
  (`kiln-ts-<key>-network`), each at an address of its own; nobody sees
  that network.
- A gateway is no instance: nobody opens, lists or picks it, and it has no
  page. It has its own ID, reserved in the directory so it is never handed
  out again, and on its Relay its containers, lanes and saved state. A
  Relay still calls it a tunnel, in its requests (`tunnel.*`, and
  `kind: "tunnel"` in the shared ones), labels, folders and state; Hearth
  calls it a gateway (`kiln_tunnel_gateway`).
- A tunnel has what every instance has, across its gateways: power and
  deploying again act on every gateway it may (one failing doesn't stop
  the rest, and each says how it went), or on one; its Logs show each
  gateway's two containers and their deployments, kept with every kind's;
  its terminal opens in one gateway's Tailscale container, since CoreDNS's
  image has no shell.
- Its DNS reloads in place. Its records are a hosts file that CoreDNS reads
  again by itself, and its Corefile is one CoreDNS watches and reloads
  gracefully, keeping the old one if the new one fails; a change to either
  never recreates the container or drops a query. Both files sit in a folder
  mounted whole (`dns/`), so a file replaced by a rename is seen. Only
  making its Tailscale container again, as redeploying or renaming its node
  does, recreates CoreDNS, which lives in its network. Built.

### The tunnel

- Hearth keeps it in `kiln_tunnel`: its name, its owner, the Brick its
  gateways run, its Tailscale login (an OAuth client and secret, which it
  needs: Kiln makes each new gateway's key with it), and its TLDs in order,
  which are domains whose provider is the tunnel (`kiln_domain`; see
  [Domains](domains.md#domains)). A TLD can't equal, sit under, or contain a
  public domain, which it would answer for on the tailnet. It is no instance
  group.
- Creating it takes its name, its first TLD, its Tailscale login and its
  Brick, and makes no gateway. A tunnel from before that has no login (one
  made with a one-time key) keeps running, but connecting something on a
  Relay it has no gateway on asks for a login first.
- Deleting it tears down every gateway, which needs its login to log each
  out; then Hearth clears its split DNS and forgets the login.
- Hearth registers every TLD in its split DNS, pointing at all of its
  gateways, so names still resolve while one Relay is down. Every gateway
  serves the whole tunnel's records.
- A TLD is unique across Kiln. Two tunnels of different Tailscale accounts
  could share one; allowing that needs Hearth to know which account a
  tunnel is, and comes later.

### Connected instances

- A game server, a database or an App's service connects to any number of
  tunnels, each through its gateway on the instance's own Relay
  (`connectToTunnel`). Connecting to a tunnel with no gateway there makes
  one in the same operation: a key from the tunnel's login, the gateway
  from its Brick, the member on its network, its generated name, and every
  gateway's DNS and Tailscale's split DNS rewritten. If making the gateway
  fails, the connect fails with why and the gateway is taken away again.
  Disconnecting the last thing on a Relay takes its gateway away, and logs
  its device out of Tailscale. A gateway that has connected nothing yet,
  as a network's node of before may not have, stays.
- In each tunnel a connected instance has one name, generated once from its
  name (lowercase; spaces become hyphens; anything but letters, digits and
  hyphens dropped; repeated hyphens collapsed and trimmed; at most 63
  characters; `-2`, `-3` when taken; the kind and the ID's first characters
  when nothing is left) under the tunnel's first TLD. It can be renamed,
  never removed. It can have aliases besides, at any depth, under any of the
  tunnel's TLDs (`paper26.3.kiln`, `paper.26.3.test`). A name is unique in
  its tunnel.
- Hearth keeps every name (`tunnel_name`); a gateway knows only its
  tunnel's TLDs and its members' addresses, and serves the whole names
  Hearth sends it. A save of the tunnel applies its gateways first, then its
  members' names, then rewrites its DNS. Each gateway records whether it has
  the latest hosts file; one that couldn't take it, as when its Relay is
  away, shows **DNS pending**, and Hearth's DNS worker writes it again, after
  30 seconds then twice as long each time up to an hour. A write goes out
  only when Hearth has read every gateway's members, so no file leaves an
  away gateway's out; the cost is that one gateway away holds back a change
  for the whole tunnel, a removed alias included, until it's back. Keeping
  each gateway's last members in Hearth would lift that, if it matters. Built, with aliases added and removed through Hearth.
- An instance's Network tab lists each tunnel it is in on its rail, and its
  names there as rows of its Routes table; connecting to another is adding
  its first name there.

### One primary address

- An instance has one primary address (★), whichever it is: a join address,
  a domain or a tunnel name. It is what Kiln shows for the instance (lists,
  its header, the infra map, the copy button and the CLI) and, for a game
  server, the address it advertises. It changes nothing about routing: every
  name works, starred or not.
- Any of a game server's or an App's names in a tunnel can be its primary,
  in place of its join address or domain, from the names on its Network
  tab or its tunnel's page. A game server's is the name at the port it
  listens on in its container (`paper.kiln:25565`), since its gateway
  reaches the container itself. An App's header and the Apps list show it
  with the Tailscale mark, since only its tailnet reaches it; a game
  server's address doesn't carry the mark yet. A database has no primary
  address. While a tunnel name is the primary, no join address or domain
  steps in for it, even a game server's first; once the name is gone, the
  first active one does. Built.
- Hearth keeps it, one row per instance naming the address
  (`kiln_instance_primary_address`), so an instance can't have two. The
  Relay forgets it: the web-route star on its routes and in their labels
  goes. A game server's star is among its join addresses, an App's among
  its domains. Built.
- A primary address that's gone leaves the first active one standing in
  until another is chosen, as a failing one does. Stars carried over once:
  a game server's join address keeps its star, and each Relay lists the
  web-route stars it had until Hearth has taken them, for Apps without one.
  Backups no longer record the star; restoring one never applied its
  routes.

### Who may do what

- Platform administrators and Relay Creators can create tunnels
  (`platform.tunnels.create`). The creator owns the tunnel. Its owner
  and platform administrators can connect instances to it
  (`requireTunnelManager`). Settings, deletion, aliases and primary
  addresses still require a platform administrator. Per-tunnel permissions
  (`tunnel.read`, `tunnel.create`, `tunnel.manage`, `tunnel.delete`) come
  with the permission model (step 14), with sharing a tunnel with others
  who connect their own instances.
- Connecting an instance takes changing its network
  (`instance.network.write`, an App's `app.manage`, a database's
  `database.network.write`) and managing the tunnel. Kiln makes the
  gateway for it: there's no right of its own to put one on a Relay.
  Renaming its name there takes `instance.tunnel.rename` on the instance
  itself, with no say over the tunnel (`tunnel.rename`).
- What every kind of instance has (power, deploying, logs, terminal) a
  gateway takes as its tunnel's owner may, or as a grant on its Relay
  reaches everything there (`requireGatewayPermission`). Acting on a whole
  tunnel acts on each gateway the viewer may. Anyone who reads instances on
  a Relay sees the tunnels with a gateway there, with that gateway and what
  it connects on that Relay (`getTunnels`). For a non-admin, Hearth contacts
  only those Relays and the ones hosting the viewer's own gateways.
  The list reports Relays already known to be unreachable immediately
  while Hearth retries them in the background.
- A connection reads live gateways on the tunnel's existing Relays and
  the member's Relay. An unavailable one blocks the change. Other Relays'
  recorded gateway subnets stay reserved without waiting for those Relays.
- In Hearth a tunnel holds `tunnel:<id>`, whole to create or delete it, and
  `#settings` to connect, rename, change its TLDs or login, or rewrite its
  DNS; acting on all its gateways holds `#gateways`, and one gateway
  `gateway:<id>`. On the Relay a gateway holds its own instance lane, and
  the lifecycle lanes of the members it connects or disconnects.

### Pages

On the components every instance's pages share. Built.

- **Infrastructure → Tunnels** (`/infra/tunnels`) lists tunnels, one row
  each on the table every kind's list uses: its state across its gateways,
  its TLDs, how many gateways (and on which Relays) and how many things it
  connects. The sidebar counts tunnels, and its instance picker lists them.
- **A tunnel's page** (`/tunnel/$id`):
  - **Info:** the Info page every instance has. Its profile (name with
    rename, Kiln ID, Brick); a Gateways table, one row per Relay with its
    state, Tailscale IP, what connects through it, and power, deploying
    again and its logs; a TLDs table, where one is added, made the one
    generated names go under, or removed, with the Tailscale login behind
    the table's key button; deleting it; and a rail counting what it
    connects and its gateways. No gateway is added here: gateways follow
    what's connected.
  - **Connected:** everything it connects, with its names. Connecting picks
    from every Relay; one with no gateway yet says it adds one, and the
    toast follows Tailscale logging it in.
  - **Logs:** each gateway's Tailscale and CoreDNS, labelled by Relay, and
    every gateway's deployments.
  - **Terminal:** a gateway's Tailscale container, picked when there are
    several. CoreDNS's image has no shell.

  Its header's power and redeploy act on every gateway and say which
  failed. No page for a gateway, and no `/tailnet` route.

- The one Add dialog has Tunnel, which browses the tunnel Bricks; beside the
  Brick, its name, first TLD and Tailscale login, and no Relay.
- An instance's Network tab lists the tunnels it's in on its rail, and
  connects it to any other: through the gateway on its Relay, or adding one,
  which needs the tunnel's Tailscale login.

### Moving off today's networks

- A network's ID became its tailnet's group ID, and then its tunnel's.
  Each of its Relay
  deployments became a gateway whose ID Hearth and the Relay each derive,
  as the old IDs were migrated (`migratedInstanceId` over the kind and
  `<network>:<relay>`); Hearth reserves each in its directory and refuses
  to migrate on a collision. The tunnel's physical key stays the
  network's, kept where the Relay keeps legacy keys: its containers,
  Docker network, Tailscale identity, state and subnet are kept, and its
  containers are recreated once with a tunnel's labels. A migration
  interrupted between any two steps finishes when the Relay next starts,
  with the identity, subnet, members and state intact. The network's owner
  owns each tunnel.
- `kiln_tailscale_network` became `kiln_tailnet` and then `kiln_tunnel`,
  and its deployments `kiln_tunnel`, then `kiln_tunnel_gateway`
  (migration 84, which also dropped each tailnet's instance group). Each
  member's hostname became its generated name, and the network's domain
  its first TLD. "Network" leaves the copy and the code
  for this: it means a Docker network.
- `relay.tailscale.stack.*` become `tunnel.*` requests, and the shared
  ones (`instance.action`, `instance.deploy`, `terminal.*`,
  `instance.deployment.read`, the Logs page's sources) take
  `kind: "tunnel"`.

### Deleted

- The one Tailscale per Relay that came before networks, which nothing
  shows: `kiln-tailscale`, `tailscale.json`, `relay.tailscale.{install,read,write}`,
  each game server's `tailscale` settings and labels, the connect address
  they override, and the infra map's badge.
- The Relay's private networking, which nothing in Hearth or the CLI calls
  and which took its names from those labels: `relay.networking.*`,
  `networking.json`, and the `kiln-coredns` and `kiln-limbo` containers. A
  Relay that still has it saved stops serving those names on its DNS
  port; no container's DNS settings point at it. The Relay removes
  whatever of either still runs as it starts.
- `TailscalePage`, the `network-stack` workspace and the console that
  merged every node's.

### Order

One stack, each part working on its own:

1. Delete what came before networks, and private networking.
2. One primary address per instance, kept by Hearth.
3. Tunnels as their own kind, and DNS reloading in place.
4. Names: several TLDs, generated names and aliases, and any number of
   tunnels per instance.
5. The first pages.
6. Tunnel names as primary addresses.
7. Tunnels from Bricks, and adding one from the Add dialog.
8. A tunnel is one instance and its Relays its gateways, made and taken
   away as things connect. Built.
9. The pages for it. Built.

## Bricks

Every kind except a Relay comes from a Brick. Three things stay separate:

- **The Brick** is the recipe: one instance, or a group of them.
- **The source** is where its files come from: an image, a Git repository
  from a connected [source](github-sync.md), or an upload. It is chosen at
  install, so GitHub is a source and never a kind of Brick.
- **The Kiln file** is an App's settings, kept in the repository it deploys
  (`kiln.yaml`): what Hearth's pages for the App set, in their terms. It is
  not a Brick. See [The Kiln file](kiln-file.md).

`kiln.brick/v2` (`apps/bricks/docs/brick-v2.md`) is the format:

- **`kind`**: game server, database, App, tunnel or group. Each has a
  section of its own.
- **`type`**, optional, within a kind. A Brick with no type runs with the
  foundation and nothing more. A type such as `minecraft` or `postgres`
  unlocks extras Kiln implements, and the Brick says which it uses.
- **`inputs`**, the install form, where `suggest` lets one default follow
  another answer.
- **`deploy`**: an image, a Dockerfile, or a Compose project for an App with
  several containers.
- **An icon** that is an SVG mark or a full image.

Only what Kiln runs is settled. The format's App and group parts are
provisional until steps 8 and 11 run them against what Kiln does today: a
group's install order, partial failure and deletion.

A database is created from a database Brick whose `type` is an engine Kiln
knows (`postgres`, `mysql`, `mariadb`, `redis`, `valkey`). The Brick says
what runs: the image, with the version as an input, the data volume, the
port, the start command and how to tell it is ready. Kiln supplies the
database's name, username and password to its templates. What Kiln does to
a database after that is the type's, not the Brick's: its login, password
rotation, dumps and the viewer. That relies on how the Brick runs it (the
image, its port, the variables it takes its login from), so for now only
the database Bricks of Kiln's own catalog are offered and accepted, and the
Relay refuses one that doesn't run as its type does. A database made before
databases ran Bricks is read as its engine's official Brick, and nothing
about its container or data changes.

A tunnel is made from a tunnel Brick whose `type` is one Kiln runs
(`tailscale`). The Brick pins its two images: `deploy` runs the Tailscale
container, and its `tunnel` section names the CoreDNS image that answers the
tunnel's names, on each of its gateways. It says nothing else: the login, routes, firewall and DNS
are Kiln's, made for those images, so only the tunnel Bricks of Kiln's own
catalog are offered and accepted, and the Relay refuses one of another type
or images. A tunnel records the Brick it was made from, with the images it
resolved to, and keeps it: redeploying pulls those images again. A tunnel
made before tunnels ran Bricks reads as Kiln's `tailscale` Brick, with the
images it already ran and no source, and nothing about its containers
changes. Built.

A database that an App needs should be a member of a group, not a container
in its Compose project: only then is it a database to Kiln, with the viewer,
dumps, backups and permissions one has.

The v1 format is retired, not kept beside v2. Copies already stored (a
Relay's snapshots, Hearth's catalogs, backup manifests) are converted when
read, through `readBrickRecipe` in the contracts, which is the only code
that knows v1. Game servers, databases and Apps are installed from a Brick.

An App is installed from an App Brick, which says what it deploys: an
image, or a Dockerfile or a Compose file. The Brick carries that file,
written in its recipe or kept beside it, or names one in a source chosen
at install, which is a repository or a file written in Hearth. Kiln's catalog
has one for each (`docker-image`, `dockerfile`, `compose`). An App Brick is
offered and accepted from any catalog whoever installs it sees: Kiln's own,
one they added, or one published to everyone
(`apps/web/src/server/visible-bricks.server.ts`). Hearth keeps an App's configuration, so
Hearth turns the Brick and its answers into it
(`appBrickDeploy` in the contracts) and the Relay deploys that
configuration as it always has. An App made from one of those generic
Bricks keeps no Brick: it is read as the one for what it deploys, as are
Apps made before Apps ran Bricks, and nothing about their containers
changed. An App made from any other Brick, alone or in a group, keeps the
Brick, its revision and its answers, follows it, and can be detached from
it ([Instance updates](instance-updates.md#which-apps-follow-a-brick)). A
Brick sets an App's image, or the file it carries, and its variables, and
Kiln makes the secrets it asks for. The folders it keeps are each on a Kiln volume, made with the
App and mounted before its first deployment. Its `ready` command is its
container's health check, which a deployment waits on. Its `command` is the
App's start command, and its public ports are published on its Relay.
A Brick goes by its ID after whose it is (`billy:paper`), from where its
recipe is kept; Kiln's own go by their ID alone
(`brickReference` in the contracts). An App or a group is also installed
from a custom Brick, a recipe at a link of its own that its owner saved, as
a game server is: whoever would run a recipe reads it, a Relay for a game
server's and Hearth for the rest (`loadBrickSource`).

Adding any of them opens the same dialog (`AddInstanceDialogHost`): pick
the kind, pick its Brick, then answer what that kind asks. Each page's Add
button opens it on its own kind. Everything about browsing Bricks is shared;
a kind adds one row to `brickKindPresentations`
(`apps/web/src/components/brick-kinds.ts`) for its categories and labels,
and one pane for what it asks before creating. A game server asks a name
and a Relay, and its Brick's inputs are answered on its Startup page; a
database answers its Brick's inputs there, since its version is chosen
once; an App answers its Brick's inputs there too, and where a Brick that
builds a file finds it.

An instance carries what its Brick says it is: `brickKind` and `brickType`,
from the `kiln.brick.kind` and `kiln.brick.type` labels on its container.
Whatever depends on what an instance is reads those. The older
`kiln.brick.network-mode` label is still written, for backups and for
containers made before the type was; one of those is read as `minecraft`
when its network mode is `minecraft-backend`.

The Brick picker still guesses its "Steam" category from a tag or an image
name.

Tied settings have four things to settle before they are built: secrets stay
in Hearth and the file only names them; a push acts with the authority of
whoever linked the repository, checked again each time; removing a database
or a volume from the file detaches it and never deletes data; and a push
that can't be applied leaves the last good state.

### What other formats have that Bricks don't yet

Read against Pterodactyl's and Pelican's eggs, Coolify's Compose services and
Railpack, before v2 was merged. None of it changed the format; each is an
addition for the step that needs it.

- **Values Kiln supplies to a template**: the port it allocated, the public
  host, a URL. Eggs have `{{server.build.default.port}}`; Coolify has
  `SERVICE_URL_` and `SERVICE_FQDN_`. Kiln tells a container nothing about
  the port it was given, so a game that advertises its own port can't (the
  Palworld Brick hard-codes one). Not as small as it looks: a port can change
  after a server exists, and its container is then rebuilt from the settings
  it already has without reading the Brick again, so a value written into
  its environment has to be worked out again there too. Apps need the same
  for their own URL (step 8).
- **Config files a recipe sets**: eggs set keys in `server.properties`, YAML,
  JSON or INI on each start; Coolify writes a file's content. The Java Ember
  does this in its entrypoint (the EULA, a first `server.properties`), which
  a Brick on a stock image can't. When a Brick first needs it.
- **An install step in a container of its own**: eggs' install script,
  Railpack's steps. A Brick could then use a stock image and a script where
  it needs an Ember image today, and it is what redeploying a game server
  would run again.
- **Generated values of a chosen form and length**: Coolify makes passwords,
  hex and base64 of 32, 64 or 128. `generate` makes one kind. Apps often need
  a key of an exact form (step 8).
- **A build with no Dockerfile**: Railpack, for a repository that has neither
  a Dockerfile nor a Compose file (step 8).

Smaller: prompts that watch the console and offer a fix, as eggs' `eula` and
`java_version` features do (extras for a `type`); several named start
commands to choose from; files people can't edit; Compose services left out
of an App's health; a category beside tags, where the picker guesses "Steam"
from a tag or an image name today.

## Order of work

1. Kill on every instance, with one rule for stopped and failed. Done.
2. One power permission for every kind. Done.
3. Remove unused Relay requests and checks for older Relays. Done: the
   Relay announces no features and Hearth checks none, browser capabilities
   are only v2, Relays pair only through their announcements, and responses
   carry every field the Relay sends. What stays is what an outdated Relay
   needs to connect and update, and Hearth's own feature list, which a Relay
   a release behind still reads.
4. The new Brick format, with the v1 converter and the official recipes.
   Done for game servers: Hearth and Relays read `kiln.brick/v2`, and
   convert v1 where it is stored.
5. `kind` and `type` in place of the Brick ID and game name checks. Done:
   an instance says its kind and type, and console completion is something
   a Brick declares.
6. One redeploy for every kind. Done: one permission (`instance.deploy`)
   and one Relay request (`instance.deploy`) deploy a game server, a
   database or an App again as it is set up. Resource limits followed the
   same way: `instance.limits.write` is one permission and one request,
   and each kind still applies them its own way.
7. Databases as Bricks. Done: the five engines are official Bricks, the
   Relay creates a database from its Brick, and Hearth records the Brick,
   image and port each database runs instead of a table of engines. Game
   servers and databases are added from one dialog. Only those five Bricks
   run, not another catalog's; a database's version is chosen when it is
   created, and moving one to another major version is not built.
8. Apps as Bricks. Apps are installed from Kiln's three generic Bricks, in
   the one Add dialog, and Umami and WordPress from group Bricks that bring
   their databases (instance groups, pulled forward from step 11). An App made from a
   catalog Brick follows it: it is offered the Brick's newer revisions, and
   can be detached. Its web port gets a new App its address and first web
   route, each folder it keeps is on a volume from the start, and its
   `ready` command is its container's health check. Its `command` starts
   it, and its public ports are published on its Relay. A Brick can carry
   the Compose file or Dockerfile its App runs, as Beszel's hub and agent
   do. An App or group Brick is installed from any catalog its installer
   sees, and a Brick goes by its ID after whose it is. Done.
9. Domains for every kind. Done: a database's public domains are rows of
   its Routes table, beside its tunnel names. Its first opens it to the
   internet at a port, through a gate that holds the port and serves each
   domain's certificate ([Public databases](relay-runtime.md#public-databases)), and
   deleting its last closes it. One that's open can't be moved, only closed
   first. An IP allowlist comes as a feature of every instance.
10. One instance page, with each kind's own tabs.
11. Tunnels as their own kind, each one instance reaching Relays through
    its gateways, and one primary address per instance. Done but for its
    pages; see [Tunnels](#tunnels).
12. One terminal path. Done: every shell, an instance's, the Relay's host's
    or one of Kiln's own containers', is one session the Relay keeps, opened
    with the six `terminal.*` requests that name their target, and shown by
    one stream and one page section. A shell in a game server, a database or
    an App takes `instance.terminal`. A database's Terminal opens a shell,
    not its signed-in client; signing in from it in one click is #936.
13. One log path. Every kind fills the same Logs page
    (`InstanceLogsPage`) with its containers and its deployments, and every
    deployment's log is kept by one store on the Relay, in one format, and
    read with `instance.deployment.read`. Reading any kind's logs takes
    `instance.logs.read`. Done.
14. One permission model. Permissions still work three ways by kind: an App
    can't be shared on its own, only through its Relay, and a game server's
    or a database's owner holds `all` in code, which no preset can narrow.
    The target: every instance can be granted on; ownership is a role (it
    transfers and can't be removed) and an owner's authority is an ordinary
    grant made with the instance from a preset its Relay names; and whether
    an instance is confined to itself (no host folders, privileged mode,
    Docker socket or host network) is the instance's own, so a confined App
    is granted on like a game server and only one that reaches the node
    takes the Relay's permissions. Owning a game server without its
    terminal is an exception in code until then.

15. One model for every name: domains with a DNS provider (a DNS service,
    a tunnel, or managed elsewhere) and every name an address under one.
    See [Domains](domains.md#where-this-is-going-one-model-for-every-name).

16. The CLI on the pages' operations. Done: the CLI asks Hearth's one CLI
    API ([CLI API](cli-api.md)), whose every endpoint runs the read or the
    operation a page runs, by an instance's ID alone, for a game server, an
    App, a database and, where the verb exists, a tunnel. A game server,
    an App (from an image, a repository, or a Compose file or Dockerfile
    sent with it, with a new or existing database) and a database are
    created from it, from the Bricks it lists, and an App from its
    repository's Kiln file too; an instance's domains are listed, added,
    changed, removed and starred one at a time, by the operations its
    Network page runs, and any instance's ports
    (`kiln ports`, for a game server or an App) listed, added, changed and
    removed one at a time, the only way an App's ports change from the
    CLI; a database is connected to and disconnected from a game server, an
    App or another database on its Relay; a Relay's volumes are listed,
    read, created, renamed and deleted (`kiln volumes`), and those an App
    uses listed; what an App mounts is listed, and its settings' mounts
    added, changed and removed one at a time (`kiln mounts`), by the
    operation its page runs; backups are listed as the Backups page
    narrows them, and a volume, or an App as each volume it uses, backed
    up by the run it starts; an App's deploying of each push is turned on or off; and an App's environment (by variable, names read
    and values never), what it runs, its start command and health check,
    its repository, and whether it follows its Kiln file are changed. Not offered from the CLI
    yet: installing a group Brick, detaching an App from
    its Brick, creating a tunnel, renaming an address, SFTP for anything
    but a game server, a database's credentials, and its dump export and
    import.
