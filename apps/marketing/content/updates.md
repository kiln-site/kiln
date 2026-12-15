# Updates

Update Kiln, individual workloads and the CLI separately.

## Hearth and Relays

1. Save a [platform backup](/backups). Open **Updates** and review the changelog.
2. As a platform administrator, update Hearth first. Allow it to restart.
3. Update each Relay to match. Verify versions and connectivity in **Relays**.

One-click updates require supported distribution images on `latest` or `latest-nightly` and a reachable Relay. Pinned images stay under external management.

## Workload images

Open **Info → Updates** on a game server, database or image App. Choose **Notify**, **Automatic** with a wait, or **Off**. The policy covers image tags and followed [Brick revisions](/bricks). The automatic wait starts when Kiln detects the update.

**Update now** deploys the offered image. **Skip** passes over that version. Back up data and allow for restarts, especially on game servers and databases. Check **Security** and logs afterward.

## Local CLI

```sh
kiln update
kiln --version
kiln about
```

Refresh the [agent skill](/agents) separately with `kiln skill update` in the scope where you installed it.
