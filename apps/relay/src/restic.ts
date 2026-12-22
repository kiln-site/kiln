import { createHash } from "node:crypto"
import { spawn, type ChildProcess } from "node:child_process"
import { createWriteStream } from "node:fs"
import { lstat, mkdir, mkdtemp, opendir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join, relative, resolve, sep } from "node:path"
import { createInterface } from "node:readline"
import { Transform, type Readable, type Writable } from "node:stream"
import { finished, pipeline } from "node:stream/promises"
import { createGzip, createZstdCompress } from "node:zlib"

import type { BackupRecoveryPasswords } from "@workspace/contracts"
import { Effect, Result, Schedule } from "effect"

import { RelayBackupError } from "./effect/errors.js"
import {
  resticDriverLocation,
  resticGlobalArgs,
  resticRepositoryKey,
  resticRepositoryPath,
  type ResticDriverLocation,
} from "./backups/destinations/index.js"
import {
  withResticBridge,
  type ResticRepositoryAccess,
} from "./backups/destinations/s3/restic-bridge.js"
import { backupFailureCode } from "./backups/failure.js"
import { traceResticCommand } from "./backups/telemetry.js"

const MAX_JSON_LINE_BYTES = 64 * 1024
const MAX_STDERR_BYTES = 64 * 1024
const MAX_STAGING_ENTRIES = 100_000
const MAX_SKIPPED_ENTRY_WARNINGS = 25
const MAX_UNLIMITED_RESTORE_BYTES = 1024 ** 4
const RESTIC_TERMINATE_TIMEOUT_MS = 5_000
const RESTIC_ENV_ALLOWLIST = ["HOME", "PATH", "TMPDIR"] as const
// restic saved the snapshot but couldn't read some of its source files.
const RESTIC_EXIT_INCOMPLETE = 3
const MAX_UNREADABLE_FILE_WARNINGS = 25
export const RESTIC_EXIT_REPOSITORY_MISSING = 10
// Another restic holds the repository's lock, or a stale one remains.
const RESTIC_EXIT_LOCKED = 11
const RESTIC_EXIT_WRONG_PASSWORD = 12

export type ResticProgress = {
  bytesCompleted: number
  bytesTotal: number | null
}

export type ResticSnapshotSummary = {
  /** New data the snapshot stored, after deduplication and compression. */
  dataAdded: number | null
  filesChanged: number | null
  filesNew: number | null
  filesUnmodified: number | null
  snapshotId: string
  totalBytesProcessed: number
  totalFilesProcessed: number | null
  /** Files restic couldn't read, so the snapshot left out. */
  warnings: Array<string>
}

/** What restic reads for a snapshot: files, or a stream kept as one file. */
export type ResticBackupSource =
  | {
      cwd: string
      excludes: ReadonlyArray<string>
      /** Below `cwd`. */
      paths: ReadonlyArray<string>
      /** Where restic runs, other than beside the Relay. */
      spawn?: ResticSpawn
    }
  | {
      filename: string
      /** Opened afresh for each attempt. */
      open: () => Readable
    }

/** How a dump is written: a zip compresses itself. */
export type ResticDumpFormat = {
  archive?: "tar" | "zip"
  compression?: "gzip" | "zstd"
}

export type TranslatedExcludes = {
  excludes: Array<string>
  warnings: Array<string>
}

export type ResticSpawn = (
  command: string,
  args: ReadonlyArray<string>,
  options: {
    cwd?: string
    env: NodeJS.ProcessEnv
    stdio: ["ignore" | "pipe", "pipe", "pipe"]
  }
) => ChildProcess

export { resticDriverLocation, resticRepositoryPath }
export type { ResticDriverLocation }

export type ResticDriver = {
  /**
   * Makes each of these open the repository too, besides `password`. Each is
   * added once: restic's own list of a repository's passwords says which are
   * there, by name.
   */
  addPasswords: (input: {
    location: ResticDriverLocation
    password: string
    passwords: BackupRecoveryPasswords
    signal: AbortSignal
  }) => Promise<void>
  backup: (input: {
    location: ResticDriverLocation
    onProgress?: (progress: ResticProgress) => void
    password: string
    signal: AbortSignal
    source: ResticBackupSource
    tags: ReadonlyArray<string>
  }) => Promise<ResticSnapshotSummary>
  cacheCleanup: (input: {
    location: ResticDriverLocation
    password: string
    signal: AbortSignal
  }) => Promise<void>
  /** Writes a folder of a snapshot, or one file of it, to a file. */
  dump: (input: {
    destination: string
    /** The file itself, or the folder as an archive, compressed or not. */
    format: ResticDumpFormat
    location: ResticDriverLocation
    onProgress?: (bytes: number) => void
    /** The file of the snapshot, when it's one. */
    file?: string
    password: string
    /** The snapshot, and the folder of it, when it's one. */
    selector: string
    signal: AbortSignal
  }) => Promise<{ bytes: number; checksumSha256: string }>
  forget: (input: {
    location: ResticDriverLocation
    password: string
    signal: AbortSignal
    snapshotId: string
  }) => Promise<void>
  prune: (input: {
    location: ResticDriverLocation
    onProgress?: (progress: ResticProgress) => void
    password: string
    signal: AbortSignal
  }) => Promise<void>
  restore: (input: {
    /** What of the snapshot isn't restored. */
    excludes?: ReadonlyArray<string>
    location: ResticDriverLocation
    onProgress?: (progress: ResticProgress) => void
    password: string
    selector: string
    signal: AbortSignal
    /** Where restic runs, other than beside the Relay. */
    spawn?: ResticSpawn
    target: string
  }) => Promise<void>
  /**
   * Opens a repository to back up into: the snapshots an earlier attempt of
   * the same task saved under `tag`, making the repository on its first
   * backup. One command where a check, an init, and the lookup were three.
   */
  openForBackup: (input: {
    location: ResticDriverLocation
    password: string
    signal: AbortSignal
    tag: string
  }) => Promise<Array<{ id: string }>>
  /** The paths a snapshot was taken of, as restic recorded them. */
  snapshotPaths: (input: {
    location: ResticDriverLocation
    password: string
    signal: AbortSignal
    snapshotId: string
  }) => Promise<Array<string>>
  snapshotsByTag: (input: {
    location: ResticDriverLocation
    password: string
    signal: AbortSignal
    tag: string
  }) => Promise<Array<{ id: string }>>
  stats: (input: {
    location: ResticDriverLocation
    password: string
    signal: AbortSignal
    snapshotId: string
  }) => Promise<{ totalSize: number }>
}

export function resticSnapshotSelector(
  snapshotId: string,
  instanceDirectory: string
): string {
  return `${snapshotId}:${instanceDirectory}`
}

export function requiredRepositoryPassword(
  password: string | undefined,
  operation: string
): string {
  if (!password) {
    throw RelayBackupError.make({
      code: "repository_password_missing",
      operation,
      reason: "The restic repository password was not provided to Relay",
    })
  }
  return password
}

export function translateExcludePatterns(
  patterns: ReadonlyArray<string>
): TranslatedExcludes {
  const excludes: Array<string> = []
  const warnings: Array<string> = []
  const seen = new Set<string>()
  const add = (pattern: string) => {
    if (seen.has(pattern)) return
    seen.add(pattern)
    excludes.push(pattern)
  }
  for (const rawPattern of patterns) {
    const trimmed = rawPattern.trim()
    if (!trimmed || trimmed.startsWith("#")) continue
    if (trimmed.startsWith("!")) {
      warnings.push(`Skipped unsupported restic exclude negation: ${trimmed}`)
      continue
    }
    if (isUnsupportedExcludePattern(trimmed)) {
      warnings.push(`Skipped unsupported restic exclude pattern: ${trimmed}`)
      continue
    }
    add(trimmed)
    if (!trimmed.includes("/")) add(`**/${trimmed}`)
  }
  return { excludes, warnings }
}

function isUnsupportedExcludePattern(pattern: string): boolean {
  if (pattern.includes("[") || pattern.includes("{")) return true
  return /\?\(|\*\(|\+\(|@\(|!\(/u.test(pattern)
}

function parseResticJsonLine(line: string): unknown {
  const trimmed = line.trim()
  if (!trimmed) return null
  return Result.getOrElse(
    Result.try(() => JSON.parse(trimmed) as unknown),
    () => null
  )
}

function progressFromResticStatus(value: unknown): ResticProgress | null {
  if (!isRecord(value) || value.message_type !== "status") return null
  const bytesDone =
    integerField(value, "bytes_done") ?? integerField(value, "bytes_restored")
  const totalBytes = integerField(value, "total_bytes")
  if (bytesDone === null && totalBytes === null) return null
  return {
    bytesCompleted: bytesDone ?? 0,
    bytesTotal: totalBytes,
  }
}

function summaryFromResticJson(
  value: unknown
): Omit<ResticSnapshotSummary, "warnings"> | null {
  if (!isRecord(value) || value.message_type !== "summary") return null
  const snapshotId = stringField(value, "snapshot_id")
  const totalBytesProcessed = integerField(value, "total_bytes_processed")
  if (!snapshotId || totalBytesProcessed === null) return null
  return {
    dataAdded:
      integerField(value, "data_added_packed") ??
      integerField(value, "data_added"),
    filesChanged: integerField(value, "files_changed"),
    filesNew: integerField(value, "files_new"),
    filesUnmodified: integerField(value, "files_unmodified"),
    snapshotId,
    totalBytesProcessed,
    totalFilesProcessed: integerField(value, "total_files_processed"),
  }
}

/**
 * The files a backup left out, from the JSON errors `restic backup --json`
 * writes to stderr, such as `{"message_type":"error","item":"/srv/x",...}`.
 */
function unreadableFileWarnings(stderr: string): Array<string> {
  const warnings: Array<string> = []
  let skipped = 0
  for (const line of stderr.split("\n")) {
    const value = parseResticJsonLine(line)
    if (!isRecord(value) || value.message_type !== "error") continue
    skipped += 1
    if (warnings.length >= MAX_UNREADABLE_FILE_WARNINGS) continue
    const item = stringField(value, "item")
    const error = isRecord(value.error)
      ? stringField(value.error, "message")
      : null
    warnings.push(
      `Skipped ${item ?? "a file"} because restic couldn't read it${error ? `: ${error}` : ""}`.slice(
        0,
        1_024
      )
    )
  }
  if (skipped > warnings.length) {
    warnings.push(`Skipped ${skipped - warnings.length} more unreadable files`)
  }
  return warnings.length > 0
    ? warnings
    : ["restic couldn't read some files, so the snapshot leaves them out"]
}

export function createResticDriver(options?: {
  binary?: string
  cacheDirectory?: string
  /** How a repository in a bucket is reached; without it, none is. */
  repositoryAccess?: ResticRepositoryAccess
  spawn?: ResticSpawn
}): ResticDriver {
  const binary = options?.binary ?? "restic"
  const spawnHere = options?.spawn ?? defaultSpawn
  const cacheDirectory = options?.cacheDirectory
  const repositoryAccess = options?.repositoryAccess
  const run = (
    args: ReadonlyArray<string>,
    input: {
      cwd?: string
      location: ResticDriverLocation
      onJson?: (value: unknown) => void
      password: string
      /**
       * Only reads the repository, so it may read without a lock when
       * storage refuses the lock file; see `readsWithoutLock`.
       */
      readOnly?: boolean
      retryable?: boolean
      signal: AbortSignal
      spawn?: ResticSpawn
      stdoutPipe?: (stdout: NodeJS.ReadableStream) => Promise<void>
      /** What restic reads, opened afresh for each attempt. */
      stdin?: () => Readable
      /** Exit code 3 still saved a snapshot; see `RESTIC_EXIT_INCOMPLETE`. */
      tolerateIncomplete?: boolean
    }
  ) => {
    const spawnCommand = (commandArgs: ReadonlyArray<string>) =>
      spawnResticCommand(input.spawn ?? spawnHere, commandArgs, {
        binary,
        cacheDirectory,
        cwd: input.cwd,
        location: input.location,
        onJson: input.onJson,
        tolerateIncomplete: input.tolerateIncomplete,
        password: input.password,
        repositoryAccess,
        signal: input.signal,
        stdin: input.stdin,
        stdoutPipe: input.stdoutPipe,
      })
    const attempt = () =>
      input.readOnly ? readsWithoutLock(args, spawnCommand) : spawnCommand(args)
    // A lock left by a restic that stopped mid-command, as when the Relay
    // restarted, refuses every command until it's removed. `unlock` removes
    // only stale locks, never a live one, so it runs once a command finds
    // the repository locked, rather than before every command.
    const execute = async () => {
      const first = await resultOf(attempt)
      if (Result.isSuccess(first)) return first.success
      if (
        !(first.failure instanceof RelayBackupError) ||
        first.failure.exitCode !== RESTIC_EXIT_LOCKED ||
        // What it was piped into has ended.
        input.stdoutPipe
      ) {
        throw first.failure
      }
      await spawnResticCommand(spawnHere, ["unlock"], {
        binary,
        cacheDirectory,
        location: input.location,
        password: input.password,
        repositoryAccess,
        signal: input.signal,
      })
      return attempt()
    }
    return input.retryable ? retryResticOperation(execute) : execute()
  }

  const snapshotsByTag = async (input: {
    location: ResticDriverLocation
    password: string
    signal: AbortSignal
    tag: string
  }) => {
    const result = await run(["snapshots", "--json", "--tag", input.tag], {
      location: input.location,
      password: input.password,
      readOnly: true,
      retryable: true,
      signal: input.signal,
    })
    const parsed = parseResticJsonLine(result.stdoutText)
    if (!Array.isArray(parsed)) return []
    return parsed.flatMap((entry) => {
      const id = isRecord(entry) ? stringField(entry, "id") : null
      return id ? [{ id }] : []
    })
  }

  // Reads the list as it comes: what `run` keeps of a command's output is cut
  // to its end, and one cut from a long list would pass for one that's gone.
  const holdsSnapshot = async (input: {
    location: ResticDriverLocation
    password: string
    signal: AbortSignal
    snapshotId: string
  }) => {
    let held = false
    await run(["list", "snapshots"], {
      location: input.location,
      password: input.password,
      readOnly: true,
      signal: input.signal,
      stdoutPipe: async (stdout) => {
        for await (const id of createInterface({ input: stdout })) {
          if (id.startsWith(input.snapshotId)) held = true
        }
      },
    })
    return held
  }

  // The repositories this process has seen hold their passwords.
  const passwordsHeld = new Map<string, string>()

  return {
    addPasswords: async (input) => {
      const named = input.passwords.map(({ holder, password }) => ({
        name: `kiln-${holder}-${createHash("sha256").update(password).digest("hex").slice(0, 8)}`,
        password,
      }))
      const repository = resticRepositoryKey(input.location)
      const names = named.map(({ name }) => name).join(" ")
      if (named.length === 0 || passwordsHeld.get(repository) === names) return
      const listed = parseResticJsonLine(
        (
          await run(["key", "list", "--json"], {
            location: input.location,
            password: input.password,
            readOnly: true,
            retryable: true,
            signal: input.signal,
          })
        ).stdoutText
      )
      if (!Array.isArray(listed)) {
        throw resticError(
          "restic_keys_missing",
          "key list",
          "restic did not list the repository's passwords"
        )
      }
      const held = new Set(
        listed.flatMap((key) => (isRecord(key) ? [key.userName] : []))
      )
      for (const { name, password } of named) {
        if (held.has(name)) continue
        // restic reads a new password from a file, or from a terminal.
        const directory = await mkdtemp(join(tmpdir(), "kiln-restic-"))
        const added = await resultOf(async () => {
          const file = join(directory, "password")
          await writeFile(file, password, { flag: "wx", mode: 0o600 })
          await run(
            [
              "key",
              "add",
              "--host",
              "kiln",
              "--user",
              name,
              "--new-password-file",
              file,
            ],
            {
              location: input.location,
              password: input.password,
              signal: input.signal,
            }
          )
        })
        await rm(directory, { force: true, recursive: true })
        if (Result.isFailure(added)) throw added.failure
      }
      passwordsHeld.set(repository, names)
    },
    backup: async (input) => {
      // Set from a callback, which narrowing can't see.
      let summary = null as Omit<ResticSnapshotSummary, "warnings"> | null
      const { source } = input
      const result = await run(
        [
          "backup",
          "--json",
          // A repository is one target's, so whatever it holds is a copy to
          // compare with, whichever container's name or paths it has.
          "--group-by",
          "",
          ...input.tags.flatMap((tag) => ["--tag", tag]),
          ...("open" in source
            ? ["--stdin", "--stdin-filename", source.filename]
            : [
                ...source.excludes.flatMap((pattern) => ["--exclude", pattern]),
                ...source.paths,
              ]),
        ],
        {
          ...("open" in source
            ? { stdin: source.open }
            : {
                cwd: source.cwd,
                spawn: source.spawn,
                tolerateIncomplete: true,
              }),
          location: input.location,
          password: input.password,
          signal: input.signal,
          onJson: (value) => {
            const progress = progressFromResticStatus(value)
            if (progress) input.onProgress?.(progress)
            const next = summaryFromResticJson(value)
            if (next) summary = next
          },
        }
      )
      if (!summary) {
        throw resticError(
          "restic_backup_summary_missing",
          "create.restic",
          result.stderr || "restic backup did not report a snapshot",
          result.exitCode
        )
      }
      return {
        ...summary,
        warnings:
          result.exitCode === RESTIC_EXIT_INCOMPLETE
            ? unreadableFileWarnings(result.stderr)
            : [],
      }
    },
    cacheCleanup: async (input) => {
      if (input.location.kind !== "s3") return
      await run(["cache", "--cleanup"], {
        location: input.location,
        password: input.password,
        signal: input.signal,
      })
    },
    dump: async (input) => {
      await mkdir(dirname(input.destination), { recursive: true, mode: 0o700 })
      // Each attempt writes a fresh file: the pipeline ends its output.
      const attempt = async (args: ReadonlyArray<string>) => {
        await rm(input.destination, { force: true })
        const digest = createHash("sha256")
        let bytes = 0
        const output = createWriteStream(input.destination, {
          flags: "wx",
          mode: 0o600,
        })
        const hasher = new Transform({
          transform(chunk, _encoding, callback) {
            const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
            bytes += buffer.byteLength
            digest.update(buffer)
            input.onProgress?.(bytes)
            callback(null, buffer)
          },
        })
        const dumped = await resultOf(async () => {
          await run(args, {
            location: input.location,
            password: input.password,
            signal: input.signal,
            stdoutPipe: (stdout) =>
              input.format.compression
                ? pipeline(
                    stdout,
                    input.format.compression === "zstd"
                      ? createZstdCompress()
                      : createGzip({ level: 6 }),
                    hasher,
                    output
                  )
                : pipeline(stdout, hasher, output),
          })
          return { bytes, checksumSha256: digest.digest("hex") }
        })
        if (Result.isFailure(dumped)) {
          output.destroy()
          hasher.destroy()
          // Destruction still waits for a pending file open; so must cleanup.
          await resultOf(() => finished(output, { cleanup: true }))
          await rm(input.destination, { force: true })
          throw dumped.failure
        }
        return dumped.success
      }
      return readsWithoutLock(
        input.file
          ? ["dump", input.selector, input.file]
          : ["dump", "-a", input.format.archive ?? "tar", input.selector, "/"],
        attempt
      )
    },
    forget: async (input) => {
      const result = await resultOf(() =>
        run(["forget", input.snapshotId], {
          location: input.location,
          password: input.password,
          retryable: true,
          signal: input.signal,
        })
      )
      if (Result.isSuccess(result)) return
      // One already gone is as good as deleted, as when someone removed it
      // from the bucket, or an earlier try did and its answer was lost. How
      // restic says so changes between its releases, so the repository's own
      // list settles it.
      const held = await resultOf(() => holdsSnapshot(input))
      if (Result.isSuccess(held) && !held.success) return
      throw result.failure
    },
    prune: async (input) => {
      await run(["prune", "--json"], {
        location: input.location,
        password: input.password,
        signal: input.signal,
        onJson: (value) => {
          const progress = progressFromResticStatus(value)
          if (progress) input.onProgress?.(progress)
        },
      })
    },
    restore: async (input) => {
      if (!input.spawn) {
        await mkdir(input.target, { recursive: true, mode: 0o700 })
      }
      await run(
        [
          "restore",
          "--json",
          input.selector,
          "--target",
          input.target,
          ...(input.excludes ?? []).flatMap((pattern) => [
            "--exclude",
            pattern,
          ]),
        ],
        {
          location: input.location,
          password: input.password,
          readOnly: true,
          signal: input.signal,
          spawn: input.spawn,
          onJson: (value) => {
            const progress = progressFromResticStatus(value)
            if (progress) input.onProgress?.(progress)
          },
        }
      )
    },
    openForBackup: async (input) => {
      const listed = await resultOf(() => snapshotsByTag(input))
      if (Result.isSuccess(listed)) return listed.success
      const failure = listed.failure
      if (
        failure instanceof RelayBackupError &&
        failure.exitCode === RESTIC_EXIT_REPOSITORY_MISSING
      ) {
        if (input.location.kind === "local") {
          await mkdir(input.location.path, { recursive: true, mode: 0o700 })
        }
        await run(["init"], {
          location: input.location,
          password: input.password,
          signal: input.signal,
        })
        passwordsHeld.delete(resticRepositoryKey(input.location))
        return []
      }
      if (
        failure instanceof RelayBackupError &&
        failure.exitCode === RESTIC_EXIT_WRONG_PASSWORD
      ) {
        throw resticError(
          "restic_wrong_password",
          "snapshots",
          failure.reason,
          failure.exitCode
        )
      }
      throw failure
    },
    snapshotPaths: async (input) => {
      const result = await run(["snapshots", "--json", input.snapshotId], {
        location: input.location,
        password: input.password,
        readOnly: true,
        retryable: true,
        signal: input.signal,
      })
      const parsed = parseResticJsonLine(result.stdoutText)
      const snapshot = Array.isArray(parsed) ? parsed[0] : null
      const paths = isRecord(snapshot) ? snapshot.paths : null
      if (!Array.isArray(paths)) {
        throw resticError(
          "restic_snapshot_missing",
          "snapshots",
          "restic has no snapshot with this ID"
        )
      }
      return paths.filter(
        (path): path is string => typeof path === "string" && path.length > 0
      )
    },
    snapshotsByTag,
    stats: async (input) => {
      const result = await run(
        ["stats", "--mode", "restore-size", "--json", input.snapshotId],
        {
          location: input.location,
          password: input.password,
          readOnly: true,
          retryable: true,
          signal: input.signal,
        }
      )
      const parsed = parseResticJsonLine(result.stdoutText)
      const totalSize = isRecord(parsed)
        ? integerField(parsed, "total_size")
        : null
      if (totalSize === null) {
        throw resticError(
          "restic_stats_missing",
          "create.restic",
          "restic stats did not report restore size"
        )
      }
      return { totalSize }
    },
  }
}

export async function validateStagingTree(
  stagingRoot: string,
  limits: { diskBytes: number | null }
): Promise<{ entries: number; logicalBytes: number; warnings: Array<string> }> {
  const root = resolve(stagingRoot)
  const metadata = await lstat(root)
  if (!metadata.isDirectory() || metadata.isSymbolicLink()) {
    throw resticError(
      "invalid_staging_tree",
      "restore.validate",
      "The restored staging tree is not a directory"
    )
  }
  let entries = 0
  let logicalBytes = 0
  let skipped = 0
  const warnings: Array<string> = []
  const visit = async (directory: string): Promise<void> => {
    for await (const entry of await opendir(directory)) {
      entries += 1
      if (entries > MAX_STAGING_ENTRIES) {
        throw resticError(
          "too_many_entries",
          "restore.validate",
          `Backups cannot contain more than ${MAX_STAGING_ENTRIES.toLocaleString("en-US")} entries`
        )
      }
      const absolute = resolve(directory, entry.name)
      requireContained(root, absolute, "restore.validate")
      const child = await lstat(absolute)
      if (child.isSymbolicLink() || (!child.isFile() && !child.isDirectory())) {
        // Full archives never contain non-regular files (the walker skips
        // them with a warning), so drop them here for identical semantics
        // instead of failing an otherwise valid snapshot restore.
        await rm(absolute, { force: true, recursive: false })
        skipped += 1
        if (warnings.length < MAX_SKIPPED_ENTRY_WARNINGS) {
          warnings.push(
            `Skipped non-regular file ${relative(root, absolute) || entry.name}`
          )
        }
        continue
      }
      if (child.isDirectory()) {
        await visit(absolute)
        continue
      }
      logicalBytes = safeByteSum(logicalBytes, child.size)
    }
  }
  await visit(root)
  if (skipped > warnings.length) {
    warnings.push(`Skipped ${skipped - warnings.length} more non-regular files`)
  }
  const maximumBytes = limits.diskBytes ?? MAX_UNLIMITED_RESTORE_BYTES
  if (logicalBytes > maximumBytes) {
    throw resticError(
      "restore_too_large",
      "restore.validate",
      "The backup expands beyond this server's disk limit"
    )
  }
  return { entries, logicalBytes, warnings }
}

type SpawnedRestic = {
  exitCode: number
  stderr: string
  stdout: NodeJS.ReadableStream
  stdoutText: string
}

async function spawnResticCommand(
  spawnRestic: ResticSpawn,
  args: ReadonlyArray<string>,
  input: {
    binary: string
    cacheDirectory?: string
    cwd?: string
    location: ResticDriverLocation
    onJson?: (value: unknown) => void
    password: string
    repositoryAccess?: ResticRepositoryAccess
    signal: AbortSignal
    stdin?: () => Readable
    stdoutPipe?: (stdout: NodeJS.ReadableStream) => Promise<void>
    tolerateIncomplete?: boolean
  }
): Promise<SpawnedRestic> {
  const location = input.location
  const spawnCommand = () =>
    location.kind === "local"
      ? spawnResticOnce(spawnRestic, args, input, resticRepositoryKey(location))
      : withResticBridge(
          input.repositoryAccess ?? (() => Promise.resolve(null)),
          location.repositoryId,
          (repositoryUrl) =>
            spawnResticOnce(spawnRestic, args, input, repositoryUrl)
        )
  return traceResticCommand(
    args[0] ?? "restic",
    location.kind,
    spawnCommand,
    args.includes("--no-lock")
  )
}

async function spawnResticOnce(
  spawnRestic: ResticSpawn,
  args: ReadonlyArray<string>,
  input: {
    binary: string
    cacheDirectory?: string
    cwd?: string
    location: ResticDriverLocation
    onJson?: (value: unknown) => void
    password: string
    signal: AbortSignal
    stdin?: () => Readable
    stdoutPipe?: (stdout: NodeJS.ReadableStream) => Promise<void>
    tolerateIncomplete?: boolean
  },
  repository: string
): Promise<SpawnedRestic> {
  input.signal.throwIfAborted()
  if (input.location.kind === "s3" && input.cacheDirectory) {
    await mkdir(input.cacheDirectory, { recursive: true, mode: 0o700 })
  }
  const env = resticSpawnEnv(input, repository)
  const child = spawnRestic(
    input.binary,
    [...resticGlobalArgs(input.location), ...args],
    {
      cwd: input.cwd,
      env,
      stdio: [input.stdin ? "pipe" : "ignore", "pipe", "pipe"],
    }
  )
  if (!child.stdout || !child.stderr || (input.stdin && !child.stdin)) {
    throw resticError(
      "restic_stdio_missing",
      args[0] ?? "restic",
      "restic did not provide stdio pipes"
    )
  }
  const stdout = child.stdout
  const stderrStream = child.stderr
  const source = input.stdin?.()
  let stdoutText = ""
  let stderr = ""
  let stdoutBuffer = ""
  let exited = false
  const waitForExit = new Promise<number>((resolveExit, rejectExit) => {
    child.once("error", (error) => {
      exited = true
      rejectExit(error)
    })
    child.once("close", (code) => {
      exited = true
      resolveExit(code ?? 1)
    })
  })
  let termination: Promise<void> | null = null
  const terminate = () => {
    termination ??= terminateResticChild(child, waitForExit, () => exited)
    return termination
  }
  let resolveAborted: (cause: unknown) => void = () => undefined
  const aborted = new Promise<{ readonly cause: unknown }>((resolve) => {
    resolveAborted = (cause) => resolve({ cause })
  })
  const onAbort = () => {
    Effect.runFork(
      Effect.tryPromise({
        try: terminate,
        catch: (cause) => cause,
      }).pipe(
        Effect.match({
          onFailure: resolveAborted,
          onSuccess: () =>
            resolveAborted(
              resticError(
                "restic_command_aborted",
                args[0] ?? "restic",
                input.signal.reason instanceof Error
                  ? input.signal.reason.message
                  : "The restic command was cancelled"
              )
            ),
        })
      )
    )
  }
  if (input.signal.aborted) {
    onAbort()
  } else {
    input.signal.addEventListener("abort", onAbort, { once: true })
  }
  const completed = await resultOf(async () => {
    const outcome = await Promise.race([
      ...(source && child.stdin ? [feedRestic(source, child.stdin)] : []),
      Promise.all([
        waitForExit,
        input.stdoutPipe
          ? input.stdoutPipe(stdout)
          : readStream(stdout, (chunk) => {
              if (!input.onJson) {
                stdoutText = appendBounded(stdoutText, chunk.toString("utf8"))
                return
              }
              stdoutBuffer += chunk.toString("utf8")
              stdoutText = appendBounded(stdoutText, chunk.toString("utf8"))
              const lines = stdoutBuffer.split("\n")
              stdoutBuffer = lines.pop() ?? ""
              for (const line of lines) {
                const parsed = parseResticJsonLine(line)
                if (parsed !== null) input.onJson(parsed)
              }
            }),
        readStream(stderrStream, (chunk) => {
          stderr = appendBounded(
            stderr,
            chunk.toString("utf8"),
            MAX_STDERR_BYTES
          )
        }),
      ]),
      aborted,
    ])
    if (!Array.isArray(outcome)) throw outcome.cause
    const [exitCode] = outcome
    if (stdoutBuffer.trim()) {
      const parsed = parseResticJsonLine(stdoutBuffer)
      if (parsed !== null) input.onJson?.(parsed)
    }
    if (
      exitCode !== 0 &&
      !(exitCode === RESTIC_EXIT_INCOMPLETE && input.tolerateIncomplete)
    ) {
      throw resticError(
        "restic_command_failed",
        args[0] ?? "restic",
        redactResticStderr(
          stderr.trim() || `restic exited with code ${exitCode}`,
          input.password,
          repository
        ),
        exitCode
      )
    }
    return {
      exitCode,
      stderr: redactResticStderr(stderr, input.password, repository),
      stdout,
      stdoutText,
    }
  })
  input.signal.removeEventListener("abort", onAbort)
  if (Result.isFailure(completed)) {
    await terminate()
    source?.destroy()
    throw completed.failure
  }
  source?.destroy()
  return completed.success
}

// restic keeps what it read by the time its input ends as a whole snapshot,
// so input that fails never ends: this answers why, and restic is stopped.
function feedRestic(
  source: Readable,
  stdin: Writable
): Promise<{ readonly cause: unknown }> {
  return new Promise((resolveFailed) => {
    source.once("error", (cause) => resolveFailed({ cause }))
    // restic's exit code says why it stopped reading.
    stdin.on("error", () => source.unpipe(stdin))
    source.once("end", () => stdin.end())
    source.pipe(stdin, { end: false })
  })
}

async function terminateResticChild(
  child: ChildProcess,
  waitForExit: Promise<number>,
  hasExited: () => boolean
): Promise<void> {
  if (hasExited()) return
  child.kill("SIGTERM")
  const first = await Effect.runPromise(
    Effect.result(
      Effect.tryPromise({
        try: () => waitForExit,
        catch: (cause) => cause,
      }).pipe(Effect.timeout(`${RESTIC_TERMINATE_TIMEOUT_MS} millis`))
    )
  )
  if (hasExited() || Result.isSuccess(first)) return
  child.kill("SIGKILL")
  await Effect.runPromise(
    Effect.result(
      Effect.tryPromise({
        try: () => waitForExit,
        catch: (cause) => cause,
      }).pipe(Effect.timeout(`${RESTIC_TERMINATE_TIMEOUT_MS} millis`))
    )
  )
}

async function readStream(
  stream: NodeJS.ReadableStream,
  onChunk: (chunk: Buffer) => void
): Promise<void> {
  for await (const chunk of stream) {
    onChunk(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  }
}

function defaultSpawn(
  command: string,
  args: ReadonlyArray<string>,
  options: {
    cwd?: string
    env: NodeJS.ProcessEnv
    stdio: ["ignore" | "pipe", "pipe", "pipe"]
  }
): ChildProcess {
  return spawn(command, [...args], {
    cwd: options.cwd,
    env: options.env,
    shell: false,
    stdio: options.stdio,
  })
}

/**
 * Runs a command that only reads the repository. When storage refuses the
 * lock file restic writes first, such as a bucket at its storage cap or a
 * read-only key, it runs again without a lock so restores and downloads
 * keep working. That's safe because the Relay's one backup worker is the
 * only writer to its repositories, and it isn't writing while it reads.
 */
async function readsWithoutLock<T>(
  args: ReadonlyArray<string>,
  run: (args: ReadonlyArray<string>) => Promise<T>
): Promise<T> {
  const locked = await resultOf(() => run(args))
  if (Result.isSuccess(locked)) return locked.success
  if (!isLockRefusedByStorage(locked.failure)) throw locked.failure
  await Effect.runPromise(
    Effect.logWarning("Reading the restic repository without a lock", {
      "backup.failure.code": backupFailureCode(locked.failure),
      "restic.command": args[0],
    })
  )
  return run([...args, "--no-lock"])
}

function isLockRefusedByStorage(cause: unknown): boolean {
  if (
    !(cause instanceof RelayBackupError) ||
    !/unable to create lock in backend/iu.test(cause.reason)
  ) {
    return false
  }
  const code = backupFailureCode(cause)
  return (
    code === "storage_full" ||
    code === "storage_limit_reached" ||
    code === "storage_access_denied"
  )
}

function resultOf<T>(run: () => Promise<T>) {
  return Effect.runPromise(
    Effect.result(
      Effect.tryPromise({
        try: run,
        catch: (cause) => cause,
      })
    )
  )
}

function resticError(
  code: string,
  operation: string,
  reason: string,
  exitCode?: number
) {
  return RelayBackupError.make({
    code,
    operation,
    reason,
    ...(exitCode === undefined ? {} : { exitCode }),
  })
}

function resticSpawnEnv(
  input: {
    cacheDirectory?: string
    location: ResticDriverLocation
    password: string
  },
  repository: string
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const key of RESTIC_ENV_ALLOWLIST) {
    const value = process.env[key]
    if (value) env[key] = value
  }
  env.RESTIC_PASSWORD = input.password
  env.RESTIC_REPOSITORY = repository
  if (input.location.kind === "s3" && input.cacheDirectory) {
    env.RESTIC_CACHE_DIR = input.cacheDirectory
  }
  return env
}

// The bridge's address is of no use to anyone reading the error.
function redactResticStderr(
  stderr: string,
  password: string,
  repository: string
): string {
  const redacted = stderr.split(password).join("[redacted]")
  return repository.startsWith("rest:")
    ? redacted
        .split(repository)
        .join("the bucket")
        .split(repository.slice("rest:".length))
        .join("the bucket")
    : redacted
}

function retryResticOperation<T>(run: () => Promise<T>): Promise<T> {
  return Effect.runPromise(
    Effect.tryPromise({
      try: run,
      catch: (cause) => cause,
    }).pipe(
      Effect.retry({
        schedule: Schedule.exponential("200 millis").pipe(Schedule.jittered),
        times: 2,
        while: isTransientResticFailure,
      })
    )
  )
}

function isTransientResticFailure(error: unknown): boolean {
  if (!(error instanceof RelayBackupError)) return false
  if (
    error.exitCode === RESTIC_EXIT_REPOSITORY_MISSING ||
    error.exitCode === RESTIC_EXIT_WRONG_PASSWORD
  ) {
    return false
  }
  return /timeout|temporar|connection reset|connection refused|network is unreachable|no such host|tls handshake|i\/o timeout|slow down|throttl|503|502|504/iu.test(
    error.reason
  )
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function stringField(
  value: Record<string, unknown>,
  key: string
): string | null {
  const field = value[key]
  return typeof field === "string" && field.length > 0 ? field : null
}

function integerField(
  value: Record<string, unknown>,
  key: string
): number | null {
  const field = value[key]
  return typeof field === "number" && Number.isSafeInteger(field) && field >= 0
    ? field
    : null
}

function appendBounded(
  current: string,
  next: string,
  max = MAX_JSON_LINE_BYTES
) {
  const combined = current + next
  return combined.length > max
    ? combined.slice(combined.length - max)
    : combined
}

function requireContained(root: string, candidate: string, operation: string) {
  const normalizedRoot = resolve(root)
  const normalizedCandidate = resolve(candidate)
  if (
    normalizedCandidate !== normalizedRoot &&
    !normalizedCandidate.startsWith(`${normalizedRoot}${sep}`)
  ) {
    throw resticError(
      "path_outside_instance",
      operation,
      "The restore path resolves outside the instance directory"
    )
  }
}

function safeByteSum(total: number, value: number): number {
  const sum = total + value
  if (!Number.isSafeInteger(sum) || sum > MAX_UNLIMITED_RESTORE_BYTES) {
    throw resticError(
      "restore_too_large",
      "restore.validate",
      "The backup expands beyond the maximum supported restore size"
    )
  }
  return sum
}
