// A dump imported into a database: a text dump, or a PostgreSQL
// custom-format dump (pg_dump -Fc), which starts with "PGDMP" and goes
// through pg_restore. Hearth's import dialog and `kiln database import`
// check a file's start with this before sending it, however large it is.

/** How much of a dump's start its check reads. */
export const DATABASE_DUMP_HEAD_BYTES = 64 * 1024

const POSTGRES_CUSTOM_DUMP_MAGIC = [0x50, 0x47, 0x44, 0x4d, 0x50] // PGDMP
const GZIP_MAGIC = [0x1f, 0x8b]

const startsWith = (head: Uint8Array, magic: ReadonlyArray<number>) =>
  magic.every((byte, index) => head[index] === byte)

/**
 * Why a file can't be imported as a dump, from its first
 * `DATABASE_DUMP_HEAD_BYTES` (or all of a smaller one), or null when it can
 * be. Without the database's engine, a custom-format dump is left for the
 * Relay to refuse where it can't go.
 */
export function databaseDumpRefusal(
  head: Uint8Array,
  engine?: string
): string | null {
  if (head.byteLength === 0) return "The dump is empty"
  if (startsWith(head, POSTGRES_CUSTOM_DUMP_MAGIC)) {
    return engine === undefined || engine === "postgres"
      ? null
      : "This is a PostgreSQL custom-format dump, which only a PostgreSQL database can import"
  }
  // A .sql.gz, as backups and hosts often keep dumps.
  if (startsWith(head, GZIP_MAGIC)) {
    return "This dump is gzipped. Decompress it first, as with gunzip"
  }
  return head.includes(0)
    ? "This file isn't a text SQL dump or a PostgreSQL custom-format dump"
    : null
}
