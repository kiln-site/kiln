import { logDrainSchema, type LogDrain } from "@workspace/contracts/log-drain"
import type { RowDataPacket } from "mysql2/promise"
import { Clock, Effect, Schema } from "effect"

import { decryptWithKeyring, encryptWithKeyring } from "../../keyring.mjs"
import { databaseTable } from "@/lib/database-config"
import { betterAuthSecrets } from "@/lib/environment"

import { Database } from "./database"

// The installation's log drain, as Hearth keeps it: one row, encrypted whole
// with Hearth's keyring, since it holds credentials. See docs/log-drain.md.

const PURPOSE = "log-drain"
// There is one.
const ID = 1

/** The saved drain can't be opened or read, so it has to be set up again. */
export class LogDrainUnreadableError extends Schema.TaggedError<LogDrainUnreadableError>()(
  "LogDrainUnreadableError",
  { message: Schema.String }
) {}

const encrypted = (drain: LogDrain) =>
  encryptWithKeyring(JSON.stringify(drain), betterAuthSecrets(), PURPOSE)

export const saveLogDrainEffect = Effect.fn("logDrain.save")(function* (
  drain: LogDrain
) {
  const database = yield* Database
  yield* database.execute(
    "logDrain.save",
    `INSERT INTO ${databaseTable("log_drain")}
       (id, config_ciphertext, updated_at)
     VALUES (?, ?, ?)
     ON DUPLICATE KEY UPDATE config_ciphertext = VALUES(config_ciphertext),
                             updated_at = VALUES(updated_at)`,
    [ID, encrypted(drain), yield* Clock.currentTimeMillis]
  )
})

export const deleteLogDrainEffect = Effect.fn("logDrain.delete")(function* () {
  const database = yield* Database
  yield* database.execute(
    "logDrain.delete",
    `DELETE FROM ${databaseTable("log_drain")} WHERE id = ?`,
    [ID]
  )
})

/** The installation's drain, or null without one. */
export const loadLogDrainEffect = Effect.fn("logDrain.load")(function* () {
  const database = yield* Database
  const rows = yield* database.queryRows<
    RowDataPacket & { config_ciphertext: string }
  >(
    "logDrain.load",
    `SELECT config_ciphertext FROM ${databaseTable("log_drain")} WHERE id = ?`,
    [ID]
  )
  const row = rows[0]
  if (!row) return null
  const { drain, reencrypt } = yield* Effect.try({
    try: () => {
      const opened = decryptWithKeyring(
        row.config_ciphertext,
        betterAuthSecrets(),
        PURPOSE
      )
      return {
        drain: logDrainSchema.parse(JSON.parse(opened.plaintext)),
        reencrypt: opened.needsRotation,
      }
    },
    // Not the cause, which could quote a credential.
    catch: () =>
      new LogDrainUnreadableError({
        message:
          "Hearth can't read the saved log drain. Set it up again to replace it.",
      }),
  })
  // Under the keyring's newest secret, once an older one opened it, unless
  // it was changed or removed meanwhile.
  if (reencrypt) {
    yield* database.execute(
      "logDrain.reencrypt",
      `UPDATE ${databaseTable("log_drain")} SET config_ciphertext = ?
        WHERE id = ? AND config_ciphertext = ?`,
      [encrypted(drain), ID, row.config_ciphertext]
    )
  }
  return drain
})
