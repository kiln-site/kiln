import { CliFilePath, isInstanceId } from "@workspace/contracts"
import { Schema } from "effect"
import { Argument, Flag } from "effect/cli"

// Arguments several commands take. Each is refused before any request when
// it can't be valid, as a usage error.

const isFilePath = Schema.is(CliFilePath)

/** Any instance, by its ID alone. */
export const instanceId = Argument.String("id").pipe(
  Argument.withDescription("The instance's 12-character ID"),
  Argument.filter(
    (value: string) => isInstanceId(value),
    () =>
      "an instance's full 12-character ID, such as a7c39f204bd1. Run `kiln list` to find it"
  )
)

export const relayId = Argument.String("relay-id").pipe(
  Argument.withDescription("The Relay's 12-character ID"),
  Argument.filter(
    (value: string) => isInstanceId(value),
    () =>
      "a Relay's full 12-character ID, such as a7c39f204bd1. Run `kiln relays list` to find it"
  )
)

const filePathExpectation =
  "a path relative to the instance's files, such as logs/latest.log, without / at the start or .."

/** A file inside an instance's files. */
export const remotePath = Argument.String("remote").pipe(
  Argument.withDescription("A path relative to the instance's files"),
  Argument.filter(
    (path) => path !== "" && path !== "." && isFilePath(path),
    () => filePathExpectation
  )
)

/** A directory inside an instance's files; its root when left out. */
export const directoryPath = Argument.String("path").pipe(
  Argument.withDescription("A directory relative to the instance's files"),
  // `.` is its root, as v1 took it.
  Argument.map((path) => (path === "." ? "" : path)),
  Argument.filter(
    (path: string) => isFilePath(path),
    () => filePathExpectation
  ),
  Argument.withDefault("")
)

/** How many rows to answer, as the CLI API takes it for each list. */
export const limit = (fallback: number, maximum: number) =>
  Flag.Int("limit").pipe(
    Flag.withDescription(`How many to show, from 1 to ${maximum}`),
    Flag.filter(
      (value: number) => value >= 1 && value <= maximum,
      () => `an integer from 1 to ${maximum}`
    ),
    Flag.withDefault(fallback)
  )
