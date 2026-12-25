# Instance IDs

Every instance — a Relay, game server, App, database, or tunnel —
has one ID: 12 lowercase hexadecimal characters, such as `a7c39f204bd1`.

- It's the whole ID. There are no short IDs, prefix matches, or route IDs
  built from a Relay's ID and an instance's; URLs, the CLI, APIs, permissions,
  lock keys, and every record use the same 12 characters.
- It's unique across every kind and every Relay, live or deleted. Hearth's
  instance directory (`kiln_instance_id`) is the `InstanceDirectory` service
  (`apps/web/src/effect/instance-ids.ts`). `reserve` reserves each one,
  retrying a collision and, given a request key such as a create's idempotency
  key, returning the same ID however often that request is retried. An ID
  something else chose, such as a Relay's own, is taken with `claim`. Deleted
  instances keep their reservation, so an old reference never comes to mean a
  new instance.
- It says where the instance is. The directory records the Relay each game
  server, App, database and gateway is on: when its record is made (`claim`
  with its Relay), or for a gateway when its ID is reserved. A Relay is where
  it is, and a tunnel is on no one Relay. An instance never changes kind and
  never moves, since moving one makes a copy with an ID of its own, so the
  first Relay to hold an ID keeps it and another naming the same ID is
  refused. `locate` reads what an ID names and where it is, so anything given
  an ID alone, such as the CLI, knows where to look without being told its
  kind or its Relay. A reservation no Relay has been named for yet, a
  group's, a destination's and a workspace's name no instance there. A
  tunnel's and a gateway's are found from the moment they are reserved,
  before anything is made under them.
- It says what an ID is, not that the instance still exists. IDs outlive
  their instances, so a deleted App's ID still reads as an App on the Relay
  it was on. Whether an instance exists and what state it is in come from
  its own record and its Relay, which whatever acts on it asks next; the
  directory is never a list of instances. An
  [instance group](instances.md#instance-groups) takes its ID from the same
  directory, so a group's ID is never an instance's. So does a
  [backup destination](backups.md#storage-destinations)
  (`reserveInstanceIdEffect("destination")`): it is no instance, but a
  Relay's own disk is a destination under the Relay's ID, so no other
  destination may ever share an ID with a Relay. A Relay that turned up
  with a destination's ID would be refused when it paired. A
  [workspace](workspaces.md) takes its ID from the directory too, reserved in
  the transaction that makes it (`effect/own-workspaces.ts`).
- A Relay that was removed and paired again has the ID it had, and with it its
  backups and history. So `kiln_removed_relay` keeps which workspace a removed
  Relay was in, and [only that one's owners](workspaces.md#people) or a
  platform administrator may add it to another.
- What kind of instance it is comes from the instance, never from the ID.
  Keys that mix kinds name the kind: `app:<id>`, `database:<id>`,
  `relay:<id>` (a Relay's host files), and a game server's bare ID.
- A Relay's ID is an instance ID like any other, generated when its identity
  is first created and kept in `network/identity/identity.json`. Its Ed25519
  public-key fingerprint only authenticates it: pairing, signed challenges,
  and Hearth's `relay.fingerprint` column. The Relay signs its ID into its
  pairing response and join announcement.

The contracts are in `packages/contracts/src/instance-id.ts`
(`instanceIdSchema`, `InstanceId`, `newInstanceId`).

Other records keep their own formats: Kiln volume IDs (40 hex characters),
operations, backups, deployments, schedules and their steps (UUIDs), schedule
runs (deterministic hashes), and users.

Backup destinations had UUIDs before they took theirs from the directory.
Hearth's migration `0092_backup_destination_ids` gives each the first 12 hex
characters of a hash of its old ID (`migratedBackupDestinationId`), reserves
it beside the old one, rewrites every record that names it, and encrypts the
destination's keys again, which are bound to its ID. Each Relay computes the
same ID for the schedules and backups it stored. Object paths in a bucket
never held a destination's ID and stay as they are.

## The migration from the old IDs

Before, game servers, Apps, databases, and tailnets had 40-character
hexadecimal IDs, a game server's unique only on its Relay, and a Relay's ID
was its fingerprint. Each old ID becomes the first 12 hex characters of a
SHA-256 over its kind and old identity (`migratedInstanceId` in
`packages/contracts/src/instance-id-migration.ts`), so Hearth and every Relay
compute the same new ID on their own.

- Hearth's migration `0058_instance_ids` reserves the new IDs beside the old
  ones (refusing to continue if two coincided), rewrites every old ID in every
  table in one transaction — ID columns, JSON, lock keys, file roots,
  settings, notifications, encrypted App configurations — and shrinks the ID
  columns. Signed pairing records, key material, and the object paths of
  backups already in storage keep what they say.
- An old ID found both as a game server and as a tailnet, App, or
  database is the latter, on Hearth and the Relay alike: a Tailscale
  network's container carries a game server's label with the network's ID.
- Each Relay migrates its own state when it starts: its identity file, every
  SQLite record, and the state files that name instances. Docker labels can't
  be changed and volumes can't be renamed, so a migrated instance keeps its
  containers, volumes, networks, Compose project, directories, and backup
  repositories under their old names: the Relay records the old ID as the
  instance's physical key and translates old IDs it reads from labels. A
  container recreated later carries the new ID in its labels. Hostname
  aliases answer to both the old and the new name.
