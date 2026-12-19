# Security policies

Platform administrators manage policies in **Kiln → Platform admin → Policies**.
On a game server, App or database, **Info → Effective policies** shows the
rules that apply to the signed-in person and the policies they came from.

## Defaults

A migration creates two editable policies once. **Require password on delete**
covers all instances except those tagged `temp:instance`. **Limit CLI write access**
caps new write links at 30 days for all accounts. Upgrading preserves the
expiration of every existing link. Changing or deleting either policy
persists across restarts. If the tag name is already taken, Kiln creates
a fresh tag such as `temp:instance-2` so existing instances keep their protection.

Four examples start disabled. They cover agent cleanup, final backups,
move verification and two-factor verification for access changes. The
backup example excludes Apps, which cannot take final backups. The
access example covers both instance and platform access changes. A fifth,
**Back up new instances daily**, gives every new instance Kiln's
`backup:daily` tag; it comes with that tag, so it's missing where the tag
never was. While it gives the tag, the tag can't be deleted. Edit the
targets and exclusions before enabling an example. The table counts
each instance once per column, even if it belongs to several excluded tags.
Disabled policies have no effect.

## Let an agent clean up a test instance

1. Create a disposable instance with the agent’s write link. A platform
   administrator can tag it at creation or use the creating link to run
   `kiln tag add temp:instance <id>`. Check the tag named in the policy first.
2. Confirm the ID, exact name and whether any data should be kept.
   For an authorized deletion without a backup, run

   ```sh
   kiln delete <id> --confirm "<exact name>" --no-backup --no-password --json
   ```

The default exclusion skips the password for **anyone with delete permission**
on a tagged instance. It never schedules a deletion. To restrict this to the
creating link, enable **Agent cleanup** on that same tag.
A second link for the same user, a replacement link, Hearth and instances
without a recorded creator then require the password. If a final backup is
required, provide a destination such as `--storage local` instead of
`--no-backup`.

## Choosing rules

Choose **Target** to cover all instances, one instance, an instance type,
a Relay, all Relays, a tag, one account or all accounts. **Your account**
selects the signed-in account by ID. Account rules follow the person acting.
A Relay target includes the Relay and every instance it hosts. Removing a
Relay or an instance also removes policies targeting it directly and prunes
its exclusions from other policies. The same cleanup applies to instances
removed with their Relay.

**Exclude targets** removes matches from that policy only. A CLI limit can
only exclude accounts. Tag membership is checked when an action is requested.
Removing a protection tag or adding an exclusion can require verification
in Hearth. Remove references to a tag before deleting it.

Empty fields inherit. Without a matching verification rule, moves and access
changes need no extra prompt and individual deletions still require the exact
name. Matching verification rules apply in descending order of strength.

1. **Two-factor code** requires an enrolled account and a code in Hearth.
2. **Password** requires the account password.
3. **Creating CLI exempt** grants the narrow exception described above.
4. **No prompt** skips verification for everyone in scope who can delete.

To make an exception to a broader password policy, exclude the target
from that policy. A weaker rule alone cannot override it.

**Prevent deletion** blocks deletion even with a valid code. **Require a
final backup** blocks deletion when a backup cannot be taken, including for
Apps and databases without dump support. Delete members that need a final
backup or two-factor code individually before removing a group. A move
that requests deletion of its source also checks the source's delete rules.

**Maximum CLI write hours** applies to users. The lowest matching limit
wins, from 1 to 8,760 hours. Approving a link can use that maximum or a
shorter duration. Creating, enabling or changing a limit applies it to
existing write links from their original issue time and may expire them
immediately. Changing only the scope applies the limit to newly covered
accounts. Renaming a policy leaves existing links alone. A limit never
extends a link or changes read-only access.

## Tags on creation

**Tags on creation** gives every game server, App and database created in
the policy's scope the tags you choose, whoever creates it: in Hearth, from
the CLI, from a Kiln file or a group Brick. Target all instances, an
instance type, a Relay, all Relays, one account or all accounts. An account
target follows the person creating it. Exclusions can name accounts, Relays
or instance types; a new instance has no tags yet, so a policy with tags on
creation can't exclude tags or instances. Only new instances get the tags,
just after they're created; changing the policy never retags existing ones,
and Tunnels, copies and databases a followed Kiln file adds later get none.
If tagging fails, the instance is still created and Hearth warns that some
tags couldn't be applied; one left over from a creation that failed partway
gets none. They're ordinary tags: anyone who can edit an
instance's tags can remove them later.

A create form with a tag picker shows the tags already chosen. A platform
administrator can leave some out or add others; group Bricks and companion
databases get them all. Anyone else gets them all, and still can't
choose tags of their own. A tag a policy gives can't be deleted until the
policy stops giving it.

## Delegating control

Grant **People and access → Adjust policies** only to trusted people.
It lets them add, edit and remove rules targeting individual instances
within their scope, including rules an administrator created. To keep a
rule under administrator control, target a tag instead. A Relay grant
covers its instances. Only platform administrators can adjust shared
policies and account limits. To disable
or delete a policy, enter your password. If any rule in the saved policy
uses two-factor verification, enter a two-factor code instead. Enabling a
two-factor policy requires an enrolled account. Edits require verification
and cannot remove a two-factor requirement with just a password.
The development login has no password.
