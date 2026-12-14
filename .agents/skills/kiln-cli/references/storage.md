# Volumes and mounts

`kiln volumes list <relay-id>` shows Docker named volumes on a Relay.
With an App ID it shows what the App uses. Check `kiln volumes info <id>
<volume>` for consumers. Prefer the full 40-character volume ID if the
name is ambiguous. Check container mounts as well as saved App settings.

```sh
kiln volumes create <relay-id> uploads
kiln volumes rename <relay-id> <volume-id> media
kiln mounts list <app-id>
kiln mounts add <app-id> /data --volume <volume-id>
kiln mounts update <app-id> /data --read-only
kiln mounts remove <app-id> /data
```

- For a new mount choose one of `--volume`, `--new-volume`, `--host` or
  `--file`. The mount path is inside the container. `--host` exposes a
  node path. Check access and prefer read-only where appropriate.
- Use `--service` to disambiguate paths. Update or remove by path or
  mount ID. Edit Compose or Kiln file mounts at their source.
- Changes take effect at deployment. Removing a mount leaves its volume.
  Verify data and consumers before deleting anything. See [files](files.md)
  for volume-relative paths.

`kiln volumes delete <id> <volume> --confirm "<volume name>" --storage local`
requires the account password. An in-use volume is refused. Verify an
appropriate backup destination and see [deletion safeguards](instances.md)
before considering `--no-backup`.
