# Activity and operations

Trace a change from the person who requested it to the running workload.

## Find a change

Open **Activity** and filter by target or actor. Check the event's source and outcome. Use **Operations** for work still in progress.

```sh
kiln activity list --limit 50 --json
kiln info '<id>'
```

For example, after a database upload, check the import operation and row counts. A completed transfer only confirms delivery.

## Inspect logs

```sh
kiln logs '<app-id>' --deployment
kiln logs '<app-id>' --service web --since 10m --grep ERROR
kiln watch '<app-id>' --json
```

Use **Overview** for resource trends. Compare a memory spike with deployment times, then check the service log. Redact private data before sharing.

## Monitor Kiln itself

Platform admins can inspect [Kiln’s own services](/platform) under **Logs**, **Terminal** and **Viewer**. For longer history, [run Grafana](/observability) and collect traces, logs and metrics.
