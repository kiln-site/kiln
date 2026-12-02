import { randomUUID } from "node:crypto"
import { open, rename, rm } from "node:fs/promises"

import { Effect, Stream } from "effect"
import { HttpClient } from "effect/http"

import { commandError, toCommandError } from "./errors.js"

export const downloadBackupEffect = Effect.fn("cli.backups.download")(
  function* (input: { localPath: string; url: string }) {
    const client = (yield* HttpClient.HttpClient).pipe(
      HttpClient.filterStatusOk
    )
    const response = yield* client
      .get(input.url)
      .pipe(Effect.mapError(toCommandError))
    const temporaryPath = `${input.localPath}.kiln-part-${randomUUID()}`
    const transfer = Effect.acquireUseRelease(
      Effect.tryPromise({
        try: () => open(temporaryPath, "wx"),
        catch: (cause) =>
          commandError({
            cause,
            code: "local_file_unavailable",
            exitCode: 2,
            message: `Could not create ${input.localPath}.`,
          }),
      }),
      (file) =>
        response.stream.pipe(
          Stream.mapError((cause) =>
            commandError({
              cause,
              code: "download_failed",
              message: "The backup download failed.",
              retryable: true,
            })
          ),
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
                    message: "The backup download failed.",
                    retryable: true,
                  }),
              })
          )
        ),
      (file) => Effect.promise(() => file.close()).pipe(Effect.ignore)
    )
    const removeTemporary = Effect.promise(() =>
      rm(temporaryPath, { force: true })
    ).pipe(Effect.ignore)
    const bytes = yield* transfer.pipe(
      Effect.flatMap((bytes) =>
        Effect.tryPromise({
          try: () => rename(temporaryPath, input.localPath),
          catch: (cause) =>
            commandError({
              cause,
              code: "local_file_unavailable",
              exitCode: 2,
              message: `Could not save ${input.localPath}.`,
            }),
        }).pipe(Effect.as(bytes))
      ),
      Effect.onError(() => removeTemporary)
    )
    return { bytes, localPath: input.localPath }
  }
)
