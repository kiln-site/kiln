# Observability on a Relay

Install **Observability** from Add App. One group creates PostgreSQL and
five Apps on the same Relay. Grafana and the authenticated HTTP collector
request web routes. Loki, Tempo, Prometheus and PostgreSQL need no public
route. Keep them private. A group is a single-node deployment, so a node
outage affects both ingestion and queries. Monitor the node separately.

## Before installing

1. Create two empty, private S3-compatible buckets, one for logs and one for
   traces. Give each its own application key, restricted to that bucket, with
   permission to list, read, write and delete objects, including multipart
   uploads. Use a region close to the Relay. For Backblaze B2 use the
   bucket's S3 endpoint, for example `https://s3.us-west-004.backblazeb2.com`,
   region `us-west-004`, path-style requests, the application key ID as the
   access key ID and the application key as the secret. Enable default
   bucket encryption before the first write. For these two dedicated B2
   buckets, set [Lifecycle Rules](https://www.backblaze.com/docs/cloud-storage-lifecycle-rules)
   to **Keep only the last version of the file** so hidden versions expire.
   Apply this only to new telemetry buckets. Leave live object expiry to
   each service. Deleting live objects by age can leave unreadable indexes.
2. In **Backups → Destinations → App destinations**, add both connections.
   The page requires App read access on an App or Relay, backup read
   access, or administrator access. A saved backup destination can supply the endpoint, region and addressing
   style. Keep its bucket and key dedicated to backups. Verification writes,
   checks and removes a probe from Hearth. The Relay also needs HTTPS access.
   Only a storage administrator can allow verification on a private network.
3. Choose the Relay, both connections, retention and the Prometheus size
   limit. Budget local space for its WAL and compaction above that limit,
   Loki's WAL, indexes and cache, Tempo's WAL, PostgreSQL and Grafana.
   Reserve headroom and alert on disk usage. Defaults are 30 days for logs,
   336 hours for traces and 30 days or 10 GB for Prometheus.
4. Confirm every deployment succeeded. If creation stops partway, inspect
   the existing group before retrying. Its members and their data survive.
   Repair those members in place or choose fresh buckets for a new group.
   Never run a second Loki or Tempo compactor against the same bucket.
   The collector waits for all three backends at startup. After the first
   successful check, monitor each backend separately. When
   cold image pulls exceed its startup window, deploy the collector again
   once all three are ready.

## Connect and verify

- Use HTTPS for both web routes. Check the proxy limits on body size and
  request rate. Keep Grafana on a trusted network where possible. Sign in
  as `admin` with the Grafana App's `GF_SECURITY_ADMIN_PASSWORD` and change
  it in Grafana. PostgreSQL stores accounts and changes to Grafana state.
  Back it up. Save custom dashboard edits as copies because file provisioning
  owns the originals.
- Read `INGEST_TOKEN` from the collector App's environment. In **Kiln → Info
  → Settings** set `OTEL_EXPORTER_OTLP_ENDPOINT` to the collector's HTTPS
  origin, without a signal path. Set `OTEL_EXPORTER_OTLP_HEADERS` to
  `Authorization=Bearer%20<TOKEN>`, replacing the placeholder. Enable
  `OTEL_METRICS_EXPORTER=otlp` for senders where metrics are disabled.
  Do not put the token in a URL, command history or a public client.
- Check for HTTP 401 on an unauthenticated POST to `/v1/logs`. Send a
  tagged test for each of `/v1/logs`, `/v1/traces` and `/v1/metrics`
  through the authenticated route. Check the records in Grafana Explore,
  then verify new objects in both buckets and repeat after a restart.
  A successful OTLP response alone only proves the collector accepted it.
- The Kiln folder covers adoption, usage, reliability, infrastructure and
  observability health. Installation counts are reporting IDs seen in the
  window. Missing telemetry and disabled exporters affect them. Short
  time ranges and specific service selectors keep log reads down. Loki
  caches chunks and results in memory and its index on disk. Broad or cold
  queries can still read from B2. Check API calls, egress and latency before
  extending retention.

## Ownership and standalone Apps

Only the owner selects a saved App destination. Installation copies its
credentials to that App's encrypted environment. Trust the Brick, Relay and
everyone who can inspect or change that App. Forgetting a saved connection
leaves deployed copies intact. For rotation, change the App variables,
redeploy, verify reads and writes, then revoke the old key and replace the
saved connection. Do the same for the collector and all its senders when
rotating the bearer token. Group deletion leaves the remote buckets intact.

Hearth reserves the endpoint and bucket for one App until that App is
deleted. Detaching the Brick, forgetting a key or stopping the App keeps
the reservation. Install a fresh App with a different bucket to duplicate
or move it. The check covers this panel's saved destinations only. Endpoint
aliases, manual edits to bucket variables and other panels can bypass it.
Removing a Relay releases its reservations. Confirm its old containers
are offline and cannot restart before reusing any bucket.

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
2. Deploy into fresh buckets and a separate PostgreSQL database. Verify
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
