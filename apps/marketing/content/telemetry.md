# Telemetry

Choose where Kiln sends operational traces, logs and metrics.

## Disable reporting

Official images send telemetry to QuartzDev by default. Signals share a random installation ID. The installer also reports progress and failures.

```sh
curl -fsSL https://kiln.site/install | sh -s -- --no-telemetry
```

On an existing installation, turn on `OTEL_SDK_DISABLED` in **Kiln → Info → Settings → Telemetry**. Restart the marked components. `DO_NOT_TRACK=1` in a container also disables its exports.

## Use your own collector

Set `OTEL_EXPORTER_OTLP_ENDPOINT` and private headers in Settings. To disable a single signal, set its exporter to `none`, for example `OTEL_METRICS_EXPORTER=none`.

See [Grafana setup](/observability) and the [data inventory](https://github.com/kiln-site/kiln/blob/main/docs/telemetry.md).
