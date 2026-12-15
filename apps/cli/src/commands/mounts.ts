import { randomBytes } from "node:crypto"

import {
  APP_MOUNT_FILE_MAX_LENGTH,
  CliMountId,
  CliMountRequest,
  CliVolumeName,
  CliVolumeRequest,
  type CliMount,
  type CliMountChange,
  type CliMounts,
} from "@workspace/contracts"
import { Effect, Option, Schema } from "effect"
import { Argument, Command, Flag } from "effect/cli"

import { asking, Hearth, longRequest, RequestTimeout } from "../api.js"
import { usageError } from "../errors.js"
import { readText } from "../inputs.js"
import { answer, formatBytes, lines, tableOr } from "../output.js"
import { instanceId } from "../params.js"
import { deployHint } from "./apps.js"
import { expectKind } from "./instances.js"

// `kiln mounts list|add|update|remove <app-id>`, and `kiln app mounts`:
// what an App mounts, as its page shows and changes it. Its settings'
// mounts change one at a time, each named by where it's mounted or by its
// ID, and apply when it next deploys; what its Compose file mounts is
// changed there.

const isPath = Schema.is(CliMountRequest.fields.target)
const isMountId = Schema.is(CliMountId)
const isService = Schema.is(CliMountRequest.fields.service.schema)
const isVolume = Schema.is(CliVolumeName)
const isVolumeName = Schema.is(CliVolumeRequest.fields.name)

const target = Argument.String("path").pipe(
  Argument.withDescription(
    "Where it's mounted in the container, such as /data"
  ),
  Argument.filter(isPath, () => "an absolute path in the container")
)

// One of its settings' mounts: by its path, or by its ID where its path
// names two, one in every service and one in a service.
const mountArgument = Argument.String("mount").pipe(
  Argument.withDescription(
    "Where it's mounted in the container, such as /data, or its ID from `kiln mounts list`"
  ),
  Argument.filter(
    (value) => isPath(value) || isMountId(value),
    () => "an absolute path in the container, or a mount's ID"
  )
)

const mountNamed = (mount: string, service: Option.Option<string>) =>
  isPath(mount)
    ? Effect.succeed({
        target: mount,
        ...Option.match(service, {
          onNone: () => ({}),
          onSome: (name) => ({ service: name }),
        }),
      })
    : Option.isSome(service)
      ? usageError("A mount named by its ID needs no --service.")
      : Effect.succeed({ id: mount })

const serviceFlag = (description: string) =>
  Flag.String("service").pipe(
    Flag.withDescription(description),
    Flag.filter(isService, () => "a Compose service's name"),
    Flag.optional
  )

// What it mounts: one of these, as a change asks.
const sourceFlags = {
  volume: Flag.String("volume").pipe(
    Flag.withDescription(
      "A volume on its Relay, by its ID or its name, as `kiln volumes list` shows them"
    ),
    Flag.filter(isVolume, () => "a volume's ID or name"),
    Flag.optional
  ),
  newVolume: Flag.String("new-volume").pipe(
    Flag.withDescription(
      "A new, empty volume of this name, made on its Relay; needs permission to configure the Relay"
    ),
    Flag.filter(isVolumeName, () => "a volume name of 1 to 64 characters"),
    Flag.optional
  ),
  host: Flag.String("host").pipe(
    Flag.withDescription(
      "A path on the node; mounting one anew needs permission to change the Relay's files"
    ),
    Flag.filter(
      (value: string) => value.startsWith("/"),
      () => "an absolute path on the node"
    ),
    Flag.optional
  ),
  file: Flag.String("file").pipe(
    Flag.withDescription(
      "A local UTF-8 text file, or - for standard input, kept in the App's settings and written into the container"
    ),
    Flag.optional
  ),
}

type SourceInput = {
  readonly [K in keyof typeof sourceFlags]: Option.Option<string>
}

const sourceFlagNames = "--volume, --new-volume, --host or --file"

// The source the flags name, or none; more than one is refused. The input
// is a command's whole, so only the source flags count.
const sourceOf = Effect.fn("cli.mounts.source")(function* (input: SourceInput) {
  const given = [input.volume, input.newVolume, input.host, input.file].filter(
    Option.isSome
  )
  if (given.length > 1) {
    return yield* usageError(`Pass one of ${sourceFlagNames}.`)
  }
  if (Option.isSome(input.volume)) {
    return { type: "volume" as const, volume: input.volume.value }
  }
  if (Option.isSome(input.newVolume)) {
    // Made once for this key, however often this change is sent.
    return {
      type: "new-volume" as const,
      name: input.newVolume.value,
      key: randomBytes(12).toString("hex"),
    }
  }
  if (Option.isSome(input.host)) {
    return { type: "host" as const, path: input.host.value }
  }
  if (Option.isSome(input.file)) {
    const tooLarge = `A mounted file is at most ${APP_MOUNT_FILE_MAX_LENGTH.toLocaleString("en-US")} characters.`
    // UTF-8 spends at most three bytes on each UTF-16 unit a string's
    // length counts, so a file of more bytes than that can't fit.
    const content = yield* readText(
      input.file.value,
      APP_MOUNT_FILE_MAX_LENGTH * 3,
      tooLarge
    )
    if (content.length > APP_MOUNT_FILE_MAX_LENGTH) {
      return yield* usageError(tooLarge)
    }
    return { type: "file" as const, content }
  }
  return undefined
})

const access = {
  readOnly: Flag.Boolean("read-only").pipe(
    Flag.withDescription("Mount it read-only"),
    Flag.withoutNegation,
    Flag.withDefault(false)
  ),
}

const notKept: Record<NonNullable<CliMount["notKept"]>, string> = {
  anonymous: "not kept: a new, empty volume on every deploy",
  checkout: "not kept: in the repository's checkout, replaced on each deploy",
  beside: "on the node beside the Compose file, not backed up",
  node: "on the node, not backed up",
  unmanaged: "a volume Kiln doesn't manage, not backed up",
  writableFile: "written again from the settings on each deploy",
}

function sourceName(mount: CliMount): string {
  const { source } = mount
  switch (source.type) {
    case "volume":
      if (source.missing) return "volume deleted"
      return `volume ${source.name ?? source.dockerName ?? source.volumeId?.slice(0, 8) ?? "?"}`
    case "anonymous":
      return "anonymous volume"
    case "host":
      return `node ${source.path}`
    case "app-folder":
      return `App folder ${source.path}`
    case "file":
      return "file"
    case "compose-file":
      return `Compose ${source.name}`
  }
}

function describeList(listed: CliMounts): string {
  const rows = listed.mounts.map((mount) => [
    mount.id,
    mount.target,
    mount.service ?? "-",
    sourceName(mount),
    mount.readOnly ? "read-only" : "writable",
    mount.source.type === "volume" && mount.source.sizeBytes !== null
      ? formatBytes(mount.source.sizeBytes)
      : "-",
    mount.origin,
    [
      mount.heldBy ? `held by ${mount.heldBy}` : null,
      mount.awaitsDeploy ? "pending deploy" : null,
      mount.notKept ? notKept[mount.notKept] : null,
    ]
      .filter((note) => note !== null)
      .join("; ") || "kept",
  ])
  return [
    tableOr(
      listed.composeKnown
        ? "Nothing is mounted."
        : "Its settings mount nothing.",
      ["ID", "PATH", "SERVICE", "MOUNTS", "ACCESS", "SIZE", "FROM", "NOTE"],
      rows
    ),
    lines([
      ...listed.unkept.map(
        (place) =>
          `${place.service}: ${place.path} isn't mounted, so its data is lost on every deploy.`
      ),
      ...(listed.composeKnown
        ? []
        : [
            "Its repository's Compose file couldn't be read, so what it mounts itself isn't shown.",
          ]),
      ...(listed.volumesKnown
        ? []
        : ["Its Relay is away, so volumes' names and sizes aren't known."]),
      ...(listed.measuring ? ["Docker is still measuring some sizes."] : []),
      ...(listed.pending
        ? ["Changes to what it mounts apply when it next deploys."]
        : []),
    ]),
  ].join("")
}

function changeLines(id: string, done: string, change: CliMountChange): string {
  return lines(
    change.changed
      ? [done, ...(change.deployRequired ? [deployHint(id)] : [])]
      : ["Already as asked; nothing changed."]
  )
}

const list = (app: boolean) =>
  Command.make(
    "list",
    { id: instanceId },
    asking(({ id }) =>
      Effect.gen(function* () {
        yield* expectKind(id, app ? "app" : undefined, "mounts list")
        const { api } = yield* Hearth
        // Hearth asks its Relay and, for a repository's Compose file,
        // GitHub before it answers.
        const listed = yield* api.mounts
          .list({ params: { id } })
          .pipe(Effect.provideService(RequestTimeout, longRequest))
        return answer(listed, describeList)
      })
    )
  ).pipe(
    Command.withShortDescription("List what an App mounts"),
    Command.withDescription(
      "List what an App mounts: the mounts its settings name, then what its Compose file mounts itself, each with what it mounts, whether it's read-only, and whether Kiln keeps and backs up what's written there. A file's contents aren't shown. Places its image keeps data that nothing is mounted at are listed below."
    )
  )

const command = (app: boolean) => (app ? "kiln app mounts" : "kiln mounts")

const add = (app: boolean) =>
  Command.make(
    "add",
    {
      id: instanceId,
      path: target,
      ...sourceFlags,
      ...access,
      service: serviceFlag(
        "The Compose service to mount it in; every service when left out"
      ),
    },
    asking((input) =>
      Effect.gen(function* () {
        const source = yield* sourceOf(input)
        if (source === undefined) {
          return yield* usageError(`Say what to mount with ${sourceFlagNames}.`)
        }
        yield* expectKind(input.id, app ? "app" : undefined, "mounts add")
        const { api } = yield* Hearth
        const added = yield* api.mounts
          .add({
            params: { id: input.id },
            payload: {
              target: input.path,
              readOnly: input.readOnly,
              source,
              ...Option.match(input.service, {
                onNone: () => ({}),
                onSome: (service) => ({ service }),
              }),
            },
          })
          .pipe(Effect.provideService(RequestTimeout, longRequest))
        return answer(added, (change) =>
          changeLines(input.id, `Mounted ${input.path}.`, change)
        )
      })
    )
  ).pipe(
    Command.withShortDescription("Mount a volume, path or file in an App"),
    Command.withDescription(
      `Add a mount to an App's settings: a volume on its Relay (--volume), a new one (--new-volume), a path on the node (--host), or a local file kept in its settings (--file). It applies when the App next deploys. Needs permission to manage the App; a new volume also needs permission to configure its Relay, and a new path on the node permission to change its files. A path its Kiln file mounts is changed there.`
    ),
    Command.withExamples([
      {
        command: `${command(app)} add <app-id> /data --new-volume uploads`,
        description: "Keep /data on a new volume",
      },
      {
        command: `${command(app)} add <app-id> /etc/app.conf --file ./app.conf --read-only`,
        description: "Mount a local file, read-only",
      },
      {
        command: `${command(app)} add <app-id> /var/lib/data --volume data --service db`,
        description: "Mount an existing volume in one Compose service",
      },
    ])
  )

const update = (app: boolean) =>
  Command.make(
    "update",
    {
      id: instanceId,
      mount: mountArgument,
      ...sourceFlags,
      readOnly: Flag.Boolean("read-only").pipe(
        Flag.withDescription("Mount it read-only, or --no-read-only writable"),
        Flag.optional
      ),
      service: serviceFlag(
        "Its Compose service, where the same path is mounted in more than one"
      ),
    },
    asking((input) =>
      Effect.gen(function* () {
        const source = yield* sourceOf(input)
        const payload = {
          ...(source === undefined ? {} : { source }),
          ...Option.match(input.readOnly, {
            onNone: () => ({}),
            onSome: (readOnly) => ({ readOnly }),
          }),
        }
        if (Object.keys(payload).length === 0) {
          return yield* usageError(
            `Pass ${sourceFlagNames}, or --read-only or --no-read-only.`
          )
        }
        const query = yield* mountNamed(input.mount, input.service)
        yield* expectKind(input.id, app ? "app" : undefined, "mounts update")
        const { api } = yield* Hearth
        const updated = yield* api.mounts
          .update({ params: { id: input.id }, query, payload })
          .pipe(Effect.provideService(RequestTimeout, longRequest))
        return answer(updated, (change) =>
          changeLines(
            input.id,
            `Changed the mount at ${change.mount?.target ?? input.mount}.`,
            change
          )
        )
      })
    )
  ).pipe(
    Command.withShortDescription("Change one of an App's mounts"),
    Command.withDescription(
      "Change what one of an App's settings' mounts mounts, or whether it's read-only, keeping what isn't given. It's named by its path, and by --service where the same path is mounted in more than one, or by its ID. It applies when the App next deploys; a volume it no longer mounts stays, with its data."
    )
  )

const remove = (app: boolean) =>
  Command.make(
    "remove",
    {
      id: instanceId,
      mount: mountArgument,
      service: serviceFlag(
        "Its Compose service, where the same path is mounted in more than one"
      ),
    },
    asking((input) =>
      Effect.gen(function* () {
        const query = yield* mountNamed(input.mount, input.service)
        yield* expectKind(input.id, app ? "app" : undefined, "mounts remove")
        const { api } = yield* Hearth
        const removed = yield* api.mounts
          .remove({ params: { id: input.id }, query })
          .pipe(Effect.provideService(RequestTimeout, longRequest))
        return answer(removed, (change) =>
          changeLines(
            input.id,
            `Unmounted ${isPath(input.mount) ? input.mount : `mount ${input.mount}`}.`,
            change
          )
        )
      })
    )
  ).pipe(
    Command.withShortDescription("Remove one of an App's mounts"),
    Command.withDescription(
      "Remove one of an App's settings' mounts, named by its path (and --service where the same path is mounted in more than one) or by its ID, when it next deploys. A volume it mounted stays, with its data: delete it with `kiln volumes delete`."
    )
  )

/** `kiln mounts ...`, and `kiln app mounts` with the kind checked. */
export const mounts = (app = false) =>
  Command.make("mounts").pipe(
    Command.withDescription(
      "What an App mounts: volumes, paths on the node and files, kept across deploys"
    ),
    Command.withSubcommands([list(app), add(app), update(app), remove(app)])
  )
