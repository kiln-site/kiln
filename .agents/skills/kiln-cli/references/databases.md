# Databases

Check `kiln bricks list --kind database` for versions. Built-in engines
include MySQL, MariaDB, PostgreSQL, Redis and Valkey.

```sh
kiln databases create <relay-id> postgres --name app-db --alias app-db
kiln database info <database-id>
kiln database connections <database-id>
kiln database connect <database-id> <instance-id>
```

`--database-name` and `--username` override generated names where supported.
Keep the database private unless the user requests public access. Use Hearth
for credentials, connection strings, the data viewer and dump export.

## Connections

Connect a game server, App or another database on the same Relay. You need
access to both sides. Existing containers join immediately, others at the
next start or deployment. Check joined state. A list only shows resources
visible to the account. Connecting the network does not configure the
application's client. For an [App](apps.md), prefer a reference such as
`DATABASE_URL: "{{ app-db.url }}"` over copying credentials. Use the
database key in place of `app-db` when the Kiln file declares the database.
Check the client's settings and test the connection.

`kiln database disconnect <database-id> <instance-id>` removes that connection
immediately. Check other paths such as a public name or tunnel separately.

## SQL and imports

- For MySQL, MariaDB and PostgreSQL use
  `kiln database query <id> 'SELECT COUNT(*) FROM orders'` or `--file <path>`
  (use `-` for stdin). This needs a full-access link and permission to edit
  tables even for a read. Expect up to 1,000 rows from the last statement
  and a 25-second time limit. Avoid exposing row contents.
- The default transaction is read-only and rolled back. Only use `--write`
  for authorized changes. Avoid explicit transaction control. MySQL and
  MariaDB DDL can implicitly commit earlier work even if a later statement
  fails. Check what applied before retrying.
- `kiln database import <id> dump.sql` or `kiln database import <id> -`
  runs against existing data. Check the target and arrange a backup first.
  A dump can drop tables. Inspect MySQL database selectors and PostgreSQL
  ownership or role requirements. Use a single-database text dump or
  PostgreSQL custom format (`pg_dump -Fc`). The CLI accepts up to 20 GiB
  and compresses the transfer. Proxy limits can be smaller.
- Check for partial imports after an error. Verify schema and row counts
  before resuming writers. Redis and Valkey do not use these SQL workflows.
