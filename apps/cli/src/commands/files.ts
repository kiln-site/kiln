import { basename } from "node:path"

import {
  CliVolumeName,
  type CliDirectory,
  type CliInvalid,
} from "@workspace/contracts"
import { Effect, Option, Schema } from "effect"
import { Argument, Command, Flag } from "effect/cli"

import { asking, Hearth, longRequest, RequestTimeout } from "../api.js"
import {
  forceFlag,
  refuseToReplace,
  saveFileStreamEffect,
} from "../downloads.js"
import { commandError, usageError } from "../errors.js"
import { defaultRemotePath, readText } from "../inputs.js"
import { answer, formatBytes, line, tableOr } from "../output.js"
import {
  destinationPath,
  directoryPath,
  instanceId,
  remotePath,
} from "../params.js"
import { downloadSftpFileEffect, uploadSftpFileEffect } from "../sftp.js"

// `kiln files ...`: an instance's files, by its ID. Listing, reading and
// downloading go through the CLI API, in one of an App's or a Relay's
// volumes with --volume; a game server's own files download, and local
// files upload, over the Relay's SFTP, which serves a game server's files
// only and doesn't pass through Hearth.

// One of an App's or a Relay's volumes, read in place of its own files.
const volumeFlag = Flag.String("volume").pipe(
  Flag.withDescription(
    "Use one of an App's volumes, or a Relay's, by its ID or name, rather than its own files"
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
      return answer({ path: directory, entries, cursor: null }, (listed) =>
        tableOr(
          "No files found.",
          ["PATH", "SIZE"],
          sortedForPeople(listed.entries).map((entry) => [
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
).pipe(Command.withDescription("List a directory of an instance's files"))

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
).pipe(Command.withDescription("Write a text file, up to 2 MiB"))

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
    "Upload a local file over SFTP, or have the Relay download an HTTPS URL"
  )
)

export const files = Command.make("files").pipe(
  Command.withDescription("Read, write and transfer an instance's files"),
  Command.withSubcommands([list, read, write, download, upload])
)
