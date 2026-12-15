# Volumes and mounts

Keep uploads and other data when an App container is replaced.

## Mount a volume

Open a Relay's **Volumes**. Create `uploads` and mount it at the directory your App writes to.

```sh
kiln volumes create '<relay-id>' uploads
kiln volumes list '<relay-id>'
kiln mounts add '<app-id>' /app/uploads --volume '<volume-id>'
kiln deploy '<app-id>'
kiln mounts list '<app-id>'
```

Use the full 40-character volume ID when names overlap. Check the file tree after deployment. Use `--service web` for a specific Compose service. Edit file-owned mounts at their source.

## Choose storage

- A named volume persists on the Relay. Check other consumers with `kiln volumes info <relay-id> <volume-id>`.
- A host mount exposes a node path. Prefer read-only access.
- A file mount supplies configuration. Keep secrets out of repository files.

## Detach safely

Back up the [volume](/backups). Remove the mount and deploy again. The volume remains. Confirm no other App needs the data before deleting it.
