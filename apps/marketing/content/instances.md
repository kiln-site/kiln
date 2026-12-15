# Instances and groups

Use Overview to see connections and Instances to compare resource use.

## Find a target

Open **Infrastructure → Instances**. Filter by kind or Relay and open a row for its controls. Use the full 12-character ID in commands. Names and aliases can change.

```sh
kiln list --relay '<relay-id>'
kiln info '<id>'
kiln watch '<id>' --json
```

## Group a project

Under **Infrastructure → Groups**, group related instances, such as a scores App and its database.

```sh
kiln group create "Scores" '<app-id>' '<database-id>'
kiln groups list
kiln group info '<group-id>'
```

Use `kiln group add`, `remove` or `split` to change membership. Connect the [database](/databases) separately.

## Power and limits

```sh
kiln limits '<server-id>' --memory 4GiB --cpu 1.5
kiln power '<server-id>' restart --wait --timeout 5m
```

Game server limits apply on start. For multi-service Apps select a service with `--service`. A timeout ends the wait. Check state before retrying.

## Remove an instance

Confirm the exact name, dependents and [backup](/backups). Check App volumes separately. Deleting group members through group deletion skips final backups. Leave members unselected to keep them.
