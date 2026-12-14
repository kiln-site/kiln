## Logs and console

Read recent logs or follow the stream:

```sh
kiln logs <id> --limit 200
kiln logs <id> --follow
kiln logs <app-id> --service web --since 10m
kiln logs <app-id> --deployment -f
kiln logs <id> --since 2h --grep ERROR -t
```

`kiln logs` reads the last `--limit` lines (default 2,000, at most 5,000) of
any instance's log but a tunnel's (read a gateway's): a game server's
console, an App's, a database's or a gateway's. With `--follow` (`-f`) it
prints those lines, then each new line until interrupted. When a new log
replaces it, such as a new deployment's or a container's that started
again, the CLI prints a `--- New log: ... ---` marker and the new log's
latest lines; `--json` passes that on as a `reset` event, and prints the
first batch as a `history` event.

If the connection breaks, `--follow` resumes after the last event. It backs
off for up to about a minute across repeated failures, including HTTP 502,
503 and 504 while reconnecting. A quiet connection that stays up for at
least 10 seconds renews the retry budget. If Hearth can't find the position, the
CLI warns that lines may be missing and shows the latest lines. In `--json`
this is another `history` event with `truncated: true`. A persistent read
failure exits 5 (`network_error`). An unreadable event ends the command
immediately with `invalid_response`.

An App has two logs:

- `--service <name>`: a service's container output.
- `--deployment`: its latest deployment's build and deploy log.

With neither, it reads the deployment's while one runs (or when the App has
no services yet), else its first service, as the App's Logs page does. To
follow a build after `kiln deploy`, use `kiln logs <id> --deployment -f`.
Pass one, not both.

- `--since <when>`: only lines from then on: `30s`, `10m`, `2h`, `1d`, or an
  ISO date and time (local time without a zone).
- `--grep <text>`: only lines containing the text (case-sensitive, not a
  pattern). `--limit` counts matching lines.
- `--timestamps` (`-t`): prefixes each line with its time.

All three work with `--follow`.

Send a one-line console command to a game server:

```sh
kiln console <id> "say deploy complete"
kiln server console <id> "say deploy complete"
kiln console <id> plugins --wait
kiln console <id> "save-all" --until "Saved the game" --timeout 1m
```

If the command argument is omitted, the CLI reads it from standard input. It
is one line of at most 512 characters. Without waiting it answers only
`Command sent.`

`--wait` prints the console lines that follow the command. They're the
server's whole console, not only the command's answer, so make `--until`
specific to the reply.

- `--quiet-for <duration>`: stop once no line has come for this long
  (default 2s).
- `--until <regex>`: stop at the first matching line. With it, quiet doesn't
  end the wait unless `--quiet-for` is given too.
- `--timeout <duration>`: stop regardless (default 30s), counting from after
  the command is sent.

Any of these turns waiting on. `--json` answers once with the `lines` and
`ended` (`match`, `quiet`, `timeout` or `closed`). An `--until` that never
matched exits 6.

A console command sent while a server is still starting can be lost, so
wait first:

```sh
kiln wait <id> && kiln console <id> "plugins" --wait
```
