# Activity and logs

Trace a change from the person who requested it to the running workload.

## Find a change

Open **Activity**. Filter by date, **Type**, **Source** or **User**. Turn on **Configuration changes only** to trace an edit.

```sh
kiln activity list --limit 50 --json
kiln info '<id>'
```

For live progress, check **Infrastructure → Deployments**, **Backups → Runs** or **Automations → History**. For a move, run `kiln moves info <migration-id>`.

## Inspect logs

```sh
kiln logs '<app-id>' --deployment
kiln logs '<app-id>' --service web --since 10m --grep ERROR
kiln watch '<app-id>' --json
```

Check current usage in **Overview** and history on the instance or Relay. Compare a memory spike with deployment times, then check the service log. Redact private data before sharing.

## Monitor Kiln itself

Platform admins can inspect [Kiln’s own services](/platform) under **Logs**, **Terminal** and **Viewer**. For longer history, [run Grafana](/observability) and collect traces, logs and metrics.
