import * as MysqlClient from "@effect/sql-mysql2/MysqlClient"
import type { ResultSetHeader, RowDataPacket } from "mysql2/promise"
import {
  Context,
  Duration,
  Effect,
  Exit,
  Layer,
  Metric,
  Scope,
  ScopedCache,
} from "effect"
import { Reactivity } from "effect/reactivity"
import { SqlClient } from "effect/sql"
import { isSqlError } from "effect/sql/SqlError"
import type { SqlError } from "effect/sql/SqlError"

import { databaseConnectionConfig } from "@/lib/database-config"

import { timePoolAcquisition } from "@/observability/database-pool.server"
import { isDeadlock } from "./database-deadlocks"
import { DatabaseError } from "./errors"

// A transaction run again leaves no error behind, so this is where locks
// taken in the wrong order show.
const deadlocks = Metric.counter("hearth.database.deadlocks", {
  description:
    "Statements the database ended to break a deadlock, run again or not",
  attributes: { unit: "{deadlock}" },
  incremental: true,
})

type QueryValue = boolean | Buffer | Date | null | number | string

export interface DatabaseTransaction {
  readonly execute: (
    sql: string,
    values?: Array<QueryValue>
  ) => Effect.Effect<ResultSetHeader, DatabaseError>
  readonly queryRows: <TRow extends RowDataPacket>(
    sql: string,
    values?: Array<QueryValue>
  ) => Effect.Effect<ReadonlyArray<TRow>, DatabaseError>
}

export class Database extends Context.Service<
  Database,
  {
    readonly execute: (
      operation: string,
      sql: string,
      values?: Array<QueryValue>
    ) => Effect.Effect<ResultSetHeader, DatabaseError>
    readonly queryRows: <TRow extends RowDataPacket>(
      operation: string,
      sql: string,
      values?: Array<QueryValue>
    ) => Effect.Effect<ReadonlyArray<TRow>, DatabaseError>
    readonly transaction: <TResult, TError, TRequirements>(
      operation: string,
      run: (
        transaction: DatabaseTransaction
      ) => Effect.Effect<TResult, TError, TRequirements>
    ) => Effect.Effect<TResult, DatabaseError | TError, TRequirements>
  }
>()("kiln/Database") {}

export function databaseClientConfig(
  maxConnections: number
): MysqlClient.MysqlClientConfig {
  const config = databaseConnectionConfig()
  return {
    host: config.host,
    port: config.port,
    database: config.database,
    username: config.user,
    password: config.password,
    maxConnections,
    // Kiln stores times as UTC epoch milliseconds. better-auth's DATETIME
    // columns hold UTC too; mysql2 reads and writes their JS Dates as UTC.
    poolConfig: { connectTimeout: 2_000, timezone: "Z" },
    // The client puts its host and database name on every query span, after
    // which these win. They can name the operator's network or install
    // namespace, so spans carry fixed values instead.
    spanAttributes: { "server.address": "database", "db.namespace": "kiln" },
  }
}

const globalDatabase = globalThis as typeof globalThis & {
  kilnDatabaseClient?: Effect.Effect<SqlClient.SqlClient, SqlError>
}

/**
 * The process's MySQL client, connecting on first use. `Database` runs on it,
 * and so does the operations engine, so Hearth keeps one pool.
 */
export class DatabaseClient extends Context.Service<
  DatabaseClient,
  { readonly client: Effect.Effect<SqlClient.SqlClient, SqlError> }
>()("kiln/DatabaseClient") {}

const DatabaseClientLive = Layer.effect(DatabaseClient)(
  Effect.gen(function* () {
    if (!import.meta.hot) return { client: yield* makeDatabaseClient }
    // Vite program reloads rebuild the app runtime without disposing the old
    // one, so development keeps one pool for the process, like
    // `@/lib/database`.
    globalDatabase.kilnDatabaseClient ??= yield* makeDatabaseClient.pipe(
      Scope.provide(Scope.makeUnsafe())
    )
    return { client: globalDatabase.kilnDatabaseClient }
  })
).pipe(Layer.provide(Reactivity.layer))

export const DatabaseLive = Layer.effect(Database)(
  Effect.map(DatabaseClient, ({ client }) => makeDatabase(client))
).pipe(Layer.provideMerge(DatabaseClientLive))

// Connects on the first query, so effects that never touch MySQL don't wait
// on it. A failed connection is retried after a second; MysqlClient doesn't
// end a pool whose first probe fails, so retries stay spaced out.
const makeDatabaseClient = Effect.gen(function* () {
  const reactivity = yield* Reactivity.Reactivity
  const clients = yield* ScopedCache.makeWith({
    lookup: () =>
      Effect.suspend(() => MysqlClient.make(databaseClientConfig(10))).pipe(
        Effect.provideService(Reactivity.Reactivity, reactivity)
      ),
    capacity: 1,
    timeToLive: (exit) =>
      Exit.isSuccess(exit) ? Duration.infinity : Duration.seconds(1),
  })
  return ScopedCache.get(clients, "mysql")
})

// Statements inside `transaction` join its connection through Effect SQL's
// transaction context, including nested transactions as savepoints.
export function makeDatabase(
  client: Effect.Effect<SqlClient.SqlClient, SqlError>
) {
  const withClient = <TResult, TError, TRequirements>(
    operation: string,
    use: (
      sql: SqlClient.SqlClient
    ) => Effect.Effect<TResult, TError, TRequirements>
  ) =>
    client.pipe(
      Effect.mapError((cause) => DatabaseError.make({ operation, cause })),
      Effect.flatMap(use)
    )
  const execute = (
    operation: string,
    statement: string,
    values: Array<QueryValue> = []
  ) =>
    withClient(operation, (sql) =>
      databaseQuery(
        operation,
        sql.unsafe(statement, values).raw as Effect.Effect<
          ResultSetHeader,
          SqlError
        >
      )
    )
  // Reads keep mysql2's text protocol; MySQL rejects numeric `LIMIT ?`
  // binds in prepared statements.
  const queryRows = <TRow extends RowDataPacket>(
    operation: string,
    statement: string,
    values: Array<QueryValue> = []
  ) =>
    withClient(operation, (sql) =>
      databaseQuery(operation, sql.unsafe<TRow>(statement, values).unprepared)
    )

  return Database.of({
    execute: (operation, statement, values) =>
      execute(operation, statement, values).pipe(
        Effect.withSpan(`db.${operation}`)
      ),
    queryRows: <TRow extends RowDataPacket>(
      operation: string,
      statement: string,
      values?: Array<QueryValue>
    ) =>
      queryRows<TRow>(operation, statement, values).pipe(
        timePoolAcquisition,
        Effect.withSpan(`db.${operation}`)
      ),
    transaction: (operation, run) =>
      withClient(operation, (sql) =>
        sql
          .withTransaction(
            run({
              execute: (statement, values) =>
                execute(operation, statement, values),
              queryRows: (statement, values) =>
                queryRows(operation, statement, values),
            })
          )
          .pipe(
            Effect.mapError((error) =>
              isSqlError(error)
                ? DatabaseError.make({ operation, cause: error })
                : error
            )
          )
      ).pipe(Effect.withSpan(`db.${operation}`)),
  })
}

function databaseQuery<TResult>(
  operation: string,
  query: Effect.Effect<TResult, SqlError>
): Effect.Effect<TResult, DatabaseError> {
  return query.pipe(
    Effect.mapError((cause) => DatabaseError.make({ operation, cause })),
    Effect.tapError((error) =>
      isDeadlock(error)
        ? Metric.update(
            Metric.withAttributes(deadlocks, { "db.operation": operation }),
            1
          )
        : Effect.void
    ),
    // mysql2 cannot cancel a running statement. Wait for active driver work
    // to settle before an interrupt can rollback or release its connection.
    Effect.uninterruptible
  )
}
