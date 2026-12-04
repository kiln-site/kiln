import { randomUUID } from "node:crypto"
import {
  link,
  lstat,
  open,
  rename,
  rm,
  type FileHandle,
} from "node:fs/promises"

import { Effect, Stream } from "effect"
import { Flag } from "effect/cli"
import { HttpClient, HttpClientError } from "effect/http"

import { commandError, exitCodes } from "./errors.js"

// Where a download is saved. Both download commands follow one policy: the
// file is written to a temporary file beside the destination, created
// exclusively and readable by its owner alone, and takes the destination's
// name only once it is whole. An interrupted download leaves whatever was
// there as it was, and an existing file is replaced only with --force (on a
// filesystem without hard links, any save needs --force).

/** `--force`, on both download commands. */
export const forceFlag = Flag.Boolean("force").pipe(
  Flag.withDescription("Replace the local file if it is already there"),
  Flag.withoutNegation,
  Flag.withDefault(false)
)

const exists = (path: string) =>
  Effect.tryPromise(() => lstat(path)).pipe(
    Effect.match({ onFailure: () => false, onSuccess: () => true })
  )

const alreadyThere = (localPath: string) =>
  commandError({
    code: "local_file_exists",
    exitCode: exitCodes.usage,
    message: `${localPath} already exists. Pass --force to replace it.`,
  })

/** Refuses a destination that is already there, unless `force`. */
export const refuseToReplace = Effect.fn("cli.downloads.refuseToReplace")(
  function* (localPath: string, force: boolean) {
    if (!force && (yield* exists(localPath))) {
      return yield* alreadyThere(localPath)
    }
  }
)

const localFailure = (cause: unknown, message: string) =>
  commandError({
    cause,
    code: "local_file_unavailable",
    exitCode: exitCodes.usage,
    message,
  })

// The temporary file beside the destination, created exclusively for its
// owner alone, open for the download alone, and closed and removed however
// the download ends: once it has its name, there is nothing left to remove.
// Nothing else opens it by name, so nothing can recreate it after that.
const temporaryFile = (localPath: string) => {
  const temporaryPath = `${localPath}.kiln-part-${randomUUID()}`
  return Effect.acquireRelease(
    Effect.tryPromise({
      try: () => open(temporaryPath, "wx", 0o600),
      catch: (cause) => localFailure(cause, `Could not create ${localPath}.`),
    }),
    (file) =>
      Effect.tryPromise(() => file.close()).pipe(
        Effect.ignore,
        Effect.andThen(
          Effect.tryPromise(() => rm(temporaryPath, { force: true }))
        ),
        Effect.ignore
      )
  ).pipe(Effect.map((file) => ({ file, temporaryPath })))
}

/**
 * Downloads into `localPath` through `write`, which fills the open file it
 * is given, by the policy above.
 */
export const saveDownload = <A, E, R>(
  localPath: string,
  force: boolean,
  write: (file: FileHandle) => Effect.Effect<A, E, R>
) =>
  Effect.scoped(
    Effect.gen(function* () {
      yield* refuseToReplace(localPath, force)
      const { file, temporaryPath } = yield* temporaryFile(localPath)
      const written = yield* write(file)
      yield* Effect.tryPromise({
        try: () => file.close(),
        catch: (cause) => localFailure(cause, `Could not save ${localPath}.`),
      })
      yield* commit(temporaryPath, localPath, force)
      return written
    })
  )

/**
 * Writes all of `chunk` to `file` at `position`, or where the last write
 * ended when it is null.
 */
export const writeChunk = (
  file: FileHandle,
  localPath: string,
  chunk: Uint8Array,
  position: number | null
) =>
  Effect.tryPromise({
    try: async () => {
      let offset = 0
      while (offset < chunk.byteLength) {
        const result = await file.write(
          chunk,
          offset,
          chunk.byteLength - offset,
          position === null ? null : position + offset
        )
        if (result.bytesWritten === 0) {
          throw new Error("download_write_stalled")
        }
        offset += result.bytesWritten
      }
    },
    catch: (cause) =>
      commandError({
        cause,
        code: "download_failed",
        message: `Could not write ${localPath}.`,
      }),
  })

// The whole file takes the destination's name. With --force it is renamed
// there. Without, it is linked there, which fails if something took the
// name meanwhile; a filesystem without hard links has no way to take a name
// only if it is free, so the download is refused rather than risk replacing
// what another program saved there.
const commit = (temporaryPath: string, localPath: string, force: boolean) =>
  Effect.tryPromise({
    try: () =>
      force ? rename(temporaryPath, localPath) : link(temporaryPath, localPath),
    catch: (cause) => {
      const code = (cause as NodeJS.ErrnoException | null)?.code ?? ""
      if (code === "EEXIST") return alreadyThere(localPath)
      if (!force && noHardLinks.includes(code)) {
        return commandError({
          cause,
          code: "hard_links_unavailable",
          exitCode: exitCodes.usage,
          message: `This filesystem has no hard links, so ${localPath} can't be saved without the risk of replacing a file saved there meanwhile. Pass --force to save it anyway.`,
        })
      }
      return localFailure(cause, `Could not save ${localPath}.`)
    },
  })

const noHardLinks = ["EPERM", "ENOTSUP", "ENOSYS", "EOPNOTSUPP"]

// A failed download, said without its URL: the link's query is what lets
// anyone download the backup.
const downloadFailed = (error: unknown) => {
  const status =
    HttpClientError.isHttpClientError(error) && "response" in error.reason
      ? error.reason.response.status
      : null
  return commandError({
    code: "download_failed",
    message:
      status === null
        ? "The backup download failed."
        : `The backup download failed: HTTP ${status}.`,
    retryable: status === null || status >= 500,
  })
}

/** Downloads a backup from its signed link, which is never shown. */
export const downloadBackupEffect = Effect.fn("cli.backups.download")(
  function* (input: { force: boolean; localPath: string; url: string }) {
    const client = (yield* HttpClient.HttpClient).pipe(
      HttpClient.filterStatusOk
    )
    const bytes = yield* saveDownload(input.localPath, input.force, (file) =>
      client.get(input.url).pipe(
        Effect.mapError(downloadFailed),
        Effect.flatMap((response) =>
          response.stream.pipe(
            Stream.mapError(downloadFailed),
            Stream.runFoldEffect(
              () => 0,
              (bytes, chunk) =>
                writeChunk(file, input.localPath, chunk, null).pipe(
                  Effect.as(bytes + chunk.byteLength)
                )
            )
          )
        )
      )
    )
    return { bytes, localPath: input.localPath }
  }
)

/**
 * Saves a file Hearth streams, refusing one that ends short of the size
 * it said, so a broken-off download never takes the destination's name.
 */
export const saveFileStreamEffect = Effect.fn("cli.files.download")(function* <
  E,
>(input: {
  force: boolean
  localPath: string
  size: number | undefined
  stream: Stream.Stream<Uint8Array, E>
}) {
  const bytes = yield* saveDownload(input.localPath, input.force, (file) =>
    input.stream.pipe(
      Stream.mapError((cause) =>
        commandError({
          cause,
          code: "download_failed",
          message: "The download broke off.",
          retryable: true,
        })
      ),
      Stream.runFoldEffect(
        () => 0,
        (written, chunk) =>
          writeChunk(file, input.localPath, chunk, null).pipe(
            Effect.as(written + chunk.byteLength)
          )
      ),
      Effect.filterOrFail(
        (written) => input.size === undefined || written === input.size,
        (written) =>
          commandError({
            code: "download_failed",
            message: `The download ended after ${written} of ${input.size} bytes.`,
            retryable: true,
          })
      )
    )
  )
  return { bytes, localPath: input.localPath }
})
