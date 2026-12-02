import type { CliBackups } from "@workspace/contracts"
import { Effect } from "effect"
import { Command } from "effect/cli"

import { asking, Hearth } from "../api.js"
import { answer, formatBytes, line, tableOr } from "../output.js"
import { limit } from "../params.js"

// `kiln backups list|targets`.

const list = Command.make(
  "list",
  { limit: limit(50, 1_000) },
  asking(({ limit }) =>
    Effect.gen(function* () {
      const { api } = yield* Hearth
      const found = yield* api.backups.list({
        query: { limit },
      })
      return answer(found, ({ backups }) => {
        const listed = tableOr(
          "No backups found.",
          ["CREATED", "STATUS", "MODE", "NAME", "TARGET", "DEST", "SIZE", "ID"],
          backups.map((backup) => [
            backup.createdAt,
            status(backup),
            backup.backupMode,
            backup.name,
            `${backup.targetKind}:${backup.targetId}`,
            backup.destinations.join("+"),
            backup.bytes === null ? "-" : formatBytes(backup.bytes),
            backup.id,
          ])
        )
        // Every finished task's error: a timed-out create is cancelled, and
        // a delete that left a copy behind succeeded.
        const failures = backups.filter(
          (backup) =>
            backup.taskError &&
            backup.taskStatus !== "queued" &&
            backup.taskStatus !== "running"
        )
        return failures.length === 0
          ? listed
          : listed +
              line() +
              failures
                .map((backup) =>
                  line(`${backup.name} (${backup.id}): ${backup.taskError}`)
                )
                .join("")
      })
    })
  )
).pipe(Command.withDescription("List the backups you can see"))

function status(backup: (typeof CliBackups.Type)["backups"][number]): string {
  return backup.status === "available" &&
    (backup.taskStatus === "queued" || backup.taskStatus === "running")
    ? "restoring"
    : backup.status
}

const targets = Command.make(
  "targets",
  {},
  asking(() =>
    Effect.gen(function* () {
      const { api } = yield* Hearth
      const found = yield* api.backups.targets()
      return answer(found, ({ targets }) =>
        tableOr(
          "No backup targets found.",
          ["TYPE", "NAME", "RELAY", "REFERENCE"],
          targets.map((target) => [
            target.kind,
            target.name,
            target.relayName,
            target.id,
          ])
        )
      )
    })
  )
).pipe(Command.withDescription("List what you can back up"))

export const backups = Command.make("backups").pipe(
  Command.withDescription("Backups of game servers, databases and Kiln itself"),
  Command.withSubcommands([list, targets])
)
