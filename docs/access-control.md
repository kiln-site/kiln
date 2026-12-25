# Access control

Every person in Kiln is one user record, created the first time someone
invites their address. Whether the account is verified, whether it is
enabled, which resources it can reach, and what it may do there are separate
facts. The permission catalog, its collections, the Kiln presets, and the
implications between permissions live in
[`packages/contracts/src/access-permissions.ts`](../packages/contracts/src/access-permissions.ts);
Hearth, the CLI, and Relays all read that one list.

[Security policies](security-policies.md) can require additional verification for
moves, deletions and access changes. They can also limit CLI write access.

## Accounts

Addresses are trimmed and lowercased, and each belongs to one account.
Inviting an address that has no account creates one, enabled and unverified,
with no way to sign in yet. Inviting it again, or to more resources, reuses
the same account and never changes its status, verification, credentials, or
platform role.

**Verification** follows only from recorded evidence (`account-policy.ts`):

- **Email**: `emailVerifiedAt`, set by Better Auth's email verification or by
  redeeming an emailed claim.
- **Manual**: `manuallyVerifiedAt` and `manuallyVerifiedBy`, set when a
  platform administrator verifies the account, when someone redeems a claim
  an administrator issued, or, with no actor, when public sign-up is on and
  email delivery is not, since nobody can prove a mailbox then.
- **Legacy**: `legacyVerificationRecordedAt`, for accounts verified before
  Kiln recorded how.

Better Auth's `emailVerified` flag alone proves nothing. Changing an
account's email clears all three.

**Status** is `enabled` or `disabled`, with who changed it, when, and why.
Only platform administrators change it. A disable with an expiry lapses on
its own; setting status from the Users page clears any expiry. Kiln keeps at
least one enabled, verified platform administrator: it refuses to disable,
demote, or remove the last one.

An **unverified** account can only sign in, sign out, verify, reset its
password, switch to another signed-in account, and read its own status.
Better Auth refuses every other endpoint for it.

A **disabled** account keeps its sessions and CLI credentials and can still
sign in. If it is verified, it can still manage its own profile, security,
sessions, linked CLIs (except approving a new link), and appearance. It can't
reach resources, invite people, or use any administrator authority. Every
resource and administration server function first requires an enabled,
verified account (`requireEligibleResourceUser`), and this check comes before
the platform administrator bypass. Enabling the account restores its access
on the sessions it already has.

### Setting up an invited account

An invited person sets up their account from the invitation link itself.
Opening it while signed out shows the invitation with a name and password
form, and **Create account & join** sets the password, signs them in, and
accepts the invitation. Either link works:

- The emailed link carries a key derived from the invitation's ID and
  `BETTER_AUTH_SECRETS` (`invitation-link-key.ts`). Only that email has it,
  so setting up from it records email verification.
- A link the inviter shares records manual verification by the inviter, who
  vouched for whoever they gave it to. That's the token link returned when
  the invitation is made, or the access table's **Invitation Link**, which
  carries a separate share key for viewers with `access.invite` there.
  Whoever opens a shared link first sets up that email's Kiln account, with
  anything else the same person invited it to, so it's as sensitive as a
  password setup link. It doesn't work once someone else gave the account a
  [workspace](workspaces.md#people), access or a platform role, or has an open
  invitation to any of these for it, unless it's the token link and a platform
  administrator made the invitation.

The link sets up the account once. Afterwards the account has a password and
the link only leads to sign-in. A person whose account already has a password
or passkey signs in, and returns to the invitation.

An account with no password or passkey can also be set up with a **claim**: a
single-use link that expires after 30 minutes. The person can request one by
email while email delivery is configured, at most once a minute, from **Claim
an invited account** on the sign-in page. A platform administrator can also
issue one and share it by hand. Redeeming a claim sets the password and
records email or manual verification, depending on which kind it was. One
issued by hand invalidates the account's earlier ones, and an emailed one only
earlier emailed ones, since anyone can ask for it. Setting up the account
either way spends any open claim. Redeeming a claim doesn't accept any
invitation.

Whoever runs a [workspace](workspaces.md#people) also makes such a link when
they invite someone without a password or passkey. It lasts seven days.
Another workspace's invitation leaves it alone, but issuing a claim, or
cancelling the invitation, ends it.

With public sign-up off, Better Auth's sign-up endpoint refuses new accounts,
so invited people use their invitation or a claim instead.

## Invitations

People are invited to a Relay, a game server, or a database. An App can't be
shared directly: people reach it through its Relay or by owning it. One
invitation can name up to 25 distinct resources, each with its own
permissions and presets. Kiln checks each one against the inviter's authority
and commits them all in one transaction. Each resource gets its own access
grant (`access_grant`, state `pending`, `active`, or `revoked`) and its own
invitation attempt (`invitation`), which expires after seven days. A resource
where the person already has active access, or which they own, is reported as
existing and left unchanged.

| Action       | Who                                       | Effect                                                                                                       |
| ------------ | ----------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| Accept       | The invited account, enabled and verified | Grant becomes `active`. Acceptance never verifies the account.                                               |
| Admin accept | A platform administrator                  | Same, recorded as `acceptance_method = 'admin'`. The recipient needs an enabled, verified account to use it. |
| Decline      | The invited account                       | Attempt declined; the grant grants nothing.                                                                  |
| Cancel       | Anyone with `access.manage` there         | Attempt cancelled; the grant grants nothing.                                                                 |
| Revoke       | Anyone with `access.manage` there         | Grant becomes `revoked` and its open attempts are cancelled.                                                 |
| Re-invite    | Anyone with `access.invite` there         | Replaces the pending grant's permissions and cancels the old attempt. Revoked access becomes pending again.  |

Each decision is bound to the account the invitation was made for, never to
an email address. Expiry is checked against the clock whenever an invitation
is read or used, so no cleanup job is needed. Repeating an accept or a
decline that already happened succeeds; any other decision on a finished
attempt fails. A pending grant with no live attempt grants nothing.

Email goes out after the transaction commits, as a durable operation
(`access-invitation-delivery.ts`). It retries after 2, 10, and 30 minutes,
then 2 hours, then every 6 hours, and stops once the invitation is answered,
revoked, or expired. The emailed link names the invitation by ID with its
key, so sending it again needs no stored secret. A signed-in recipient answers
it as the invited account. The inviter gets a token link they can share
themselves. A failed email never undoes the account or the invitation.

Platform administrators give platform roles. An account picked on the Users
page, or any account that can already sign in, gets the role at once. Any
other address gets a platform invitation instead. It expires after seven
days and is accepted by token from the invited account. Kiln emails it once
when it's made, with no retries.

## What access covers

A person's access is either to a whole Relay or to one instance on it. Which
of the two a kind can have follows from what it can do to its Relay's host:

| Kind        | Access to it alone          | Making one takes, on its Relay      |
| ----------- | --------------------------- | ----------------------------------- |
| Game server | Yes                         | `instance.create`                   |
| Database    | Yes                         | `database.create`                   |
| App         | No: through its Relay only  | `app.create` and `app.manage`       |
| Tunnel      | No: through its Relays only | See [Tunnels](instances.md#tunnels) |

The Relay confines a game server or a database, so either can be handed to
someone who gets nothing else there. An App can run any container: a Compose
file can bind the node's files or its Docker socket, and any App can run an
image its Relay can pull. So creating and configuring Apps are always
Relay-wide. Give them only to someone you'd trust with the Relay's host and
every App on it. `app.create` alone makes nothing: every way of making an
App, from Hearth, the CLI, a Brick, a group, a Kiln file or a copy, takes
`app.manage` with it (`instanceCreatePermissions`).

Owning an App gives only what [Ownership](#ownership) says, which isn't
configuring it.

### Registry logins

A saved login for a private registry (see
[Registry logins](app-deployments.md#registry-logins)) is offered to the Apps
of the Relays it names:

| To                                      | Takes                                                                            |
| --------------------------------------- | -------------------------------------------------------------------------------- |
| Save one, or offer it to more Relays    | `app.manage` on each Relay                                                       |
| Offer it to every Relay, later ones too | A platform administrator                                                         |
| Pick it for an App                      | `app.manage` on the App's Relay                                                  |
| Change or delete it                     | Whoever saved it, with `app.manage` on every Relay it names; or an administrator |

Someone who saved a login and then lost one of its Relays can't change it, so
they can't move a password an administrator has since saved to a Relay of
their own. Only administrators change a login offered to every Relay, or one
whose Relays have all been removed.

Nobody is shown a saved password. It can still reach those who may pick it: an
App can be given its Relay's host, and the login passes through there as the
App deploys. Save logins that can only read images, and offer each only to
Relays whose App managers you'd trust with it.

## Permissions

An account's authority on a resource is the union of everything that applies
to it. There are no deny rules. The one thing that subtracts from it is the
state of the [workspace](workspaces.md#allowances) a Relay belongs to: a
read-only one leaves reading, backing up and removing its Relays, and a locked
one leaves nothing, except to platform administrators.

- **Platform administrator**: everything, everywhere. Showing Kiln's
  recovery code again, after its first showing, also takes a fresh
  two-factor code; see [Recovery](self-hosting.md#saving-it-from-hearth).
- **Ownership**: see [Ownership](#ownership).
- **Workspace role**: applies to every Relay in the
  [workspace](workspaces.md#people), and to everything on them.
- **Relay grant**: applies to the Relay and to every game server, database,
  and App on it, including ones added later. Kiln never writes per-child rows
  for it.
- **Direct grant**: applies to one game server or database.

Each grant holds direct selections and preset assignments. A selection names
either a permission or a collection. Collections are generated from the
catalog: one `<block>.all` per editor block, one `<scope>.all` per resource
kind, and `all`. Kiln stores the collection key, not its members, so
selecting a collection includes permissions Kiln adds to it later. Selecting
every current member one by one does not. Stored permissions that the catalog
or a database's engine no longer supports grant nothing; they don't cause
errors. New input that names them is rejected.

Implications are transitive and listed in the contract, for example: file
write includes file read, kill includes restart, stop, and start, and
`access.invite` includes `access.read` and `preset.create`. Every Relay, game
server, database, or App permission also includes its kind's `.read`. Shared
permissions (people, presets, backups, schedules) reveal only the resource
they're granted on. At Relay scope, backup and schedule permissions also
reveal that Relay's game servers and databases, but people and preset
permissions don't. Any Relay grant reveals the Relay.

What every kind of instance has takes one `instance.*` permission, which
reaches each instance its grant covers. On one game server or database it is
that instance's alone; on a Relay it is every instance's that has it, and it
reveals those kinds there.

- **Files**: `instance.files.*` is a game server's files and an App's. An
  App's files can reach the Relay's host, so a file permission on a Relay is
  that much authority. A Relay's own host files keep `relay.files.*`, and a
  database's dumps keep `database.dump.*`.
- **Power**: `instance.power.*` starts, stops, restarts and kills a game
  server, a database or an App. Configuring an App (`app.manage`) doesn't
  include its power.
- **Deploying**: `instance.deploy` deploys a game server, a database or an
  App again as it is set up, and restarts it without taking power over it. Configuring
  an App (`app.manage`) or a game server (`instance.configuration.write`)
  doesn't include it, so saving an App's source and deploying it at once
  takes both.
- **Resource limits**: `instance.limits.write` changes the memory, CPU and
  disk limits of a game server, a database or an App. It doesn't read a
  game server's configuration, and configuring an App (`app.manage`)
  doesn't include it.
- **Terminal**: `instance.terminal` opens a shell in a game server's, a
  database's, or an App's container. A database's shell reaches its data
  files and its engine's login. An App's can reach the Relay's host, so on
  a Relay it is that much authority. A Relay's own host shell keeps
  `relay.terminal`.
- **Logs**: `instance.logs.read` reads a game server's, a database's or an
  App's deployment logs, and a database's or an App's containers' output.
  A game server's own output is its console (`instance.console.read`), and
  sharing a game server's log stays its own (`instance.logs.share`). A
  Relay's and Kiln's own containers keep `relay.logs.read`.
- **Changing the network**: `instance.network.write` changes a game
  server's ports and web routes, and an App's web routes, with the DNS
  records and certificates that go with them. Configuring an App
  (`app.manage`) doesn't include it. Reading them isn't shared: a game
  server's are read with its network (`instance.network.read`), and where
  an App is served is read with the App (`app.read`), since its pages show
  it. A database has no web routes, and its connections keep
  `database.network.*`. Opening a database to the internet, or closing it,
  takes `database.network.public-port.write`, which includes changing its
  connections.

Only what one kind alone has keeps that kind's name. `database.all` covers a
database's power, since power can be granted on one database; selected on a
Relay, that power reaches every instance there. `app.all` covers what Apps
alone have, not their files, power, deploying, limits or web routes.

**Presets** come in two kinds:

- Kiln's built-in Observer, Operator, and Administrator presets, which can't
  be edited and are assigned by key.
- Custom presets that belong to one Relay, game server, or database. They can
  be assigned only on that resource. To reuse one elsewhere, copy it.

Assignments are live: editing a custom preset changes everyone it's assigned
to. A preset that's still assigned can't be deleted. Creating a preset takes
`preset.create`; editing or deleting one takes `preset.manage`. Edits are
checked against the preset's revision.

**Delegation**: adding access, editing it, or saving a preset expands the
proposed selections, implications included. Every permission that change adds
must be one the actor holds on that resource right now, checked again inside
the transaction (`assertDelegation`). Removing permissions needs no such
check. A Relay-wide grant takes authority from Relay grants only, never from
access to its game servers. Who invited whom confers nothing: revoking an
inviter leaves the people they invited alone.

**Ceilings** limit credentials further but never add authority. A read-only
CLI link refuses every mutation, and a link with no expiry must be read-only.
SFTP gives each game server only the file actions its effective permissions
allow, minus the writes a read-only CLI token can't make, and its password is
that token: the Relay refuses any other without asking Hearth, and counts it in
`relay.sftp.logins.failed`. To create a Relay
machine client, a person must hold, on that Relay, every permission the
client's role or actions map to (`permissionsForRelayClientPolicy`). The
Relay enforces the read-only action list itself.

## Ownership

A Relay and everything on it belong to its [workspace](workspaces.md), which is
the owner that tables and info pages show. Each resource also has exactly one
person who holds access to it by themselves, whatever they were given. Pages
say that person is **in charge** of it; the code, and the rest of these docs
where they speak of access, call them its owner. A Relay's is the person who
added it (`relay.created_by`). A game server's, database's, or App's is its
creator (`owner_id`). A game server whose creator is unknown is owned
provisionally by its Relay's owner, until the Relay's audit log names who
created it. Owners of a Relay or a database hold `all` there; on a Relay,
that covers everything on it. A game server's owner holds `all` but its
terminal (`instance.terminal`): whoever may create game servers gets no
shell in the ones they create unless it's granted, on the Relay, since an
owner's own access can't be edited. An App's owner holds only `app.read`,
`instance.logs.read`, and `app.delete`.
Configuring an App, opening its shell, and using its files can reach the
Relay's host, so those still take permissions on the Relay: `app.manage`,
`instance.terminal`, and file permissions. Its power takes
`instance.power.*` and deploying it `instance.deploy`, on the Relay too.
A tunnel's owner is the owner of the network it came from, or whoever made
it: they may do everything to it, on every Relay it reaches, whatever else they
hold there. The Relay's [workspace](workspaces.md) limits that as it limits
everyone: a locked one leaves them nothing on its Relays, a read-only one
leaves only what it leaves others, and someone removed from it keeps the
tunnel but not its gateways there. Anyone else needs the `instance.*`
permission on the tunnel's Relay, as for an App: a tunnel can't be shared on
its own yet (`requireGatewayPermission`). Reading it takes `instance.read`
there, which lists it on Infrastructure → Tunnels with what else they may
do with it; changing its tailnet stays a platform administrator's.

Only the owner or a platform administrator can put someone else in charge: an
enabled, verified account that already has access there, by an active grant on
the Relay or the resource, being in charge of the Relay, a place in its
[workspace](workspaces.md), or the platform administrator role. Someone put in
charge of a Relay takes it to their own workspace when they aren't in its
workspace. That one needs room, and only an owner of the workspace it's in may
let it leave ([People](workspaces.md#people)). Other than for an App, it also
takes `access.manage` on the resource. Nothing on a read-only or locked workspace's
Relays changes owner, except by a platform administrator. The owner's own grant
on a resource can't be edited until ownership moves. The Users page won't
remove someone who is still in charge of something. Removing a person takes
them out of their workspaces, revokes their grants, cancels their platform
invitations, and drops their platform role; the account itself stays, with a
workspace of its own. It deletes any other that only they are in, unless it has
Relays or something a connector provides, and is refused while they are the
only owner of one of those. Relays nobody added don't count in an
administrator's own workspace, since those
[move on](workspaces.md#everyones-own) with the role.

## Platform roles

Platform authority comes from the role, `admin` or `relay_creator`, shown as
Kiln Admin and Relay Creator. No grant, collection, or preset carries it,
and a resource's `all` never does. Relay creators can pair Relays and add
Brick catalogs and custom Bricks. They and platform administrators always have
a [workspace of their own](workspaces.md#everyones-own), without limits for as
long as they have the role. Anyone else pairs Relays by owning or administering
a workspace with room. Only platform administrators can manage
accounts (status, verification, claims, platform roles, platform
invitations), accept invitations for others, update Hearth, reach Kiln's own
services, schedule Kiln's backups, and use the remaining platform permissions
in `apps/web/src/lib/permissions.ts`: backup storage and limits, the default
appearance, and overriding the public-port range.

Accounts are managed from Kiln → Platform admin → Users, which lists everyone. Opening
a person shows their account, workspaces, sign-in methods, what they can reach,
and links to their activity. The server decides which account actions the
dialog offers (`getUserProfile`): it blocks, with the reason, what the
account operations would refuse, such as removing yourself or someone who is
still in charge of something, or disabling the last enabled, verified Kiln Admin.

## Enforcement

Checks run on the server, in Hearth's server functions and the CLI API, and
in the Relay for its actions. Resolving a scope loads the account's grants
for that resource and its Relay once per request, then checks permissions
against that local set. Resource lists, the Access page directory, and
schedule targets show only what those grants reach; the Access directory
filters in SQL before paginating. A resource the account can't reach looks
the same as one that doesn't exist.

Files open under a file root: a game server's ID, `app:<id>` for an App's
folder or one of its volumes, `database:<id>` for a database's dumps, and
`relay:<id>` for a Relay's host files. Which permission a root's files take
is decided in one place on each side. Hearth resolves it with
`fileRootPermission` (`apps/web/src/lib/file-root-permissions.ts`) and checks
it with `requireFileRootPermission`; the Relay resolves its action with
`fileRootAction` (`apps/relay/src/permissions.ts`) and, for moving files in
or out, `fileTransferAction` in the contracts. Code that takes a file root
calls these and never reads the root's prefix to pick a permission.

Browser capabilities for consoles, files, and usage are issued only after
Hearth reads the account, session, and authorization revision again. If the
revision keeps changing during issuance, the capability is refused. Relays
bound each capability with a lease of at most 60 seconds for reads and 30
seconds for writes; see [Relay browser sessions](relay-browser-sessions.md).

Any change to someone's authority advances that person's revision
(`authorization_subject`) and records a delivery intent for the affected
Relays, both in the change's own transaction. This covers status,
verification, platform roles, grants, accepted invitations, presets,
ownership, deleting a resource, and revoking a session or CLI link. After
commit, Hearth pushes the new revision to those Relays, which drop what they
cached for that person. Open tabs refresh through the `access` realtime topic. Deleting a
game server or database removes its grants, presets, and open invitations.

## Known limits

- Schedules have no owner with authority over their targets. Seeing a
  schedule takes `schedule.read` on every target; editing or running it takes
  the matching schedule permission and each action's permission on every
  target, so a schedule with any target someone can't reach is hidden from
  them. Schedules keep running in the background whatever their creator's
  current access, except for backups to the creator's own destination, which
  stop once they may no longer download what's backed up (see
  [Scheduled backups](backups.md#scheduled-backups)). Nothing defines who
  controls a schedule whose targets only some people can reach.
- Custom presets can't be shared across resources, only copied.
