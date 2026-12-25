# Workspaces

A workspace owns Relays, and so everything that runs on them. It has people,
and limits on what it may use. Three questions stay apart:

- **Access**: what someone may do, from their role in a workspace or from
  access they were given. See [Access control](access-control.md).
- **Allowance**: how much a workspace may use. It never decides who may do
  what: roles and permissions are the same on every plan.
- **Staff**: who runs this Kiln, which is a
  [platform role](access-control.md#platform-roles).

Every Relay is in exactly one workspace. The installation has one of its own,
"Kiln", which holds what platform administrators add. It has no limits, and
can't be locked or deleted.

Kiln → Workspaces lists every workspace for platform administrators, and only
their own for anyone else, or for an administrator in personal view. It's in
the sidebar for administrators outside personal view, for people who are in
one or invited to one, and for everyone once a plan lets people start their own
(`usesWorkspacesEffect`).

A workspace has a 12-character ID from the same directory as
[instances](instance-ids.md), so it's never given to anything else.

Someone who was only given access to a Relay, a game server or a database
isn't in a workspace and doesn't need one.

## People

| Role          | On the workspace's Relays | In the workspace                             |
| ------------- | ------------------------- | -------------------------------------------- |
| Owner         | Administrator preset      | Everything, with who owns it and deleting it |
| Administrator | Administrator preset      | Adds Relays, renames it, and manages people  |
| Operator      | Operator preset           | Sees who is in it                            |
| Observer      | Observer preset           | Sees who is in it                            |

A role covers every Relay in the workspace, later ones too. It's worked out
when access is read (`loadResourceGrantsEffect`), so there are no grants to
keep in step.

Someone invited is in it once they accept, in Kiln → Workspaces. Their
invitation's link also sets up a new person's account, for seven days
(`account-setup-links.ts`): emailed when Kiln can send email, and otherwise
shown to whoever invited them, to pass on. Once someone else gave an account a
workspace, access or a platform role, or invited it to any of these, only a
platform administrator's own link or one emailed to its address sets it up. So
inviting an address never gives anyone what others set up for its owner.
Without email, someone invited by two people needs a platform administrator's
link.

Someone who leaves or is removed keeps nothing there. Access they were given
on its Relays is revoked, and what they own on them passes to the
longest-standing other owner, or to a platform administrator when nobody else
can sign in as one. Their Apps stop following a Kiln file and lose the leaver's
Personal variables, which the new owner sets up again if they want them. An App
that deploys on push still does, so take away push access to its repository
too.

An owner or administrator who becomes an operator or observer hands over the
Relays they added, but keeps the rest. An owner can't leave, be removed or stop being one unless
another owner's account is enabled. If a platform administrator disables the
last one, they make someone else an owner.

Invitations to a workspace are cancelled when whoever sent them is removed or
stops managing it, and invitations to own it when they stop being an owner.
That goes for a platform administrator's too, once they aren't one.
Someone who leaves by themselves keeps theirs open, so they can invite whoever
takes over first. Access people gave others on its Relays stays until it's
[revoked there](access-control.md#invitations).

Changing a Relay's owner moves it to the new owner's workspace, unless they're
already in the one it's in. Only an owner of the workspace it leaves, or a
platform administrator, can move it out, and the new owner needs a workspace of
their own with room for it. When a platform administrator moves one, room is
made for it, unless that workspace is read-only or locked.

Whoever manages the workspace can pair any of its Relays again, whoever added
it, unless the workspace is read-only or locked.

A Relay that was removed leaves its backups and history with the workspace it
was in, under its ID (`removed_relay`). So it can only be added back there,
or to another workspace by an owner of that one or a platform administrator.
Once that workspace is deleted, the same Relay can be added anywhere.

## Adding Relays

A Relay Creator can always add one. When no workspace they own has room, a new
one is made for them without a limit on Relays, unless one of theirs is
locked. If they lose that role, it keeps the Relays it has and can't add more,
until they have the role again (`followRelayCreator`). Limits a platform
administrator gave it stay as they are. Anyone else needs a
workspace with room that they own or administer.

## Allowances

A workspace may use what its active allowances add up to. Each has a plan's
limits, times how many of it there are, or limits of its own. A limit that's
left empty is no limit, and leaves the whole without one. No allowance at all
allows nothing.

| Limit          | Counts                                                             |
| -------------- | ------------------------------------------------------------------ |
| Relays         | Relays in the workspace                                            |
| Backup storage | Its Relays' backups on destinations this Kiln provides to everyone |

Each backup counts at its full size, as it does towards
[retention limits](backups.md): thirty incremental backups of a 10 GB game
server count as 300 GB, however little each added to the bucket.

- **At its Relays**, it can't add another.
- **Over its Relays**, as when a plan is cancelled, it's read-only. Everything
  keeps running, and people can still look, back up, download, and remove a
  Relay. Pages of what's on its Relays say so. It's back to normal as soon as
  it's back within its limit.
- **At its backup storage**, new backups to this Kiln's destinations are
  refused. Backups to someone's own destination or a Relay's disk aren't
  limited, and the last backup of something being deleted is always kept.

Nothing is ever stopped or deleted for being over a limit
(`settleWorkspace`).

A platform administrator can also **lock** a workspace. Its people then can't
reach its Relays at all, however they got access, until it's unlocked. What
runs there keeps running.

## Plans

A plan is a name for limits, kept in Kiln → Workspaces. Changing one
changes every workspace on it there and then. One plan can be marked as the
one anyone can start a workspace on. Each person can start one, and can't start
another when that plan changes. A workspace set up for them, or made for their
Relays, doesn't count.

## Connectors

Hearth knows nothing of payments. A billing service, or any site of yours,
sets workspaces up over HTTP with a provisioning token, made in Kiln →
Workspaces. The token opens these routes and nothing else in Hearth:

| Request                                    | Does                                         |
| ------------------------------------------ | -------------------------------------------- |
| `GET /api/provisioning/v1/plans`           | Lists plans and their keys                   |
| `PUT /api/provisioning/v1/workspaces/:ref` | Makes a workspace for an email address, once |
| `GET /api/provisioning/v1/workspaces/:ref` | A workspace's status, limits and use         |
| `PUT /api/provisioning/v1/allowances/:ref` | Says what an allowance is now                |
| `GET /api/provisioning/v1/allowances/:ref` | What it was last said to be                  |

`:ref` is the connector's own name for something, such as a customer's or a
subscription's ID. Every connector shares these names, so with more than one,
start each one's with something of its own. A workspace the connector didn't
make is also found by its ID. A connector says how things are now, not what
happened, so it can repeat any request:

```sh
curl -X PUT https://hearth.example.com/api/provisioning/v1/workspaces/cus_123 \
  -H "Authorization: Bearer $KILN_PROVISIONING_TOKEN" \
  -d '{"email": "sam@example.com", "name": "Sam hosting"}'
# 201 the first time and 200 after, with the workspace's `id`: a7c39f204bd1

curl -X PUT https://hearth.example.com/api/provisioning/v1/allowances/sub_456 \
  -H "Authorization: Bearer $KILN_PROVISIONING_TOKEN" \
  -d '{"workspaceId": "a7c39f204bd1", "plan": "plus", "quantity": 1,
       "status": "active",
       "manageUrl": "https://billing.example.com/sub_456"}'
```

`status` is `active` or `ended`, and an ended allowance gives nothing.
`manageUrl` is where whoever runs the workspace changes or cancels it.

A refusal is `{"error": {"code": …, "message": …}}`. The code stays the same
between releases, and the message may not:

| Status | Codes                                                                       |
| ------ | --------------------------------------------------------------------------- |
| 400    | `invalid_request`                                                           |
| 401    | `unauthorized`                                                              |
| 404    | `workspace_not_found`, `allowance_not_found`, `plan_not_found`, `not_found` |
| 500    | `internal`                                                                  |
| 503    | `busy`, with when to try again in `Retry-After`                             |

Repeat a request that got a 500, a 503 or no answer.

Provisioning a workspace doesn't email anyone. A new owner signs up in Hearth
with the same address, which emails them a link to set up their account, so
Hearth needs email delivery for this.

## Known limits

- Incremental backups on a schedule aren't refused once a workspace's backup
  storage is full, since a Relay makes them without asking Hearth first. They
  still count towards it, so full ones, and any made by hand, are refused until
  there's room.
- Backups of a Relay that was removed don't count towards backup storage.
- Backups running at once can go a little over the limit together, since a
  backup's size isn't known until it's done.
- `kiln relays` confirms a joining Relay into the first of your workspaces
  with room. Choose another in Hearth.
- Someone who set up an address's account through a link another person
  shared never proved they read that mailbox. If a connector later makes a
  workspace for that address, it's theirs.
- Security policies, alert channels, shared variables and tags belong to the
  whole Kiln, not to a workspace.
