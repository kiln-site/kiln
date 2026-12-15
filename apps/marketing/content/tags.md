# Tags

Give a game server, App or database a tag like `production` to include it in nightly backups.

## Set up nightly backups

1. Open **Automations → Schedules** and create a schedule named **Nightly**. Pick a daily time.
2. Select **Target tags**, type `production` and choose **Create production**. Kiln adds a full backup step to an empty schedule. Save it, even if nothing matches yet.
3. In **Infrastructure → Instances**, tap the tag icon beside a game server’s row menu. Select **production**, check **Will join Nightly** and apply the tag.
4. Open the schedule to check the matching instances. After the next run, check **Backups → Runs**.

```walkthrough
tags
```

The schedule follows any of its tags. Matching twice still gives an instance one backup per step. Remove its last matching tag to stop future runs. An instance you picked directly stays selected. An offline Relay keeps its last settings until it reconnects.

Tag schedules support live backups on the Relay, start, stop, restart and wait steps. Local copies share the Relay’s failure risk. Use [direct targets](/schedules) for commands, forced shutdowns, stopped backups or other storage.

## Find and edit tags

Tap the tag icon in a row or beside the page title. Pick an existing tag or choose **New tag**. You can also type a new name directly in search and choose **Create**. A dot on the icon shows that tags are attached.

Search **Instances** by tag name or choose a tag in the filter. Select multiple rows and use **Tags** to change them together. You can also add tags while creating an instance. A copied instance starts with its own selection.

On **Infrastructure → Relays**, tag a Relay the same way. Search by tag name to find it. Tagging a Relay leaves the instances it hosts unchanged.

Platform administrators manage tags. Choose **Tags** above the table to rename a tag or see its schedules and variables. Disconnect its schedules and variables and clear any retention before deleting it. Tag names have no special prefixes. A tag never grants a user access.

## Protect a backup

In [New Backup](/backups), pick **Tag · production** to select current matches for this run. An App selects the volumes it uses. To label the resulting backup, tap the tag icon on the completed run.

To keep backups longer, open **Backups → Runs → Tag retention**, select the tag and enter a number of days. This protects tagged backups and the backups of tagged game servers and databases. For shared App volumes, tag the backup itself. The longest protection wins, subject to platform limits. Removing protection can allow older backups to expire at the next cleanup.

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
