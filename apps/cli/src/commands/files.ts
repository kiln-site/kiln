import { readFile, stat } from "node:fs/promises"
import { basename } from "node:path"

import type { CliDirectory } from "@workspace/contracts"
import { Effect, Option } from "effect"
import { Argument, Command } from "effect/cli"

import { asking, Hearth, longRequest, RequestTimeout } from "../api.js"
import { forceFlag, refuseToReplace } from "../downloads.js"
import { commandError, exitCodes, usageError } from "../errors.js"
import { defaultRemotePath, readStdin } from "../inputs.js"
import { answer, formatBytes, line, tableOr } from "../output.js"
import {
  destinationPath,
  directoryPath,
  instanceId,
  remotePath,
} from "../params.js"
import { downloadSftpFileEffect, uploadSftpFileEffect } from "../sftp.js"

// `kiln files ...`: an instance's files, by its ID. Listing and reading go
// through the CLI API; a transfer goes over the Relay's SFTP, which serves a
// game server's files only.

type Entry = (typeof CliDirectory.Type)["entries"][number]

const list = Command.make(
  "list",
  { id: instanceId, path: directoryPath },
  asking(({ id, path }) =>
    Effect.gen(function* () {
      const { api } = yield* Hearth
      // Every page of the directory, as one.
      const entries: Array<Entry> = []
      let cursor: string | null = null
      let directory = path
      do {
        const page: typeof CliDirectory.Type = yield* api.files.list({
          params: { id },
          query: { path, ...(cursor ? { cursor } : {}) },
        })
        entries.push(...page.entries)
        directory = page.path
        cursor = page.cursor
      } while (cursor !== null)
      return answer({ path: directory, entries, cursor: null }, (listed) =>
        tableOr(
          "No files found.",
          ["PATH", "SIZE"],
          listed.entries.map((entry) => [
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
  { id: instanceId, path: remotePath },
  asking(({ id, path }) =>
    Effect.gen(function* () {
      const { api } = yield* Hearth
      const file = yield* api.files.read({ params: { id }, query: { path } })
      return answer(file, ({ content }) => content)
    })
  )
).pipe(Command.withDescription("Print a file"))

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

const localFailure = (cause: unknown, path: string) =>
  commandError({
    cause,
    code: "local_file_unavailable",
    exitCode: exitCodes.usage,
    message: `Could not read ${path}.`,
  })

// A local file's text, refused before it is read when it is too large.
const readLocalText = (path: string) =>
  Effect.gen(function* () {
    const details = yield* Effect.tryPromise({
      try: () => stat(path),
      catch: (cause) => localFailure(cause, path),
    })
    if (!details.isFile()) {
      return yield* usageError(`${path} is not a regular file.`)
    }
    if (details.size > MAXIMUM_WRITE_BYTES) {
      return yield* usageError(tooLargeToWrite)
    }
    return yield* Effect.tryPromise({
      try: () => readFile(path, "utf8"),
      catch: (cause) => localFailure(cause, path),
    })
  })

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
      const content =
        source === "-"
          ? yield* readStdin(MAXIMUM_WRITE_BYTES, tooLargeToWrite)
          : yield* readLocalText(source)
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
