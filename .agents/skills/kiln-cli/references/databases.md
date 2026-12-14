## Create a database

```sh
kiln databases create <relay-id> postgres --name app-db
kiln databases create <relay-id> postgres --name app-db \
  --variable version=16 --database-name appdata --username app
kiln databases create <relay-id> redis --name cache
```

A database is made from one of Kiln's database Bricks (`postgres`,
`mysql`, `mariadb`, `redis`, `valkey`; `kiln bricks list --kind database`
shows their versions). `--database-name` and `--username` name the
database and user made in it, each generated when left out. It is closed
to the internet until it has a public name (see Domains). Creating one
needs a full-access credential and `database.create`.

## Database connections

A database reaches what it is connected to over its Relay's private
network: a game server, an App or another database on the same Relay.
They're changed from the database's side, by the database's ID and the
other instance's ID.

```sh
kiln database connections <database-id>
kiln database connect <database-id> <instance-id>
kiln database disconnect <database-id> <instance-id>
```

`connections` shows each one's kind, ID and name, and whether it has
joined the database's network yet. It takes the database's
`database.network.read`, as its Network page does; without it the command
is refused (`forbidden`), not answered empty. Only instances you may read
are listed; one you can't is left out, as it is in Hearth, so "No visible
connections." says nothing of those. One with no name yet is shown by its
ID. `--json` gives each kind as `server`, `app` or `database`.

```text
KIND         ID            NAME      JOINED
game server  a7c39f204bd1  Survival  yes
App          3e1f0b9c2d47  Shop      no, joins on its next deploy
```

`connect` runs what the database's Network page runs. Its containers join
the database's network at once; one without containers yet joins when it
next deploys (an App) or starts or restarts (a game server or a database),
and the command says which. `disconnect` asks nothing: the instance leaves
the database's private network at once, though a public name or a tunnel
may still reach the database. Both answer with the database's connections
after the change, as `connections` does (`--json` included).

Hearth refuses a tunnel, a gateway, the database itself and an instance on
another Relay; an ID you can't read is `not_found`, and a Relay's ID too.
Connecting needs a full-access credential, the database's
`database.network.write` and the other instance's own:
`instance.network.write` for a game server, `app.manage` for an App,
`database.network.write` for a database. The database's credentials and
connection string, and dump export, are Hearth's pages' alone.

## Importing a dump

`kiln database import` runs a SQL dump into a database, as the database's
Settings page imports one, using the database's own login without first
clearing its data. Back up a populated target first. The dump itself can
drop tables.

For MySQL and MariaDB, export just the source database without
`--databases` or `--all-databases`. Check an existing dump for
`CREATE DATABASE` and `USE` statements naming the old database. They can
fail under the destination login or select the wrong schema. Prefer
exporting again over deleting matching lines from arbitrary SQL.

```sh
kiln database import <database-id> dump.sql
mysqldump --single-transaction shop | kiln database import <database-id> -
pg_dump -Fc shop | kiln database import <database-id> -
```

It takes a text dump from mysqldump, mariadb-dump or pg_dump, or a
PostgreSQL custom-format dump (`pg_dump -Fc`, restored with pg_restore),
from a file or from standard input with `-`; a gzipped dump is refused,
so pipe it through `gunzip -c`. The start of the dump is checked before any
of it is sent: an empty input, or a binary file that isn't a custom-format
dump, is refused (`invalid_input`, exit 2), and so is a terminal on
standard input. The Relay refuses a custom-format dump for any database
but PostgreSQL. The CLI streams one gzip request to Hearth, which checks
the complete dump against the Relay's size and SHA-256 before importing
it once. The Relay's 20 GiB limit applies to the original dump. The command
waits up to two hours for the upload and import. A person sees what it
is uploading and when the import starts on stderr; `--json` prints only
the answer: the database's `id`, the `bytes` its Relay received and their
`sha256`.

On `http_413`, check the request body limit at each proxy or CDN in front
of Hearth. Even the compressed upload must fit in one request. Raise the
limit for `POST /api/cli/v2/instances/<id>/import` or use a trusted direct
HTTPS address for the same Hearth, signing in separately for that origin.
Verify the target with `kiln whoami` and check the data before importing
again. Never split the SQL or retry a possibly applied import automatically.
When Hearth itself reports a 413 from the Relay upload (`invalid_request`),
check the limit between Hearth and the Relay. That transfer carries the
uncompressed dump and the import has not started.

It needs a full-access credential and the database's
`database.dump.import`, checked before anything is sent; an ID of another
kind is refused (`invalid_request`). A database engine without dumps
(Redis, Valkey) is refused once the dump is sent. When the database
client fails on the dump, as on a syntax error, the error says only that
the Relay couldn't complete the request (`relay_failed`, exit 1, not
retryable), with the Relay request's ID to find the client's words by in
Kiln's telemetry. Statements that ran before the failure stay.

## Running SQL

`kiln database query` runs SQL on a MySQL, MariaDB or PostgreSQL database
through Hearth and its Relay, as the database viewer's SQL console does:
with the database's own login, checked by the same permission and recorded
in Activity the same way (`database.data.write`, by the CLI's credential).
Use it instead of `docker exec` into the database's container.

```sh
kiln database query <database-id> "SELECT id, email FROM users LIMIT 5"
kiln database query <database-id> --write "UPDATE orders SET status = 'paid' WHERE id = 42"
kiln database query <database-id> --write --file fix.sql
kiln database query <database-id> --write --file - < fix.sql
kiln database query <database-id> --json "SELECT COUNT(*) AS n FROM users"
```

The SQL is the argument, or `--file <path>` (`-` for standard input), not
both, up to 100,000 characters. Several statements separated by semicolons
run in order as one transaction. Without `--write` the connection is
read-only and the transaction is rolled back after, as the console runs with
Allow writes off: the database refuses any change, DDL (`CREATE`, `ALTER`,
`DROP TABLE`) included, and the hint says to pass `--write`. With `--write`
it is committed when every statement succeeds, and rolled back when one
fails; there, don't put your own `BEGIN`, `START TRANSACTION`, `COMMIT` or
`ROLLBACK` in it, which ends that transaction early, and on MySQL and
MariaDB DDL commits at once, with every statement before it, so a script that
fails after DDL leaves what ran up to it committed: check before running it
again. A run stops after
25 seconds. Redis and Valkey can't be queried (`invalid_request`).

A person sees a table of the last statement's rows, at most 1,000 (`NULL`
for null, `<blob 12 B>` for bytes), then a line with the row count, the
rows changed, the time and whether it was committed; a statement without
rows prints only the rows it changed. `--json` prints `{ id, columns:
[{ name, type }], rows, truncated, changes, durationMs }`: `rows` holds
values as the database gave them, a 64-bit integer as `{ "$bigint": "…" }`
and bytes as `{ "$blob": <base64 of the first bytes>, size, truncated }`;
`changes` is null when no statement reported a count.

When the database refuses the SQL, as on a syntax error, a constraint or a
write in a read-only run, its own message is the error, verbatim
(`invalid_request`, exit 1), and the transaction is rolled back; with
`--write` on MySQL or MariaDB, what ran up to the last DDL before the
failing statement stays committed. A database that
isn't running is `conflict`, as is a run that timed out. It needs the
database's `database.data.write` (Edit database tables) even without
`--write`, since SQL can switch its own connection back to writing, and a full-access
credential: a CLI linked read-only is refused (`forbidden`) before
anything is sent. An ID of another kind is refused (`invalid_request`).
There is no interactive shell; run one statement or script per command.
