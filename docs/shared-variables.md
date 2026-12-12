# Shared variables

Open **Kiln → Info → Variables**. Select a source name to visit its page,
or choose **View** on its row to see the fields. Use the eye to
reveal one value and the copy button to copy it. Database credentials,
game server addresses and App URLs come from the instances themselves.

Choose **Add Variable** to store a setting or secret of your own. Select
an App as the scope to give it that environment variable on every deploy.
For example, add `API_KEY` to **Stats** and deploy Stats. You can change
or delete it by choosing **View** on the Stats row.

## Give an App a value from another source

In **Environment → Variables**, choose how the App should get the value.

- **Paste once** writes plain text at the cursor. Save the file to keep it.
  Later changes to the source won't change this copy.
- **Every deploy** uses the latest value each time the App deploys.
  Choose a source such as **Pinewood MySQL** and a field such as
  **Password**. Set the name the App expects, like `STATS_PASSWORD`,
  and choose **Add**. Kiln saves that choice immediately.

In the `.env` editor, select the source after `=` to reveal or copy the
value the App would receive on its next deploy. Turn off **Update on every
deploy** to save an encrypted copy of the current source value for this
App. A pin marks that choice. Turn updates back on to discard the copy
and follow the source again. The switch saves immediately.

Copying the editor text leaves recipe values blank. Variables added
through **Every deploy** appear below the editable lines and stay out of
the file and its copies. Values pasted as plain text remain visible.

Check the private network in the picker too. Choosing a database field
doesn't connect the App to the network.

Deploy to apply a change. A restart alone doesn't refresh the environment.
On each deployment, Hearth checks the App owner's access to the source by
ID, even for fixed values. A rename is safe. A missing source or lost
access stops the deployment. If you rotate a password, turn updates back
on for any App still using a fixed copy of the old password.
Anyone who can change the code the App runs can use its environment.

To set a name directly in the file, select its source and choose
**Remove** first. For an App-scoped variable, delete it on the App's
row in **Kiln → Info → Variables**.

When adding an App from a [Kiln file](kiln-file.md), choose group or Relay
variables before the first deployment, whether you initialize the App or
follow the file. These choices stay with the App when its file changes.
The repository can't select other variables by name.

For installs that connect a database, a whole field like
`DB_PASS: "{{ password }}"` uses the current password on deployment.
The installed environment still contains a snapshot. Editing an unlocked
line replaces that automatic value. A followed recipe controls its own
lines. Composed expressions retain the recipe's normal evaluation schedule.
Kiln never matches plain text to credentials by inspecting its contents.

## Paste a login into a game server

Open the plugin's configuration in **Files**, place the cursor and choose
**Variables**. Search for the database by name. Check its Relay and
connect the game server if needed. Choose one field, or **YAML login block**
for an address with port, database, username and password. Check the
plugin's key names and quoting, then save the file.

This writes plain text. Everyone who can read the file or its backups may
see the login. After rotating a password, update pasted copies yourself.
**Used by** lists Apps you manage that use these variables at deployment. It can't list pasted copies.

## Who can use a value

- Personal variables belong to the signed-in person. They can be copied
  or pasted. App deployments can't use them as live sources.
- App variables are available to people who can manage that App. They
  belong to that App alone and are deleted with it.
- Relay variables are available to people who can configure that Relay.
- Group variables are available to the group's creator while they can
  manage grouping for every member, and to platform administrators.
- Database logins require read and credential access. Other instance fields
  require read access to their source. A private database connection in the
  picker stays on the same Relay.

Group and Relay variables are never inherited automatically. Remove them
from the Apps that use them before deleting their scope.

Hearth encrypts saved variables with its keyring. Browsing returns names
and field descriptions. Reveal, copy and paste read the requested value through
an audited operation. Pasting or deploying moves the value beyond Hearth's
encrypted store.
