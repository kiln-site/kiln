# Shared variables

Open **Kiln → Info → Variables** to find a value. A source can be a saved
variable or a field Kiln already knows about, such as a database login, a
game server's address or an App's URL. Check the source name, group, Relay
and ID before choosing the field. Kiln keeps links by ID. Renaming a source
keeps the link, and creating another source with the old name won't repair
a missing link.

Use **Add saved value** to store a setting or secret of your own. Choose
a name, a scope and a value. Kiln already supplies instance fields such as
database logins.

## Give an App a value

In the App's **Environment**, open **Variables → Link**, select a source and
field, and give it a local environment name like `STATS_PASSWORD`. If
connecting to a database, check the private network in the picker too.
Network access and a login are separate. Linking a field doesn't connect
the network.

Choose **Linked** to inspect or remove links. **Paste** inserts the current
value at the cursor as ordinary text.

Links save immediately. Deploy to apply a new or changed value. A restart
alone doesn't refresh the environment. On each deployment Hearth checks
the App owner's access to the linked sources. A missing source or lost
access stops the deployment. Anyone who can change the code the App runs
can use its environment. Link only what you trust that code to read.

A manual link reserves its environment name. Unlink it before assigning
that name directly. When adding an App from a [Kiln file](kiln-file.md),
you can also choose saved variables before the first deployment, whether
you initialize the App or follow the file. These links stay with the App
when its file changes. The repository can't select other saved variables
by name.

New installs that connect a database can create links automatically.
A whole field such as `DB_PASS: "{{ password }}"` keeps the connection to
that database. The installed environment still contains a snapshot. The
link supplies the current value on deployment. Editing an unlocked line
detaches it. A followed recipe controls its own lines. Composed expressions
retain the recipe's normal evaluation schedule. Existing plain text values
are never matched to credentials by looking at their contents.

## Paste a login into a game server

Open the plugin's configuration in **Files**, place the cursor and choose
**Variables**. Search for the database by name. Check its Relay and
connect the game server if needed. Choose one field, or **YAML login block**
for an address with port, database, username and password. Check the
plugin's key names and quoting, then save the file.

This writes plain text. Everyone who can read the file or its backups may
see the login. After rotating a password, update pasted copies yourself.
**Used by** lists links to Apps you can manage. It can't list pasted copies.

## Who can use a value

- Personal variables belong to the signed-in person. They can be copied
  or pasted. App deployments can't use them as live sources.
- Relay variables are available to people who can configure that Relay.
- Group variables are available to the group's creator while they can
  manage grouping for every member, and to platform administrators.
- Database logins require read and credential access. Other instance fields
  require read access to their source. A private database connection in the
  picker stays on the same Relay.

A scope controls who can select a value. Links are explicit, with no
inheritance or name precedence. Unlink saved variables before deleting
their scope. Deleting a source can leave an App unable to deploy.

Hearth encrypts saved variables with its keyring. Browsing returns names
and field descriptions. Copy and paste read the requested value through
an audited operation. Pasting or deploying moves the value beyond Hearth's
encrypted store.
