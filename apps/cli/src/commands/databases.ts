import { createReadStream } from "node:fs"
import { stat } from "node:fs/promises"
import { basename } from "node:path"
import { createGzip } from "node:zlib"

import {
  DATABASE_BROWSER_MAX_QUERY_LENGTH,
  DATABASE_BROWSER_MAX_QUERY_ROWS,
  DATABASE_DUMP_HEAD_BYTES,
  databaseDumpRefusal,
  isInstanceId,
  relayFileTransferMaxBytes,
  type CliDatabaseConnections,
  type CliDatabaseQueryResult,
} from "@workspace/contracts"
import * as NodeStream from "@effect/platform-node/NodeStream"
import { Duration, Effect, Option, Sink, Stdio, Stream } from "effect"
import { Argument, Command, Flag } from "effect/cli"

import {
  AnswersWhenDone,
  asking,
  Hearth,
  longRequest,
  RequestTimeout,
} from "../api.js"
import {
  commandError,
  exitCodes,
  refusedBeforeChanging,
  toCommandError,
  usageError,
} from "../errors.js"
import { Json } from "../globals.js"
import { readText } from "../inputs.js"
import { noun } from "../kinds.js"
import {
  answer,
  formatBytes,
  line,
  lines,
  table,
  tableOr,
  writeErr,
} from "../output.js"
import { instanceId } from "../params.js"

// What only a database has: the game servers, Apps and other databases on
// its Relay that it is connected to, changed from the database's side as
// its Network page changes them, a dump imported into it as its Settings
// page imports one, and SQL run on it as its viewer's console runs it.

type Connections = typeof CliDatabaseConnections.Type
type Connection = Connections["connections"][number]

const memberId = Argument.String("instance-id").pipe(
  Argument.withDescription(
    "The 12-character ID of a game server, an App or another database on the database's Relay"
  ),
  Argument.filter(
    (value: string) => isInstanceId(value),
    () =>
      "an instance's full 12-character ID, such as a7c39f204bd1. Run `kiln list` to find it"
  )
)

// When one that hasn't joined does.
const joins: Record<Connection["kind"], string> = {
  server: "when it next starts or restarts",
  app: "on its next deploy",
  database: "when it next starts or restarts",
}

const named = (connection: Connection) =>
  `${noun(connection.kind)} ${connection.name} (${connection.id})`

/** `kiln database connections <id>`. */
export const connections = Command.make(
  "connections",
  { id: instanceId },
  asking(({ id }) =>
    Effect.gen(function* () {
      const { api } = yield* Hearth
      const found = yield* api.databases.connections({ params: { id } })
      return answer(found, ({ connections: connected }) =>
        // Only those the caller may read are listed, so none listed says
        // nothing of the rest.
        tableOr(
          "No visible connections.",
          ["KIND", "ID", "NAME", "JOINED"],
          connected.map((connection) => [
            noun(connection.kind),
            connection.id,
            connection.name,
            connection.joined ? "yes" : `no, joins ${joins[connection.kind]}`,
          ])
        )
      )
    })
  )
).pipe(
  Command.withShortDescription("List what a database is connected to"),
  Command.withDescription(
    "List the game servers, Apps and other databases connected to a database, among those you may see, and whether each has joined its network. It takes the database's network permission."
  )
)

const change = (verb: "connect" | "disconnect") =>
  Command.make(
    verb,
    { id: instanceId, member: memberId },
    asking(({ id, member }) =>
      Effect.gen(function* () {
        const { api } = yield* Hearth
        const request = { params: { id, memberId: member } }
        const changed = yield* (
          verb === "connect"
            ? api.databases.connect(request)
            : api.databases.disconnect(request)
        ).pipe(Effect.provideService(RequestTimeout, longRequest))
        return answer(changed, (database) => {
          const connection = database.connections.find(
            (candidate) => candidate.id === member
          )
          if (verb === "disconnect")
            return line(`Disconnected ${member} from ${database.name}.`)
          if (!connection)
            return line(`Connected ${member} to ${database.name}.`)
          return lines([
            `Connected ${named(connection)} to ${database.name}.`,
            connection.joined
              ? "It is on the database's network now."
              : `It joins the database's network ${joins[connection.kind]}.`,
          ])
        })
      })
    )
  )

/** `kiln database connect <id> <instance-id>`. */
export const connect = change("connect").pipe(
  Command.withShortDescription(
    "Connect a game server, an App or a database to a database"
  ),
  Command.withDescription(
    "Connect a game server, an App or another database on the same Relay to a database, as its Network page does. Its containers join the database's network at once; one without them yet joins when it next deploys (an App) or starts (a game server or a database), and the answer says which. It takes the database's network permission and the other instance's own."
  ),
  Command.withExamples([
    {
      command: "kiln database connect <database-id> <app-id>",
      description: "Let an App reach a database",
    },
  ])
)

/** `kiln database disconnect <id> <instance-id>`. */
export const disconnect = change("disconnect").pipe(
  Command.withShortDescription("Disconnect something from a database"),
  Command.withDescription(
    "Disconnect a game server, an App or another database from a database, at once and without asking. It leaves the database's private network."
  )
)

// A dump: a local file, or standard input for `-`.
const dumpSource = Argument.String("dump").pipe(
  Argument.withDescription("A .sql or .dmp dump file, or - for standard input")
)

const localFailure = (cause: unknown, path: string) =>
  commandError({
    cause,
    code: "local_file_unavailable",
    exitCode: exitCodes.usage,
    message: `Could not read ${path}.`,
  })

// The dump's bytes as they are read, what to call it, and its size where a
// file says it.
const dumpOf = Effect.fn("cli.database.dump")(function* (source: string) {
  if (source === "-") {
    const stdio = yield* Stdio.Stdio
    // A terminal would wait for an end of input nobody knows to give.
    if (yield* stdio.stdinIsTerminal) {
      return yield* usageError(
        "Name the dump's file, or pipe it into standard input."
      )
    }
    return {
      name: "standard input",
      size: null,
      bytes: stdio.stdin.pipe(
        Stream.mapError((cause) =>
          commandError({
            cause,
            code: "stdin_failed",
            exitCode: exitCodes.usage,
            message: "Could not read standard input.",
          })
        )
      ),
    }
  }
  const details = yield* Effect.tryPromise({
    try: () => stat(source),
    catch: (cause) => localFailure(cause, source),
  })
  if (!details.isFile()) {
    return yield* usageError(`${source} is not a regular file.`)
  }
  if (details.size > relayFileTransferMaxBytes) {
    return yield* commandError({
      code: "invalid_input",
      exitCode: exitCodes.usage,
      message: "The dump exceeds the Relay's 20 GiB transfer limit.",
    })
  }
  return {
    name: basename(source),
    size: details.size,
    bytes: NodeStream.fromReadable<Uint8Array, ReturnType<typeof localFailure>>(
      {
        evaluate: () => createReadStream(source),
        onError: (cause) => localFailure(cause, source),
      }
    ),
  }
})

// The dump, once its start is read and found to be one, as Hearth's import
// dialog checks it: so a file that isn't is refused before it's sent.
const checkedDump = Effect.fn("cli.database.dumpCheck")(function* (
  bytes: Stream.Stream<Uint8Array, ReturnType<typeof localFailure>>
) {
  const [head, rest] = yield* Stream.peel(
    bytes,
    Sink.fold(
      () => ({ chunks: [] as Array<Uint8Array>, size: 0 }),
      (read) => read.size < DATABASE_DUMP_HEAD_BYTES,
      (read, chunk: Uint8Array) =>
        Effect.succeed({
          chunks: [...read.chunks, chunk],
          size: read.size + chunk.byteLength,
        })
    )
  )
  const refusal = databaseDumpRefusal(
    Buffer.concat(head.chunks).subarray(0, DATABASE_DUMP_HEAD_BYTES)
  )
  if (refusal) {
    return yield* commandError({
      code: "invalid_input",
      exitCode: exitCodes.usage,
      message: `${refusal}.`,
    })
  }
  return Stream.concat(Stream.fromIterable(head.chunks), rest)
})

// The upload, and the import Hearth waits for after it, which may take an
// hour on the Relay.
const importRequest = Duration.hours(2)

/** `kiln database import <id> <dump>`. */
// An import Hearth didn't refuse may have run, in part: a dump stops at its
// first failing statement, keeping those before it, and an answer lost on
// the way back says nothing of the import. Say so, so nobody runs it again
// believing nothing changed.
const importUnsettled = (id: string, cause: unknown) => {
  if (refusedBeforeChanging(cause)) return cause
  const error = toCommandError(cause)
  const tooLarge = error.code === "http_413"
  return commandError({
    code: error.code,
    exitCode: error.exitCode,
    message: tooLarge
      ? "HTTP 413. The compressed dump exceeded a request body limit."
      : error.message,
    ...(tooLarge
      ? {
          hint: `Raise the proxy or CDN upload limit for POST /api/cli/v2/instances/${id}/import or sign in to a trusted direct HTTPS address for the same Hearth. The Relay's 20 GiB limit applies to the uncompressed dump.`,
        }
      : {}),
    ...(error.requestId === undefined ? {} : { requestId: error.requestId }),
    detail: tooLarge
      ? `Hearth requires a complete, verified upload before it can import into ${id}.`
      : `${error.detail ? `${error.detail} ` : ""}Some of the dump may have been imported into ${id}. Check its data before importing again.`,
  })
}

export const importDump = Command.make(
  "import",
  { id: instanceId, dump: dumpSource },
  asking(({ dump, id }) =>
    Effect.gen(function* () {
      const json = yield* Json
      const source = yield* dumpOf(dump)
      const bytes = yield* checkedDump(source.bytes)
      const { api } = yield* Hearth
      // Where it's got to, for a person: what's sent, then what's waited on.
      const say = (text: string) => (json ? Effect.void : writeErr(text))
      yield* say(
        `Uploading ${source.name}${source.size === null ? "" : ` (${formatBytes(source.size)})`}...\n`
      )
      const imported = yield* api.databases
        .import({
          params: { id },
          payload: bytes.pipe(
            NodeStream.pipeThroughSimple(() => createGzip({ level: 1 })),
            Stream.onEnd(say(`Importing into ${id}...\n`))
          ),
        })
        .pipe(
          Effect.provideService(RequestTimeout, importRequest),
          Effect.provideService(AnswersWhenDone, true),
          Effect.mapError((cause) => importUnsettled(id, cause))
        )
      return answer(imported, (result) =>
        line(
          `Imported ${source.name} into ${result.id} (${formatBytes(result.bytes)}).`
        )
      )
    }).pipe(Effect.scoped)
  )
).pipe(
  Command.withShortDescription("Import a SQL dump into a database"),
  Command.withDescription(
    "Import a text dump from mysqldump, mariadb-dump or pg_dump, or a PostgreSQL custom-format dump (pg_dump -Fc). It runs with the database's own login against existing data without clearing it first. The CLI reads up to 20 GiB from a file or standard input (-) and compresses the upload to Hearth. The compressed request must fit any proxy limits. It takes the database's import permission."
  ),
  Command.withExamples([
    {
      command: "kiln database import <database-id> dump.sql",
      description: "Import a dump file",
    },
    {
      command:
        "mysqldump --single-transaction shop | kiln database import <database-id> -",
      description: "Copy a database into Kiln without saving a file",
    },
  ])
)

type QueryResult = CliDatabaseQueryResult
type QueryValue = QueryResult["rows"][number][number]

// A value as a cell shows it; --json keeps it as the database answered.
const cell = (value: QueryValue): string => {
  if (value === null) return "NULL"
  if (typeof value !== "object") return String(value)
  if ("$bigint" in value) return value.$bigint
  return `<blob ${formatBytes(value.size)}>`
}

const plural = (count: number, one: string, many: string) =>
  `${count.toLocaleString("en-US")} ${count === 1 ? one : many}`

const queried = (result: QueryResult, write: boolean) => {
  const how = `${result.durationMs} ms, ${write ? "committed" : "read-only, rolled back"}`
  const changed =
    result.changes === null
      ? null
      : `${plural(result.changes, "row", "rows")} changed`
  if (result.columns.length === 0) {
    return line(`${changed ?? "Done"} (${how}).`)
  }
  const shown = plural(result.rows.length, "row", "rows")
  return [
    result.rows.length === 0
      ? line("The query returned no rows.")
      : table(
          result.columns.map(({ name }) => name),
          result.rows.map((row) => row.map(cell))
        ),
    line(
      `${result.truncated ? `First ${shown}; there were more` : shown}${changed ? `, ${changed}` : ""} (${how}).`
    ),
  ].join("")
}

// The SQL to run: the argument, or a file or standard input.
const sqlOf = Effect.fn("cli.database.sql")(function* (
  given: Option.Option<string>,
  file: Option.Option<string>
) {
  if (Option.isSome(given) && Option.isSome(file)) {
    return yield* usageError(
      "Give the SQL as an argument or with --file, not both."
    )
  }
  const tooLarge = `SQL is limited to ${DATABASE_BROWSER_MAX_QUERY_LENGTH.toLocaleString("en-US")} characters.`
  const sql = Option.isSome(given)
    ? given.value
    : Option.isSome(file)
      ? // A character takes at most 4 bytes; its length is checked below.
        yield* readText(
          file.value,
          DATABASE_BROWSER_MAX_QUERY_LENGTH * 4,
          tooLarge
        )
      : yield* usageError(
          "Give the SQL to run, or --file with a file of it (- for standard input)."
        )
  if (sql.trim() === "") return yield* usageError("The SQL is empty.")
  if (sql.length > DATABASE_BROWSER_MAX_QUERY_LENGTH) {
    return yield* usageError(tooLarge)
  }
  return sql
})

// Hearth waits up to 30 seconds for the database's turn, and the Relay
// stops SQL that runs past 25.
const queryRequest = Duration.minutes(2)

// The database's refusal of a write in a read-only run: say how to allow it.
const readOnlyHint = (cause: unknown) => {
  const error = toCommandError(cause)
  if (
    error.code !== "invalid_request" ||
    !/read[ -]only/iu.test(error.message)
  ) {
    return error
  }
  return commandError({
    code: error.code,
    exitCode: error.exitCode,
    message: error.message,
    ...(error.requestId === undefined ? {} : { requestId: error.requestId }),
    ...(error.detail === undefined ? {} : { detail: error.detail }),
    hint: "SQL runs in a read-only transaction unless you pass --write.",
  })
}

/** `kiln database query <id> [sql]`. */
export const query = Command.make(
  "query",
  {
    id: instanceId,
    sql: Argument.String("sql").pipe(
      Argument.withDescription(
        "The SQL to run; quote it for the shell, or use --file"
      ),
      Argument.optional
    ),
    file: Flag.String("file").pipe(
      Flag.withDescription("Read the SQL from a file, or - for standard input"),
      Flag.optional
    ),
    write: Flag.Boolean("write").pipe(
      Flag.withDescription(
        "Commit what the SQL changes; without it, the run is read-only and rolled back"
      ),
      Flag.withoutNegation,
      Flag.withDefault(false)
    ),
  },
  asking((input) =>
    Effect.gen(function* () {
      const sql = yield* sqlOf(input.sql, input.file)
      const { api } = yield* Hearth
      const result = yield* api.databases
        .query({
          params: { id: input.id },
          payload: { sql, write: input.write },
        })
        .pipe(
          Effect.provideService(RequestTimeout, queryRequest),
          Effect.mapError((cause) =>
            input.write ? cause : readOnlyHint(cause)
          )
        )
      return answer(result, (data) => queried(data, input.write))
    })
  )
).pipe(
  Command.withShortDescription("Run SQL on a database"),
  Command.withDescription(
    `Run SQL on a MySQL, MariaDB or PostgreSQL database through Kiln, as its viewer's SQL console does, and print what it returns: a table of the last statement's rows, at most ${DATABASE_BROWSER_MAX_QUERY_ROWS.toLocaleString("en-US")} of them, and how many rows the statements changed. Several statements, separated by semicolons, run in order as one transaction. Without --write the connection is read-only and the transaction is rolled back, so the database refuses every change, DDL included; with --write it is committed if every statement succeeds, and rolled back if one fails. With --write, don't put your own BEGIN, START TRANSACTION, COMMIT or ROLLBACK in it, which would end Kiln's transaction early, and keep in mind that on MySQL and MariaDB, DDL such as CREATE or ALTER TABLE commits at once, with every statement before it, so a script that fails after DDL leaves what ran up to it committed. A run stops after 25 seconds. The database's own error is printed as it gave it, and the command exits non-zero. SQL comes from the argument, or from a file or standard input with --file. It takes the database's Edit database tables permission, even without --write, and a CLI linked with read-only access may not run it. Each run is recorded in Activity.`
  ),
  Command.withExamples([
    {
      command:
        'kiln database query <database-id> "SELECT id, email FROM users LIMIT 5"',
      description: "Read some rows",
    },
    {
      command:
        "kiln database query <database-id> --write \"UPDATE orders SET status = 'paid' WHERE id = 42\"",
      description: "Change data, committed as one transaction",
    },
    {
      command: "kiln database query <database-id> --write --file - < fix.sql",
      description: "Run a script from standard input",
    },
    {
      command:
        'kiln database query <database-id> --json "SELECT COUNT(*) FROM users"',
      description: "Answer as JSON, values as the database gave them",
    },
  ])
)
