# Grafana and monitoring

Install Grafana, Loki, Tempo, Prometheus and an OTLP collector on one Relay.

## Prepare storage

Create a private S3 prefix separate from backups, for example `kiln/storage/`. In **Backups → Destinations → New destination**, choose **App → S3 compatible**. Use a key restricted to that prefix. Choose trusted Relays only. Anyone who can deploy unrestricted containers there can read the key. Check the endpoint and region.

## Install the group

In **Infrastructure → Instances**, choose **+ → App → Observability**. Select the Relay, App destination, retention and Prometheus size limit. Allow extra disk for caches and compaction.

Check PostgreSQL and all five Apps. Only Grafana and the authenticated collector need web routes. Use HTTPS. Change Grafana's initial admin password and back up PostgreSQL.

## Connect Kiln

In **Kiln → Info → Settings**, set `OTEL_EXPORTER_OTLP_ENDPOINT` to the collector's HTTPS origin. Set `OTEL_EXPORTER_OTLP_HEADERS` privately to `Authorization=Bearer%20<TOKEN>` using its `INGEST_TOKEN`. Set `OTEL_METRICS_EXPORTER=otlp` if metrics are disabled.

Verify logs, metrics and traces in Grafana Explore. Check that both storage prefixes receive data. If setup stopped halfway, inspect the existing group before creating another. See [storage and recovery details](https://github.com/kiln-site/kiln/blob/main/docs/observability.md).
