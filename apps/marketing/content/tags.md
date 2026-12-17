# Tags

Use a tag like `production` to select game servers, Apps, databases, Relays or tunnels together. Each action uses the instances it supports.

## Set up nightly backups

1. Open **Automations → Schedules** and create a schedule named **Nightly**. Pick a daily time.
2. Open **Targets**, type `production` and choose **Create production**. Choose **Add Action** and set up a full local backup. Save the schedule, even if nothing matches yet.
3. In **Infrastructure → Instances**, tap the tag icon beside a game server’s row menu. Select **production** and tap **Apply production**.
4. Open the schedule to check the matching instances. After the next run, check **Backups → Runs**.

```walkthrough
tags
```

The schedule follows any of its tags. Matching twice still gives an instance one backup per step. Remove its last matching tag to stop future runs. An instance you picked directly stays selected. An offline Relay keeps its last settings until it reconnects.

Tag schedules support live backups on the Relay, start, stop, restart and wait steps. Local copies share the Relay’s failure risk. Use [direct targets](/schedules) for commands, forced shutdowns, stopped backups or other storage.

## Find and edit tags

Tap the tag icon on a row or just left of the favorite star on **Info**. Pick an existing tag or tap **Create a tag** to start typing. Choose **Create** followed by the new name. A dot on the icon shows that tags are attached.

Search **Instances** by tag name or choose a tag in the filter. Select multiple rows and use **Tags** to change them together. You can also add tags while creating an instance. A duplicate starts untagged. Only a platform administrator can move a tagged instance. The tags and their schedules move to the new instance once it is ready.

Search **Relays**, **Tunnels** and **Schedules** by tag name. Tagging a Relay leaves the instances it hosts unchanged. Tagging a tunnel leaves its gateways unchanged.

Platform administrators manage tags. Choose **Tags** above the table to rename or delete a tag. Disconnect its schedules and variables and clear any retention before deleting it. Tag names have no special prefixes. In [Access](/access), pick a tag to prepare grants for current matches. Changing membership later leaves those grants in place.

## Start with tags

In a [Kiln file](/kiln-file#add-tags-at-setup), put `tags: [production]` at the top level for the App or under a database for that database. [Bricks](/bricks#set-default-tags) can give every new instance default tags. Kiln creates missing names and reuses existing tags. When someone other than a platform administrator installs a Brick, Kiln skips its default tags and shows a warning. Catalog keywords only help you find a Brick.

## Set backup retention

In [New Backup](/backups), pick **production** to select current matches for this run. An App selects the volumes it uses. To label the resulting backup, tap the tag icon on the completed run.

In **Backups → Settings**, choose an instance or tag. Set the number of newest backups to keep, their total space and their age. Platform administrators can also set a **Platform ceiling** or turn off backups. Clear the fields and leave backups enabled to remove a tag’s rule.

Each blank instance field uses the highest matching tag value. For example, if two tags specify 7 and 30 days, the instance inherits 30 days. Enter 14 days on the instance to override that default. The lowest platform ceiling always applies. Reducing limits can expire older backups at the next cleanup.

The starter backup tags use local incremental backups on the Relay. Each defaults to 30 backups, 100 GiB and 30 days per target. The first limit reached wins. On upgrade, starter tags without a retention rule receive these limits. Cleanup can expire older backups, including manual ones.

**Total space** counts the full size of each incremental snapshot, even when only a few files changed. At 20 GiB per snapshot, 100 GiB holds five backups. An individual backup larger than the size limit fails. You can raise the limit on the instance or tag, subject to platform ceilings.

Tag a game server or database to apply a rule to all its backups. Tagging one backup affects only that backup. A longer age on its tag still leaves count and size limits in force, and explicit instance values still win. For shared App volumes, tag the backup itself or configure the volume directly.

## Share a value with tagged Apps

Choose the tag as a [variable scope](/variables), then link the variable in a matching App’s **Environment**. Removing the tag blocks future deploys that still use that reference. Replace the reference or reapply the tag. Already running Apps and pasted copies keep their values.

## Use the CLI

```sh
kiln tags list
kiln tag create staging
kiln tag add staging '<instance-id>'
kiln list --tag staging
kiln tag remove staging '<instance-id>'
```

Use the full 12-character instance ID. Both add and remove accept several IDs.
