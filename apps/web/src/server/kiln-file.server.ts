import type { KilnFile } from "@workspace/contracts"
import { Effect } from "effect"

import { KilnFileError } from "@/effect/errors"
import {
  kilnFileProblemShown,
  type RepositoryKilnFile,
} from "@/lib/kiln-file.server"

// What reading a repository's Kiln file comes to, said as an error when it
// can't be used.

export const errorText = (cause: unknown) =>
  cause instanceof Error ? cause.message : String(cause)

/** A Kiln file that can be used, or its problem, said as an error. */
export const usable = (
  read: RepositoryKilnFile | null,
  where: string
): Effect.Effect<KilnFile, KilnFileError> =>
  read === null
    ? Effect.fail(new KilnFileError({ message: `${where} has no Kiln file` }))
    : "problem" in read
      ? Effect.fail(
          new KilnFileError({
            message: `${read.path}: ${kilnFileProblemShown(read)}`,
            ...(read.diagnostic !== undefined && {
              summary: `${read.path}: ${read.problem}`,
            }),
          })
        )
      : Effect.succeed(read.file)
