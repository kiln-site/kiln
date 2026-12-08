import { z } from "zod"

// A database's flags: arguments its engine's server starts with, after
// those its Brick gives it, such as MySQL's `--sql-mode=` or Postgres's
// `-c max_connections=200`. One argument per entry, passed on as it is:
// no shell reads them.
//
// The engine images Kiln runs databases from start their server with
// arguments that begin with a dash, and run anything else as a command in
// its place. So the first is a flag, and the database always runs its
// engine's own server.

/** As many flags as a database starts with. */
export const DATABASE_FLAGS_MAX = 64
/** As long as one flag, a value of its own included, may be. */
export const DATABASE_FLAG_MAX_LENGTH = 1_024

// Each is one line of text: Docker passes it on as it is, and Hearth and
// the CLI show one a line.
const hasControlCharacter = (flag: string) =>
  [...flag].some((character) => {
    const code = character.charCodeAt(0)
    return code < 0x20 || code === 0x7f
  })

/** Why these can't be a database's flags, or null when they can. */
export function databaseFlagsIssue(
  flags: ReadonlyArray<string>
): string | null {
  if (flags.length > DATABASE_FLAGS_MAX) {
    return `A database starts with ${DATABASE_FLAGS_MAX} flags at most`
  }
  for (const [index, flag] of flags.entries()) {
    if (flag.length === 0) return "A flag can't be empty"
    if (flag.length > DATABASE_FLAG_MAX_LENGTH) {
      return `A flag is ${DATABASE_FLAG_MAX_LENGTH} characters at most`
    }
    if (hasControlCharacter(flag)) {
      return "A flag is one line, without tabs or control characters"
    }
    if (index === 0 && !flag.startsWith("-")) {
      return `The first flag starts with a dash, as --sql-mode= or -c do: "${flag}" would run in place of the database's server`
    }
  }
  return null
}

/** A database's flags, checked (`databaseFlagsIssue`). */
export const databaseFlagsSchema = z
  .array(z.string())
  .superRefine((flags, context) => {
    const issue = databaseFlagsIssue(flags)
    if (issue !== null) context.addIssue({ code: "custom", message: issue })
  })

/**
 * Flags as they're typed in Hearth, one a line: blank lines and the space
 * around each are left out.
 */
export function databaseFlagsFromText(text: string): Array<string> {
  return text
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
}

/** Two lists of flags are the same flags, in the same order. */
export function sameDatabaseFlags(
  a: ReadonlyArray<string>,
  b: ReadonlyArray<string>
): boolean {
  return a.length === b.length && a.every((flag, index) => flag === b[index])
}
