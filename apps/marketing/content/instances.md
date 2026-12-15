# Instances and groups

Use Overview to see connections and Instances to compare resource use.

## Find a target

Open **Infrastructure → Instances**. Filter by kind, Relay or favorites. Press **⌘ K** or **Ctrl K** to jump to a page. Use the full 12-character ID in commands. Names and aliases can change. `kiln list` includes tunnels. Use `kiln relays list` for nodes.

```sh
kiln list --relay '<relay-id>'
kiln info '<id>'
kiln watch '<id>' --json
```

Use [tags](/tags) to filter across groups or include future instances in a backup schedule. Tap the tag icon on a row or to the left of the favorite star on **Info**. Select rows and choose **Tags** to apply one tag to several instances.

## Group a project

Under **Infrastructure → Groups**, group related instances, such as a scores App and its database.

```sh
kiln group create "Scores" '<app-id>' '<database-id>'
kiln groups list
kiln group info '<group-id>'
kiln group add '<group-id>' '<another-app-id>'
```

Each instance belongs to at most one group. Adding it moves it out of its old group. Removing the last member dissolves a group. Connect the [database](/databases) separately.

By default, a group shows the icon of the first App to join that has an icon you can see. If no App has one, Kiln shows the group symbol.

Open a group and click its icon. Under **Instances**, open **Choose an instance**, search by name or ID, and select a group member. Click **Save** to follow its icon as it changes. You can also upload an image or use a link. Choose **Use automatic icon** to go back to the first App with an icon. Changing the group icon requires permission to rename every member.

## Power and limits

```sh
kiln limits '<server-id>' --memory 4GiB --cpu 1.5
kiln power '<server-id>' restart --wait --timeout 5m
```

Game server limits apply on start. For multi-service Apps select a service with `--service`. A timeout ends the wait. Check state before retrying.

## Remove an instance

Open **Info → Danger zone**. Confirm the exact name, dependents and [backup](/backups). Check App volumes separately. Deleting group members through group deletion skips final backups. Leave members unselected to keep them.
