import { randomUUID } from "node:crypto"
import { link, lstat, open, rename, rm } from "node:fs/promises"

import { Effect, Stream } from "effect"
import { Flag } from "effect/cli"
import { HttpClient, HttpClientError } from "effect/http"

import { commandError, exitCodes } from "./errors.js"

// Where a download is saved. Both download commands follow one policy: the
// file is written to a temporary file beside the destination, created
// exclusively and readable by its owner alone, and takes the destination's
// name only once it is whole. An interrupted download leaves whatever was
// there as it was, and an existing file is replaced only with --force.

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

/**
 * Downloads into `localPath` through `write`, which fills the temporary
 * file it is given, by the policy above.
 */
export const saveDownload = <A, E, R>(
  localPath: string,
  force: boolean,
  write: (temporaryPath: string) => Effect.Effect<A, E, R>
) =>
  Effect.gen(function* () {
    yield* refuseToReplace(localPath, force)
    const temporaryPath = `${localPath}.kiln-part-${randomUUID()}`
    yield* Effect.tryPromise({
      try: () => open(temporaryPath, "wx", 0o600).then((file) => file.close()),
      catch: (cause) => localFailure(cause, `Could not create ${localPath}.`),
    })
    return yield* write(temporaryPath).pipe(
      Effect.tap(() => commit(temporaryPath, localPath, force)),
      Effect.onError(() =>
        Effect.promise(() => rm(temporaryPath, { force: true })).pipe(
          Effect.ignore
        )
      )
    )
  })

// The whole file takes the destination's name. Without --force it is linked
// there, which fails if something took the name meanwhile, then unlinked.
const commit = (temporaryPath: string, localPath: string, force: boolean) =>
  Effect.tryPromise({
    try: async () => {
      if (force) return rename(temporaryPath, localPath)
      await link(temporaryPath, localPath)
      await rm(temporaryPath, { force: true })
    },
    catch: (cause) =>
      (cause as NodeJS.ErrnoException | null)?.code === "EEXIST"
        ? alreadyThere(localPath)
        : localFailure(cause, `Could not save ${localPath}.`),
  }).pipe(
    // A filesystem without hard links: the name is checked, then taken.
    Effect.catchIf(
      (error) =>
        error.code === "local_file_unavailable" &&
        !force &&
        ["EPERM", "ENOTSUP", "ENOSYS", "EOPNOTSUPP"].includes(
          (error.cause as NodeJS.ErrnoException | null)?.code ?? ""
        ),
      () =>
        Effect.gen(function* () {
          if (yield* exists(localPath)) return yield* alreadyThere(localPath)
          yield* Effect.tryPromise({
            try: () => rename(temporaryPath, localPath),
            catch: (cause) =>
              localFailure(cause, `Could not save ${localPath}.`),
          })
        })
    )
  )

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
    const bytes = yield* saveDownload(
      input.localPath,
      input.force,
      (temporaryPath) =>
        Effect.gen(function* () {
          const response = yield* client
            .get(input.url)
            .pipe(Effect.mapError(downloadFailed))
          return yield* Effect.acquireUseRelease(
            Effect.tryPromise({
              try: () => open(temporaryPath, "w"),
              catch: (cause) =>
                localFailure(cause, `Could not create ${input.localPath}.`),
            }),
            (file) =>
              response.stream.pipe(
                Stream.mapError(downloadFailed),
                Stream.runFoldEffect(
                  () => 0,
                  (bytes, chunk) =>
                    Effect.tryPromise({
                      try: async () => {
                        let offset = 0
                        while (offset < chunk.byteLength) {
                          const result = await file.write(
                            chunk,
                            offset,
                            chunk.byteLength - offset
                          )
                          if (result.bytesWritten === 0) {
                            throw new Error("download_write_stalled")
                          }
                          offset += result.bytesWritten
                        }
                        return bytes + chunk.byteLength
                      },
                      catch: (cause) =>
                        commandError({
                          cause,
                          code: "download_failed",
                          message: `Could not write ${input.localPath}.`,
                        }),
                    })
                )
              ),
            (file) => Effect.promise(() => file.close()).pipe(Effect.ignore)
          )
        })
    )
    return { bytes, localPath: input.localPath }
  }
)
