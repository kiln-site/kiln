# Logs and game console

```sh
kiln logs <id> --limit 200 --timestamps
kiln logs <app-id> --deployment
kiln logs <app-id> --service web --since 10m --grep ERROR
kiln logs <id> --follow --json
```

Use a gateway ID for tunnel logs. Separate the App build/deployment log
from runtime logs. `--grep` is a case-sensitive substring. Redact secrets
before quoting logs. For bounded observations use `--limit` without follow.

Follow reconnects and can replace the current log. In JSON, consume one
event per line. Handle `history` and `reset`, and report a possible gap
if history is truncated. A dropped stream does not imply a stopped workload.

`kiln console <server-id> "plugins" --wait` sends a game command. Wait
for readiness first. Output includes unrelated activity. Use `--until`
with a specific reply regex, `--quiet-for` or `--timeout` to control the
wait. A missing match can exit 6 even if the command took effect. Never
send a second mutating command just because no reply arrived.
