import { basename, posix } from "node:path"

import {
  CliFilePath,
  CliVolumeName,
  type CliDirectory,
  type CliInvalid,
  type CliVolume,
} from "@workspace/contracts"
import { Effect, Option, Schema } from "effect"
import { Argument, Command, Flag } from "effect/cli"

import { asking, Hearth, longRequest, RequestTimeout } from "../api.js"
import {
  forceFlag,
  refuseToReplace,
  saveFileStreamEffect,
} from "../downloads.js"
import { commandError, toCommandError, usageError } from "../errors.js"
import { defaultRemotePath, readText } from "../inputs.js"
import { answer, formatBytes, line, lines, table, tableOr } from "../output.js"
import {
  destinationPath,
  directoryPath,
  instanceId,
  remotePath,
} from "../params.js"
import {
  chmodSftpEffect,
  downloadSftpFileEffect,
  uploadSftpFileEffect,
} from "../sftp.js"

// `kiln files ...`: an instance's files, by its ID. Listing, reading,
// downloading, deleting, moving and making folders go through the CLI API,
// in one of an App's or a Relay's volumes with --volume; a game server's
// own files download, and local files upload, over the Relay's SFTP, which
// serves a game server's files only and doesn't pass through Hearth, as a
// mode is changed. Writing and uploading make the folders a file goes in.

// One of an App's or a Relay's volumes, read in place of its own files.
const volumeFlag = Flag.String("volume").pipe(
  Flag.withDescription(
    "Use one of an App's volumes, or a Relay's, by its ID or name, rather than its own files"
  ),
  Flag.filter(Schema.is(CliVolumeName), () => "a volume's ID or name"),
  Flag.optional
)
// One of an App's volumes, changed in place of its own files; a Relay's
// volumes are only read.
const changedVolumeFlag = Flag.String("volume").pipe(
  Flag.withDescription(
    "Change one of an App's volumes, by its ID or name, rather than its own files"
  ),
  Flag.filter(Schema.is(CliVolumeName), () => "a volume's ID or name"),
  Flag.optional
)
const inVolume = (volume: Option.Option<string>) =>
  Option.match(volume, {
    onNone: () => ({}),
    onSome: (name) => ({ volume: name }),
  })

type Entry = (typeof CliDirectory.Type)["entries"][number]

// Folders first, then files, each by name whatever its case. `--json`
// keeps Hearth's order: it is the API's answer, passed on as it is.
const sortedForPeople = (entries: ReadonlyArray<Entry>) =>
  [...entries].sort(
    (left, right) =>
      Number(right.kind === "directory") - Number(left.kind === "directory") ||
      compareNames(left.path, right.path)
  )

const compareNames = (left: string, right: string) => {
  const a = left.toLowerCase()
  const b = right.toLowerCase()
  return a < b ? -1 : a > b ? 1 : 0
}

// The volumes an App uses, as `kiln volumes list` names them; none for
// any other kind, or when they can't be read, as the listing stands alone.
const volumesOfApp = (id: string) =>
  Effect.gen(function* () {
    const { api } = yield* Hearth
    const { volumes } = yield* api.volumes
      .list({ params: { id } })
      .pipe(Effect.provideService(RequestTimeout, longRequest))
    return volumes.flatMap((each) =>
      each.id === null
        ? []
        : [
            {
              id: each.id,
              name: each.name,
              sizeBytes: each.sizeBytes,
              mountedAt: [...new Set(each.mounts.map((m) => m.destination))],
            },
          ]
    )
  }).pipe(Effect.orElseSucceed(() => []))

type AppVolume = {
  readonly id: string
  readonly name: string
  readonly sizeBytes: CliVolume["sizeBytes"]
  readonly mountedAt: ReadonlyArray<string>
}

function appVolumesHint(id: string, volumes: ReadonlyArray<AppVolume>) {
  // A name two of them share is no use to --volume: those go by their ID.
  const named = (each: AppVolume) =>
    volumes.filter((other) => other.name === each.name).length === 1
      ? each.name
      : each.id
  return [
    line("No files in this App's own folder. It keeps its data in volumes:"),
    table(
      ["VOLUME", "SIZE", "MOUNTED AT", "LIST ITS FILES"],
      volumes.map((each) => [
        each.name,
        each.sizeBytes === null ? "-" : formatBytes(each.sizeBytes),
        each.mountedAt.join(", ") || "-",
        `kiln files list ${id} --volume ${shellQuoted(named(each))}`,
      ])
    ),
  ].join("")
}

const list = Command.make(
  "list",
  { id: instanceId, path: directoryPath, volume: volumeFlag },
  asking(({ id, path, volume }) =>
    Effect.gen(function* () {
      const { api } = yield* Hearth
      // Every page of the directory, as one.
      const entries: Array<Entry> = []
      let cursor: string | null = null
      let directory = path
      do {
        const page: typeof CliDirectory.Type = yield* api.files.list({
          params: { id },
          query: { path, ...(cursor ? { cursor } : {}), ...inVolume(volume) },
        })
        entries.push(...page.entries)
        directory = page.path
        cursor = page.cursor
      } while (cursor !== null)
      // An App's own folder is often empty: what it keeps is in its
      // volumes, which are named rather than left to look lost.
      const volumes =
        entries.length === 0 && directory === "" && Option.isNone(volume)
          ? yield* volumesOfApp(id)
          : []
      const listed = { path: directory, entries, cursor: null }
      if (volumes.length > 0) {
        return answer({ ...listed, volumes }, () => appVolumesHint(id, volumes))
      }
      return answer(listed, (shown) =>
        tableOr(
          "No files found.",
          ["PATH", "SIZE"],
          sortedForPeople(shown.entries).map((entry) => [
            // A directory's path ends in / as Hearth answers it.
            entry.kind === "directory" && !entry.path.endsWith("/")
              ? `${entry.path}/`
              : entry.path,
            entry.size === null ? "-" : formatBytes(entry.size),
          ])
        )
      )
    })
  )
).pipe(
  Command.withShortDescription("List a directory of an instance's files"),
  Command.withDescription(
    "List a directory of an instance's files, or with --volume one of an App's or a Relay's volumes. An App's empty folder names the volumes its data is in."
  )
)

const read = Command.make(
  "read",
  { id: instanceId, path: remotePath, volume: volumeFlag },
  asking(({ id, path, volume }) =>
    Effect.gen(function* () {
      const { api } = yield* Hearth
      const file = yield* api.files
        .read({ params: { id }, query: { path, ...inVolume(volume) } })
        .pipe(
          Effect.catchIf(
            (refusal): refusal is CliInvalid =>
              refusal._tag === "CliInvalid" && refusal.reason === "too_large",
            (refusal) => tooLargeToRead(id, path, volume, refusal)
          )
        )
      return answer(file, ({ content }) => content)
    })
  )
).pipe(Command.withDescription("Print a file"))

// A value as it can be pasted: quoted when a shell would otherwise split or
// expand it.
const shellQuoted = (value: string) =>
  /^[A-Za-z0-9._/-]+$/u.test(value)
    ? value
    : `'${value.replaceAll("'", "'\\''")}'`

// A path as it can be pasted after a command's options: after `--` when it
// would read as a flag.
const shellArgument = (value: string) =>
  value.startsWith("-") ? `-- ${shellQuoted(value)}` : shellQuoted(value)

// The Relay hands over a file whole only up to what its editor opens; a
// larger one is downloaded instead.
const tooLargeToRead = (
  id: string,
  path: string,
  volume: Option.Option<string>,
  refusal: CliInvalid
) =>
  commandError({
    code: "invalid_request",
    message: `${path} is too large to print with \`kiln files read\`. Download it with \`kiln files download ${id}${Option.match(volume, { onNone: () => "", onSome: (name) => ` --volume=${shellQuoted(name)}` })} ${shellArgument(path)}\`.`,
    ...(refusal.requestId === undefined
      ? {}
      : { requestId: refusal.requestId }),
    ...(refusal.detail === undefined ? {} : { detail: refusal.detail }),
  })

const download = Command.make(
  "download",
  {
    id: instanceId,
    remote: remotePath,
    local: Argument.String("local").pipe(
      Argument.withDescription(
        "Where to save it; its name, here, when left out"
      ),
      Argument.optional
    ),
    force: forceFlag,
    volume: volumeFlag,
  },
  asking(({ force, id, local, remote, volume }) =>
    Effect.gen(function* () {
      const localPath = local._tag === "Some" ? local.value : basename(remote)
      yield* refuseToReplace(localPath, force)
      const { api, session } = yield* Hearth
      // A game server's own files come over SFTP, straight from its Relay;
      // any other instance's, or a volume's, isn't served there, and comes
      // through Hearth. Asking for its SFTP connection tells them apart
      // without asking after anything else.
      const sftp = Option.isSome(volume)
        ? Option.none()
        : yield* api.servers.sftp({ params: { id } }).pipe(
            Effect.map(Option.some),
            Effect.catchTag("CliInvalid", () => Effect.succeed(Option.none()))
          )
      const downloaded = Option.isSome(sftp)
        ? yield* downloadSftpFileEffect({
            connection: sftp.value,
            force,
            localPath,
            remotePath: remote,
            session,
          })
        : yield* api.files
            .download({
              params: { id },
              query: { path: remote, ...inVolume(volume) },
            })
            .pipe(
              Effect.provideService(RequestTimeout, longRequest),
              Effect.flatMap(({ body, headers }) =>
                saveFileStreamEffect({
                  force,
                  localPath,
                  size: headers["x-kiln-size"],
                  stream: body,
                })
              ),
              Effect.map((saved) => ({ ...saved, remotePath: remote }))
            )
      return answer(
        {
          bytes: downloaded.bytes,
          localPath: downloaded.localPath,
          remotePath: downloaded.remotePath,
        },
        (result) =>
          line(
            `Downloaded ${result.remotePath} to ${result.localPath} (${formatBytes(result.bytes)}).`
          )
      )
    })
  )
).pipe(
  Command.withDescription(
    "Download a file: a game server's over SFTP, an App's or a volume's through Hearth"
  )
)

// What the CLI API writes at once, as a Relay edits a file; anything larger
// goes over SFTP.
const MAXIMUM_WRITE_BYTES = 2 * 1024 * 1024
const tooLargeToWrite =
  "The CLI API writes at most 2 MiB of text. Send a larger file with `kiln files upload`."

const write = Command.make(
  "write",
  {
    id: instanceId,
    path: remotePath,
    source: Argument.String("source").pipe(
      Argument.withDescription(
        "A local file, or - for standard input, which it reads when left out"
      ),
      Argument.withDefault("-")
    ),
  },
  asking(({ id, path, source }) =>
    Effect.gen(function* () {
      const content = yield* readText(
        source,
        MAXIMUM_WRITE_BYTES,
        tooLargeToWrite
      )
      const { api } = yield* Hearth
      const written = yield* api.files
        .write({ params: { id }, payload: { path, content } })
        .pipe(Effect.provideService(RequestTimeout, longRequest))
      return answer(written, (file) =>
        line(`Wrote ${file.path} (${formatBytes(file.size)}).`)
      )
    })
  )
).pipe(
  Command.withDescription(
    "Write a text file, up to 2 MiB, making the folders it goes in"
  )
)

// What `upload` takes as a URL rather than a local file.
const urlOf = (source: string) =>
  /^https?:\/\//iu.test(source) && URL.canParse(source) ? new URL(source) : null

const upload = Command.make(
  "upload",
  {
    id: instanceId,
    source: Argument.String("source").pipe(
      Argument.withDescription(
        "A local file, sent over SFTP, or an HTTPS URL the Relay downloads"
      )
    ),
    remote: destinationPath,
  },
  asking(({ id, remote, source }) =>
    Effect.gen(function* () {
      const url = urlOf(source)
      if (url && url.protocol !== "https:") {
        return yield* usageError("The Relay downloads from HTTPS URLs only.")
      }
      if (url && (url.username || url.password)) {
        return yield* usageError(
          "The URL can't carry credentials; the Relay downloads public files."
        )
      }
      const path = Option.isSome(remote)
        ? remote.value
        : yield* defaultRemotePath(source, url)
      const { api, session } = yield* Hearth
      if (url) {
        const uploaded = yield* api.files
          .uploadUrl({ params: { id }, payload: { path, url: source } })
          .pipe(Effect.provideService(RequestTimeout, longRequest))
        return answer(uploaded, (file) =>
          line(
            `Downloaded URL to ${file.path} on the Relay (${formatBytes(file.size)}).`
          )
        )
      }
      const connection = yield* api.servers.sftp({ params: { id } })
      const uploaded = yield* uploadSftpFileEffect({
        connection,
        localPath: source,
        remotePath: path,
        session,
      })
      return answer(
        {
          bytes: uploaded.bytes,
          localPath: uploaded.localPath,
          remotePath: uploaded.remotePath,
        },
        (result) =>
          line(
            `Uploaded ${result.localPath} to ${result.remotePath} (${formatBytes(result.bytes)}).`
          )
      )
    })
  )
).pipe(
  Command.withDescription(
    "Upload a local file over SFTP, or have the Relay download an HTTPS URL, making the folders it goes in"
  )
)

// A file or folder to change, inside an instance's files: never their top
// folder, however it's written.
const isChangedPath = (path: string) =>
  Schema.is(CliFilePath)(path) &&
  path.split("/").some((part) => part !== "" && part !== ".")
const changedPathExpectation =
  "a file or folder inside the instance's files, such as mods/old.jar, with no / at the start and no .. in it"
const changedPath = (name: string, description: string) =>
  Argument.String(name).pipe(
    Argument.withDescription(description),
    Argument.filter(isChangedPath, () => changedPathExpectation)
  )

const deleteFiles = Command.make(
  "delete",
  {
    id: instanceId,
    paths: changedPath("path", "A file or folder to delete").pipe(
      Argument.atLeast(1)
    ),
    recursive: Flag.Boolean("recursive").pipe(
      Flag.withAlias("r"),
      Flag.withDescription(
        "Delete folders that aren't empty, with everything in them"
      ),
      Flag.withoutNegation,
      Flag.withDefault(false)
    ),
    volume: changedVolumeFlag,
  },
  asking(({ id, paths, recursive, volume }) =>
    Effect.gen(function* () {
      const { api } = yield* Hearth
      const deleted = yield* api.files
        .delete({
          params: { id },
          payload: { paths, recursive, ...inVolume(volume) },
        })
        .pipe(
          Effect.provideService(RequestTimeout, longRequest),
          // The Relay's refusal of a folder that isn't empty can't name the
          // CLI's flag for it, so the CLI does.
          Effect.catchTag("CliConflict", (refusal) =>
            Effect.fail(
              refusal.reason === "directory_not_empty"
                ? commandError({
                    ...toCommandError(refusal),
                    hint: "To delete a folder with everything in it, add --recursive (-r).",
                  })
                : toCommandError(refusal)
            )
          )
        )
      return answer(deleted, (done) =>
        done.paths.length === 1
          ? line(`Deleted ${done.paths[0]}.`)
          : lines([
              `Deleted ${done.paths.length} files and folders:`,
              ...done.paths.map((path) => `  ${path}`),
            ])
      )
    })
  )
).pipe(
  Command.withShortDescription("Delete files and folders"),
  Command.withDescription(
    "Delete files and folders. A folder that isn't empty takes --recursive, and nothing is deleted when any path is missing or a folder isn't empty. The files' top folder itself can't be deleted."
  ),
  Command.withExamples([
    {
      command: "kiln files delete <id> logs/old.log crash-reports",
      description: "A file and an empty folder",
    },
    {
      command: "kiln files delete <id> mods/old --recursive",
      description: "A folder and everything in it",
    },
  ])
)

const mkdir = Command.make(
  "mkdir",
  {
    id: instanceId,
    path: changedPath("path", "The folder to make"),
    volume: changedVolumeFlag,
  },
  asking(({ id, path, volume }) =>
    Effect.gen(function* () {
      const { api } = yield* Hearth
      const made = yield* api.files
        .mkdir({ params: { id }, payload: { path, ...inVolume(volume) } })
        .pipe(Effect.provideService(RequestTimeout, longRequest))
      return answer(made, (folder) => line(`Made folder ${folder.path}/.`))
    })
  )
).pipe(
  Command.withDescription(
    "Make a folder, and any folders above it that aren't there yet; one that's there already is left as it is"
  )
)

const move = Command.make(
  "move",
  {
    id: instanceId,
    from: changedPath("from", "The file or folder to move"),
    to: changedPath(
      "to",
      "Where it goes: a path nothing is at, or a folder ending in / to move it into"
    ),
    volume: changedVolumeFlag,
  },
  asking(({ from, id, to, volume }) =>
    Effect.gen(function* () {
      const { api } = yield* Hearth
      // Into a folder, as `mv` takes one ending in /.
      const destination = to.endsWith("/")
        ? `${to}${posix.basename(from.replace(/\/+$/u, ""))}`
        : to
      const moved = yield* api.files
        .move({
          params: { id },
          payload: { from, to: destination, ...inVolume(volume) },
        })
        .pipe(Effect.provideService(RequestTimeout, longRequest))
      return answer(moved, (done) => line(`Moved ${done.from} to ${done.to}.`))
    })
  )
).pipe(
  Command.withShortDescription("Move or rename a file or folder"),
  Command.withDescription(
    "Move or rename a file or folder, making the folders it goes in. Nothing may be at the new path already; a destination ending in / moves it into that folder under its own name."
  ),
  Command.withExamples([
    {
      command: "kiln files move <id> server.properties server.properties.bak",
      description: "Rename a file",
    },
    {
      command: "kiln files move <id> fabric-api.jar mods/",
      description: "Move a file into a folder",
    },
  ])
)

// A mode as `chmod` writes it in octal, such as 755 or 0644.
const isMode = (value: string) => /^0?[0-7]{3}$/u.test(value)

const chmod = Command.make(
  "chmod",
  {
    id: instanceId,
    mode: Argument.String("mode").pipe(
      Argument.withDescription("The mode in octal, such as 755 or 644"),
      Argument.filter(isMode, () => "a mode in octal, such as 755 or 644")
    ),
    paths: changedPath("path", "A file or folder").pipe(Argument.atLeast(1)),
  },
  asking(({ id, mode, paths }) =>
    Effect.gen(function* () {
      const { api, session } = yield* Hearth
      // Only SFTP changes a mode, and it serves a game server's files only.
      const connection = yield* api.servers.sftp({ params: { id } })
      const octal = mode.slice(-3)
      yield* chmodSftpEffect({
        connection,
        mode: Number.parseInt(octal, 8),
        remotePaths: paths,
        session,
      })
      return answer({ mode: octal, paths }, (done) =>
        line(
          done.paths.length === 1
            ? `Changed the mode of ${done.paths[0]} to ${done.mode}.`
            : `Changed the mode of ${done.paths.length} files and folders to ${done.mode}.`
        )
      )
    })
  )
).pipe(
  Command.withShortDescription("Change a game server's files' mode"),
  Command.withDescription(
    "Change the mode of a game server's files or folders, over SFTP, as `chmod` does with an octal mode; not recursive"
  ),
  Command.withExamples([
    {
      command: "kiln files chmod <id> 755 start.sh",
      description: "Let a script run",
    },
  ])
)

export const files = Command.make("files").pipe(
  Command.withDescription(
    "Read, write, transfer and organize an instance's files"
  ),
  Command.withSubcommands([
    list,
    read,
    write,
    download,
    upload,
    mkdir,
    move,
    deleteFiles,
    chmod,
  ])
)
