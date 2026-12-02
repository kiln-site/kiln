import { basename } from "node:path"

import type { CliDirectory } from "@workspace/contracts"
import { Effect } from "effect"
import { Argument, Command } from "effect/cli"

import { asking, Hearth } from "../api.js"
import { answer, formatBytes, line, tableOr } from "../output.js"
import { directoryPath, instanceId, remotePath } from "../params.js"
import { downloadSftpFileEffect } from "../sftp.js"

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
            entry.kind === "directory" ? `${entry.path}/` : entry.path,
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
  },
  asking(({ id, local, remote }) =>
    Effect.gen(function* () {
      const { api, session } = yield* Hearth
      const connection = yield* api.servers.sftp({ params: { id } })
      const downloaded = yield* downloadSftpFileEffect({
        connection,
        localPath: local._tag === "Some" ? local.value : basename(remote),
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

export const files = Command.make("files").pipe(
  Command.withDescription("Read and transfer an instance's files"),
  Command.withSubcommands([list, read, download])
)
