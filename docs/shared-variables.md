# Shared variables

Open **Kiln → Variables** to manage saved values. Each row shows
the variable, its scope and the Apps using it. Use the eye to reveal the
value or the copy button to copy it. Pasted copies aren't tracked.

Choose **Add Variable** to store a setting or secret of your own. Select
an App as the scope to give it that environment variable on every deploy.
For example, add `API_KEY` to **Stats** and deploy Stats. You can change
or delete it from the menu on the `API_KEY` row.

Use **Notes** to explain what a variable is for or when to rotate it.
Hover over the note icon to read it or select it to edit. Leave **Value**
blank to update just the notes. Notes are searchable, stored as plain text
and visible to anyone who can list that variable, including read-only CLI
clients. Keep credentials in **Value**. Notes never go into an App.

Run `kiln variables list --json` to see each saved variable's name, ID,
scope, notes and reference. When two scopes have the same name, use the
scope and ID to choose the right source. For a Kiln file input, pass
`--shared-variable NAME=variable-id` to `kiln apps create`. App-scoped
variables can only be used by their own App.

To reuse one value across Apps you own, save it once under **Personal**.
In each App, open **Environment → Variables**. In Developer view, select
**Every deploy**. Choose the Personal variable and select **Add**.
You can also paste these lines into each App's Developer view and choose
the Personal sources when you save.

```dotenv
OTEL_EXPORTER_OTLP_ENDPOINT={{ var.OTEL_EXPORTER_OTLP_ENDPOINT }}
OTEL_EXPORTER_OTLP_HEADERS={{ var.OTEL_EXPORTER_OTLP_HEADERS }}
```

When you rotate the credential in Variables, redeploy those Apps to pick
up the change.

## Instance aliases

On an App’s **Info** page, choose **Configure** to edit its alias. On a
database, game server or App following a Brick, choose the pencil next to **Alias**. Browse
instance fields in the **Variables** picker in Environment or Files.

An alias such as `velocity` can come from a Brick, a Kiln file or the
creation form. It suggests a reference name for new Apps. Changing it
leaves each existing App’s reference name and source ID intact. Aliases start with a lowercase letter and can include lowercase
letters, numbers and dashes, up to 32 characters.

If Pinewood and Oakcraft each have a `mysql`, Pinewood Survival can use both.

```dotenv
DB_HOST={{ mysql.host }}
STATS_HOST={{ oak-stats.host }}
```

Choose Pinewood MySQL for `mysql` and Oakcraft MySQL for `oak-stats`.
The second name belongs to this App. Oakcraft can still call its own
database `mysql`. The picker suggests matches in the App's group, then
its Relay, then the other instances you can access. You confirm each
source. Databases must be on the same Relay as the App.

Hearth saves the instance ID and the approved field. Renaming an instance
or changing its group leaves existing references intact. If the instance
disappears, deployment stops. Choosing a source again when installing the
same file in another environment lets it use different instances.

## Give an App a value from another source

In **Environment → Variables**, choose how the App should get the value.

- **Paste once** writes plain text at the cursor. Save the file to keep it.
  Later changes to the source won't change this copy.
- **Every deploy** uses the latest value each time the App deploys.
  Choose a source such as **Pinewood MySQL** and a field such as
  **Password**. Set the name the App expects, like `STATS_PASSWORD`,
  and choose **Add**. Kiln saves that choice immediately.

**Standard** and **Developer** share one draft. Select a value in either
view to see suggestions. Type part of an alias to narrow
the list, then choose a field with the mouse or the arrow keys and Enter.
Filter by alias, field or instance name. In Developer, move the cursor
into an existing reference to see alternatives. Confirm new sources
when you save. Closing the editor cancels those draft changes.

In Standard, select the
source on a row to reveal or copy the value the App would receive on its
next deploy. Turn off **Update on every deploy** to save an encrypted
copy of the current source value for this App. A pin marks that choice. Turn updates back on to discard the copy
and follow the source again. The switch saves immediately.

Developer shows the same variables as copyable `.env` text. For example,
an App that follows a Kiln file with a database called `main` might have
these lines.

```dotenv
DB_HOST={{ main.host }}
DB_PASS={{ main.password }}
NETWORK_NAME={{ var.NETWORK_NAME }}
PLUGIN_NETWORK={{ var.NETWORK_NAME }}
```

`main` identifies the database selected for that key when the App was
created. Standard shows its actual name. `var.NETWORK_NAME` uses the
source chosen for this App's `NETWORK_NAME`. For a standalone App the
picker suggests the selected instance's alias. You can edit that name for
this App when adding the field. Copying keeps references intact. **Literal values are copied as plain text**, including
anything entered with **Paste once**. Check those before committing.

Check the private network in the picker too. Choosing a database field
doesn't connect the App to the network.

Deploy to apply a change. A restart alone doesn't refresh the environment.
On each deployment, Hearth checks the App owner's access to the source by
ID, even for fixed values. A rename is safe. A missing source or lost
access stops the deployment. If you rotate a password, turn updates back
on for any App still using a fixed copy of the old password.
Anyone who can change the code the App runs can use its environment.

Use the pencil to edit a reference or replace it with a literal. **Remove**
deletes that line from the draft. Save to apply either change. App-scoped
variables are edited at their source. Delete them in **Kiln → Variables**.
A followed Brick or Kiln file still controls the values it sets.

The buttons beside a row copy the name, the displayed reference or literal,
or the entire `NAME=value` line. Use the source popover to copy a resolved
value.

Paste the Developer text into the `environment` block of a
[Kiln file](kiln-file.md). During setup, Kiln lists the inputs it needs.
Choose a Personal, group or Relay source for each input before initializing
or following the file. An existing App needs a source in
**Environment → Variables** for any new input. A repository cannot grant
itself access to a source.

For a Kiln file that declares a database under `main`, use
`DB_PASS: "{{ main.password }}"` in `environment` to get the current
password on deployment. A single-field database template in a Brick's
`connect` section has the same behavior.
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

- Only you can browse, reveal or grant your Personal variables. Each App
  you own needs a separate grant. A matching name in a repository gives
  it no access. Anyone who controls the App's code can use the values
  you grant it, including people who can manage and deploy Apps on the
  Relay. Remove Personal grants, including fixed copies, before transferring
  ownership. For a managed input, stop following the Kiln file or detach
  the Brick first. Remove the reference in Environment and redeploy to
  clear the value from the running container.
- App variables are available to people who can manage that App. They
  belong to that App alone and are deleted with it.
- Relay variables are available to people who can configure that Relay.
- Group variables are available to the group's creator while they can
  manage grouping for every member, and to platform administrators.
- Database logins require read and credential access. Other instance fields
  require read access to their source. A private database connection in the
  picker stays on the same Relay.

Group and Relay variables are never inherited automatically. Remove them
from the Apps that use them, then delete the variables before deleting
the group or Relay. A read-only workspace can't, so its Relays' variables
are deleted with them, unless an App on another Relay uses one. If the last
member leaves a group with variables, an administrator can still remove those
variables from **Variables**. The empty group disappears when its last
variable is deleted.

Hearth encrypts saved variables with its keyring. Browsing returns names
and field descriptions. Reveal, copy and paste read the requested value through
an audited operation. Pasting or deploying moves the value beyond Hearth's
encrypted store.

## Built-in references

These names are reserved. Use a whole reference such as `{{ self.id }}`
for an App environment value. In files marked as templates you can put
references inside text. Missing metadata stops deployment, for example
when an image deployment asks for a Git commit.

| Name      | Fields                                                                                    |
| --------- | ----------------------------------------------------------------------------------------- |
| `self`    | `id`, `name`, `alias`, `host`, `address`, `domain`, `url`                                 |
| `relay`   | `id`, `name`, `hostname`, `address`                                                       |
| `group`   | `id`, `name`                                                                              |
| `account` | `id` of the App owner                                                                     |
| `git`     | `repository`, `branch`, `commit`                                                          |
| `deploy`  | `id`, `timestamp`                                                                         |
| `brick`   | `id`, `name`, `version` of a followed Brick                                               |
| `kiln`    | `version`, `environment` (Hearth's `dev` or `prod`), `installation-id` (admin owner only) |
| `var`     | An input granted to this App, such as `var.NETWORK_NAME`                                  |
| `env`     | An environment variable in a template file, such as `env.DB_HOST`                         |

An instance alias can provide `id`, `name` or `alias`. Databases also
provide `host`, `port`, `username`, `password`, `database` and `url`.
Use `mysql.name` for the instance's display name and `mysql.database` for
its database name. Game servers can provide `address`, `host` and `port`.
Apps can provide `host`, `domain`, `url` and `address` where configured.

For an App serving `https://shop.example.com/store`, `{{ self.domain }}`
gives `shop.example.com` and `{{ self.url }}` gives the full HTTPS URL,
including the path. At the root, the URL is `https://shop.example.com`
without a trailing slash. Both use the primary web route at deploy time.
A deployment that needs either fails without a web route.

Replace the former built-ins `{{ domain.primary }}` and `{{ domain.url }}`
with `{{ self.domain }}` and `{{ self.url }}` respectively. `domain` is now
an ordinary instance alias and needs an explicit grant like any other.
