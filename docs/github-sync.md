# GitHub sync

People keep config files in a GitHub repository and Kiln copies them into a
game server or app. Accounts are added as **sources** under
**Infrastructure → Sources**, and syncs that read from them live under
**Automations → Sync**. Apps deploy from them too; see
[App deployments](app-deployments.md). The code calls sources GitHub
connections.

## Adding a GitHub source

Each connection is a private GitHub App that Kiln creates from a
[manifest](https://docs.github.com/en/apps/sharing-github-apps/registering-a-github-app-from-a-manifest),
so nobody pastes keys:

1. **Add source** posts the manifest to GitHub for a personal account or
   an organization. The person confirms the app's name there.
2. GitHub redirects to `/api/github/manifest` with a code. Hearth exchanges it
   for the app's ID, private key, client secret, and webhook secret, stores
   them encrypted (`kiln-github-app-credentials`), and sends the person on to
   install the app.
3. After installing, GitHub redirects to `/api/github/setup` with the
   installation ID. Hearth looks it up with the app's own credentials, so an
   installation ID from someone else's app is refused, and the person lands
   back on Sources.

A signed, expiring state value ties both redirects to the person who started
the flow. Someone can connect several accounts; each is its own app. A
connection belongs to the person who created it. Platform administrators see
and can use every connection.

The app asks for repository contents (read and write) and metadata (read).
Kiln only reads.

A sync, like an App's source, is saved only for a repository the
connection's installation includes. A public repository outside it could
be read, but its pushes would never arrive; see
[GitHub sources](app-deployments.md#github-sources).

A source's **trusted accounts** limit whose pushes deploy its apps; see
[Trusted accounts](app-deployments.md#trusted-accounts). Syncs don't check
them.

### Webhooks or polling

GitHub only delivers webhooks to a public HTTPS address. When `KILN_URL` is
one, the app subscribes to `push` and `/api/github/webhook` syncs on every
push, verifying each delivery with that app's secret. Otherwise (localhost,
`.local`, private addresses, Tailscale) the app is created without webhooks
and Hearth checks each automatic sync's branch for a new commit every minute.

An app is created with the address Kiln has then. Each time Hearth starts,
which is when it takes up a new [address](kiln-settings.md#kilns-address), it
asks GitHub where each app sends its webhooks and moves those that go
elsewhere (`apps/web/src/lib/github-webhooks.server.ts`). **Update GitHub App**,
beside the source in a sync's dialog and on **Sources**, does the same at any
time, and records whether the app is still installed, suspended, or changed
which repositories it reads. While it's installed, it also catches up on missed
pushes, wherever its webhooks went. While Kiln's address
is one GitHub can't reach, Hearth polls for every source instead. GitHub has no
API for the rest of an app's settings: after a move, change the **Callback
URL** and **Setup URL** to the new address in the app's settings on GitHub, or
installing it on another account returns to the old one.

An app has one webhook address, so two Kilns can't share a source. A copy of
Kiln started at a public address of its own takes over the webhooks of the
sources in its database.

GitHub sends each push once, so one made while Hearth was being replaced, as
an update does, or while its webhooks went to an old address, never arrives.
For five minutes after it starts, and after it moves an app's webhooks, Hearth
checks every automatic source's branch each minute, as it does where there are
no webhooks.

## Syncs

A sync copies one folder of one branch into a folder of an instance: a game
server, an app, or a Relay's host files. The destination is relative to the
top of the instance's Files tab. For a game server, that's the folder it runs
from. Databases have no file root, so they can't be synced into. A sync can
be limited to glob patterns; a pattern without a slash matches a file name at
any depth, as in `.gitignore`. Creating or editing a sync needs permission to
edit that instance's files, and the source's owner (or an administrator).

Each run:

1. Reads the branch head and its recursive tree.
2. For every included file, compares its blob SHA with the one Kiln last
   wrote to that path (`synced_files`), and writes only changed files through
   the Relay's `instance.files.put` operation. Files are
   written atomically and parent folders are created.
3. Unless **Replace existing files** is on, a file is only written if it's
   absent or unchanged since Kiln wrote it. The put carries the modification
   time Kiln recorded (or none), and the Relay checks it as it commits the
   upload: a new file is linked into place, which fails if one appeared, and
   a replacement re-checks the time just before its rename. When that check
   fails, the Relay reports the file's Git blob ID. Content Kiln is writing,
   last wrote, or set out to write is still Kiln's file; anything else is
   someone's file or edit, so it's kept and counted in the sync's warning.
   Kiln records each write just before attempting it (`pending` in
   `synced_files`, up to 20 per file until one is confirmed), so a write
   that landed with its reply lost is still recognized on a later run, even
   after the branch moves on or back. A file with unconfirmed writes is
   checked again even when GitHub's copy matches its record.

Files deleted from the repository stay on the instance. Files larger than
512 KB are skipped with a warning, since each write is one Relay control
frame. A run that would include more than 2,000 files fails before writing
anything, asking for a narrower folder or patterns.

Each finished run is recorded (`github_sync_run`, the latest 50 per sync)
and listed with schedule runs in Automations → History. A poll that finds no
new commit isn't a run, and a failure the sync already shows isn't recorded
again.

A sync's target is checked against its kind: game servers and apps are
addressed by their 40-character IDs, and a Relay's host files only by that
Relay's own ID, because the Relay picks a file root by the ID's shape.

A poll that fails the same way again leaves the row alone and records no
run, so a broken sync doesn't notify every browser each minute.

### When a sync runs

A run holds the sync's `#files`, and its `#settings`, target and connection
shared, from reading GitHub to recording what it wrote, so runs go one at a
time and a settings edit waits for the one running. Creating a sync,
**Sync now** and a push each queue a durable `github.sync` operation under
the sync's ID, so it shows as queued and survives a restart, and a trigger
arriving while it waits joins it. Polls aren't queued: a poll runs only when
the sync's lanes are free and otherwise tries again the next minute. Polls
don't mark a sync as running; a poll that finds the branch still at the
synced commit clears a failure that has passed, such as an offline Relay.

## Limits

- Saving a synced file in the editor doesn't commit it back to GitHub.
- A file edited on the instance after it synced is looked at again only when
  GitHub's copy changes.
- A sync doesn't restart a running game server after its files change.
- Polling issues one request per automatic sync each minute.
