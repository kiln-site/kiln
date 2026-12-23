# Versioning and updates

Kiln publishes Hearth and Relay together. Upstream releases come from the
public [`kiln-site/kiln`](https://github.com/kiln-site/kiln) repository; a
distribution looks for updates in its own configured repository. GitHub
Releases is the release index and GHCR is the only image source.

## Versions and channels

- The active publishing line comes from `nextReleaseLine` in the latest stable
  release manifest. Before the first stable, it defaults to `0.1.0`, optionally
  overridden once with `INITIAL_RELEASE_LINE`. `release.json` is only a
  local-development fallback; any major version is supported.
- Each push to `main`, or a run started by hand, takes a
  `<major>.<minor>.<patch>-nightly.<YYYYMMDD>.<HHMMSS>` version from the source
  commit's UTC timestamp, and publishes it once the code checks and images
  pass.
- GitHub release titles keep a shorter display alias such as
  `v0.1.0 Nightly #12`. The alias is presentation-only; tags, manifests,
  images, update comparisons, and links use the timestamp version.
- Nightlies are GitHub prereleases. A stable release promotes a selected
  nightly without rebuilding its images.
- Stable promotion asks for `next_release` and records it in the published
  manifest. Future nightlies advance automatically without editing repository
  settings or committing release bookkeeping. Display aliases use the workflow
  run number.

Published image tags:

| Tag                             | Meaning                   |
| ------------------------------- | ------------------------- |
| `0.1.0-nightly.20260726.155759` | Exact nightly             |
| `latest-nightly`                | Newest nightly            |
| `0.1.0`                         | Exact stable release      |
| `latest`                        | Newest stable release     |
| `sha-<commit>`                  | Source-build traceability |

Before the first stable release, `latest` temporarily follows the newest
nightly so a new installation has a usable default. Stable promotion takes
over that tag permanently.

Each GitHub release includes `release-manifest.json`, which binds the release
version and source commit to immutable Hearth and Relay image digests. Runtime
release discovery and image pulls are anonymous. CI verifies that both GHCR
images are publicly readable before it publishes a GitHub release.

Every manifest records `imageVersion`, the version baked into its images,
which is the release's own version except for an existing image published
under an older alias. Hearth and Relay use it to match an image to its
release.

## Update eligibility

`/infra/updates` opens the Updates dialog over the Relays page. Anyone with
`relay.update` on a Relay can update it; updating Hearth is for platform
administrators. The Game servers page is at `/infra/servers`; `/servers`
redirects there.

The dialog opens with what Hearth already knows: each target's version,
whether Hearth reaches it, and the releases it already has. Whether each
target can be updated fills in as its Relay answers, so a slow Relay holds
back only its own row's action; a Relay Hearth knows is away shows as offline
without being asked, and the dialog reads it again when it comes back.
Meanwhile Hearth checks for newer releases, asking GitHub at most every five
minutes however many people open it, and the dialog shows "Checking for
updates…" until that answers, or that the check failed. The check button asks
GitHub now, then reads everything the dialog shows again. The changelog reads
Hearth's copy too, and reloads when the check finds a newer release. The
[Kiln release checks](schedules.md#kiln-automations) automation also checks
every 15 minutes by default, so the sidebar's update button shows a new
release without anyone opening the dialog. Hearth refuses to start an update
when its latest release is no longer the one the person confirmed.

The [Update Kiln](schedules.md#kiln-automations) automation installs a new
release by itself, daily at 00:30 UTC by default: Hearth first, then every
Relay behind it, under the rules below for one-click updates. It stays on
the channel Kiln follows by its image tag: with Hearth on `:latest` it
installs only stable releases, the newest one Hearth knows of however many
nightlies have shipped since, and nothing before the first stable release;
on `:latest-nightly` it installs the newest release of either kind. When Hearth's container
is out of sight or pinned, the tag every updatable Relay shares decides, and
when that can't be told the run fails without installing anything. An
administrator's scheduled Update Kiln action does the same. Administrators who
would rather update by hand can turn Update Kiln off in Automations →
Schedules. It does
nothing when Kiln is current, or on a development build. When a target can't
be updated, the run fails with the reason and nothing is installed.

One-click updates are enabled only when all of these are true:

1. The target is a Hearth or Relay image from the configured distribution.
2. Its configured image is `:latest` or `:latest-nightly`.
3. A paired Relay can access the target's Docker daemon.
4. The selected release has a valid public release manifest.
5. The target belongs to this installation: its `io.kiln.installation` label
   matches the Relay's installation ID, or it has no label.

The installation ID is `KILN_INSTALLATION_ID` when set. Otherwise Hearth
generates one on its first start, saves it in its database, and sends it to
its Relays when they connect; a Relay without one saves it in its data
volume, and one with another keeps it unless someone pairing it chooses to
replace it (see [Installation IDs](self-hosting.md#installation-ids)).
Containers created before installation IDs existed have no label and stay
updatable; their replacement gets the label. With `KILN_INSTALLATION_ID` set,
or Kiln installed on the Relay, the label must match exactly, except that
the Relay's own container may have none: the installer starts it without
one.

Exact version tags, digest pins, locally built images, and unsupported registries
remain externally managed. Kiln explains why their update button is disabled.
To persist a downgrade, pin the older version in the external Compose or
Coolify configuration; an in-panel downgrade alone can be replaced by the next
external deployment.

Hearth itself does not receive the Docker socket. A co-located Relay performs
its update. Relay updates use the Relay's own socket.

## Hearth first

A Relay updates to the release Hearth runs, never past it. Hearth supports
Relays one release behind it, for as long as it takes to update them, but a
Relay ahead of Hearth may not connect to it. While Hearth runs an older
release than the latest, Relays show "Updates after the Panel" and Hearth
refuses to start their updates.

- **Update all** starts with Hearth, together with the co-located Relay that
  performs Hearth's update. That Relay's updater replaces Hearth first, and
  if Hearth's update fails, it keeps its own version too.
- The page reloads as soon as the new Hearth is ready, without waiting for
  other updates. The reloaded updater then starts the Relays Update all held
  back, from the same browser tab.
- Every other open page reloads too, after a five-second countdown, once its
  realtime stream reconnects to the new Hearth: the stream names Hearth's
  build first, and a page built for another one is running code, and asking
  for chunks, that the new Hearth no longer has.
- If Hearth's update fails, the other Relays aren't updated.

## Waiting for deployments

Replacing or restarting a Relay cuts off what it's deploying or restoring.
Backups being made or deleted go back in their queue instead. So an update,
**Restart Relay** and **Restart host** first let that work finish, for a while
(`apps/relay/src/restart-wait.ts`):

- The Relay counts deployments of every kind, first installs included, and
  restores, by the names of what runs in its
  [operation lanes](relay-operations.md). It reports the counts to Hearth in
  its snapshot (`node.work`), with what waits for them and until when.
- An update pulls and checks its images first, then waits, then replaces the
  Relay. Meanwhile its phase is `waitForWork`, and the Relay carries on as
  usual. A restart of the Relay ends the wait, and the update as failed.
- Hearth says how long at most (`apps/web/src/server/relay-work.server.ts`):
  half as long again as the longest of the instance's last 10 successful
  deployments, counted from when the one running started, and at least 2
  minutes. An instance with none, and a restore, get 10 minutes, the longest
  anything is waited for.
- A host that hasn't rebooted 5 minutes after the Relay told it to is taken
  not to have: the Relay carries on, and deployments start again.
- From the start of an update or a restart until the Relay is back, Hearth
  starts no App deployment there. Pushes and people's deploys wait in the
  [App's queue](app-deployments.md#how-deployments-queue), the newest ask
  winning as usual, and start as soon as the Relay has reconnected. Deploying
  a game server, database or tunnel again is refused with why, and Kiln's own
  updates of them wait for the next check.
- From the last look at what runs until it's back, or the restart fails, the
  Relay begins nothing that can't be made again once it's cut off
  (`RestartWait.admit`): restores of backups and first
  installs keep their place in their queues on disk, a transfer's files wait to
  be installed, and a restore of Kiln itself is refused.

Before an update or a restart, its confirmation says what runs on the chosen
Relays and how long Kiln can wait, links to the deployments, and offers **Update
now** or **Restart now** to skip the wait. While a Relay waits, the updater and
its **Restart Relay** dialog offer the same, which ends the wait
(`relay.restart.wait.end`), and say what it cuts off, warning of a restore. That
takes the permission asking for what waits does: for the host's restart,
`relay.terminal` and the account password. Asking for an update its Relay
already waits to begin, as one a schedule started, joins it, and **Update now**
then ends its wait too. In an **Update all** that also updates Hearth, the
confirmation speaks of the Relays that update with it. Those whose turn comes
after always wait for what they're doing by then. When Kiln can't read what a
Relay does, it says so, and asks again before going ahead at once.

What still runs when the time is up is cut off. An App's deployment is then
[made again](app-deployments.md#recording), once.

Updating the Panel alone waits for nothing: deployments carry on without it,
and it [catches up](github-sync.md#webhooks-or-polling) on pushes made while it
was away. A Relay from before it reported its work is replaced at once.

## Container replacement

Relay pulls the selected immutable digest and verifies its image labels. It
then launches a short-lived updater from the selected Relay digest. The helper:

1. Inspects the current container.
2. Stops it gracefully and renames it as a rollback copy.
3. Creates the replacement with the existing environment, mounts, labels,
   ports, restart policy, and Docker networks, adding the installation label
   if the container has none.
4. Waits for the replacement's Docker health check to report `healthy`, or,
   if the image has no health check, for it to stay running for 5 seconds.
   For Relays, see [Relay runtime](relay-runtime.md#health-check).
5. Removes the rollback copy on success, or restores it on failure. A
   rollback copy or a stopped helper left behind is removed by the
   Relay's next cleanup pass once no update runs (see
   [Relay runtime](relay-runtime.md#docker-cleanup)). The image it ran
   before its latest successful update stays for a downgrade; older
   untagged images its updates named are removed.

Update operation state lives in the Relay data volume, so a Relay can report
the outcome after replacing itself. Each Relay reports the latest Hearth and
Relay update it ran, running or finished, in the snapshot it sends Hearth on
every connection. Hearth keeps no update state of its own: a Hearth replaced
partway through an update, even one that replaced it before every Relay
answered, learns how each update went from the Relays. Each update carries the
ID of the browser request that started it, so the Updates dialog finds its own
updates in the Relays' reports when that request's reply was lost. A Relay finishes an update it
accepted even if Hearth disconnects. A Relay that goes away mid-update is
shown updating for up to 15 minutes.

The Relay also counts each update it ran in `relay.update.finished`, by
`kiln.update.component`, `kiln.update.outcome` (`succeeded`, `rolled_back`
when the helper put the target back as it was, or `failed`), and
`kiln.update.to_version`. The first Relay process to find an update finished
counts it and leaves a marker beside its record, so it's counted once: for a
Relay's own update, by its replacement, or by the Relay put back, however
long the Relay was down after it finished. Updates recorded before the count
existed are never counted. Hearth's existing Relay connection state
continues to mark instances offline while Hearth is unavailable.

A Relay in platform mode updates the Hearth it installed the same way. Its
passes over Kiln's services leave Hearth alone while the updater holds it, and
recreate Hearth only from the image the updater left, so an update is never
undone. See [Self-hosting](self-hosting.md).

## Database snapshot

Hearth runs its migrations at startup, before it serves anything. Before
running new ones, it copies each of its tables, and its definition, into the
same database. If a migration fails, Hearth restores the copies, so the
database is as it was before the update, and exits. The updater then sees
the failed health check and starts the rollback copy, which runs on the
restored database.

- A start that stops partway, while migrating or restoring, leaves its
  snapshot. The next Hearth to start, of either release, restores it before
  anything else.
- A new database, with no migrations applied yet, takes no snapshot.
- Taking the snapshot and restoring it count toward the updater's wait for
  Hearth's health check. Both copy the whole database, which takes seconds
  for a typical one.
- A Hearth redeployed outside Kiln, such as from Coolify, restores its
  database the same way, but nothing brings back the previous container:
  redeploy the previous image.

Coolify remains free to manage the same containers. Kiln does not call the
Coolify API and does not modify its project configuration. A later Coolify
deployment is authoritative and may reapply the tag configured there.
Pushes to `main` don't trigger provider deployment webhooks: update through
`/infra/updates` or redeploy through the provider.

## Relay provisioning policy

Relays allow new server provisioning by default. Set
`KILN_RELAY_ALLOW_PROVISIONING=false` only on a Relay that should provide
host-level update support without accepting new servers. Hearth omits that
Relay from the add-server selector, and Relay also rejects direct create
requests.

## Release operations

With `PUBLISH_IMAGES=true`, pushes to `main` publish through
`nightly-release.yml` after code checks pass. Promote the newest nightly in its
release line through `stable-release.yml`, supplying the nightly version without
`v`, and `next_release` (for example, promote `0.1.0-nightly.20260930.120000`
with `next_release=0.2.0`). The next merge then publishes `0.2.0-nightly.<timestamp>`.
The selected next version must be newer than the promoted stable version.

Promotion reuses the nightly's exact image digests and creates a stable tag at its
source commit. CLI publishing follows the resulting app release tag. Retries do
not rewrite already published image digests or the recorded next release line;
use the original inputs when retrying. No workflow writes to `main`, and the
normal `GITHUB_TOKEN` is sufficient.

Existing stable manifests without `nextReleaseLine` bootstrap to the next patch
version, or a higher `INITIAL_RELEASE_LINE` if configured. Once a stable release
records the next line, that metadata takes precedence over the bootstrap setting.

See [forking and publishing](forking.md) for repository settings, package identity,
GHCR visibility and npm trust.

Hearth also refuses Relay updates whose manifest names a Relay protocol it
doesn't speak. Updating Hearth first makes that rare: a release that changes
the protocol only needs its Hearth to keep speaking the previous one long
enough to update the fleet (see [Hearth first](#hearth-first)).
