# GitHub file sync

Copy configuration changes from a branch into a running project.

## Map a folder

1. [Connect GitHub](/apps). Open **Automations → Sync**.
2. Choose a repository, branch and source folder, such as `minecraft/plugins` on `main`.
3. Select the game server and destination `plugins`. Filter to `*.yml` to copy only YAML files.
4. Leave **Replace existing files** off to protect local edits. Run once and compare **History** with **Files**.

## Enable automatic sync

A public HTTPS Hearth can receive push webhooks. Private installations poll the branch. Restrict who can push. App deployment trust rules don't apply to sync.

Sync also supports App files and mounted Relay host files. It neither builds a release nor restarts a game server. Local edits stay out of Git. Use [deployments](/deployments) to rebuild an App.

## Resolve warnings

Repository deletions leave local files in place. Files over 512 KB are skipped. Narrow a sync that selects over 2,000 files. Compare conflicts before allowing overwrites.
