# Observability on a Relay

Install **Observability** from Add App. One group creates PostgreSQL and
five Apps on the same Relay. Grafana and the authenticated HTTP collector
request web routes. Loki, Tempo, Prometheus and PostgreSQL need no public
route. Keep them private. A group is a single-node deployment, so a node
outage affects both ingestion and queries. Monitor the node separately.

## Before installing

1. Reserve `kiln/storage/` for Apps in a private S3-compatible bucket near
   the Relay. For example, keep backups under `kiln/backups/` and give a new B2
   application key access only to `kiln/storage/`. Include the final
   slash in the provider's key restriction. Allow listing, reading, writing,
   deleting and multipart uploads there. A backup destination using the
   whole bucket rules out sharing it. Never change the path of an existing
   backup repository to make room.
2. In **Backups → Destinations**, choose **New destination**, then **App**
   and **S3 compatible**. Under **Relay access**, select the trusted Relays
   and enter the bucket, application key ID and application key. Under **Endpoint**, choose a saved address or
   paste a new one. Check the suggested region. A saved backup supplies
   only the endpoint, region and addressing style. For B2, use the bucket's
   HTTPS S3 endpoint, region and path-style requests. Hearth writes, checks
   and removes a probe.
   Private network access requires storage management permission. Both
   Hearth and the Relay need HTTPS access to the provider.
3. Check encryption, replication and retention before sharing a bucket.
   [Object Lock](https://www.backblaze.com/docs/cloud-storage-object-lock)
   with default retention can prevent compaction from reclaiming space.
   Review [lifecycle rules](https://www.backblaze.com/docs/cloud-storage-lifecycle-rules)
   covering the whole bucket, including expiry of hidden versions. Use a
   separate bucket if the backup policy conflicts with telemetry. Keep
   backup protections intact. Deleting live telemetry by age can leave
   unreadable indexes.
   In **Add App → Observability**, choose that Relay and select the App
   destination once. Hearth gives Loki and Tempo separate storage
   automatically, each under a random ID. No folder names are required.
   Choose retention and the Prometheus size limit. Budget local space for
   its WAL and compaction above that limit,
   Loki's WAL, indexes and cache, Tempo's WAL, PostgreSQL and Grafana.
   Reserve headroom and alert on disk usage. Defaults are 30 days for logs,
   336 hours for traces and 30 days or 10 GB for Prometheus.
4. Confirm every deployment succeeded. If creation stops partway, inspect
   the existing group before retrying. Its members and their data survive.
   Repair those members in place or use fresh storage for a new group.
   Never run a second Loki or Tempo compactor against the same folder.
   The collector waits for all three backends at startup. After the first
   successful check, monitor each backend separately. When
   cold image pulls exceed its startup window, deploy the collector again
   once all three are ready.

## Change retention

Open the group's Prometheus App, or a standalone one, and choose **Configure**
on its **Info** page. Set **Metric retention in days** and **Metric storage
limit in GB**, then **Save and redeploy**. For example, 180 days and 48 GB.
Prometheus drops its oldest data once it reaches either limit, and counts a
GB as 1024³ bytes, so 48 is 48 GiB. The App keeps following its Brick, and
redeploys and Brick updates keep your values.

From the CLI, `kiln app brick <app-id>` lists the answers:

```sh
kiln app brick <app-id> --variable metric_days=180 --variable metric_size=48
kiln deploy <app-id>
```

Check the Relay's free disk space first. The size limit doesn't reserve
any, and the WAL and compaction need more on top of it. Raising a limit keeps
data from then on and can't bring back what was already deleted. Lowering one
permanently deletes the data past it. Prometheus restarts, so expect a short
gap in metrics.

Loki's log retention and Tempo's trace retention change the same way, on
their own Apps. A bucket's lifecycle rules still apply to them. **Configure**
also changes the backend hosts of a standalone collector. A group's collector
gets them from the group.

## Connect and verify

- Use HTTPS for both web routes. Check the proxy limits on body size and
  request rate. Keep Grafana on a trusted network where possible. Sign in
  as `admin` with the Grafana App's `GF_SECURITY_ADMIN_PASSWORD` and change
  it in Grafana. PostgreSQL stores accounts and changes to Grafana state.
  Back it up. Save custom dashboard edits as copies because file provisioning
  owns the originals.
- Read `INGEST_TOKEN` from the collector App's environment. In **Kiln → Platform admin
  → Settings** set `OTEL_EXPORTER_OTLP_ENDPOINT` to the collector's HTTPS
  origin, without a signal path. Set `OTEL_EXPORTER_OTLP_HEADERS` to
  `Authorization=Bearer%20<TOKEN>`, replacing the placeholder. Enable
  `OTEL_METRICS_EXPORTER=otlp` for senders where metrics are disabled.
  Do not put the token in a URL, command history or a public client.
- That covers Kiln's own telemetry. For the logs of every container and
  machine, open the collector App's **Info** page and choose **Log drain ·
  Send logs here**. Kiln reads the token itself. See [Log
  drain](log-drain.md).
- Check for HTTP 401 on an unauthenticated POST to `/v1/logs`. Send a
  tagged test for each of `/v1/logs`, `/v1/traces` and `/v1/metrics`
  through the authenticated route. Check the records in Grafana Explore,
  then verify new objects under both prefixes and repeat after a restart.
  A successful OTLP response alone only proves the collector accepted it.
- The Kiln folder covers adoption, usage, reliability, infrastructure and
  observability health. Installation counts are reporting IDs seen in the
  window. Missing telemetry and disabled exporters affect them. Short
  time ranges and specific service selectors keep log reads down. Loki
  caches chunks and results in memory and its index on disk. Broad or cold
  queries can still read from B2. Check API calls, egress and latency before
  extending retention.

## Ownership and standalone Apps

**Relay access** sets who can choose a destination when installing or moving
an App. Installing with storage requires App management permission on the
target Relay.

- Check individual Relays for a private, fixed list. **Select all shown**
  selects only the current results, even during a search.
- **All my Relays** keeps the destination private and includes current and
  future Relays where you can manage Apps.
- **Platform** lets everyone use the destination on Relays where they can
  manage Apps. Only platform administrators can create, rotate, pause,
  resume or forget this connection. Each user sees and attaches only their
  own storage.

For every scope, a Relay receives the provider key when an App there uses
the destination. Anyone who can deploy unrestricted containers can access
the host and read that key. Restrict it to the App storage folder. Use
separate credentials and trusted hosts for users who need isolation from
each other. Choose **Platform** only if you trust every current and future
Relay operator and App manager with every user's storage under that root.

Permission changes affect new installs and moves. To revoke existing grants,
pause the destination. Owners can still open `/backups/destinations` directly
and pause a private connection after losing Relay access. Resume and rotation
still require access. An offline Relay applies the pause when it reconnects.
Revoke the key at the provider if a host can no longer be trusted.

Hearth binds a separate local key to each App at install. Loki and Tempo each see a path-style S3 endpoint
at `http://kilnstorage:9000`, region `us-east-1` and bucket `kiln-data`.
The Relay runs one private gateway with no published ports. It authenticates
each request, restricts it to the assigned folder and signs the upstream
HTTPS request. The B2 key never enters an App environment. Anyone who can
read an App's variables can use its **local** key from a reachable network.
Trust the Relay, the Docker host and anyone who can deploy arbitrary Compose
files, mount host files or run privileged containers. The private hop uses
HTTP. Treat folder names as visible to Apps, since listing tokens may
encode them.

Hearth owns assignments and sends a versioned replacement to each Relay.
The Relay stores an authenticated encrypted copy and a separate local key.
Protect both in node backups. They allow the gateway to keep working after
a restart without Hearth. No request needs a round trip to the panel.
Restore `storage.key` and `storage-gate/state` together. If the key is
missing, the Relay refuses to overwrite the encrypted grants. Restore the
matching key and restart the gateway before reconciling with Hearth.

A temporary disconnect preserves grants. Revoking a Hearth link schedules
their removal. The confirmation means the Relay saved the revocation.
Gateway cleanup runs separately and needs the Relay running. It checks
for CLI revocations and retries interrupted cleanup every five seconds.
When replacing a link, Hearth revokes the previous link and resends the
grants. Storage can pause briefly during the handoff. If the join reports
it could not confirm removal, retry the join. Check that the destination
is no longer pending and verify reads and writes.
If an App network was removed manually and a deploy recreated it, deploy
again to reconnect the gateway.

New deployments and changes need Hearth. **Pause** revokes all local keys
for the destination once applied. **Resume** restores them. **Rotate key**
verifies the replacement, then updates the gateway without redeploying Apps.
Wait for the pending indicator to clear, verify reads and writes, then revoke
the old provider key. For immediate emergency revocation while disconnected,
disable the provider key directly. In-flight operations may still finish.

Restoring Hearth restores its assignments, including previously active
keys. Before reconnecting a restored panel, revoke any obsolete keys at
the provider. Hearth reconciles its restored assignments even when the
Relay has seen a newer revision.

The gateway implements the S3 operations used by these Loki and Tempo
versions. It supports object reads, writes, deletes, listings, copies
within one App folder, signed upload chunks and multipart uploads.
Conditional operations, versioned
reads, tag updates and batch deletes are unsupported. Test upgrades with
synthetic writes, pagination, range reads, compaction and deletes before
adopting new images. Updating the Relay image restarts the gateway. Check
for retried requests and unfinished multipart uploads afterward.

Each storage ID belongs to the owner and the bucket location. It survives
renames, key rotation and App deletion. Choose **Manage storage** from the row menu
for the original App name, ID of the storage, writer and reader count.
When installing a replacement choose **Use existing storage**. Reuse only
compatible data. The previous writer's Relay must confirm revocation first.
Loki and Tempo require write access. Other compatible Bricks can attach
read-only to an allocation even while it has a writer. Each App gets one
connection. Grafana queries the services directly.

Deleting an App keeps the remote objects and reserves their path against
overlapping backups. Forgetting an unused connection removes the credential.
Save another connection under the same account with the same endpoint,
bucket and root to see the storage again. A [move](resource-migrations.md#apps)
uses the same storage ID. Duplicating a writer creates fresh storage.
Duplicating a reader keeps read-only access to the same objects.

**Forget storage** removes an unused storage record and releases its path.
It requires no attached Apps and no pending writer revocation. The objects
stay in the bucket, but Kiln can no longer reattach them. For newly allocated
storage, record the destination's root folder and the storage ID first.
Together they give the object prefix, for example `kiln/storage/<storage-id>/`.
Pre-release allocations may still use their original paths.

Endpoint aliases, other panels and manual installs can bypass the checks.
Before removing a Relay, move its writers or delete the Apps you no longer
need. Wait for the Relay to acknowledge all revocations. Ensure its old
containers cannot restart. Rotate shared keys on the remaining Relays and
revoke the old keys at the provider.

Removing a Relay with a writer or pending revocation can permanently block
reattaching or forgetting the storage. Removal does not stop containers.
Kiln has no forced release. If the host is lost, revoke its provider keys
before restoring a consistent backup to fresh storage. Never run two
compactors over the same objects.

Pairing a Relay again with its original identity brings it back into any
saved selection that names it. Restore the owner's App management permission
there before rotating or resuming the destination. Pairing alone does not
recover deleted App records.

Direct-key destinations from the previous release require a new connection
and a fresh installation. Retire any previously copied keys at the provider.

Each service also installs separately. Loki and Tempo take a destination
of kind `s3`. Other destination types, such as file transfer services, need
their own compatible consumer. Prometheus keeps its TSDB locally. Standalone
Grafana uses SQLite unless configured with `GF_DATABASE_*` variables.
Set `LOKI_URL`, `TEMPO_URL` and `PROMETHEUS_URL` to reachable private
HTTP endpoints in Grafana. The standalone collector asks for a reachable
private hostname or IPv4 address for each backend during installation.
It uses ports 3100, 3200, 4318 (Tempo OTLP) and 9090. Separate Apps do
not share a Compose network automatically. A group supplies those hosts
from its private connections. If a backend is removed, the collector
needs a working replacement before a fresh install can pass its checks.
Reinstall the group to grant access to a new peer.

## Moving an existing stack

Before a production move, measure disk usage by signal, including WALs,
caches and database volumes. If the local data dominates, address it first.
Check that the storage provider, region, encryption and retention comply
with the deployment's privacy commitments. Trial B2 with synthetic data
at representative volume for at least a day. Compare typical and cold
24-hour queries and a full-retention search. Record p95 latency, list and
read requests, stored versions, transferred bytes and projected cost.
Proceed only when the projected disk relief, latency and cost are acceptable.

1. Inventory versions, endpoints, credentials, tenant IDs, retention,
   database state and free disk space. Take restorable backups of the
   old configuration, Grafana database and persistent volumes. Avoid
   making another full copy on a nearly full disk.
2. Deploy into fresh folders and a separate PostgreSQL database. Verify
   the synthetic checks above. Recreate required Grafana users, service
   accounts, alerts and custom dashboards. Test permissions and token
   consumers before moving the Grafana hostname.
3. Keep the old receiver in place during validation. If capacity allows,
   temporarily fan out at the existing collector to both stacks. Compare
   event counts, log fingerprints, trace lookups, scrape health and
   query latency. Avoid double-writing a signal from both sender and
   collector. Keep the existing public endpoint and authentication stable
   at cutover, or coordinate replacement credentials with every sender.
   For public SDK traffic, leave the existing gateway in front. Keep its
   authentication, validation, quotas and limits, then have the trusted
   gateway set the downstream bearer token over HTTPS. Never ship this
   token in a public build. Test old clients through that gateway first.
4. Keep old history queryable as separate read-only Grafana data sources
   until retention expires or a verified backfill is complete. Copying a
   filesystem WAL or TSDB into a bucket does not convert its storage format.
   A historical import needs a separate, version-specific rehearsal.
5. To roll back, restore the previous receiver route and credentials,
   verify ingest on the old stack, and retain both copies for reconciliation.
   Never start two independent compactors over the same data. Remove the
   old deployment only after confirming coverage, backups and rollback.
