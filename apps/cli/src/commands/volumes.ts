import {
  CliVolumeName,
  CliVolumeRequest,
  isInstanceId,
  RELAY_VOLUME_NAME_MAX_LENGTH,
  type CliVolume,
  type CliVolumeInfo,
} from "@workspace/contracts"
import { Effect, Schema } from "effect"
import { Argument, Command } from "effect/cli"

import { asking, Hearth, longRequest, RequestTimeout } from "../api.js"
import { answer, formatBytes, line, lines, tableOr } from "../output.js"
import { deletionFlags, deletionRequest } from "./verbs.js"

// `kiln volumes list|info|create|rename|delete`: a Relay's Docker named
// volumes, as its Volumes page shows and changes them, by the Relay's ID;
// or the volumes one App uses, by the App's, as its page shows them to its
// readers. Hearth names a volume by its ID, or by its name where only one
// of those asked among has it, and refuses the rest.

const isVolumeName = Schema.is(CliVolumeName)
const isNewName = Schema.is(CliVolumeRequest.fields.name)

const among = Argument.String("id").pipe(
  Argument.withDescription(
    "A Relay's 12-character ID, for its volumes, or an App's, for those it uses"
  ),
  Argument.filter(
    (value: string) => isInstanceId(value),
    () =>
      "a Relay's or an App's full 12-character ID. Run `kiln relays list` or `kiln apps list` to find it"
  )
)

// A name of only dots can't travel in a request's path, which drops it:
// such a volume is named by its ID.
const dotsOnly = (value: string) => value === "." || value === ".."

const volume = Argument.String("volume").pipe(
  Argument.withDescription(
    "The volume's 40-character ID, or its name where only one has it, as `kiln volumes list` shows them"
  ),
  Argument.filter(
    (value: string) => isVolumeName(value) && !dotsOnly(value),
    (value: string) =>
      dotsOnly(value)
        ? "a volume's ID: one named . or .. is named by its ID"
        : "a volume's ID or name"
  )
)

const newName = (description: string) =>
  Argument.String("name").pipe(
    Argument.withDescription(description),
    Argument.filter(
      isNewName,
      () => `a name of 1 to ${RELAY_VOLUME_NAME_MAX_LENGTH} characters`
    )
  )

const size = (bytes: number | null) =>
  bytes === null ? "unmeasured" : formatBytes(bytes)

const measuringNote = "Docker is still measuring some sizes."
const referencesNote =
  "Its Relay doesn't know yet which volumes Apps' settings name, so some Apps, or an App's volumes, may be missing."

const list = Command.make(
  "list",
  { id: among },
  asking(({ id }) =>
    Effect.gen(function* () {
      const { api } = yield* Hearth
      // Hearth gives its Relay 30 seconds, after the rest of its read.
      const listed = yield* api.volumes
        .list({ params: { id } })
        .pipe(Effect.provideService(RequestTimeout, longRequest))
      return answer(listed, ({ measuring, referencesKnown, volumes }) =>
        [
          tableOr(
            "No volumes.",
            ["NAME", "SIZE", "APPS", "MOUNTED", "ID"],
            volumes.map((each) => [
              each.name,
              size(each.sizeBytes),
              String(each.apps.length),
              String(each.mounts.length),
              each.id ?? "-",
            ])
          ),
          measuring ? line(measuringNote) : "",
          referencesKnown ? "" : line(referencesNote),
        ].join("")
      )
    })
  )
).pipe(
  Command.withShortDescription("List a Relay's volumes, or an App's"),
  Command.withDescription(
    "List a Relay's Docker named volumes, or with an App's ID the volumes it uses: each with its size, how many Apps use it, and how many containers mount it now. Docker measures sizes, so a list can take a while."
  ),
  Command.withExamples([
    { command: "kiln volumes list <relay-id>", description: "A Relay's" },
    { command: "kiln volumes list <app-id>", description: "Those an App uses" },
  ])
)

// Where an App uses it: in its settings, mounted by a container now, or both.
const appUse = (app: CliVolume["apps"][number]) =>
  [app.configured ? "in its settings" : null, app.mounted ? "mounted" : null]
    .filter((part) => part !== null)
    .join(", ")

function describe({
  backups,
  referencesKnown,
  relayId,
  volume: shown,
}: CliVolumeInfo) {
  const backupLine = (
    label: string,
    backup: NonNullable<CliVolumeInfo["backups"]>["latest"]
  ) =>
    backup
      ? `${label}: ${backup.id} (${backup.status}${backup.bytes === null ? "" : `, ${formatBytes(backup.bytes)}`}) at ${backup.completedAt ?? backup.createdAt}`
      : `${label}: none`
  return lines([
    `Name: ${shown.name}`,
    `ID: ${shown.id ?? "none (the Relay's own data volume)"}`,
    `Relay: ${relayId}`,
    `Docker name: ${shown.dockerName}`,
    `Size: ${size(shown.sizeBytes)}`,
    ...(shown.createdAt ? [`Created: ${shown.createdAt}`] : []),
    ...(shown.apps.length === 0
      ? ["Apps: none"]
      : ["Apps:", ...shown.apps.map((app) => `  ${app.id} (${appUse(app)})`)]),
    ...(shown.mounts.length === 0
      ? ["Mounted by: nothing now"]
      : [
          "Mounted by:",
          ...shown.mounts.map(
            (mount) =>
              `  ${mount.kind}${mount.resourceId ? ` ${mount.resourceId}` : ""} at ${mount.destination}${mount.readOnly ? ", read-only" : ""}${mount.running ? "" : ", stopped"}`
          ),
        ]),
    ...(backups
      ? [
          backupLine("Latest backup", backups.latest),
          backupLine("Restorable from", backups.available),
        ]
      : []),
    ...(referencesKnown ? [] : [referencesNote]),
  ])
}

const info = Command.make(
  "info",
  { id: among, volume },
  asking(({ id, volume: named }) =>
    Effect.gen(function* () {
      const { api } = yield* Hearth
      const found = yield* api.volumes
        .info({ params: { id, volume: named } })
        .pipe(Effect.provideService(RequestTimeout, longRequest))
      return answer(found, describe)
    })
  )
).pipe(
  Command.withShortDescription("Show a volume"),
  Command.withDescription(
    "Show a volume: its size, the Apps that use it, the containers that mount it now, and, if you may read its backups, its newest backup and the newest it can be restored from. With an App's ID, only the volumes it uses are asked among, and only what of them its readers may see."
  )
)

const create = Command.make(
  "create",
  { id: among, name: newName("The new volume's name") },
  asking(({ id, name }) =>
    Effect.gen(function* () {
      const { api } = yield* Hearth
      const made = yield* api.volumes
        .create({ params: { id }, payload: { name } })
        .pipe(Effect.provideService(RequestTimeout, longRequest))
      return answer(made, (saved) =>
        lines([
          `Created volume ${saved.name} (${saved.id}) on Relay ${saved.relayId}.`,
          `Mount it in an App: kiln mounts add <app-id> <path> --volume ${saved.id}`,
        ])
      )
    })
  )
).pipe(
  Command.withShortDescription("Create an empty volume on a Relay"),
  Command.withDescription(
    "Create an empty Kiln volume on a Relay, by the Relay's ID. Names need not be unique: one that shares its name with another is named by its ID. Needs permission to configure the Relay."
  )
)

const rename = Command.make(
  "rename",
  { id: among, volume, name: newName("Its new name") },
  asking(({ id, name, volume: named }) =>
    Effect.gen(function* () {
      const { api } = yield* Hearth
      const renamed = yield* api.volumes
        .rename({ params: { id, volume: named }, payload: { name } })
        .pipe(Effect.provideService(RequestTimeout, longRequest))
      return answer(renamed, (saved) =>
        line(`Renamed volume ${saved.id} to ${saved.name}.`)
      )
    })
  )
).pipe(
  Command.withShortDescription("Rename a volume"),
  Command.withDescription(
    "Rename a Kiln volume. Its data, its ID and what mounts it stay as they are. Needs permission to configure its Relay."
  )
)

const remove = Command.make(
  "delete",
  { id: among, volume, ...deletionFlags("kiln volumes info") },
  asking((input) =>
    Effect.gen(function* () {
      const payload = yield* deletionRequest(input, Effect.void)
      const { api } = yield* Hearth
      const deleted = yield* api.volumes
        .delete({ params: { id: input.id, volume: input.volume }, payload })
        .pipe(Effect.provideService(RequestTimeout, longRequest))
      return answer(deleted, (result) =>
        line(
          result.continuing
            ? `Deleting volume ${input.volume} goes on in the background; its Relay's Volumes page in Hearth shows how it ends.`
            : `Deleted volume ${input.volume}.`
        )
      )
    })
  )
).pipe(
  Command.withShortDescription(
    "Permanently delete a volume; asks for your password"
  ),
  Command.withDescription(
    "Permanently delete a Kiln volume and its data, after a final backup unless --no-backup says otherwise. Hearth refuses one that an App's settings name or a container mounts: remove the mount first. Needs permission to configure its Relay, and to back the volume up for a final backup."
  ),
  Command.withExamples([
    {
      command:
        "kiln volumes delete <relay-id> uploads --confirm uploads --storage local",
      description: "Back it up to its Relay's disk first",
    },
  ])
)

export const volumes = Command.make("volumes").pipe(
  Command.withDescription(
    "Volumes: the Docker named volumes on a Relay that keep Apps' data"
  ),
  Command.withSubcommands([list, info, create, rename, remove])
)
