# Viewer and imports

Inspect a database, run a query or load an existing dump.

## Read a table

Open **Viewer** on a database. Select the table and inspect a few rows. For MySQL, MariaDB or PostgreSQL, count rows without printing their contents.

```sh
kiln database query '<database-id>' 'SELECT COUNT(*) FROM scores'
```

Even a read needs a full-access CLI link and table edit permission. Queries default to a read-only transaction that rolls back. The last statement returns up to 1,000 rows within 25 seconds.

## Change data

Take a [backup](/backups). Check the target and preview affected rows first. Use `--write` only for intended changes. MySQL and MariaDB schema changes can commit earlier work even if a later statement fails.

## Import a dump

Prefer an empty destination. Import runs the dump without clearing the database first. **Hearth’s SQL exports drop and recreate the tables they include.** Unrelated tables remain. Other dumps can add rows, conflict with existing data or delete it.

Stop writers and [back up the destination](/backups). Check the dump’s database, roles and destructive statements. Use a single-database SQL dump or, for PostgreSQL, `pg_dump -Fc`.

```sh
kiln database import '<database-id>' ./scores.sql
```

Verify tables and row counts before resuming writers. An interrupted import can leave partial data. SQL imports don't apply to Redis or Valkey.
