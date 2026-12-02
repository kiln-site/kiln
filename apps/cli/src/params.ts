import {
  CliBackupId,
  CliBrick,
  CliFilePath,
  isInstanceId,
  MAXIMUM_INSTANCE_NAME_LENGTH,
} from "@workspace/contracts"
import { Schema } from "effect"
import { Argument, Flag } from "effect/cli"

// Arguments several commands take. Each is refused before any request when
// it can't be valid, as a usage error.

const isFilePath = Schema.is(CliFilePath)
const isBackupId = Schema.is(CliBackupId)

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

const isBrick = Schema.is(CliBrick)

const brickExpectation =
  "a Brick's ID, as `kiln bricks list` shows it, or an HTTPS address without credentials"

/** What an instance is created from, described as the command takes it. */
export const brickArgument = (
  description = "A Brick's ID, as `kiln bricks list` shows it, or its HTTPS address"
) =>
  Argument.String("brick").pipe(
    Argument.withDescription(description),
    Argument.filter(isBrick, () => brickExpectation)
  )

/** A Brick, named by a flag. */
export const brickFlag = (name: string, description: string) =>
  Flag.String(name).pipe(
    Flag.withDescription(description),
    Flag.filter(isBrick, () => brickExpectation),
    Flag.optional
  )

/** A new instance's name. */
export const instanceName = Flag.String("name").pipe(
  Flag.withDescription("Its name"),
  Flag.map((name) => name.trim()),
  Flag.filter(
    (name) => name.length >= 1 && name.length <= MAXIMUM_INSTANCE_NAME_LENGTH,
    () => `a name of 1 to ${MAXIMUM_INSTANCE_NAME_LENGTH} characters`
  )
)

/** A backup, by its complete ID. */
export const backupId = Argument.String("backup-id").pipe(
  Argument.withDescription("The backup's complete ID"),
  Argument.filter(
    (value: string) => isBackupId(value),
    () => "a backup's complete ID. Run `kiln backups list` to find it"
  )
)

const filePathExpectation =
  "a path relative to the instance's files, such as logs/latest.log, with no / at the start and no .. in it"

const isRemotePath = (path: string) =>
  path !== "" && path !== "." && isFilePath(path)

/** A file inside an instance's files. */
export const remotePath = Argument.String("remote").pipe(
  Argument.withDescription("A path relative to the instance's files"),
  Argument.filter(isRemotePath, () => filePathExpectation)
)

/** Where a file goes in an instance's files; named after it when left out. */
export const destinationPath = Argument.String("remote").pipe(
  Argument.withDescription(
    "A path relative to the instance's files; the source's name when left out"
  ),
  Argument.filter(isRemotePath, () => filePathExpectation),
  Argument.optional
)

/** A directory inside an instance's files; its root when left out. */
export const directoryPath = Argument.String("path").pipe(
  Argument.withDescription("A directory relative to the instance's files"),
  // `.` is its root too.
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
