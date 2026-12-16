# Security policies

Platform administrators manage policies in **Kiln → Info → Policies**.
On a game server, App or database, **Info → Effective policies** shows the
rules that apply to the signed-in person and the policies they came from.

## Let an agent clean up a test instance

1. Create a tag for disposable instances, such as `sandbox`.
2. Choose **New policy → Agent cleanup**, select that tag and save.
3. Create the instance with the agent's write link and apply the tag.
   Only a platform administrator can assign tags.
4. Check the ID, exact name and any data that needs to be kept. For an
   authorized cleanup of disposable data, use the same CLI link to run

   ```sh
   kiln delete <id> --confirm "<exact name>" --no-backup --no-password --json
   ```

The exemption only skips the password for the link that reserved the ID.
A second link for the same user, a replacement link, the browser and
instances created before Kiln recorded the creator get no exemption.
The agent still needs delete permission. A required final backup still
needs a destination, such as `--storage local` in place of `--no-backup`.
Cleanup is explicit. A tag never schedules deletion.

## Choosing rules

Each policy targets all instances, one instance, an instance type, a
Relay, a tag, one user or all users. A user target follows the person
performing the action. Tag membership is evaluated when an action is
requested. Removing a policy tag or applying a **No prompt** tag to an
existing instance requires verification in Hearth. Remove policies that
reference a tag before deleting the tag itself.

Empty fields inherit. If no rule specifies deletion verification, Kiln
requires the account password. Moves and access changes have no extra
prompt by default. Overlapping verification rules apply in descending
order of strength.

1. **Two-factor code** requires an enrolled account and a code in Hearth.
2. **Password** requires the account password.
3. **Creating CLI exempt** grants the narrow exception described above.
4. **No prompt** skips verification for everyone in scope who can delete.

An explicit password rule on all instances therefore overrides a sandbox
exemption. Leave deletion verification unset globally to keep the usual
password default and allow targeted exemptions. Exact-name confirmation
always applies to individual deletes.

**Prevent deletion** blocks deletion even with a valid code. **Require a
final backup** blocks deletion when a backup cannot be taken, including for
Apps and databases without dump support. Delete members that need a final
backup or two-factor code individually before removing a group. A move
that requests deletion of its source also checks the source's delete rules.

**Maximum CLI write hours** applies to users. The lowest matching limit
wins, from 1 to 8,760 hours. Approving a link can use that maximum or a
shorter duration. Saving a limit shortens existing write links from their
issuance time and may expire them immediately. Removing the limit never
extends a link. Read-only access is unaffected.

## Delegating control

Grant **People and access → Adjust policies** only to trusted people.
It lets them add, edit and remove rules targeting individual instances
within their scope. A Relay grant covers its instances. Shared policies
and account limits remain under platform administrator control. Saving
or removing a policy requires the editor's two-factor code when enrolled
and their password otherwise. The development login has no password.
