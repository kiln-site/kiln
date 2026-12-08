import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import {
  chmod,
  type FileHandle,
  mkdtemp,
  open,
  realpath,
  rename,
  rm,
  stat,
} from "node:fs/promises"
import { dirname, join } from "node:path"
import { promisify } from "node:util"

import { Clock, Context, Effect, Predicate, Schedule, Schema } from "effect"
import {
  compareKilnReleaseVersions,
  isKilnNightlyVersion,
  isKilnReleaseVersion,
  kilnGitRepositoryApiUrl,
} from "@workspace/contracts"

import { cliGitRepository, cliVersion } from "./distribution.js"
import { CliCommandError, commandError, systemCode } from "./errors.js"

const execFileAsync = promisify(execFile)
const maximumBinarySize = 256 * 1024 * 1024
// Longer than any update can run, so only a killed update's lock is reclaimed.
const staleLockAge = 15 * 60 * 1000
const githubHeaders = {
  Accept: "application/vnd.github+json",
  "User-Agent": "kiln-cli",
}
const releaseSchema = Schema.Struct({
  tag_name: Schema.String,
  draft: Schema.Boolean,
  prerelease: Schema.Boolean,
  assets: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      // "starter" while an upload runs, or after one failed.
      state: Schema.String,
      size: Schema.Number,
      digest: Schema.optional(Schema.NullOr(Schema.String)),
      browser_download_url: Schema.String,
    })
  ),
})
const workflowRunsSchema = Schema.Struct({
  workflow_runs: Schema.Array(
    Schema.Struct({
      html_url: Schema.String,
      status: Schema.String,
      conclusion: Schema.NullOr(Schema.String),
    })
  ),
})
type Release = typeof releaseSchema.Type
type Asset = Release["assets"][number]

// The running installation that `kiln update` replaces.
export const CliInstallation = Context.Reference<{
  readonly arch: string
  readonly currentVersion: string
  readonly executablePath: string
  readonly platform: NodeJS.Platform
  readonly repository: string
  readonly standalone: boolean
}>("kiln-cli/update/CliInstallation", {
  defaultValue: () => ({
    arch: process.arch,
    currentVersion: cliVersion,
    executablePath: process.execPath,
    platform: process.platform,
    repository: cliGitRepository,
    standalone: isStandaloneCliBinary(process.argv[1] ?? ""),
  }),
})

/** What `kiln update` is doing, for a terminal to show while it runs. */
export type CliUpdateStep =
  | { readonly step: "checking" }
  | { readonly step: "found"; readonly version: string }
  | {
      readonly step: "downloading"
      readonly version: string
      readonly received: number
      readonly total: number
    }
  | { readonly step: "verifying"; readonly version: string }
  | { readonly step: "installing"; readonly version: string }

export const CliUpdateProgress = Context.Reference<
  (step: CliUpdateStep) => void
>("kiln-cli/update/CliUpdateProgress", {
  defaultValue: () => () => undefined,
})

/**
 * A release newer than the installed CLI that has no CLI binary for this
 * platform: Kiln releases before its CLI is built, so the build may still be
 * running or may have failed (`url` is that build), or the CLI couldn't tell
 * (`url` is the release).
 */
export interface MissingCliBinary {
  readonly version: string
  readonly platform: string
  readonly build: "running" | "failed" | "unknown"
  readonly url: string
}

export interface CliUpdateResult {
  readonly updated: boolean
  readonly version: string
  /** A newer release passed over for lacking this platform's CLI. */
  readonly missing?: MissingCliBinary
}

/** What a person reads about a release without this platform's CLI. */
export function describeMissingCliBinary(missing: MissingCliBinary) {
  const kiln = `Kiln ${missing.version}`
  switch (missing.build) {
    case "running":
      return {
        problem: `${kiln}'s CLI for ${missing.platform} is still building.`,
        next: "Try again in a few minutes.",
        link: `Follow its build at ${missing.url}`,
      }
    case "failed":
      return {
        problem: `${kiln} has no CLI for ${missing.platform}: its build failed.`,
        next: "A later release will include one.",
        link: `See the failed build at ${missing.url}`,
      }
    case "unknown":
      return {
        problem: `${kiln} doesn't have a CLI for ${missing.platform} yet.`,
        next: "Try again in a few minutes.",
        link: `See the release at ${missing.url}`,
      }
  }
}

export const updateCliEffect = Effect.fn("cli.update")(function* () {
  const {
    arch,
    currentVersion,
    executablePath,
    platform,
    repository,
    standalone,
  } = yield* CliInstallation
  const progress = yield* CliUpdateProgress
  if (!standalone) {
    return yield* commandError({
      code: "cli_update_development",
      message:
        "Run kiln update from an installed CLI binary, not the source checkout.",
    })
  }
  progress({ step: "checking" })
  const binaryPlatform = yield* Effect.try({
    try: () => platformName(platform, arch),
    catch: updateError,
  })
  const releases = yield* findReleases(repository, currentVersion)
  const newer = releases.filter(
    (release) =>
      compareKilnReleaseVersions(release.tag_name.slice(1), currentVersion) ===
      1
  )
  const [newest] = newer
  if (!newest) return { updated: false, version: currentVersion }
  // A release goes out before its CLI is built, and a failed build leaves it
  // without one: take the newest release that has this platform's.
  const release = newer.find((candidate) =>
    candidate.assets.some(
      (asset) =>
        asset.name === binaryName(candidate, binaryPlatform) &&
        asset.state === "uploaded"
    )
  )
  if (!release) {
    return yield* missingBinaryError(
      yield* findMissingBinary(repository, newest, binaryPlatform)
    )
  }
  const missing =
    release === newest
      ? undefined
      : yield* findMissingBinary(repository, newest, binaryPlatform)
  const version = release.tag_name.slice(1)
  const asset = yield* Effect.try({
    try: () => selectBinary(release, repository, binaryPlatform),
    catch: updateError,
  })
  progress({ step: "found", version })
  // Download begins here, so a failure setting it up is marked on its line.
  progress({ step: "downloading", version, received: 0, total: asset.size })
  const target = yield* updateOperation(() => realpath(executablePath))

  // Lock the actual executable, including when invoked through a symlink.
  return yield* Effect.acquireUseRelease(
    acquireLock(`${target}.update-lock`),
    () =>
      Effect.acquireUseRelease(
        updateOperation(() => mkdtemp(join(dirname(target), ".kiln-update-"))),
        (directory) =>
          Effect.gen(function* () {
            const staged = join(
              directory,
              platform === "win32" ? "kiln.exe" : "kiln"
            )
            yield* downloadBinary(asset, staged, version, progress)
            progress({ step: "verifying", version })
            yield* updateOperation(async () => {
              const original = await stat(target)
              await chmod(staged, original.mode & 0o777)
            })
            yield* verifyBinary(staged, version)
            progress({ step: "installing", version })
            yield* replaceBinary(staged, target, platform)
            const result: CliUpdateResult = {
              updated: true,
              version,
              ...(missing ? { missing } : {}),
            }
            return result
          }),
        (directory) =>
          // Cleanup is best-effort: it must not fail an update that already succeeded.
          Effect.tryPromise(() =>
            rm(directory, { recursive: true, force: true })
          ).pipe(Effect.ignore)
      ),
    (lock) =>
      Effect.tryPromise(async () => {
        await lock.close()
        await rm(`${target}.update-lock`, { force: true })
      }).pipe(Effect.ignore)
  )
})

function updateOperation<A>(operation: (signal: AbortSignal) => Promise<A>) {
  return Effect.tryPromise({ try: operation, catch: updateError })
}

// Each step throws the CliCommandError a person should read; anything else
// is the installation directory refusing a change.
function updateError(cause: unknown): CliCommandError {
  if (cause instanceof CliCommandError) return cause
  return commandError({
    cause,
    code: "cli_update_failed",
    message:
      "Could not update the Kiln CLI. Check that its installation directory is writable.",
  })
}

function failed(message: string) {
  return commandError({ code: "cli_update_failed", message })
}

function timedOut(cause: unknown) {
  return Predicate.isObject(cause) && cause.name === "TimeoutError"
}

function checkFailed(cause: unknown, detail?: string) {
  const reason =
    detail ??
    (timedOut(cause) ? "GitHub didn't answer within 30 seconds." : undefined)
  return commandError({
    cause,
    code: "cli_update_check_failed",
    message: "Could not check GitHub for a newer Kiln CLI.",
    retryable: true,
    ...(reason ? { detail: reason } : {}),
  })
}

function missingBinaryError(missing: MissingCliBinary) {
  const { link, next, problem } = describeMissingCliBinary(missing)
  return commandError({
    code: "cli_update_unavailable",
    hint: link,
    message: `${problem} ${next}`,
    retryable: missing.build !== "failed",
  })
}

const acquireLock = Effect.fn("cli.update.acquireLock")(function* (
  path: string
) {
  const create = updateOperation(() => open(path, "wx", 0o600))
  return yield* create.pipe(
    Effect.catch((cause) =>
      Effect.gen(function* () {
        // A killed update cannot release its lock; it must not block updates forever.
        const lock = yield* updateOperation(() => stat(path)).pipe(
          Effect.mapError(() => cause)
        )
        const now = yield* Clock.currentTimeMillis
        if (now - lock.mtimeMs < staleLockAge) {
          return yield* systemCode(cause) === "EEXIST"
            ? commandError({
                code: "cli_update_running",
                message:
                  "Another kiln update is already running. Try again once it finishes.",
                retryable: true,
              })
            : cause
        }
        yield* updateOperation(() => rm(path, { force: true }))
        return yield* create
      })
    )
  )
})

// The installed channel's releases, newest first.
const findReleases = Effect.fn("cli.update.findReleases")(function* (
  repository: string,
  currentVersion: string
) {
  if (!isKilnReleaseVersion(currentVersion)) {
    return yield* commandError({
      code: "cli_update_development",
      message: `Kiln CLI ${currentVersion} isn't a release build, so it has no update channel.`,
    })
  }
  const nightly = isKilnNightlyVersion(currentVersion)
  const url = kilnGitRepositoryApiUrl(
    repository,
    nightly ? "releases?per_page=100" : "releases/latest"
  )
  const response = yield* Effect.tryPromise({
    try: (signal) =>
      fetch(url, {
        headers: githubHeaders,
        signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
      }),
    catch: (cause) => checkFailed(cause),
  })
  if (!response.ok) {
    return yield* checkFailed(
      undefined,
      response.status === 403 || response.status === 429
        ? `GitHub refused with HTTP ${response.status}: it limits how often it answers without signing in. Try again later.`
        : `GitHub answered HTTP ${response.status}.`
    )
  }
  const releases = yield* Effect.tryPromise({
    try: async () => {
      const body: unknown = await response.json()
      return nightly
        ? Schema.decodeUnknownSync(Schema.Array(releaseSchema))(body)
        : [Schema.decodeUnknownSync(releaseSchema)(body)]
    },
    catch: (cause) =>
      checkFailed(cause, "GitHub's list of releases couldn't be read."),
  })
  const selected = releases
    .filter((release) => {
      const version = release.tag_name.slice(1)
      return (
        !release.draft &&
        release.tag_name.startsWith("v") &&
        isKilnReleaseVersion(version) &&
        release.prerelease === nightly &&
        isKilnNightlyVersion(version) === nightly
      )
    })
    .sort(
      (a, b) =>
        compareKilnReleaseVersions(b.tag_name.slice(1), a.tag_name.slice(1)) ??
        0
    )
  if (selected.length === 0) {
    return yield* commandError({
      code: "cli_update_unavailable",
      message: `No ${nightly ? "nightly" : "stable"} Kiln CLI release is published yet.`,
    })
  }
  return selected
})

// A release's build, found by its commit: still running, or failed. Only
// what to tell a person, so anything unexpected just leaves it unknown.
const findMissingBinary = Effect.fn("cli.update.findMissingBinary")(function* (
  repository: string,
  release: Release,
  platform: string
) {
  const version = release.tag_name.slice(1)
  const unknown: MissingCliBinary = {
    version,
    platform,
    build: "unknown",
    url: `${repository}/releases/tag/${release.tag_name}`,
  }
  return yield* Effect.tryPromise(async (signal) => {
    const timeout = AbortSignal.any([signal, AbortSignal.timeout(10_000)])
    const commit = await fetch(
      kilnGitRepositoryApiUrl(repository, `commits/${release.tag_name}`),
      {
        headers: { ...githubHeaders, Accept: "application/vnd.github.sha" },
        signal: timeout,
      }
    )
    const sha = commit.ok ? (await commit.text()).trim() : ""
    if (!/^[a-f\d]{40}$/u.test(sha)) return unknown
    const workflow = isKilnNightlyVersion(version)
      ? "nightly-release.yml"
      : "stable-release.yml"
    const response = await fetch(
      kilnGitRepositoryApiUrl(
        repository,
        `actions/workflows/${workflow}/runs?head_sha=${sha}&per_page=1`
      ),
      { headers: githubHeaders, signal: timeout }
    )
    if (!response.ok) return unknown
    const [run] = Schema.decodeUnknownSync(workflowRunsSchema)(
      await response.json()
    ).workflow_runs
    if (!run?.html_url.startsWith(`${repository}/actions/runs/`)) return unknown
    if (run.status !== "completed") {
      return { ...unknown, build: "running", url: run.html_url } as const
    }
    // A build that succeeded has uploaded its CLI since the list was read.
    return run.conclusion === "success"
      ? unknown
      : ({ ...unknown, build: "failed", url: run.html_url } as const)
  }).pipe(Effect.orElseSucceed(() => unknown))
})

function platformName(platform: string, arch: string): string {
  const os = platform === "win32" ? "windows" : platform
  if (
    !(arch === "x64" || arch === "arm64") ||
    !["linux", "darwin", "windows"].includes(os) ||
    (os === "windows" && arch !== "x64")
  ) {
    throw commandError({
      code: "cli_update_unavailable",
      message: `No Kiln CLI is published for ${platform}/${arch}.`,
    })
  }
  return `${os}-${arch}`
}

function binaryName(release: Release, platform: string): string {
  return `kiln-${release.tag_name}-${platform}${platform.startsWith("windows") ? ".exe" : ""}`
}

function selectBinary(
  release: Release,
  repository: string,
  platform: string
): Asset {
  const name = binaryName(release, platform)
  const asset = release.assets.find((candidate) => candidate.name === name)
  if (!asset) throw failed(`Release ${release.tag_name} does not have ${name}.`)
  if (!asset.digest || !/^sha256:[a-f\d]{64}$/u.test(asset.digest)) {
    throw failed("GitHub did not provide a SHA-256 digest for the CLI binary.")
  }
  if (
    !Number.isSafeInteger(asset.size) ||
    asset.size <= 0 ||
    asset.size > maximumBinarySize
  ) {
    throw failed("The CLI binary has an invalid download size.")
  }
  const expectedUrl = `${repository}/releases/download/${release.tag_name}/${name}`
  if (asset.browser_download_url !== expectedUrl) {
    throw failed(
      "The CLI asset does not belong to this distribution's release."
    )
  }
  return asset
}

const downloadBinary = Effect.fn("cli.update.downloadBinary")(function* (
  asset: Asset,
  destination: string,
  version: string,
  progress: (step: CliUpdateStep) => void
) {
  const downloadFailed = (cause: unknown, detail?: string) => {
    const reason =
      detail ??
      (timedOut(cause)
        ? "The download didn't finish within 5 minutes."
        : undefined)
    return commandError({
      cause,
      code: "cli_update_download_failed",
      message: `Could not download Kiln CLI ${version}; the installed CLI was not changed.`,
      retryable: true,
      ...(reason ? { detail: reason } : {}),
    })
  }
  const report = (received: number) =>
    progress({ step: "downloading", version, received, total: asset.size })
  // Aborting the request also fails a read of its body that is waiting, as
  // when the update is cancelled.
  const request = new AbortController()
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(300_000)])
  yield* Effect.acquireUseRelease(
    updateOperation(() => open(destination, "wx", 0o700)),
    (file) =>
      Effect.gen(function* () {
        const response = yield* Effect.tryPromise({
          try: () => fetch(asset.browser_download_url, { signal }),
          catch: (cause) => downloadFailed(cause),
        })
        if (!response.ok || !response.body) {
          return yield* downloadFailed(
            undefined,
            `GitHub answered HTTP ${response.status}.`
          )
        }
        const reader = response.body.getReader()
        const digest = createHash("sha256")
        let bytes = 0
        while (true) {
          const next = yield* Effect.tryPromise({
            try: () => reader.read(),
            catch: (cause) => downloadFailed(cause),
          })
          if (next.done) break
          bytes += next.value.byteLength
          if (bytes > asset.size) {
            return yield* downloadFailed(
              undefined,
              "The download was larger than GitHub said it would be."
            )
          }
          digest.update(next.value)
          yield* writeAll(file, next.value)
          report(bytes)
        }
        if (
          bytes !== asset.size ||
          `sha256:${digest.digest("hex")}` !== asset.digest
        ) {
          return yield* downloadFailed(
            undefined,
            "The download failed its SHA-256 or size check."
          )
        }
        yield* updateOperation(() => file.sync())
      }),
    (file) => updateOperation(() => file.close())
  ).pipe(Effect.ensuring(Effect.sync(() => request.abort())))
})

const writeAll = Effect.fnUntraced(function* (
  file: FileHandle,
  chunk: Uint8Array
) {
  let offset = 0
  while (offset < chunk.byteLength) {
    const { bytesWritten } = yield* updateOperation(() =>
      file.write(chunk, offset, chunk.byteLength - offset)
    )
    if (!bytesWritten) return yield* failed("CLI download write stalled.")
    offset += bytesWritten
  }
})

const replaceBinary = Effect.fn("cli.update.replaceBinary")(
  function* (staged: string, target: string, platform: NodeJS.Platform) {
    if (platform !== "win32") {
      yield* updateOperation(() => rename(staged, target))
      return
    }
    // Windows can move the running image aside, but cannot overwrite/delete it.
    // Keep it until the next update, when the previous process has exited.
    const backup = `${target}.old`
    yield* updateOperation(() =>
      rm(backup, { force: true, maxRetries: 25, retryDelay: 200 })
    )
    yield* windowsRename(target, backup)
    yield* windowsRename(staged, target).pipe(
      Effect.catch((cause) =>
        Effect.gen(function* () {
          yield* windowsRename(backup, target)
          return yield* cause
        })
      )
    )
  },
  // Cancellation must not leave the Windows two-rename transaction halfway through.
  Effect.uninterruptible
)

// Windows briefly locks an executable that was just written or run (antivirus
// scans, a process still exiting), failing renames until it lets go.
function windowsRename(from: string, to: string) {
  return updateOperation(() => rename(from, to)).pipe(
    Effect.retry({
      schedule: Schedule.spaced("200 millis"),
      times: 25,
      while: (error) => {
        const code = (error.cause as NodeJS.ErrnoException | undefined)?.code
        return code === "EBUSY" || code === "EPERM" || code === "EACCES"
      },
    })
  )
}

function isStandaloneCliBinary(entrypointPath: string): boolean {
  const normalizedPath = entrypointPath.replaceAll("\\", "/").toLowerCase()
  return (
    normalizedPath.startsWith("/$bunfs/") ||
    normalizedPath.startsWith("b:/~bun/")
  )
}

const verifyBinary = Effect.fnUntraced(function* (
  path: string,
  version: string
) {
  const { stdout } = yield* Effect.tryPromise({
    try: (signal) =>
      execFileAsync(path, ["--version"], {
        signal,
        timeout: 15_000,
        windowsHide: true,
      }),
    catch: (cause) =>
      commandError({
        cause,
        code: "cli_update_failed",
        message: `The downloaded Kiln CLI ${version} didn't run; the installed CLI was not changed.`,
      }),
  })
  if (stdout.trim() !== `kiln ${version}`) {
    return yield* failed(
      `The downloaded Kiln CLI didn't report version ${version}; the installed CLI was not changed.`
    )
  }
})
