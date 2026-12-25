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
can't be locked or deleted. While it's the only one, and no plan lets people
start their own, Kiln's pages don't mention workspaces outside Platform admin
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

Someone invited is in it once they accept, in Settings → Workspaces. Their
invitation's link also sets up a new person's account, for seven days
(`account-setup-links.ts`): emailed when Kiln can send email, and otherwise
shown to whoever invited them, to pass on. An account that already has a
workspace can't be set up on another person's word, so inviting an address
never gives anyone what was set up for its owner.

Someone who leaves or is removed keeps nothing there. Access they were given
on its Relays is revoked, and what they own on them passes to the
longest-standing other owner. Someone who stops managing the workspace hands
over the Relays they added, but keeps the rest. A workspace always has an
owner.

Changing a Relay's owner moves it to the new owner's workspace, unless they're
already in the one it's in.

## Allowances

A workspace may use what its active allowances add up to. Each has a plan's
limits, times how many of it there are, or limits of its own. A limit that's
left empty is no limit, and leaves the whole without one. No allowance at all
allows nothing.

| Limit          | Counts                                                             |
| -------------- | ------------------------------------------------------------------ |
| Relays         | Relays in the workspace                                            |
| Backup storage | Its Relays' backups on destinations this Kiln provides to everyone |

- **At its Relays**, it can't add another.
- **Over its Relays**, as when a plan is cancelled, it's read-only. Everything
  keeps running, and people can still look, back up, download, and remove a
  Relay. It's back to normal as soon as it's under its limit.
- **At its backup storage**, new backups to this Kiln's destinations are
  refused. Backups to someone's own destination or a Relay's disk aren't
  limited, and the last backup of something being deleted is always kept.

Nothing is ever stopped or deleted for being over a limit
(`settleWorkspace`).

A platform administrator can also **lock** a workspace. Its people then can't
reach its Relays at all, however they got access, until it's unlocked. What
runs there keeps running.

## Plans

A plan is a name for limits, kept in Platform admin → Workspaces. Changing one
changes every workspace on it there and then. One plan can be marked as the
one anyone can start a workspace on; each person can start one.

## Connectors

Hearth knows nothing of payments. A billing service, or any site of yours,
sets workspaces up over HTTP with a provisioning token, made in Platform admin
→ Workspaces. The token opens these routes and nothing else in Hearth:

| Request                                    | Does                                         |
| ------------------------------------------ | -------------------------------------------- |
| `GET /api/provisioning/v1/plans`           | Lists plans and their keys                   |
| `PUT /api/provisioning/v1/workspaces/:ref` | Makes a workspace for an email address, once |
| `GET /api/provisioning/v1/workspaces/:id`  | A workspace's status, limits and use         |
| `PUT /api/provisioning/v1/allowances/:ref` | Says what an allowance is now                |
| `GET /api/provisioning/v1/allowances/:ref` | What it was last said to be                  |

`:ref` is the connector's own name for something, such as a customer's or a
subscription's ID. A connector says how things are now, not what happened, so
it can repeat any request:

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
Refusals are `{"error": {"message": …}}` with a 400, 401, 404 or 409. A 503
says when to try again in `Retry-After`.

Provisioning a workspace doesn't email anyone. A new owner signs up in Hearth
with the same address, which emails them a link to set up their account, so
Hearth needs email delivery for this.

## Known limits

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
