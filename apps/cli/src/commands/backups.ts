import { basename } from "node:path"

import {
  CliBackupKind,
  CliBackupRequest,
  CliBackupSearch,
  CliBackupStatus,
  CliDownloadRequest,
  CliVolumeName,
  isInstanceId,
  type CliBackups,
} from "@workspace/contracts"
import { Duration, Effect, Option, Schema } from "effect"
import { Argument, Command, Flag } from "effect/cli"

import { asking, Hearth, longRequest, RequestTimeout } from "../api.js"
import {
  downloadBackupEffect,
  forceFlag,
  refuseToReplace,
} from "../downloads.js"
import { commandError, usageError } from "../errors.js"
import { storageFlag } from "../inputs.js"
import { Json } from "../globals.js"
import {
  answer,
  formatBytes,
  line,
  lines,
  tableOr,
  writeOut,
} from "../output.js"
import { backupId, limit } from "../params.js"

// `kiln backups list|targets|create|sync` and
// `kiln backup restore|download|delete <backup-id>`.

const isVolumeName = Schema.is(CliVolumeName)
const isSearch = Schema.is(CliBackupSearch)

// What a list narrows to, each as the Backups page filters; Hearth reads
// only the filters given.
const listFilters = {
  id: Argument.String("id").pipe(
    Argument.withDescription(
      "A game server's or database's ID for its backups, a Relay's for its Kiln platform's, or an App's for its volumes'"
    ),
    Argument.filter(
      (value: string) => isInstanceId(value),
      () => "a full 12-character ID. Run `kiln list` to find it"
    ),
    Argument.optional
  ),
  volume: Flag.String("volume").pipe(
    Flag.withDescription(
      "With a Relay's or an App's ID, one volume's, by its ID or name. With a Relay's, an ID finds a deleted volume's too"
    ),
    Flag.filter(isVolumeName, () => "a volume's ID or name"),
    Flag.optional
  ),
  kind: Flag.Literals("kind", CliBackupKind.literals).pipe(
    Flag.withDescription(
      "Every backup of one kind: server, database, platform or volume"
    ),
    Flag.optional
  ),
  status: Flag.Literals("status", CliBackupStatus.literals).pipe(
    Flag.withDescription(
      "active for those running, available for those to restore, failed for the rest"
    ),
    Flag.optional
  ),
  search: Flag.String("search").pipe(
    Flag.withDescription(
      "Text in a backup's name or ID, its target's name or ID, or its Relay's"
    ),
    // Trimmed as the Backups page trims it.
    Flag.map((value) => value.trim()),
    Flag.filter(isSearch, () => "at most 200 characters"),
    Flag.optional
  ),
}

// A query key, sent only when it's given.
const optional = <K extends string, A>(
  key: K,
  value: Option.Option<A>
): Partial<Record<K, A>> =>
  Option.match(value, {
    onNone: () => ({}),
    onSome: (some) => ({ [key]: some }) as Record<K, A>,
  })

const list = Command.make(
  "list",
  { limit: limit(50, 1_000), ...listFilters },
  asking(({ id, kind, limit, search, status: wanted, volume }) =>
    Effect.gen(function* () {
      if (Option.isSome(kind) && Option.isSome(id)) {
        return yield* usageError(
          "--kind lists every backup of that kind; name a kind or an ID, not both."
        )
      }
      if (Option.isSome(volume) && Option.isNone(id)) {
        return yield* usageError(
          "Name the Relay or App the volume is on: kiln backups list <id> --volume <volume>."
        )
      }
      const { api } = yield* Hearth
      // Narrowed to an instance, Hearth may first ask its Relay, which it
      // gives 30 seconds.
      const found = yield* api.backups
        .list({
          query: {
            limit,
            ...optional("instance", id),
            ...optional("volume", volume),
            ...optional("kind", kind),
            ...optional("status", wanted),
            ...optional("search", search),
          },
        })
        .pipe(
          Option.isSome(id)
            ? Effect.provideService(RequestTimeout, longRequest)
            : (asked) => asked
        )
      return answer(found, ({ backups }) => {
        const listed = tableOr(
          "No backups found.",
          [
            "CREATED",
            "STATUS",
            "MODE",
            "NAME",
            "TARGET",
            "DEST",
            "SIZE",
            "STARTED BY",
            "ID",
          ],
          backups.map((backup) => [
            backup.createdAt,
            status(backup),
            backup.backupMode,
            backup.name,
            `${backup.targetKind}:${backup.targetId}`,
            backup.destinations.join("+"),
            backup.bytes === null ? "-" : formatBytes(backup.bytes),
            startedBy(backup),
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
).pipe(
  Command.withShortDescription("List the backups you can see"),
  Command.withDescription(
    "List the backups you can see, newest first: every one, or one instance's, one volume's, or one kind's, narrowed by status or text as the Backups page narrows them."
  ),
  Command.withExamples([
    {
      command: "kiln backups list <server-id> --status available",
      description: "A game server's backups it can be restored from",
    },
    {
      command: "kiln backups list <app-id>",
      description: "Those of the volumes an App uses",
    },
    {
      command: "kiln backups list <relay-id> --volume uploads",
      description: "One volume's",
    },
    {
      command: "kiln backups list --kind database --status failed",
      description: "Every database backup that failed",
    },
  ])
)

function status(backup: (typeof CliBackups.Type)["backups"][number]): string {
  return backup.status === "available" &&
    (backup.taskStatus === "queued" || backup.taskStatus === "running")
    ? "restoring"
    : backup.status
}

// "Nightly (schedule)", or whose restore or deletion it was taken before.
const startedByKind: Record<string, string> = {
  final_delete: "before deletion",
  pre_restore: "before a restore",
  scheduled: "schedule",
}

function startedBy(backup: (typeof CliBackups.Type)["backups"][number]): string {
  const kind = startedByKind[backup.reason]
  if (!kind) return backup.startedBy ?? "-"
  return backup.startedBy ? `${backup.startedBy} (${kind})` : kind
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

const create = Command.make(
  "create",
  {
    kind: Argument.Literals("kind", CliBackupRequest.fields.kind.literals).pipe(
      Argument.withDescription("server, database, platform, volume or app")
    ),
    id: Argument.String("id").pipe(
      Argument.withDescription(
        "The game server's, database's or App's ID; for the platform its Relay's; for a volume its Relay's or an App's"
      ),
      Argument.filter(
        (value: string) => isInstanceId(value),
        () => "a full 12-character ID. Run `kiln backups targets` to find it"
      )
    ),
    volume: Argument.String("volume").pipe(
      Argument.withDescription(
        "For a volume: its 40-character ID, or its name where only one has it"
      ),
      Argument.filter(isVolumeName, () => "a volume's ID or name"),
      Argument.optional
    ),
    storage: storageFlag,
    mode: Flag.Literals("mode", ["full", "incremental"]).pipe(
      Flag.withDescription(
        "full for a portable archive, incremental for a snapshot; the target's usual when left out"
      ),
      Flag.optional
    ),
    stopped: Flag.Boolean("stopped").pipe(
      Flag.withDescription(
        "For a volume or an App: stop every App that uses what's backed up while it's read, then start them again"
      ),
      Flag.withoutNegation,
      Flag.withDefault(false)
    ),
    name: Flag.String("name").pipe(
      Flag.withDescription("Name the backup; CLI backup when left out"),
      Flag.map((name) => name.trim()),
      Flag.filter(
        (name) => name.length >= 1 && name.length <= 120,
        () => "a name of 1 to 120 characters"
      ),
      Flag.optional
    ),
  },
  asking((input) =>
    Effect.gen(function* () {
      if (Option.isNone(input.storage)) {
        return yield* usageError(
          "Say where the backup goes with --storage <local|destination-id>."
        )
      }
      if (
        input.kind === "platform" &&
        Option.contains(input.mode, "incremental")
      ) {
        return yield* usageError("Kiln's own backups are always full.")
      }
      if (input.kind === "volume" && Option.isNone(input.volume)) {
        return yield* usageError(
          "Name the volume: kiln backups create volume <relay-or-app-id> <volume>."
        )
      }
      if (input.kind !== "volume" && Option.isSome(input.volume)) {
        return yield* usageError("Only a volume's backup names a volume.")
      }
      if (input.stopped && input.kind !== "volume" && input.kind !== "app") {
        return yield* usageError(
          "Only volumes and Apps are backed up with --stopped."
        )
      }
      const { api } = yield* Hearth
      // Hearth refuses an ID of another kind than the command names.
      const started = yield* api.backups
        .create({
          payload: {
            kind: input.kind,
            targetId: input.id,
            ...optional("volume", input.volume),
            storageId: input.storage.value,
            ...optional("mode", input.mode),
            ...(input.stopped ? { consistency: "stopped" as const } : {}),
            // The client takes the request as Hearth reads it, default
            // included.
            name: Option.getOrElse(input.name, () => "CLI backup"),
          },
        })
        .pipe(Effect.provideService(RequestTimeout, longRequest))
      return answer(started, (result) => {
        const waiting = new Set(result.waiting.map(({ backupId }) => backupId))
        const added = result.backupIds.filter((id) => !waiting.has(id))
        const queued =
          result.backupIds.length === 1
            ? `backup ${result.backupId}`
            : `${added.length} ${added.length === 1 ? "backup" : "backups"}, one for each volume: ${added.join(", ")}`
        return lines([
          ...(added.length > 0
            ? [
                result.relayAccepted
                  ? `Queued ${queued}.`
                  : `Saved ${queued}; Relay will resume when connected.`,
              ]
            : []),
          // The same backup, asked for already by a schedule or a person.
          ...result.waiting.map(
            ({ backupId, name }) =>
              `"${name}" (${backupId}) is already waiting to start. It's the same backup, so no second one was added.`
          ),
        ])
      })
    })
  )
).pipe(
  Command.withShortDescription(
    "Back up a game server, a database, Kiln, a volume or an App"
  ),
  Command.withDescription(
    "Back up a game server, a database, a Relay's Kiln platform, one volume, or an App, which is a backup of each volume it uses, as its scheduled backup takes them. Hearth refuses an ID of another kind than the one named, and an App while a volume it mounts is missing. A backup that's the same as one already waiting to start isn't added again: the answer names that one."
  ),
  Command.withExamples([
    {
      command:
        'kiln backups create server <server-id> --storage local --name "Before update"',
      description: "A game server",
    },
    {
      command: "kiln backups create volume <relay-id> uploads --storage local",
      description: "One volume, by its name",
    },
    {
      command: "kiln backups create app <app-id> --storage local --stopped",
      description: "Each volume an App uses, with what uses them stopped",
    },
  ])
)

const sync = Command.make(
  "sync",
  {},
  asking(() =>
    Effect.gen(function* () {
      const { api } = yield* Hearth
      const synced = yield* api.backups
        .sync()
        .pipe(Effect.provideService(RequestTimeout, longRequest))
      return answer(synced, () =>
        line("Backups are in step with what the Relays report.")
      )
    })
  )
).pipe(
  Command.withDescription(
    "Catalog what the Relays hold, and send them what they haven't taken"
  )
)

export const backups = Command.make("backups").pipe(
  Command.withDescription(
    "Backups of game servers, databases, volumes, Apps and Kiln itself"
  ),
  Command.withSubcommands([list, targets, create, sync])
)

const restore = Command.make(
  "restore",
  {
    backupId,
    // A full backup of what it replaces is taken first unless this is given.
    safetyBackup: Flag.Boolean("no-safety-backup").pipe(
      Flag.withDescription(
        "Restore without first taking a full backup of what it replaces"
      ),
      Flag.withoutNegation,
      Flag.withDefault(false),
      Flag.map((noSafetyBackup) => !noSafetyBackup)
    ),
    to: Flag.String("to").pipe(
      Flag.withDescription(
        "Restore into another game server or database of the backup's kind, by its ID"
      ),
      Flag.filter(
        (value: string) => isInstanceId(value),
        () => "a game server's or database's 12-character ID"
      ),
      Flag.optional
    ),
  },
  asking((input) =>
    Effect.gen(function* () {
      const { api } = yield* Hearth
      const started = yield* api.backups
        .restore({
          params: { backupId: input.backupId },
          payload: {
            safetyBackup: input.safetyBackup,
            ...Option.match(input.to, {
              onNone: () => ({}),
              onSome: (to) => ({ to }),
            }),
          },
        })
        .pipe(Effect.provideService(RequestTimeout, longRequest))
      return answer(started, (result) =>
        lines([
          result.relayAccepted
            ? `Queued restore ${result.restoreTaskId}.`
            : `Saved restore ${result.restoreTaskId}; Relay will resume it when connected.`,
          ...(result.safetyBackupId
            ? [`Safety backup: ${result.safetyBackupId}`]
            : []),
        ])
      )
    })
  )
).pipe(Command.withDescription("Restore a game server or database backup"))

// How long a snapshot's export may take to prepare before the command
// stops waiting; the export goes on, and asking again picks it up.
const PREPARING_LIMIT = Duration.minutes(30)
const PREPARING_POLL = Duration.seconds(2)

type Format = NonNullable<(typeof CliDownloadRequest.Type)["format"]>

const download = Command.make(
  "download",
  {
    backupId,
    local: Argument.String("local").pipe(
      Argument.withDescription(
        "Where to save it; the backup's file name, here, when left out"
      ),
      Argument.optional
    ),
    format: Flag.Literals(
      "format",
      CliDownloadRequest.fields.format.schema.literals
    ).pipe(
      Flag.withDescription(
        "For an incremental backup: zip, tar.gz or tar.zst, or a database's sql.gz, sql.zst or zip"
      ),
      Flag.optional
    ),
    force: forceFlag,
  },
  asking((input) =>
    Effect.gen(function* () {
      if (Option.isSome(input.local)) {
        yield* refuseToReplace(input.local.value, input.force)
      }
      const { api } = yield* Hearth
      const json = yield* Json
      const format: Format | undefined = Option.getOrUndefined(input.format)
      const ask = (poll: boolean) =>
        api.backups
          .download({
            params: { backupId: input.backupId },
            payload: { ...(format ? { format } : {}), poll },
          })
          .pipe(Effect.provideService(RequestTimeout, longRequest))
      // A snapshot is exported to one file first: ask again until it's
      // ready, for so long.
      const link = yield* Effect.gen(function* () {
        let answered = yield* ask(false)
        // With --json, stderr is for one error alone.
        if (answered.status === "preparing" && !json) {
          yield* writeOut(line("Preparing snapshot export…"))
        }
        while (answered.status === "preparing") {
          yield* Effect.sleep(PREPARING_POLL)
          answered = yield* ask(true)
        }
        return answered
      }).pipe(
        Effect.timeoutOrElse({
          duration: PREPARING_LIMIT,
          orElse: () =>
            Effect.fail(
              commandError({
                code: "download_not_ready",
                message: `The snapshot export wasn't ready within ${Duration.format(PREPARING_LIMIT)}.`,
                detail:
                  "It goes on being prepared; run the command again to wait for it.",
                retryable: true,
              })
            ),
        })
      )
      // The signed link is never shown: anyone holding it can download the
      // backup until it expires.
      const downloaded = yield* downloadBackupEffect({
        force: input.force,
        localPath: Option.getOrElse(input.local, () => basename(link.filename)),
        url: link.url,
      })
      return answer(
        {
          backupId: input.backupId,
          bytes: downloaded.bytes,
          localPath: downloaded.localPath,
        },
        (result) =>
          line(
            `Downloaded ${formatBytes(result.bytes)} to ${result.localPath}.`
          )
      )
    })
  )
).pipe(Command.withDescription("Download a backup"))

const remove = Command.make(
  "delete",
  {
    backupId,
    confirm: Flag.String("confirm").pipe(
      Flag.withDescription("The backup's ID again"),
      Flag.optional
    ),
  },
  asking((input) =>
    Effect.gen(function* () {
      if (Option.isNone(input.confirm)) {
        return yield* usageError(
          `Deleting permanently removes the stored backup. Repeat its ID with --confirm ${input.backupId}.`
        )
      }
      if (input.confirm.value !== input.backupId) {
        return yield* usageError(
          `The confirmation must exactly match ${input.backupId}.`
        )
      }
      const { api } = yield* Hearth
      const deleted = yield* api.backups
        .delete({
          params: { backupId: input.backupId },
          payload: { confirmation: input.confirm.value },
        })
        .pipe(Effect.provideService(RequestTimeout, longRequest))
      return answer(deleted, (result) =>
        line(
          result.relayAccepted
            ? `Queued deletion of ${result.backupId}.`
            : `Saved deletion of ${result.backupId}; Relay will resume it when connected.`
        )
      )
    })
  )
).pipe(Command.withDescription("Permanently delete a backup"))

export const backup = Command.make("backup").pipe(
  Command.withDescription("Restore, download or delete one backup"),
  Command.withSubcommands([restore, download, remove])
)
