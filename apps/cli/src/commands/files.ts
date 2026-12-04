import { basename } from "node:path"

import {
  CliVolumeName,
  type CliDirectory,
  type CliInvalid,
} from "@workspace/contracts"
import { Effect, Option, Schema } from "effect"
import { Argument, Command, Flag } from "effect/cli"

import { asking, Hearth, longRequest, RequestTimeout } from "../api.js"
import { forceFlag, refuseToReplace } from "../downloads.js"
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

// `kiln files ...`: an instance's files, by its ID. Listing and reading go
// through the CLI API, in one of an App's or a Relay's volumes with
// --volume; a transfer goes over the Relay's SFTP, which serves a game
// server's files only.

// One of an App's or a Relay's volumes, read in place of its own files.
const volumeFlag = Flag.String("volume").pipe(
  Flag.withDescription(
    "Read one of an App's volumes, or a Relay's, by its ID or name, rather than its own files"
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
            (refusal) =>
              Option.isSome(volume)
                ? commandError({
                    code: "invalid_request",
                    message: `${path} is too large to print with \`kiln files read\`.`,
                  })
                : tooLargeToRead(id, path, refusal)
          )
        )
      return answer(file, ({ content }) => content)
    })
  )
).pipe(Command.withDescription("Print a file"))

// A path as it can be pasted after a command: quoted when a shell would
// otherwise split or expand it, and after `--` when it would read as a flag.
const shellArgument = (value: string) => {
  const quoted = /^[A-Za-z0-9._/-]+$/u.test(value)
    ? value
    : `'${value.replaceAll("'", "'\\''")}'`
  return value.startsWith("-") ? `-- ${quoted}` : quoted
}

// The Relay hands over a file whole only up to what its editor opens. A
// game server's larger file comes over SFTP; an App's files aren't served
// there, so it has no other way to offer.
const tooLargeToRead = Effect.fn("cli.files.tooLargeToRead")(function* (
  id: string,
  path: string,
  refusal: CliInvalid
) {
  const { api } = yield* Hearth
  const kind = yield* api.instances
    .info({ params: { id }, query: { storage: "skip" } })
    .pipe(
      Effect.map((found) => found.kind),
      Effect.orElseSucceed(() => null)
    )
  return yield* commandError({
    code: "invalid_request",
    message:
      kind === "server"
        ? `${path} is too large to print with \`kiln files read\`. Download it with \`kiln files download ${id} ${shellArgument(path)}\`.`
        : `${path} is too large to print with \`kiln files read\`.`,
    ...(refusal.requestId === undefined
      ? {}
      : { requestId: refusal.requestId }),
    ...(refusal.detail === undefined ? {} : { detail: refusal.detail }),
  })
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
  },
  asking(({ force, id, local, remote }) =>
    Effect.gen(function* () {
      const localPath = local._tag === "Some" ? local.value : basename(remote)
      yield* refuseToReplace(localPath, force)
      const { api, session } = yield* Hearth
      const connection = yield* api.servers.sftp({ params: { id } })
      const downloaded = yield* downloadSftpFileEffect({
        connection,
        force,
        localPath,
        remotePath: remote,
        session,
      })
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
).pipe(Command.withDescription("Download a game server's file over SFTP"))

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
