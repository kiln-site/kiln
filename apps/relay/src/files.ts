import {
  chmod,
  chown,
  cp,
  link,
  lstat,
  mkdir,
  open,
  opendir,
  readFile,
  realpath,
  rename,
  rm,
  rmdir,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises"
import {
  constants as fsConstants,
  createReadStream,
  createWriteStream,
} from "node:fs"
import type { Dir, Dirent } from "node:fs"
import type { FileHandle } from "node:fs/promises"
import {
  basename,
  dirname,
  extname,
  join,
  relative,
  resolve,
  sep,
} from "node:path"
import { createHash, randomUUID } from "node:crypto"
import {
  createGunzip,
  createGzip,
  gzip,
  gunzip,
  constants as zlibConstants,
} from "node:zlib"
import { promisify } from "node:util"
import { pipeline } from "node:stream/promises"
import { Effect, Result, Stream } from "effect"
import { openPromise, type Entry, type ZipFile } from "yauzl"
import {
  extract as createTarExtractor,
  pack as createTarPack,
  type ExtractEvents,
  type Header as TarHeaders,
} from "tar-stream"
import ZipStream from "zip-stream"

import type {
  RelayDirectoryPage,
  RelayDirectoryPageInput,
  RelayDirectorySizes,
  RelayDirectorySizesInput,
  RelayFileContent,
  RelayFileEntry,
  RelayFileMutationInput,
  RelayFileMutationResult,
  RelayFileSearchPage,
  RelayFileSearchPageInput,
  RelayFileTree,
  RelayIconReadResult,
  RelaySaveFileInput,
} from "@workspace/contracts"
import {
  formatSnbt,
  parseSnbt,
  relayFileUnarchiveSuffix,
  relayIconMaxBytes,
  sniffIconImage,
} from "@workspace/contracts"

import type { RelayConfig, RelayInstanceConfig } from "./config.js"

// The directory files are served from, relative to the driver's root: a
// server's, or an app's data directory.
export type FileRoot = Pick<RelayInstanceConfig, "directory" | "id">
import { directoryApparentSizeEffect } from "./disk-usage.js"
import { RelayFilesystemError } from "./effect/errors.js"
import {
  ensuringPromise,
  forkPromise,
  promiseEffect,
  tapPromiseError,
} from "./effect/promise.js"
import { decodeNbt, encodeNbt } from "./nbt.js"
import type { FilesystemCapacity } from "./relay-capacity.js"

const MAX_FILE_BYTES = 2 * 1024 * 1024
const MAX_FINGERPRINT_BYTES = 8 * 1024 * 1024
const MAX_TREE_ITEMS = 5_000
const MAX_TREE_DEPTH = 10
const MAX_ARCHIVE_ITEMS = 50_000
const FILE_SCAN_PAGE_BYTES = 192 * 1024
const FILE_DIRECTORY_PAGE_ITEMS = 128
const FILE_SEARCH_PAGE_ITEMS = 512
const FILE_SEARCH_PAGE_VISITS = 8_192
const FILE_SCAN_SESSION_TTL_MS = 2 * 60_000
const FILE_SCAN_MAX_SESSIONS = 256
const FILE_DIRECTORY_SIZE_CACHE_TTL_MS = 30_000
const FILE_DIRECTORY_SIZE_CACHE_MAX_ENTRIES = 4_096
const FILE_DIRECTORY_SIZE_MAX_SCANS = 4
const FILE_DIRECTORY_SIZE_MAX_PENDING = 512
export const MAX_TRANSFER_BYTES = 20 * 1024 * 1024 * 1024
const gunzipAsync = promisify(gunzip)
const gzipAsync = promisify(gzip)

export class FilesystemDriver {
  readonly #config: RelayConfig
  readonly #directoryScans = new Map<string, DirectoryScan>()
  readonly #directorySizeCache = new Map<string, DirectorySizeCacheEntry>()
  readonly #directorySizeEpochs = new Map<string, number>()
  readonly #directorySizeQueue: Array<DirectorySizeScan> = []
  readonly #directorySizeScans = new Set<string>()
  readonly #activeDirectorySizeScans = new Map<string, DirectorySizeScan>()
  readonly #directorySizeRescans = new Map<string, DirectorySizeScan>()
  readonly #searchScans = new Map<string, SearchScan>()
  readonly #saveInPlace: boolean
  #openingDirectoryScans = 0

  constructor(
    config: RelayConfig,
    options: {
      // Overwrite saved files rather than replace them with a new copy.
      saveInPlace?: boolean
    } = {}
  ) {
    this.#config = config
    this.#saveInPlace = options.saveInPlace ?? false
  }

  /** What this driver's shared scan and cursor limits hold right now. */
  capacity(): FilesystemCapacity {
    return {
      directorySizeScans: this.#activeDirectorySizeScans.size,
      directorySizePending: this.#directorySizeQueue.length,
      directoryCursors: this.#directoryScans.size + this.#openingDirectoryScans,
      searchCursors: this.#searchScans.size,
    }
  }

  tree(instance: FileRoot) {
    return Effect.gen({ self: this }, function* () {
      const root = yield* this.#instanceRoot(instance)
      const modifiedAt: Record<string, number> = {}
      const paths: Array<string> = []
      const sizes: Record<string, number> = {}
      let truncated = false

      const visit = (
        directory: string,
        depth: number
      ): Effect.Effect<number, RelayFilesystemError> =>
        Effect.gen(function* () {
          if (paths.length >= MAX_TREE_ITEMS || depth > MAX_TREE_DEPTH) {
            truncated = true
            return 0
          }

          const entries = yield* filesystemOperation(
            "tree.readDirectory",
            async () => {
              const values: Array<Dirent> = []
              for await (const entry of await opendir(directory)) {
                if (!supportedDirectoryEntry(entry)) continue
                if (values.length >= MAX_TREE_ITEMS - paths.length) {
                  truncated = true
                  break
                }
                values.push(entry)
              }
              return values
            }
          )
          entries.sort((left, right) => {
            if (left.isDirectory() !== right.isDirectory()) {
              return left.isDirectory() ? -1 : 1
            }
            return left.name.localeCompare(right.name)
          })

          const metadata = yield* Effect.forEach(
            entries,
            (entry) =>
              filesystemOperation("tree.stat", () =>
                lstat(join(directory, entry.name))
              ),
            { concurrency: 16 }
          )

          let directorySize = 0
          for (const [index, entry] of entries.entries()) {
            if (paths.length >= MAX_TREE_ITEMS) {
              truncated = true
              break
            }
            const absolute = join(directory, entry.name)
            const path = relative(root, absolute).split(sep).join("/")
            if (entry.isDirectory()) {
              const directoryPath = `${path}/`
              paths.push(directoryPath)
              modifiedAt[directoryPath] = metadata[index]?.mtimeMs ?? 0
              const size = yield* visit(absolute, depth + 1)
              sizes[directoryPath] = size
              directorySize += size
            } else if (
              entry.isSymbolicLink() &&
              (yield* linksToDirectory(root, absolute))
            ) {
              // Listed like the paged index, but not walked: links can loop.
              const directoryPath = `${path}/`
              paths.push(directoryPath)
              modifiedAt[directoryPath] = metadata[index]?.mtimeMs ?? 0
              sizes[directoryPath] = 0
            } else if (entry.isFile() || entry.isSymbolicLink()) {
              paths.push(path)
              modifiedAt[path] = metadata[index]?.mtimeMs ?? 0
              const size = metadata[index]?.size ?? 0
              sizes[path] = size
              directorySize += size
            }
          }
          return directorySize
        })

      sizes[""] = yield* visit(root, 0)
      return {
        instanceId: instance.id,
        modifiedAt,
        paths,
        sizes,
        total: paths.length,
        truncated,
      } satisfies RelayFileTree
    }).pipe(Effect.withSpan("relay.files.tree"))
  }

  directory(instance: FileRoot, input: RelayDirectoryPageInput) {
    return Effect.gen({ self: this }, function* () {
      yield* Effect.annotateCurrentSpan(
        "kiln.files.continued",
        Boolean(input.cursor)
      )
      const root = yield* this.#instanceRoot(instance)
      const requestedDirectory = normalizeDirectoryPath(input.path)
      let scan: DirectoryScan

      if (input.cursor) {
        const existing = this.#directoryScans.get(input.cursor)
        if (
          !existing ||
          existing.instanceId !== instance.id ||
          existing.directory !== requestedDirectory
        ) {
          return yield* filesystemFailure(
            "invalid_path",
            "directory.cursor",
            "Directory scan expired; refresh the directory to continue"
          )
        }
        scan = existing
      } else {
        if (!this.#reserveDirectoryScan()) {
          return yield* filesystemFailure(
            "io_error",
            "directory.open",
            "Too many active directory scans; retry shortly"
          )
        }
        scan = yield* Effect.gen({ self: this }, function* () {
          const absolute = yield* resolveInstanceDirectory(
            root,
            requestedDirectory
          )
          const handle = yield* filesystemOperation("directory.open", () =>
            opendir(absolute)
          )
          const opened: DirectoryScan = {
            busy: false,
            directory: requestedDirectory,
            expires: null,
            handle,
            id: randomUUID(),
            instanceId: instance.id,
            pending: null,
            root,
          }
          this.#directoryScans.set(opened.id, opened)
          this.#armDirectoryScan(opened)
          return opened
        }).pipe(
          Effect.withSpan("relay.files.directory.open"),
          Effect.ensuring(
            Effect.sync(() => {
              this.#openingDirectoryScans -= 1
            })
          )
        )
      }

      if (scan.busy) {
        return yield* filesystemFailure(
          "io_error",
          "directory.cursor",
          "Directory scan is already being read"
        )
      }
      scan.busy = true
      this.#armDirectoryScan(scan)

      return yield* Effect.gen(function* () {
        const { complete, entries } = yield* filesystemOperation(
          "directory.read",
          () => readDirectoryScanEntries(scan)
        ).pipe(Effect.withSpan("relay.files.directory.read"))
        const resolved = yield* filesystemOperation("directory.read", () =>
          resolveDirectoryScanEntries(scan, entries)
        ).pipe(Effect.withSpan("relay.files.directory.stat"))
        yield* Effect.annotateCurrentSpan({
          "kiln.files.entries": resolved.length,
          "kiln.files.has_more": !complete,
        })
        return {
          cursor: complete ? null : scan.id,
          directory: scan.directory,
          entries: resolved,
          instanceId: scan.instanceId,
        } satisfies RelayDirectoryPage
      }).pipe(
        Effect.tap((page) =>
          Effect.sync(() => {
            if (!page.cursor) this.#finishDirectoryScan(scan)
          })
        ),
        Effect.ensuring(
          Effect.sync(() => {
            scan.busy = false
          })
        )
      )
    }).pipe(Effect.withSpan("relay.files.directory"))
  }

  directorySizes(instance: FileRoot, input: RelayDirectorySizesInput) {
    return Effect.gen({ self: this }, function* () {
      const root = yield* this.#instanceRoot(instance)
      const paths = [...new Set(input.paths.map(normalizeDirectoryPath))]
      if (paths.some((path) => !path)) {
        return yield* filesystemFailure(
          "invalid_path",
          "directorySizes.path",
          "Select a directory below the instance root"
        )
      }
      yield* Effect.forEach(
        paths,
        (path) => validateRelativePath(path.replace(/\/$/u, "")),
        { concurrency: 16, discard: true }
      )
      const resolvedDirectories = yield* Effect.forEach(
        paths,
        (path) =>
          resolveInstanceDirectory(root, path).pipe(
            Effect.map((absolute) => ({ absolute, path })),
            Effect.catch(() => Effect.succeed(null))
          ),
        { concurrency: 16 }
      )
      const directories = resolvedDirectories.filter(
        (directory) => directory !== null
      )
      const now = Date.now()
      const pending: Array<string> = []
      const sizes: Record<string, number> = {}

      for (const directory of directories) {
        const key = directorySizeCacheKey(instance.id, directory.path)
        const cached = this.#directorySizeCache.get(key)
        if (cached && cached.size !== null) {
          sizes[directory.path] = cached.size
        }
        if (!cached || cached.expiresAt <= now) {
          const queued = this.#queueDirectorySizeScan({
            ...directory,
            epoch: this.#directorySizeEpoch(instance.id),
            instanceId: instance.id,
            key,
          })
          if (queued) pending.push(directory.path)
        }
      }

      return {
        instanceId: instance.id,
        pending,
        sizes,
      } satisfies RelayDirectorySizes
    }).pipe(Effect.withSpan("relay.files.directorySizes"))
  }

  search(instance: FileRoot, input: RelayFileSearchPageInput) {
    return Effect.gen({ self: this }, function* () {
      const root = yield* this.#instanceRoot(instance)
      const query = input.query.trim()
      let scan: SearchScan

      if (input.cursor) {
        const existing = this.#searchScans.get(input.cursor)
        if (
          !existing ||
          existing.instanceId !== instance.id ||
          existing.query !== query
        ) {
          return yield* filesystemFailure(
            "invalid_path",
            "search.cursor",
            "File search expired; run the search again"
          )
        }
        scan = existing
      } else {
        if (this.#searchScans.size >= FILE_SCAN_MAX_SESSIONS) {
          return yield* filesystemFailure(
            "io_error",
            "search.open",
            "Too many active file searches; retry shortly"
          )
        }
        scan = {
          active: null,
          busy: false,
          expires: null,
          id: randomUUID(),
          instanceId: instance.id,
          pending: null,
          query,
          queryLower: query.toLowerCase(),
          queue: [{ absolute: root, directory: "" }],
          root,
        }
        this.#searchScans.set(scan.id, scan)
      }

      if (scan.busy) {
        return yield* filesystemFailure(
          "io_error",
          "search.cursor",
          "File search is already being read"
        )
      }
      scan.busy = true
      this.#armSearchScan(scan)

      return yield* filesystemOperation("search.read", () =>
        readSearchScanPage(scan)
      ).pipe(
        Effect.tap((page) =>
          Effect.sync(() => {
            if (!page.cursor) this.#finishSearchScan(scan)
          })
        ),
        Effect.ensuring(
          Effect.sync(() => {
            scan.busy = false
          })
        )
      )
    }).pipe(Effect.withSpan("relay.files.search"))
  }

  entry(instance: FileRoot, requestedPath: string) {
    return Effect.gen({ self: this }, function* () {
      yield* validateRelativePath(requestedPath.replace(/\/$/u, ""))
      const root = yield* this.#instanceRoot(instance)
      const absolute = yield* filesystemOperation("stat.resolve", () =>
        realpath(resolve(root, requestedPath))
      )
      yield* ensureContained(root, absolute)
      const metadata = yield* filesystemOperation("stat.read", () =>
        lstat(absolute)
      )
      if (!metadata.isDirectory() && !metadata.isFile()) {
        return yield* filesystemFailure(
          "unsupported_file",
          "stat",
          "Path is not a regular file or directory"
        )
      }
      const kind = metadata.isDirectory() ? "directory" : "file"
      return {
        kind,
        modifiedAt: metadata.mtimeMs,
        path:
          kind === "directory"
            ? normalizeDirectoryPath(requestedPath)
            : requestedPath,
        size: kind === "directory" ? null : metadata.size,
      } satisfies RelayFileEntry
    }).pipe(Effect.withSpan("relay.files.stat"))
  }

  read(instance: FileRoot, requestedPath: string) {
    return Effect.gen({ self: this }, function* () {
      const path = yield* this.#existingFile(instance, requestedPath)
      const metadata = yield* filesystemOperation("read.stat", () => stat(path))
      yield* Effect.annotateCurrentSpan("kiln.files.bytes", metadata.size)
      if (metadata.size > MAX_FILE_BYTES) {
        return yield* filesystemFailure(
          "file_too_large",
          "read",
          `Files larger than ${MAX_FILE_BYTES} bytes cannot be edited`
        )
      }
      const lowerPath = requestedPath.toLowerCase()
      const compressed = lowerPath.endsWith(".log.gz")
      if (lowerPath.endsWith(".gz") && !compressed) {
        return yield* filesystemFailure(
          "unsupported_file",
          "read",
          "Only Minecraft .log.gz archives can be previewed"
        )
      }

      const source = yield* filesystemOperation("read.contents", () =>
        readFile(path)
      )

      if (isBinaryNbtPath(lowerPath)) {
        const nbtSource = isGzip(source)
          ? yield* Effect.tryPromise({
              try: () =>
                gunzipAsync(source, { maxOutputLength: MAX_FILE_BYTES }),
              catch: (cause) =>
                makeFilesystemError(
                  "invalid_nbt",
                  "read.nbt.decompress",
                  `The NBT file is invalid or expands beyond ${MAX_FILE_BYTES} bytes`,
                  cause
                ),
            })
          : source
        const parsed = tryDecodeNbt(nbtSource)
        if (parsed) {
          return {
            instanceId: instance.id,
            path: requestedPath,
            content: formatSnbt(parsed.tag),
            size: metadata.size,
            decodedSize: nbtSource.byteLength,
            encoding: isGzip(source) ? "nbt-gzip" : "nbt",
            readOnly: false,
            modifiedAt: metadata.mtime.toISOString(),
          } satisfies RelayFileContent
        }

        const rawText = decodeUtf8(nbtSource)
        if (rawText !== null && looksLikeSnbt(rawText)) {
          return {
            instanceId: instance.id,
            path: requestedPath,
            content: rawText,
            size: metadata.size,
            decodedSize: nbtSource.byteLength,
            encoding: isGzip(source) ? "snbt-gzip" : "snbt",
            readOnly: false,
            modifiedAt: metadata.mtime.toISOString(),
          } satisfies RelayFileContent
        }
      }

      const decoded = compressed
        ? yield* Effect.tryPromise({
            try: () => gunzipAsync(source, { maxOutputLength: MAX_FILE_BYTES }),
            catch: (cause) =>
              makeFilesystemError(
                "invalid_gzip",
                "read.decompress",
                `The archived log is invalid or expands beyond ${MAX_FILE_BYTES} bytes`,
                cause
              ),
          })
        : source
      const content = yield* Effect.try({
        try: () => new TextDecoder("utf-8", { fatal: true }).decode(decoded),
        catch: (cause) =>
          makeFilesystemError(
            "unsupported_file",
            "read.decode",
            "This file is binary and cannot be previewed as text",
            cause
          ),
      })

      return {
        instanceId: instance.id,
        path: requestedPath,
        content,
        size: metadata.size,
        decodedSize: decoded.byteLength,
        encoding: lowerPath.endsWith(".snbt")
          ? "snbt"
          : compressed
            ? "gzip"
            : "utf8",
        readOnly: compressed,
        modifiedAt: metadata.mtime.toISOString(),
      } satisfies RelayFileContent
    }).pipe(Effect.withSpan("relay.files.read"))
  }

  /**
   * An image's bytes for an icon, or null when no file is at the path. A
   * file that isn't an image is refused, so nothing else can be read this
   * way.
   */
  readIcon(instance: FileRoot, requestedPath: string) {
    return Effect.gen({ self: this }, function* () {
      const path = yield* this.#existingFile(instance, requestedPath).pipe(
        Effect.catchIf(
          (error) => isMissingFile(error.cause),
          () => Effect.succeed(null)
        )
      )
      if (path === null) return null
      const read = yield* Effect.acquireUseRelease(
        filesystemOperation("icon.open", () =>
          open(
            path,
            fsConstants.O_RDONLY |
              fsConstants.O_NOFOLLOW |
              fsConstants.O_NONBLOCK
          )
        ),
        (handle) =>
          filesystemOperation("icon.read", async () => {
            const metadata = await handle.stat()
            if (!metadata.isFile()) return null
            // One byte past the limit tells a file that's too large.
            const buffer = Buffer.alloc(relayIconMaxBytes + 1)
            let size = 0
            while (size < buffer.length) {
              const { bytesRead } = await handle.read(
                buffer,
                size,
                buffer.length - size,
                size
              )
              if (bytesRead === 0) break
              size += bytesRead
            }
            return {
              bytes: buffer.subarray(0, size),
              modifiedAt: metadata.mtimeMs,
            }
          }),
        (handle) => Effect.tryPromise(() => handle.close()).pipe(Effect.ignore)
      )
      if (!read) {
        return yield* filesystemFailure(
          "not_a_file",
          "icon",
          "Path is not a file"
        )
      }
      if (read.bytes.byteLength > relayIconMaxBytes) {
        return yield* filesystemFailure(
          "file_too_large",
          "icon",
          `Icons must be at most ${relayIconMaxBytes / 1024} KiB`
        )
      }
      if (!sniffIconImage(read.bytes)) {
        return yield* filesystemFailure(
          "unsupported_file",
          "icon",
          "This file isn't a PNG, JPEG, GIF, WebP, ICO, or SVG image"
        )
      }
      return {
        contentBase64: read.bytes.toString("base64"),
        modifiedAt: Math.trunc(read.modifiedAt),
        size: read.bytes.byteLength,
      } satisfies RelayIconReadResult
    }).pipe(Effect.withSpan("relay.files.readIcon"))
  }

  write(instance: FileRoot, requestedPath: string, input: RelaySaveFileInput) {
    return Effect.gen({ self: this }, function* () {
      if (requestedPath.toLowerCase().endsWith(".log.gz")) {
        return yield* filesystemFailure(
          "read_only",
          "write",
          "Archived logs are read-only"
        )
      }
      // A file that isn't there yet is created, unless whoever saves it
      // expects one they read.
      const path = yield* this.#existingFile(instance, requestedPath).pipe(
        Effect.catchIf(
          (error) =>
            error.code === "not_found" &&
            input.expectedModifiedAt === undefined,
          () => Effect.succeed(null)
        )
      )
      if (path === null) {
        return yield* this.#createFile(instance, requestedPath, input)
      }
      const metadata = yield* filesystemOperation("write.stat", () =>
        stat(path)
      )
      if (
        input.expectedModifiedAt &&
        metadata.mtime.toISOString() !== input.expectedModifiedAt
      ) {
        return yield* filesystemFailure(
          "file_changed",
          "write",
          "The file changed on disk after it was opened"
        )
      }

      const lowerPath = requestedPath.toLowerCase()
      const current = yield* filesystemOperation("write.read", () =>
        readFile(path)
      )
      const encoded = yield* prepareFileWrite(
        lowerPath,
        current,
        input.content,
        input.force ?? false
      )

      if (this.#saveInPlace) {
        // The file itself changes, as nano and VS Code save, so its hard
        // links and containers that bind-mount it see the new content, and
        // it keeps its owner and mode.
        yield* Effect.acquireUseRelease(
          filesystemOperation("write.open", () =>
            open(
              path,
              fsConstants.O_WRONLY |
                fsConstants.O_TRUNC |
                fsConstants.O_NOFOLLOW
            )
          ),
          (file) =>
            filesystemOperation("write.inPlace", async () => {
              await file.writeFile(encoded)
              await file.sync()
            }),
          (file) => closeHandleEffect(file, "write.close")
        ).pipe(Effect.uninterruptible)
        return yield* this.read(instance, requestedPath)
      }
      // A copy replaces the file at once, so a crash never leaves it half
      // written.
      const temporary = `${path}.hearth-${process.pid}-${randomUUID()}`
      return yield* Effect.acquireUseRelease(
        filesystemOperation("write.temporary", async () => {
          await writeFile(temporary, encoded)
          // The copy replacing the file keeps its owner and mode. The Relay
          // usually runs as root, so it would otherwise hand host and server
          // files to root, and the umask would narrow their mode.
          if (process.getuid?.() === 0) {
            await chown(temporary, metadata.uid, metadata.gid)
          }
          await chmod(temporary, metadata.mode)
        }),
        () =>
          filesystemOperation("write.replace", () =>
            rename(temporary, path)
          ).pipe(
            Effect.uninterruptible,
            Effect.flatMap(() => this.read(instance, requestedPath))
          ),
        () => cleanupPathEffect(temporary)
      )
    }).pipe(
      Effect.tap(() =>
        Effect.sync(() => this.#invalidateDirectorySizes(instance.id))
      ),
      Effect.withSpan("relay.files.write")
    )
  }

  withDownload<TResult, TError, TRequirements>(
    instance: FileRoot,
    requestedPath: string,
    use: (download: {
      file: FileHandle
      modifiedAt: string
      name: string
      size: number
    }) => Effect.Effect<TResult, TError, TRequirements>
  ) {
    return Effect.gen({ self: this }, function* () {
      yield* requireLinuxDescriptorAnchoring()
      yield* validateRelativePath(requestedPath)
      const root = yield* this.#instanceRoot(instance)
      const candidate = resolve(root, requestedPath)
      yield* ensureContained(root, candidate)

      return yield* Effect.acquireUseRelease(
        filesystemOperation("download.open", () =>
          open(candidate, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW)
        ),
        (file) =>
          Effect.gen(function* () {
            const actual = yield* filesystemOperation(
              "download.resolveDescriptor",
              () => realpath(fileDescriptorPath(file))
            )
            yield* ensureContained(root, actual)
            const metadata = yield* filesystemOperation(
              "download.statDescriptor",
              () => file.stat()
            )
            if (!metadata.isFile()) {
              return yield* filesystemFailure(
                "not_a_file",
                "download",
                "Path is not a file"
              )
            }
            if (metadata.size > MAX_TRANSFER_BYTES) {
              return yield* filesystemFailure(
                "file_too_large",
                "download",
                "Download exceeds the 20 GiB transfer limit"
              )
            }
            return yield* use({
              file,
              modifiedAt: metadata.mtime.toISOString(),
              name: basename(candidate),
              size: metadata.size,
            })
          }),
        (file) => closeHandleEffect(file, "download.close")
      )
    }).pipe(Effect.withSpan("relay.files.download"))
  }

  withArchiveDownload<TResult, TError, TRequirements>(
    instance: FileRoot,
    requestedPaths: ReadonlyArray<string>,
    use: (
      entries: ReadonlyArray<ArchiveDownloadEntry>
    ) => Effect.Effect<TResult, TError, TRequirements>
  ) {
    return Effect.gen({ self: this }, function* () {
      yield* requireLinuxDescriptorAnchoring()
      const root = yield* this.#instanceRoot(instance)
      const paths = distinctMutationPaths(requestedPaths)
      if (!paths.length) {
        return yield* filesystemFailure(
          "invalid_path",
          "download.archive",
          "Select files to download"
        )
      }
      const entries = yield* collectArchiveEntries(root, paths)
      return yield* use(entries)
    }).pipe(Effect.withSpan("relay.files.downloadArchive"))
  }

  upload<E = never>(
    instance: FileRoot,
    requestedPath: string,
    source: AsyncIterable<Uint8Array>,
    authorizeCommit: () => boolean = () => true,
    /**
     * Replace the file only if it's unchanged: its modification time in whole
     * milliseconds still matches, or null for a file that must not exist.
     * Otherwise the upload fails with `file_changed`.
     */
    unchangedSince?: number | null,
    /**
     * Runs the commit, which puts the received file in place, so it can wait
     * for the root's other writers without holding them up while it streams.
     */
    inCommit: (
      commit: Effect.Effect<void, RelayFilesystemError>
    ) => Effect.Effect<void, RelayFilesystemError | E> = (commit) => commit
  ) {
    return Effect.gen({ self: this }, function* () {
      yield* requireLinuxDescriptorAnchoring()
      yield* validateRelativePath(requestedPath)
      const root = yield* this.#instanceRoot(instance)
      const segments = requestedPath
        .split("/")
        .filter((segment) => segment && segment !== ".")
      const name = segments.at(-1)
      if (!name) {
        return yield* filesystemFailure(
          "invalid_path",
          "upload",
          "Invalid relative path"
        )
      }
      return yield* Effect.scoped(
        openParentPath(root, segments.slice(0, -1), "upload").pipe(
          Effect.flatMap((parentHandle) =>
            uploadIntoParent(
              root,
              parentHandle,
              name,
              requestedPath,
              source,
              authorizeCommit,
              unchangedSince,
              inCommit
            )
          )
        )
      )
    }).pipe(
      Effect.tap(() =>
        Effect.sync(() => this.#invalidateDirectorySizes(instance.id))
      ),
      Effect.withSpan("relay.files.upload")
    )
  }

  /**
   * Packs `paths` under a root, or the whole root when there are none, into
   * a gzipped tar at `destination`, a path outside every file root. Ends
   * with the archive's size, SHA-256, and how many entries it holds.
   */
  packTransferArchive(
    instance: FileRoot,
    paths: ReadonlyArray<string>,
    destination: string
  ) {
    return Effect.gen({ self: this }, function* () {
      yield* requireLinuxDescriptorAnchoring()
      const root = yield* this.#instanceRoot(instance)
      const selected = paths.length
        ? distinctMutationPaths(paths)
        : yield* rootChildNames(root)
      const entries = yield* collectArchiveEntries(root, selected)
      let completed = false
      return yield* filesystemOperation("transfer.pack", (signal) =>
        writeTransferArchive(root, destination, entries, signal)
      ).pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            completed = true
          })
        ),
        Effect.ensuring(
          Effect.suspend(() =>
            completed ? Effect.void : cleanupPathEffect(destination)
          )
        )
      )
    }).pipe(Effect.withSpan("relay.files.packTransfer"))
  }

  /**
   * Installs a transfer archive at `requestedPath` under a root: a folder
   * that must be missing or empty, or the root itself when it's empty. The
   * archive is checked whole before anything is written, and what was
   * written is removed if installing fails. New files keep their modes and
   * belong to the root's owner.
   */
  installTransferArchive(
    instance: FileRoot,
    requestedPath: string,
    archive: string
  ) {
    return Effect.gen({ self: this }, function* () {
      yield* requireLinuxDescriptorAnchoring()
      const root = yield* this.#instanceRoot(instance)
      const normalizedPath = requestedPath.replace(/\/+$/u, "")
      if (normalizedPath) yield* validateRelativePath(normalizedPath)
      const owner = yield* filesystemOperation("transfer.statRoot", () =>
        stat(root)
      )
      const discarded = join(this.#config.dataDirectory, "transfer-discards")
      yield* filesystemOperation("transfer.install", (signal) =>
        installTransferTree({
          archive,
          discarded,
          owner,
          path: normalizedPath,
          root,
          signal,
        })
      )
    }).pipe(
      Effect.tap(() =>
        Effect.sync(() => this.#invalidateDirectorySizes(instance.id))
      ),
      Effect.withSpan("relay.files.installTransfer")
    )
  }

  mutate(instance: FileRoot, input: RelayFileMutationInput) {
    return Effect.gen({ self: this }, function* () {
      const root = yield* this.#instanceRoot(instance)

      if (input.operation === "rename") {
        yield* requireLinuxDescriptorAnchoring()
        const source = yield* existingMutationEntry(root, input.path)
        const requestedDestination = input.destination.replace(/\/+$/u, "")
        yield* validateRelativePath(requestedDestination)
        const segments = requestedDestination
          .split("/")
          .filter((segment) => segment && segment !== ".")
        const name = segments.at(-1)
        if (!name) {
          return yield* filesystemFailure(
            "invalid_path",
            "mutation",
            "Invalid relative path"
          )
        }
        if (
          source.kind === "directory" &&
          segments.join("/").startsWith(`${relative(root, source.absolute)}/`)
        ) {
          return yield* filesystemFailure(
            "invalid_path",
            "mutation",
            "A folder cannot be moved into itself"
          )
        }
        // Moves may target folders that do not exist yet; create them in place.
        yield* Effect.scoped(
          openParentPath(root, segments.slice(0, -1), "mutation").pipe(
            Effect.flatMap((parentHandle) => {
              const destination = resolve(
                fileDescriptorPath(parentHandle),
                name
              )
              return requireMissingDestination(destination).pipe(
                Effect.andThen(
                  filesystemOperation("mutation.rename", () =>
                    rename(source.absolute, destination)
                  )
                )
              )
            })
          )
        )
      }

      if (input.operation === "mkdir") {
        yield* requireLinuxDescriptorAnchoring()
        const requested = input.path.replace(/\/+$/u, "")
        yield* validateRelativePath(requested)
        const segments = requested
          .split("/")
          .filter((segment) => segment && segment !== ".")
        const name = segments.at(-1)
        if (!name) {
          return yield* filesystemFailure(
            "invalid_path",
            "mutation",
            "Invalid relative path"
          )
        }
        yield* Effect.scoped(
          Effect.gen(function* () {
            const parent = yield* openParentPath(
              root,
              segments.slice(0, -1),
              "mutation"
            )
            const existing = yield* optionalFileMetadata(
              resolve(fileDescriptorPath(parent), name)
            )
            if (existing && !existing.isDirectory()) {
              return yield* filesystemFailure(
                "target_exists",
                "mutation",
                "Something other than a folder is at this path"
              )
            }
            // Its folders are made, or opened, as an upload's are.
            yield* openParentPath(root, segments, "mutation")
          })
        )
      }

      if (input.operation === "delete") {
        // Every path is found before any is deleted, so one that's missing,
        // a folder's inside one also named included, or a folder that isn't
        // empty, deletes nothing.
        const named = [
          ...new Set(input.paths.map((path) => path.replace(/\/+$/u, ""))),
        ]
        yield* Effect.forEach(
          named,
          (path) => existingMutationEntry(root, path),
          { concurrency: 4, discard: true }
        )
        const entries = yield* Effect.forEach(
          distinctMutationPaths(input.paths),
          (path) => existingMutationEntry(root, path),
          { concurrency: 4 }
        )
        const whole = input.recursive ?? true
        if (!whole) {
          yield* Effect.forEach(
            entries.filter((entry) => entry.kind === "directory"),
            (entry) =>
              Effect.acquireUseRelease(
                filesystemOperation("mutation.inspect", () =>
                  opendir(entry.absolute)
                ),
                (folder) =>
                  filesystemOperation("mutation.inspect", () =>
                    folder.read()
                  ).pipe(
                    Effect.flatMap((first) =>
                      first === null
                        ? Effect.void
                        : Effect.fail(folderNotEmpty())
                    )
                  ),
                (folder) => closeDirectoryEffect(folder).pipe(Effect.ignore)
              ),
            { concurrency: 4, discard: true }
          )
        }
        // Each is deleted through its folder, opened again from the top
        // without following links and held open, so a folder above it
        // replaced since, as by a link, can't lead the deletion out.
        yield* requireLinuxDescriptorAnchoring()
        yield* Effect.forEach(
          distinctMutationPaths(input.paths).map(
            (path, index) => [path, entries[index]!] as const
          ),
          ([path, entry]) =>
            Effect.scoped(
              Effect.gen(function* () {
                const segments = path
                  .split("/")
                  .filter((segment) => segment && segment !== ".")
                const parent = yield* openParentPath(
                  root,
                  segments.slice(0, -1),
                  "mutation",
                  { create: false }
                )
                const target = resolve(
                  fileDescriptorPath(parent),
                  segments.at(-1)!
                )
                const now = yield* filesystemOperation(
                  "mutation.statSource",
                  () => lstat(target)
                )
                if (now.isSymbolicLink()) {
                  return yield* filesystemFailure(
                    "unsupported_file",
                    "mutation",
                    "Symbolic links cannot be changed with file actions"
                  )
                }
                if (whole) {
                  return yield* filesystemOperation("mutation.delete", () =>
                    rm(target, { recursive: true })
                  )
                }
                if (entry.kind === "file") {
                  // Only a file, though a folder took its place since.
                  return yield* filesystemOperation("mutation.delete", () =>
                    unlink(target)
                  )
                }
                // Still only while it's empty, whatever was put in it since.
                return yield* filesystemOperation("mutation.delete", () =>
                  rmdir(target)
                ).pipe(
                  Effect.catchIf(
                    (error) => isFolderNotEmpty(error.cause),
                    () => Effect.fail(folderNotEmpty())
                  )
                )
              })
            ),
          { concurrency: 4, discard: true }
        )
      }

      if (input.operation === "duplicate") {
        const paths = distinctMutationPaths(input.paths)
        yield* Effect.forEach(
          paths,
          (path) =>
            Effect.gen(function* () {
              const source = yield* existingMutationEntry(root, path)
              const destination = yield* availableDuplicatePath(root, path)
              yield* filesystemOperation("mutation.duplicate", () =>
                cp(source.absolute, destination, {
                  errorOnExist: true,
                  force: false,
                  recursive: source.kind === "directory",
                })
              )
            }),
          { concurrency: 2, discard: true }
        )
      }

      if (input.operation === "archive") {
        const destination = yield* mutationDestination(root, input.destination)
        yield* requireMissingDestination(destination)
        const entries = yield* collectArchiveEntries(
          root,
          distinctMutationPaths(input.paths)
        )
        let completed = false
        yield* filesystemOperation("mutation.archive", (signal) =>
          writeZipArchive(destination, entries, signal)
        ).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              completed = true
            })
          ),
          Effect.ensuring(
            Effect.suspend(() =>
              completed ? Effect.void : cleanupPathEffect(destination)
            )
          )
        )
      }

      if (input.operation === "unarchive") {
        const archiveSuffix = relayFileUnarchiveSuffix(input.path)
        if (!archiveSuffix) {
          return yield* filesystemFailure(
            "unsupported_archive",
            "mutation.unarchive",
            "Only ZIP and compressed TAR archives can be unarchived"
          )
        }
        const source = yield* existingMutationEntry(root, input.path)
        if (source.kind !== "file") {
          return yield* filesystemFailure(
            "unsupported_archive",
            "mutation.unarchive",
            "Only ZIP and compressed TAR files can be unarchived"
          )
        }
        const requestedDestination = yield* mutationDestination(
          root,
          input.destination
        )
        let destination: string | null = null
        let completed = false
        yield* filesystemOperation("mutation.unarchive", async (signal) => {
          const onDestinationCreated = (createdDestination: string) => {
            destination = createdDestination
          }
          if (archiveSuffix === ".zip") {
            await extractZipArchive(
              source.absolute,
              requestedDestination,
              signal,
              onDestinationCreated
            )
          } else {
            await extractTarGzArchive(
              source.absolute,
              requestedDestination,
              signal,
              onDestinationCreated
            )
          }
        }).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              completed = true
            })
          ),
          Effect.ensuring(
            Effect.suspend(() => {
              if (completed || !destination) return Effect.void
              return cleanupExtractionEffect(destination)
            })
          )
        )
      }

      return { mutated: true } satisfies RelayFileMutationResult
    }).pipe(
      Effect.tap(() =>
        Effect.sync(() => this.#invalidateDirectorySizes(instance.id))
      ),
      Effect.withSpan("relay.files.mutate")
    )
  }

  #directorySizeEpoch(instanceId: string) {
    return this.#directorySizeEpochs.get(instanceId) ?? 0
  }

  #invalidateDirectorySizes(instanceId: string) {
    const epoch = this.#directorySizeEpoch(instanceId) + 1
    this.#directorySizeEpochs.set(instanceId, epoch)
    const prefix = `${instanceId}\0`
    for (const key of this.#directorySizeCache.keys()) {
      if (key.startsWith(prefix)) this.#directorySizeCache.delete(key)
    }
    for (let index = this.#directorySizeQueue.length - 1; index >= 0; index--) {
      const scan = this.#directorySizeQueue[index]
      if (!scan || scan.instanceId !== instanceId) continue
      this.#directorySizeQueue.splice(index, 1)
      this.#directorySizeScans.delete(scan.key)
    }
    for (const scan of this.#activeDirectorySizeScans.values()) {
      if (scan.instanceId !== instanceId) continue
      this.#directorySizeRescans.set(scan.key, { ...scan, epoch })
    }
  }

  #queueDirectorySizeScan(scan: DirectorySizeScan) {
    if (this.#directorySizeScans.has(scan.key)) {
      const active = this.#activeDirectorySizeScans.get(scan.key)
      if (active && active.epoch !== scan.epoch) {
        this.#directorySizeRescans.set(scan.key, scan)
      }
      return true
    }
    if (this.#directorySizeScans.size >= FILE_DIRECTORY_SIZE_MAX_PENDING) {
      return false
    }
    this.#directorySizeScans.add(scan.key)
    this.#directorySizeQueue.push(scan)
    this.#drainDirectorySizeQueue()
    return true
  }

  #drainDirectorySizeQueue() {
    while (
      this.#activeDirectorySizeScans.size < FILE_DIRECTORY_SIZE_MAX_SCANS &&
      this.#directorySizeQueue.length
    ) {
      const scan = this.#directorySizeQueue.shift()
      if (!scan) return
      this.#activeDirectorySizeScans.set(scan.key, scan)
      Effect.runFork(
        directoryApparentSizeEffect(scan.absolute).pipe(
          Effect.tap((size) =>
            Effect.sync(() => this.#cacheDirectorySize(scan, size))
          ),
          Effect.catch(() =>
            Effect.sync(() => this.#cacheDirectorySize(scan, null))
          ),
          Effect.ensuring(
            Effect.sync(() => {
              const rescan = this.#directorySizeRescans.get(scan.key)
              this.#directorySizeRescans.delete(scan.key)
              this.#activeDirectorySizeScans.delete(scan.key)
              this.#directorySizeScans.delete(scan.key)
              if (rescan) this.#queueDirectorySizeScan(rescan)
              this.#drainDirectorySizeQueue()
            })
          )
        )
      )
    }
  }

  #cacheDirectorySize(scan: DirectorySizeScan, size: number | null) {
    if (scan.epoch !== this.#directorySizeEpoch(scan.instanceId)) return
    this.#directorySizeCache.delete(scan.key)
    this.#directorySizeCache.set(scan.key, {
      expiresAt: Date.now() + FILE_DIRECTORY_SIZE_CACHE_TTL_MS,
      size,
    })
    while (
      this.#directorySizeCache.size > FILE_DIRECTORY_SIZE_CACHE_MAX_ENTRIES
    ) {
      const oldest = this.#directorySizeCache.keys().next().value
      if (oldest === undefined) break
      this.#directorySizeCache.delete(oldest)
    }
  }

  resolveFile(instance: FileRoot, requestedPath: string) {
    return this.#existingFile(instance, requestedPath)
  }

  /**
   * A file's Git blob ID, as Git hashes its content, and its modification
   * time in whole milliseconds; null when it doesn't exist or isn't a
   * regular file. Files over 8 MiB aren't hashed.
   */
  fingerprint(instance: FileRoot, requestedPath: string) {
    return this.#existingFile(instance, requestedPath).pipe(
      Effect.flatMap((path) =>
        filesystemOperation("fingerprint.read", async () => {
          const metadata = await stat(path)
          const content =
            metadata.size > MAX_FINGERPRINT_BYTES ? null : await readFile(path)
          return {
            blob: content
              ? createHash("sha1")
                  .update(`blob ${content.byteLength}\0`)
                  .update(content)
                  .digest("hex")
              : null,
            modifiedAt: Math.floor(metadata.mtimeMs),
          }
        })
      ),
      Effect.catchIf(
        (error) => error.code === "not_a_file" || isMissingFile(error.cause),
        () => Effect.succeed(null)
      ),
      Effect.withSpan("relay.files.fingerprint")
    )
  }

  // A new file, put in place as an upload is, folders it needs and all, and
  // only if nothing took its name meanwhile.
  #createFile(
    instance: FileRoot,
    requestedPath: string,
    input: RelaySaveFileInput
  ) {
    return Effect.gen({ self: this }, function* () {
      const encoded = yield* prepareFileWrite(
        requestedPath.toLowerCase(),
        Buffer.alloc(0),
        input.content,
        input.force ?? false
      )
      yield* this.upload(
        instance,
        requestedPath,
        (async function* () {
          yield encoded
        })(),
        () => true,
        null
      )
      return yield* this.read(instance, requestedPath)
    })
  }

  #existingFile(instance: FileRoot, requestedPath: string) {
    return Effect.gen({ self: this }, function* () {
      yield* validateRelativePath(requestedPath)
      const root = yield* this.#instanceRoot(instance)
      const candidate = yield* filesystemOperation("path.resolveFile", () =>
        realpath(resolve(root, requestedPath))
      )
      yield* ensureContained(root, candidate)
      const metadata = yield* filesystemOperation("path.statFile", () =>
        lstat(candidate)
      )
      if (!metadata.isFile()) {
        return yield* filesystemFailure(
          "not_a_file",
          "path",
          "Path is not a file"
        )
      }
      return candidate
    })
  }

  /**
   * Disk a copy of the whole root takes, as its archive or unpacked,
   * walking it as a transfer packs it, so each name of a file linked more
   * than once counts. Each entry is rounded up to a filesystem block, with
   * room for its archive header, which bounds both the archive and the
   * unpacked files; a sliver more covers compression and large files'
   * filesystem metadata.
   */
  rootBytes(instance: FileRoot) {
    return Effect.gen({ self: this }, function* () {
      const root = yield* this.#instanceRoot(instance)
      const entries = yield* collectArchiveEntries(
        root,
        yield* rootChildNames(root)
      )
      const bytes = entries.reduce(
        (total, entry) =>
          total +
          TAR_BLOCK_BYTES +
          Math.max(
            Math.ceil(entry.size / FILESYSTEM_BLOCK_BYTES),
            entry.kind === "file" ? 0 : 1
          ) *
            FILESYSTEM_BLOCK_BYTES,
        TAR_BLOCK_BYTES * 2
      )
      return bytes + Math.ceil(bytes / 1024)
    }).pipe(Effect.withSpan("relay.files.rootBytes"))
  }

  #instanceRoot(instance: FileRoot) {
    const config = this.#config
    return Effect.gen(function* () {
      const configuredRoot = yield* filesystemOperation(
        "path.resolveConfiguredRoot",
        () => realpath(config.rootDirectory)
      )
      const root = yield* filesystemOperation("path.resolveInstanceRoot", () =>
        realpath(resolve(configuredRoot, instance.directory))
      )
      yield* ensureContained(configuredRoot, root)
      return root
    })
  }

  #armDirectoryScan(scan: DirectoryScan) {
    if (scan.expires) clearTimeout(scan.expires)
    scan.expires = setTimeout(() => {
      this.#finishDirectoryScan(scan)
    }, FILE_SCAN_SESSION_TTL_MS)
    scan.expires.unref()
  }

  #finishDirectoryScan(scan: DirectoryScan) {
    if (scan.expires) clearTimeout(scan.expires)
    scan.expires = null
    this.#directoryScans.delete(scan.id)
    Effect.runFork(closeDirectoryEffect(scan.handle).pipe(Effect.ignore))
  }

  #reserveDirectoryScan() {
    if (
      this.#directoryScans.size + this.#openingDirectoryScans >=
      FILE_SCAN_MAX_SESSIONS
    ) {
      return false
    }
    this.#openingDirectoryScans += 1
    return true
  }

  #armSearchScan(scan: SearchScan) {
    if (scan.expires) clearTimeout(scan.expires)
    scan.expires = setTimeout(() => {
      this.#finishSearchScan(scan)
    }, FILE_SCAN_SESSION_TTL_MS)
    scan.expires.unref()
  }

  #finishSearchScan(scan: SearchScan) {
    if (scan.expires) clearTimeout(scan.expires)
    scan.expires = null
    this.#searchScans.delete(scan.id)
    if (scan.active) {
      Effect.runFork(
        closeDirectoryEffect(scan.active.handle).pipe(Effect.ignore)
      )
    }
    scan.active = null
  }
}

interface DirectoryScan {
  busy: boolean
  directory: string
  expires: ReturnType<typeof setTimeout> | null
  handle: Dir
  id: string
  instanceId: string
  pending: Dirent | null
  root: string
}

interface SearchDirectory {
  absolute: string
  directory: string
}

interface SearchScan {
  active: (SearchDirectory & { handle: Dir }) | null
  busy: boolean
  expires: ReturnType<typeof setTimeout> | null
  id: string
  instanceId: string
  pending: Dirent | null
  query: string
  queryLower: string
  queue: Array<SearchDirectory>
  root: string
}

interface DirectorySizeCacheEntry {
  expiresAt: number
  size: number | null
}

interface DirectorySizeScan {
  absolute: string
  epoch: number
  instanceId: string
  key: string
  path: string
}

function directorySizeCacheKey(instanceId: string, path: string) {
  return `${instanceId}\0${path}`
}

function normalizeDirectoryPath(path: string): string {
  const normalized = path.replace(/^\/+|\/+$/gu, "")
  return normalized ? `${normalized}/` : ""
}

function fileEntryPath(directory: string, entry: Dirent): string {
  const path = `${directory}${entry.name}`
  return entry.isDirectory() ? `${path}/` : path
}

function supportedDirectoryEntry(entry: Dirent): boolean {
  return entry.isDirectory() || entry.isFile() || entry.isSymbolicLink()
}

async function relayFileEntry(
  root: string,
  directory: string,
  entry: Dirent
): Promise<RelayFileEntry> {
  const name = `${directory}${entry.name}`
  const absolute = join(root, name)
  const metadata = await lstat(absolute)
  const kind =
    entry.isDirectory() ||
    (entry.isSymbolicLink() &&
      (await Effect.runPromise(linksToDirectory(root, absolute))))
      ? "directory"
      : "file"
  return {
    kind,
    modifiedAt: metadata.mtimeMs,
    path: kind === "directory" ? `${name}/` : name,
    size: kind === "directory" ? null : metadata.size,
  }
}

// Stat and directory reads follow links, so listings must agree: a link to a
// directory inside the root is listed as that directory. Links that leave the
// root or dangle stay files and fail when opened.
function linksToDirectory(root: string, absolute: string) {
  return filesystemOperation("link.resolve", async () => {
    const target = await realpath(absolute)
    if (target !== root && !target.startsWith(`${root}${sep}`)) return false
    return (await stat(target)).isDirectory()
  }).pipe(Effect.catch(() => Effect.succeed(false)))
}

function estimatedFileEntryBytes(path: string): number {
  return Buffer.byteLength(path) + 96
}

// A page of the scan's entries, stopping before one that would overflow it.
async function readDirectoryScanEntries(
  scan: DirectoryScan
): Promise<{ complete: boolean; entries: Array<Dirent> }> {
  const entries: Array<Dirent> = []
  let estimatedBytes = 0
  let complete = false

  while (entries.length < FILE_DIRECTORY_PAGE_ITEMS) {
    const entry = scan.pending ?? (await scan.handle.read())
    scan.pending = null
    if (!entry) {
      complete = true
      break
    }
    if (!supportedDirectoryEntry(entry)) continue
    const nextBytes = estimatedFileEntryBytes(
      fileEntryPath(scan.directory, entry)
    )
    if (
      entries.length > 0 &&
      estimatedBytes + nextBytes > FILE_SCAN_PAGE_BYTES
    ) {
      scan.pending = entry
      break
    }
    entries.push(entry)
    estimatedBytes += nextBytes
  }
  return { complete, entries }
}

async function resolveDirectoryScanEntries(
  scan: DirectoryScan,
  entries: ReadonlyArray<Dirent>
): Promise<Array<RelayFileEntry>> {
  const resolved: Array<RelayFileEntry> = []
  for (let offset = 0; offset < entries.length; offset += 16) {
    resolved.push(
      ...(await Promise.all(
        entries
          .slice(offset, offset + 16)
          .map((entry) => relayFileEntry(scan.root, scan.directory, entry))
      ))
    )
  }
  return resolved
}

async function readSearchScanPage(
  scan: SearchScan
): Promise<RelayFileSearchPage> {
  const entries: Array<RelayFileEntry> = []
  let estimatedBytes = 0
  let visits = 0

  while (
    entries.length < FILE_SEARCH_PAGE_ITEMS &&
    visits < FILE_SEARCH_PAGE_VISITS
  ) {
    if (!scan.active) {
      const next = scan.queue.shift()
      if (!next) break
      scan.active = { ...next, handle: await opendir(next.absolute) }
    }

    const entry = scan.pending ?? (await scan.active.handle.read())
    scan.pending = null
    if (!entry) {
      await Effect.runPromise(closeDirectoryEffect(scan.active.handle))
      scan.active = null
      continue
    }
    if (!supportedDirectoryEntry(entry)) continue
    visits += 1

    const path = fileEntryPath(scan.active.directory, entry)
    const matches = path.toLowerCase().includes(scan.queryLower)

    const nextBytes = estimatedFileEntryBytes(path)
    if (
      matches &&
      entries.length > 0 &&
      estimatedBytes + nextBytes > FILE_SCAN_PAGE_BYTES
    ) {
      scan.pending = entry
      break
    }
    if (entry.isDirectory()) {
      scan.queue.push({
        absolute: join(scan.root, path.replace(/\/$/u, "")),
        directory: path,
      })
    }
    if (matches) {
      entries.push(
        await relayFileEntry(scan.root, scan.active.directory, entry)
      )
      estimatedBytes += nextBytes
    }
  }

  const complete = !scan.active && scan.queue.length === 0
  return {
    cursor: complete ? null : scan.id,
    entries,
    instanceId: scan.instanceId,
    query: scan.query,
  }
}

function closeDirectoryEffect(handle: Dir) {
  return Effect.tryPromise({
    try: () => handle.close(),
    catch: (cause) => cause,
  }).pipe(
    Effect.catchIf(
      (cause) =>
        Boolean(
          cause &&
          typeof cause === "object" &&
          "code" in cause &&
          cause.code === "ERR_DIR_CLOSED"
        ),
      () => Effect.void
    )
  )
}

function resolveInstanceDirectory(root: string, directory: string) {
  return Effect.gen(function* () {
    const requested = directory.replace(/\/$/u, "")
    if (requested) yield* validateRelativePath(requested)
    const candidate = requested
      ? yield* filesystemOperation("directory.resolve", () =>
          realpath(resolve(root, requested))
        )
      : root
    yield* ensureContained(root, candidate)
    const metadata = yield* filesystemOperation("directory.stat", () =>
      lstat(candidate)
    )
    if (!metadata.isDirectory()) {
      return yield* filesystemFailure(
        "not_a_directory",
        "directory",
        "Path is not a directory"
      )
    }
    return candidate
  })
}

function fileDescriptorPath(file: FileHandle): string {
  return `/proc/self/fd/${file.fd}`
}

// Opens each parent directory without following symlinks, creating any
// that's missing unless `create` is false, when one missing isn't found.
const openParentPath = Effect.fn("relay.files.openParentPath")(function* (
  root: string,
  segments: ReadonlyArray<string>,
  operation: "mutation" | "upload",
  options: { readonly create: boolean } = { create: true }
) {
  let parentHandle = yield* Effect.acquireRelease(
    filesystemOperation(`${operation}.openRoot`, () =>
      open(
        root,
        fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW
      )
    ),
    (handle) => closeHandleEffect(handle, `${operation}.closeRoot`)
  )

  for (const segment of segments) {
    const child = resolve(fileDescriptorPath(parentHandle), segment)
    const existing = yield* optionalFileMetadata(child)
    if (!existing && !options.create) {
      return yield* filesystemFailure(
        "not_found",
        operation,
        "A parent path does not exist"
      )
    }
    if (!existing) {
      yield* filesystemOperation(`${operation}.createParent`, () =>
        mkdir(child, { mode: 0o755 })
      ).pipe(
        Effect.catchIf(
          (cause) => isAlreadyExists(cause.cause),
          () => Effect.void
        )
      )
    }
    const metadata = yield* filesystemOperation(`${operation}.statParent`, () =>
      lstat(child)
    )
    if (metadata.isSymbolicLink() || !metadata.isDirectory()) {
      return yield* filesystemFailure(
        "not_a_directory",
        operation,
        "A parent path is not a directory"
      )
    }
    const childHandle = yield* Effect.acquireRelease(
      filesystemOperation(`${operation}.openParent`, () =>
        open(
          child,
          fsConstants.O_RDONLY |
            fsConstants.O_DIRECTORY |
            fsConstants.O_NOFOLLOW
        )
      ),
      (handle) => closeHandleEffect(handle, `${operation}.closeParent`)
    )
    const resolvedChild = yield* filesystemOperation(
      `${operation}.resolveParentDescriptor`,
      () => realpath(fileDescriptorPath(childHandle))
    )
    yield* ensureContained(root, resolvedChild)
    parentHandle = childHandle
  }

  return parentHandle
})

const uploadIntoParent = Effect.fn("relay.files.uploadIntoParent")(function* <
  E,
>(
  root: string,
  parentHandle: FileHandle,
  name: string,
  requestedPath: string,
  source: AsyncIterable<Uint8Array>,
  authorizeCommit: () => boolean,
  unchangedSince: number | null | undefined,
  inCommit: (
    commit: Effect.Effect<void, RelayFilesystemError>
  ) => Effect.Effect<void, RelayFilesystemError | E>
) {
  const anchoredParent = fileDescriptorPath(parentHandle)
  const resolvedParent = yield* filesystemOperation(
    "upload.resolveParentDescriptor",
    () => realpath(anchoredParent)
  )
  yield* ensureContained(root, resolvedParent)
  const target = resolve(anchoredParent, name)
  const existing = yield* optionalFileMetadata(target)
  if (existing && !existing.isFile()) {
    return yield* filesystemFailure(
      "not_a_file",
      "upload",
      "Path is not a file"
    )
  }
  const mode = existing ? existing.mode & 0o777 : 0o644
  const temporary = resolve(anchoredParent, `.kiln-upload-${randomUUID()}`)
  let size = 0
  const digest = createHash("sha256")

  yield* Effect.acquireUseRelease(
    filesystemOperation("upload.openTemporary", () =>
      open(temporary, "wx", mode)
    ),
    (file) =>
      Effect.gen(function* () {
        yield* Stream.fromAsyncIterable(source, (cause) =>
          systemFilesystemFailure("read_failed", "upload.read", cause)
        ).pipe(
          Stream.runForEach((chunk) =>
            Effect.gen(function* () {
              size += chunk.byteLength
              if (size > MAX_TRANSFER_BYTES) {
                return yield* filesystemFailure(
                  "file_too_large",
                  "upload",
                  "Upload exceeds the 20 GiB transfer limit"
                )
              }
              digest.update(chunk)
              yield* writeFully(file, chunk, null)
            })
          )
        )
        if (existing) {
          // A replacement keeps the file's owner and mode, as saving does: a
          // root Relay would otherwise hand the file to root, and the umask
          // would narrow its mode.
          yield* filesystemOperation("upload.keepOwnership", async () => {
            if (process.getuid?.() === 0) {
              await file.chown(existing.uid, existing.gid)
            }
            await file.chmod(existing.mode & 0o7777)
          })
        }
        yield* filesystemOperation("upload.sync", () => file.sync()).pipe(
          Effect.uninterruptible
        )
        yield* inCommit(
          Effect.gen(function* () {
            const currentParent = yield* filesystemOperation(
              "upload.verifyParent",
              () => realpath(anchoredParent)
            )
            yield* ensureContained(root, currentParent)
            if (!authorizeCommit()) {
              return yield* filesystemFailure(
                "io_error",
                "upload.authorizeCommit",
                "Upload authorization changed before commit"
              )
            }
            if (unchangedSince === null) {
              // Linking fails if the file appeared meanwhile, so nothing the
              // instance created is replaced.
              yield* filesystemOperation("upload.create", () =>
                link(temporary, target)
              ).pipe(
                Effect.catchIf(
                  (error) => isAlreadyExists(error.cause),
                  () => uploadChangedFailure()
                ),
                Effect.uninterruptible
              )
              return
            }
            if (unchangedSince !== undefined) {
              // POSIX has no compare-and-swap rename. Kiln's other writers
              // to the root wait for this one, so only the instance itself
              // can change the file between this check and the rename.
              const current = yield* optionalFileMetadata(target)
              if (!current || Math.floor(current.mtimeMs) !== unchangedSince) {
                return yield* uploadChangedFailure()
              }
            }
            yield* filesystemOperation("upload.replace", () =>
              rename(temporary, target)
            ).pipe(Effect.uninterruptible)
          })
        )
      }),
    (file) =>
      closeHandleEffect(file, "upload.closeTemporary").pipe(
        Effect.andThen(cleanupPathEffect(temporary))
      )
  )

  const metadata = yield* filesystemOperation("upload.stat", () => stat(target))
  return {
    modifiedAt: metadata.mtime.toISOString(),
    path: requestedPath,
    sha256: digest.digest("hex"),
    size,
  }
})

function uploadChangedFailure() {
  return filesystemFailure(
    "file_changed",
    "upload",
    "The file changed on disk before the upload finished"
  )
}

function requireLinuxDescriptorAnchoring() {
  return process.platform === "linux"
    ? Effect.void
    : filesystemFailure(
        "unsupported_platform",
        "path",
        "Secure direct file transfers require a Linux Relay host"
      )
}

function writeFully(
  file: FileHandle,
  data: Uint8Array,
  position: number | null
) {
  const buffer = Buffer.from(data.buffer, data.byteOffset, data.byteLength)
  let written = 0

  const writeNext = (): Effect.Effect<void, RelayFilesystemError> =>
    Effect.suspend(() => {
      if (written >= buffer.length) return Effect.void
      return filesystemOperation("upload.write", () =>
        file.write(
          buffer,
          written,
          buffer.length - written,
          position === null ? null : position + written
        )
      ).pipe(
        // Let an in-flight driver write settle before a finalizer closes the
        // descriptor. Interruption is observed between chunks.
        Effect.uninterruptible,
        Effect.flatMap((result) => {
          if (result.bytesWritten <= 0) {
            return filesystemFailure(
              "write_incomplete",
              "upload.write",
              "Filesystem stopped before the complete upload chunk was written"
            )
          }
          written += result.bytesWritten
          return writeNext()
        })
      )
    })

  return writeNext()
}

function optionalFileMetadata(path: string) {
  return Effect.tryPromise({
    try: () => lstat(path),
    catch: (cause) => cause,
  }).pipe(
    Effect.catch((cause) =>
      isMissingFile(cause)
        ? Effect.succeed(null)
        : Effect.fail(
            systemFilesystemFailure("io_error", "upload.statTarget", cause)
          )
    )
  )
}

function filesystemOperation<TResult>(
  operation: string,
  run: (signal: AbortSignal) => Promise<TResult>
) {
  return Effect.tryPromise({
    try: run,
    catch: (cause) =>
      cause instanceof RelayFilesystemError
        ? cause
        : systemFilesystemError(operation, cause),
  })
}

// The system's errors name the Relay's own paths; the ones people can act on
// get a plain explanation instead.
function systemFilesystemError(operation: string, cause: unknown) {
  const code = (cause as NodeJS.ErrnoException | null)?.code
  if (code === "EACCES" || code === "EPERM") {
    return makeFilesystemError(
      "permission_denied",
      operation,
      "The Relay doesn't have permission to do this",
      cause
    )
  }
  if (code === "ENOENT") {
    return makeFilesystemError(
      "not_found",
      operation,
      "Nothing is at this path",
      cause
    )
  }
  if (code === "EROFS") {
    return makeFilesystemError(
      "read_only",
      operation,
      "This file system is read-only",
      cause
    )
  }
  return systemFilesystemFailure("io_error", operation, cause)
}

interface MutationEntry {
  absolute: string
  kind: "directory" | "file"
}

export interface ArchiveDownloadEntry extends MutationEntry {
  name: string
  size: number
}

const existingMutationEntry = Effect.fn("relay.files.existingMutationEntry")(
  function* (root: string, requestedPath: string) {
    const normalizedPath = requestedPath.replace(/\/+$/u, "")
    yield* validateRelativePath(normalizedPath)
    const candidate = resolve(root, normalizedPath)
    yield* ensureContained(root, candidate)
    const parent = yield* filesystemOperation("mutation.resolveParent", () =>
      realpath(dirname(candidate))
    )
    yield* ensureContained(root, parent)
    const anchoredCandidate = resolve(parent, basename(candidate))
    const metadata = yield* filesystemOperation("mutation.statSource", () =>
      lstat(anchoredCandidate)
    )
    if (metadata.isSymbolicLink()) {
      return yield* filesystemFailure(
        "unsupported_file",
        "mutation",
        "Symbolic links cannot be changed with file actions"
      )
    }
    if (!metadata.isDirectory() && !metadata.isFile()) {
      return yield* filesystemFailure(
        "unsupported_file",
        "mutation",
        "Only files and directories can be changed"
      )
    }
    const actual = yield* filesystemOperation("mutation.resolveSource", () =>
      realpath(anchoredCandidate)
    )
    yield* ensureContained(root, actual)
    return {
      absolute: actual,
      kind: metadata.isDirectory() ? "directory" : "file",
    } satisfies MutationEntry
  }
)

const mutationDestination = Effect.fn("relay.files.mutationDestination")(
  function* (root: string, requestedPath: string) {
    const normalizedPath = requestedPath.replace(/\/+$/u, "")
    yield* validateRelativePath(normalizedPath)
    const destination = resolve(root, normalizedPath)
    yield* ensureContained(root, destination)
    const parent = yield* filesystemOperation("mutation.resolveParent", () =>
      realpath(dirname(destination))
    )
    yield* ensureContained(root, parent)
    return resolve(parent, basename(destination))
  }
)

function requireMissingDestination(path: string) {
  return optionalFileMetadata(path).pipe(
    Effect.flatMap((metadata) =>
      metadata
        ? filesystemFailure(
            "target_exists",
            "mutation",
            "A file or directory already exists at the destination"
          )
        : Effect.void
    )
  )
}

function distinctMutationPaths(paths: ReadonlyArray<string>): Array<string> {
  const normalized = [
    ...new Set(paths.map((path) => path.replace(/\/+$/u, ""))),
  ]
    .filter(Boolean)
    .sort((left, right) => left.length - right.length)
  return normalized.filter(
    (path, index) =>
      !normalized
        .slice(0, index)
        .some((parent) => path.startsWith(`${parent}/`))
  )
}

const availableDuplicatePath = Effect.fn("relay.files.availableDuplicatePath")(
  function* (root: string, requestedPath: string) {
    const normalizedPath = requestedPath.replace(/\/+$/u, "")
    const extension = extname(normalizedPath)
    const stem = extension
      ? normalizedPath.slice(0, -extension.length)
      : normalizedPath
    for (let copy = 1; copy <= 1_000; copy += 1) {
      const suffix = copy === 1 ? " copy" : ` copy ${copy}`
      const candidate = resolve(root, `${stem}${suffix}${extension}`)
      yield* ensureContained(root, candidate)
      const metadata = yield* optionalFileMetadata(candidate)
      if (!metadata) return candidate
    }
    return yield* filesystemFailure(
      "target_exists",
      "mutation.duplicate",
      "Could not find an available duplicate name"
    )
  }
)

// A tar header and its records' unit, and the block size most
// filesystems allocate in.
const TAR_BLOCK_BYTES = 512
const FILESYSTEM_BLOCK_BYTES = 4096

function rootChildNames(root: string) {
  return filesystemOperation("transfer.listRoot", async () => {
    const names: Array<string> = []
    for await (const child of await opendir(root)) {
      names.push(child.name)
    }
    return names.sort((left, right) => left.localeCompare(right))
  })
}

const collectArchiveEntries = Effect.fn("relay.files.collectArchiveEntries")(
  function* (root: string, requestedPaths: ReadonlyArray<string>) {
    const entries: Array<ArchiveDownloadEntry> = []
    let totalSize = 0

    const visit = (
      entry: MutationEntry,
      name: string
    ): Effect.Effect<void, RelayFilesystemError> =>
      Effect.gen(function* () {
        const metadata = yield* filesystemOperation("archive.stat", () =>
          stat(entry.absolute)
        )
        if (entries.length >= MAX_ARCHIVE_ITEMS) {
          return yield* filesystemFailure(
            "archive_too_large",
            "mutation.archive",
            `Archives cannot contain more than ${MAX_ARCHIVE_ITEMS.toLocaleString("en-US")} entries`
          )
        }
        if (entry.kind === "file") {
          totalSize += metadata.size
          if (totalSize > MAX_TRANSFER_BYTES) {
            return yield* filesystemFailure(
              "archive_too_large",
              "mutation.archive",
              "Archive contents exceed the 20 GiB transfer limit"
            )
          }
        }
        entries.push({ ...entry, name, size: metadata.size })
        if (entry.kind === "file") return
        const children = yield* filesystemOperation(
          "archive.readDirectory",
          async () => {
            const values = []
            for await (const child of await opendir(entry.absolute))
              values.push(child)
            return values.sort((left, right) =>
              left.name.localeCompare(right.name)
            )
          }
        )
        yield* Effect.forEach(
          children,
          (child) =>
            existingMutationEntry(
              root,
              relative(root, resolve(entry.absolute, child.name))
            ).pipe(
              Effect.flatMap((resolved) =>
                visit(resolved, `${name}/${child.name}`)
              )
            ),
          { discard: true }
        )
      })

    for (const path of requestedPaths) {
      const entry = yield* existingMutationEntry(root, path)
      yield* visit(entry, basename(path))
    }
    return entries
  }
)

function writeZipArchive(
  destination: string,
  entries: ReadonlyArray<ArchiveDownloadEntry>,
  signal: AbortSignal
): Promise<void> {
  return new Promise((resolveArchive, reject) => {
    const archive = new ZipStream({
      forceZip64: entries.some((entry) => entry.size > 0xffffffff),
      zlib: { level: zlibConstants.Z_BEST_SPEED },
    })
    const output = createWriteStream(destination, { flags: "wx" })
    let activeSource: ReturnType<typeof createReadStream> | null = null
    let settled = false
    const cleanup = () => {
      signal.removeEventListener("abort", aborted)
      archive.off("error", failed)
      output.off("error", failed)
      output.off("close", finished)
      activeSource?.off("error", failed)
    }
    const finish = (cause?: Error) => {
      if (settled) return
      settled = true
      cleanup()
      if (cause) reject(cause)
      else resolveArchive()
    }
    const failed = (cause: Error) => {
      if (settled) return
      activeSource?.destroy()
      archive.destroy()
      output.destroy()
      finish(cause)
    }
    const finished = () => finish()
    const aborted = () => {
      archive.destroy()
      output.destroy()
      finish(new Error("Archive creation was cancelled"))
    }
    signal.addEventListener("abort", aborted, { once: true })
    archive.once("error", failed)
    output.once("error", failed)
    output.once("close", finished)
    archive.pipe(output)

    const append = (index: number) => {
      if (settled) return
      const entry = entries[index]
      if (!entry) {
        archive.finalize()
        return
      }
      if (entry.kind === "directory") {
        archive.entry(null, { name: `${entry.name}/` }, (cause) => {
          if (cause) failed(cause)
          else append(index + 1)
        })
        return
      }
      const source = createReadStream(entry.absolute)
      activeSource = source
      source.once("error", failed)
      archive.entry(source, { name: entry.name }, (cause) => {
        source.off("error", failed)
        activeSource = null
        if (cause) failed(cause)
        else append(index + 1)
      })
    }
    append(0)
  })
}

async function createAvailableUnarchiveDirectory(
  requestedDestination: string
): Promise<string> {
  for (let index = 0; index <= 1_000; index += 1) {
    const destination =
      index === 0 ? requestedDestination : `${requestedDestination} (${index})`
    const created = await Effect.runPromise(
      Effect.result(
        promiseEffect(() =>
          mkdir(destination, { mode: 0o700, recursive: false })
        )
      )
    )
    if (Result.isSuccess(created)) return destination
    if (isAlreadyExists(created.failure)) continue
    throw archiveExtractionError(
      "io_error",
      "Could not create the archive destination",
      created.failure
    )
  }
  throw archiveExtractionError(
    "target_exists",
    "Could not find an available folder name for the archive"
  )
}

async function extractZipArchive(
  source: string,
  requestedDestination: string,
  signal: AbortSignal,
  onDestinationCreated: (destination: string) => void
): Promise<void> {
  const zip = await archiveExtractionResult(
    openPromise(source, {
      autoClose: false,
      decodeStrings: true,
      lazyEntries: true,
      strictFileNames: true,
      validateEntrySizes: true,
    }),
    signal
  )
  return archiveExtractionResult(
    ensuringPromise(
      async () => {
        const entries: Array<Entry> = []
        const names = new Set<string>()
        let totalSize = 0
        for await (const entry of zip.eachEntry()) {
          if (signal.aborted) throw archiveExtractionCancelled()
          if (entries.length >= MAX_ARCHIVE_ITEMS) {
            throw archiveExtractionError(
              "archive_too_large",
              `Archives cannot contain more than ${MAX_ARCHIVE_ITEMS.toLocaleString("en-US")} entries`
            )
          }
          validateZipEntry(entry, names)
          totalSize += entry.uncompressedSize
          if (
            !Number.isSafeInteger(totalSize) ||
            totalSize > MAX_TRANSFER_BYTES
          ) {
            throw archiveExtractionError(
              "archive_too_large",
              "The archive expands beyond the 20 GiB transfer limit"
            )
          }
          entries.push(entry)
        }

        const singleEntry = entries.length === 1 ? entries[0] : undefined
        if (singleEntry && isRootFileEntry(singleEntry)) {
          await extractSingleZipEntry(
            zip,
            singleEntry,
            requestedDestination,
            signal,
            onDestinationCreated
          )
          return
        }

        const destination =
          await createAvailableUnarchiveDirectory(requestedDestination)
        onDestinationCreated(destination)
        for (const entry of entries) {
          if (signal.aborted) throw archiveExtractionCancelled()
          await extractZipEntry(zip, entry, destination, signal)
        }
      },
      () => zip.close()
    ),
    signal
  )
}

type TarEntry = ExtractEvents["entry"][1]

interface TarArchiveEntry {
  kind: "directory" | "file"
  mode: number
  name: string
  size: number
}

async function extractTarGzArchive(
  source: string,
  requestedDestination: string,
  signal: AbortSignal,
  onDestinationCreated: (destination: string) => void
): Promise<void> {
  // TAR has no central directory. Validate the complete stream before creating
  // user-visible output so a bad final entry cannot leave earlier files behind.
  // This intentionally trades a second gzip pass for atomic validation without
  // writing another full copy of the archive into a staging directory.
  const entries = await inspectTarGzArchive(source, signal)
  const singleEntry = entries.length === 1 ? entries[0] : undefined
  if (
    singleEntry &&
    singleEntry.kind === "file" &&
    !singleEntry.name.includes("/")
  ) {
    const destinationWithExtension = directUnarchiveDestination(
      requestedDestination,
      singleEntry.name
    )
    const { destination, file } = await createAvailableUnarchiveFile(
      destinationWithExtension,
      singleEntry.mode
    )
    onDestinationCreated(destination)
    const extracted = await Effect.runPromise(
      Effect.result(
        promiseEffect(() =>
          extractTarGzEntries(source, entries, signal, async (entry) => {
            await writeTarEntryToFile(entry, file, signal)
            await file.chmod(singleEntry.mode)
          })
        )
      )
    )
    const closed = await Effect.runPromise(
      Effect.result(promiseEffect(() => file.close()))
    )
    if (Result.isFailure(extracted)) {
      if (Result.isFailure(closed)) {
        await Effect.runPromise(
          Effect.logWarning(
            "Relay extracted-file cleanup failed after extraction failed",
            closed.failure
          )
        )
      }
      throw archiveExtractionCause(extracted.failure, signal)
    }
    if (Result.isFailure(closed)) {
      throw archiveExtractionError(
        "io_error",
        "Could not close the extracted file",
        closed.failure
      )
    }
    return
  }

  const destination =
    await createAvailableUnarchiveDirectory(requestedDestination)
  onDestinationCreated(destination)
  await extractTarGzEntries(source, entries, signal, (entry, inspected) =>
    extractTarEntry(entry, inspected, destination, signal)
  )
}

async function inspectTarGzArchive(
  source: string,
  signal: AbortSignal
): Promise<Array<TarArchiveEntry>> {
  const entries: Array<TarArchiveEntry> = []
  const names = new Set<string>()
  let totalSize = 0
  await consumeTarGzArchive(source, signal, async (entry) => {
    if (entries.length >= MAX_ARCHIVE_ITEMS) {
      throw archiveExtractionError(
        "archive_too_large",
        `Archives cannot contain more than ${MAX_ARCHIVE_ITEMS.toLocaleString("en-US")} entries`
      )
    }
    const inspected = validateTarEntry(entry.header, names)
    totalSize += inspected.size
    if (!Number.isSafeInteger(totalSize) || totalSize > MAX_TRANSFER_BYTES) {
      throw archiveExtractionError(
        "archive_too_large",
        "The archive expands beyond the 20 GiB transfer limit"
      )
    }
    entries.push(inspected)
    await drainTarEntry(entry, signal)
  })
  return entries
}

async function extractTarGzEntries(
  source: string,
  expectedEntries: ReadonlyArray<TarArchiveEntry>,
  signal: AbortSignal,
  extractEntry: (entry: TarEntry, inspected: TarArchiveEntry) => Promise<void>
): Promise<void> {
  const names = new Set<string>()
  let index = 0
  await consumeTarGzArchive(source, signal, async (entry) => {
    const inspected = validateTarEntry(entry.header, names)
    const expected = expectedEntries[index]
    if (!expected || !tarEntriesMatch(inspected, expected)) {
      throw archiveExtractionError(
        "archive_changed",
        "The archive changed while it was being extracted"
      )
    }
    index += 1
    await extractEntry(entry, inspected)
  })
  if (index !== expectedEntries.length) {
    throw archiveExtractionError(
      "archive_changed",
      "The archive changed while it was being extracted"
    )
  }
}

async function consumeTarGzArchive(
  source: string,
  signal: AbortSignal,
  visit: (entry: TarEntry) => Promise<void>
): Promise<void> {
  const extractor = createTarExtractor()
  const streamed = Effect.runPromise(
    Effect.result(
      promiseEffect(() =>
        pipeline(createReadStream(source), createGunzip(), extractor, {
          signal,
        })
      )
    )
  )
  const consumed = await Effect.runPromise(
    Effect.result(
      promiseEffect(async () => {
        for await (const entry of extractor) {
          if (signal.aborted) throw archiveExtractionCancelled()
          await visit(entry)
        }
      })
    )
  )
  if (Result.isFailure(consumed)) {
    extractor.destroy(archiveExtractionCause(consumed.failure, signal))
  }
  const completed = await streamed
  if (Result.isFailure(consumed)) {
    throw archiveExtractionCause(consumed.failure, signal)
  }
  if (Result.isFailure(completed)) {
    throw archiveExtractionCause(completed.failure, signal)
  }
}

function validateTarEntry(
  header: TarHeaders,
  names: Set<string>
): TarArchiveEntry {
  const type = header.type ?? "file"
  if (type !== "file" && type !== "contiguous-file" && type !== "directory") {
    throw archiveExtractionError(
      "unsupported_archive_entry",
      "The archive contains a link or special file"
    )
  }
  const kind = type === "directory" ? "directory" : "file"
  const name = validateArchiveEntryPath(
    header.name,
    kind === "directory",
    names
  )
  const size = header.size ?? 0
  if (!Number.isSafeInteger(size) || size < 0) {
    throw archiveExtractionError(
      "invalid_archive_size",
      "The archive contains an invalid entry size"
    )
  }
  return {
    kind,
    mode: kind === "directory" ? 0o700 : 0o600 | ((header.mode ?? 0) & 0o111),
    name,
    size,
  }
}

function tarEntriesMatch(
  left: TarArchiveEntry,
  right: TarArchiveEntry
): boolean {
  return (
    left.kind === right.kind &&
    left.mode === right.mode &&
    left.name === right.name &&
    left.size === right.size
  )
}

async function drainTarEntry(
  entry: TarEntry,
  signal: AbortSignal
): Promise<void> {
  for await (const _chunk of entry) {
    if (signal.aborted) throw archiveExtractionCancelled()
  }
}

async function writeTarEntryToFile(
  entry: TarEntry,
  file: FileHandle,
  signal: AbortSignal
): Promise<void> {
  let position = 0
  for await (const chunk of entry) {
    if (signal.aborted) throw archiveExtractionCancelled()
    if (!(chunk instanceof Uint8Array)) {
      throw archiveExtractionError(
        "invalid_archive_entry",
        "The archive entry contains non-binary data"
      )
    }
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    let offset = 0
    while (offset < buffer.length) {
      const written = await file.write(
        buffer,
        offset,
        buffer.length - offset,
        position
      )
      if (!written.bytesWritten) {
        throw archiveExtractionError(
          "io_error",
          "Filesystem stopped before the archive entry was completely written"
        )
      }
      offset += written.bytesWritten
      position += written.bytesWritten
    }
  }
  if (position !== (entry.header.size ?? 0)) {
    throw archiveExtractionError(
      "invalid_archive_size",
      "The archive entry ended before its declared size"
    )
  }
}

async function extractTarEntry(
  entry: TarEntry,
  inspected: TarArchiveEntry,
  root: string,
  signal: AbortSignal
): Promise<void> {
  const destination = resolve(root, inspected.name)
  requireExtractedPathContained(root, destination)
  if (inspected.kind === "directory") {
    await drainTarEntry(entry, signal)
    await mkdir(destination, { mode: inspected.mode, recursive: true })
    return
  }
  await mkdir(dirname(destination), { mode: 0o700, recursive: true })
  await pipeline(
    entry,
    createWriteStream(destination, { flags: "wx", mode: inspected.mode }),
    { signal }
  )
  await chmod(destination, inspected.mode)
}

async function createAvailableUnarchiveFile(
  requestedDestination: string,
  mode: number
): Promise<{ destination: string; file: FileHandle }> {
  const extension = extname(requestedDestination)
  const stem = extension
    ? requestedDestination.slice(0, -extension.length)
    : requestedDestination
  for (let index = 0; index <= 1_000; index += 1) {
    const destination =
      index === 0 ? requestedDestination : `${stem} (${index})${extension}`
    const created = await Effect.runPromise(
      Effect.result(promiseEffect(() => open(destination, "wx", mode)))
    )
    if (Result.isSuccess(created)) {
      return { destination, file: created.success }
    }
    if (isAlreadyExists(created.failure)) continue
    throw archiveExtractionError(
      "io_error",
      "Could not create the extracted file",
      created.failure
    )
  }
  throw archiveExtractionError(
    "target_exists",
    "Could not find an available file name for the archive"
  )
}

function isRootFileEntry(entry: Entry): boolean {
  return !entry.fileName.endsWith("/") && !entry.fileName.includes("/")
}

async function extractSingleZipEntry(
  zip: ZipFile,
  entry: Entry,
  requestedDestination: string,
  signal: AbortSignal,
  onDestinationCreated: (destination: string) => void
): Promise<void> {
  const destinationWithExtension = directUnarchiveDestination(
    requestedDestination,
    entry.fileName
  )
  const mode = zipEntryMode(entry)
  const extension = extname(destinationWithExtension)
  const stem = extension
    ? destinationWithExtension.slice(0, -extension.length)
    : destinationWithExtension
  for (let index = 0; index <= 1_000; index += 1) {
    const destination =
      index === 0 ? destinationWithExtension : `${stem} (${index})${extension}`
    const source = await zip.openReadStreamPromise(entry)
    const output = createWriteStream(destination, { flags: "wx", mode })
    let created = false
    output.once("open", () => {
      created = true
      onDestinationCreated(destination)
    })
    const extracted = await Effect.runPromise(
      Effect.result(
        promiseEffect(async () => {
          await pipeline(source, output, { signal })
          await chmod(destination, mode)
        })
      )
    )
    if (Result.isSuccess(extracted)) return
    if (!created && isAlreadyExists(extracted.failure)) continue
    throw archiveExtractionCause(extracted.failure, signal)
  }
  throw archiveExtractionError(
    "target_exists",
    "Could not find an available file name for the archive"
  )
}

function validateZipEntry(entry: Entry, names: Set<string>): void {
  const directory = entry.fileName.endsWith("/")
  validateArchiveEntryPath(entry.fileName, directory, names)
  if (
    !Number.isSafeInteger(entry.uncompressedSize) ||
    entry.uncompressedSize < 0 ||
    !Number.isSafeInteger(entry.compressedSize) ||
    entry.compressedSize < 0
  ) {
    throw archiveExtractionError(
      "invalid_archive_size",
      "The archive contains an invalid entry size"
    )
  }
  const unixMode = (entry.externalFileAttributes >>> 16) & 0xffff
  const fileType = unixMode & 0o170000
  if (
    fileType !== 0 &&
    fileType !== 0o100000 &&
    !(directory && fileType === 0o040000)
  ) {
    throw archiveExtractionError(
      "unsupported_archive_entry",
      "The archive contains a symbolic link or special file"
    )
  }
}

function validateArchiveEntryPath(
  fileName: string,
  directory: boolean,
  names: Set<string>
): string {
  const name = directory ? fileName.replace(/\/+$/u, "") : fileName
  const segments = name.split("/")
  if (
    !name ||
    fileName.includes("\\") ||
    fileName.includes("\0") ||
    fileName.startsWith("/") ||
    segments.some((segment) => !segment || segment === "." || segment === "..")
  ) {
    throw archiveExtractionError(
      "unsafe_archive_path",
      "The archive contains an unsafe path"
    )
  }
  if (names.has(name)) {
    throw archiveExtractionError(
      "duplicate_archive_path",
      "The archive contains duplicate paths"
    )
  }
  names.add(name)
  return name
}

async function extractZipEntry(
  zip: ZipFile,
  entry: Entry,
  root: string,
  signal: AbortSignal
): Promise<void> {
  const directory = entry.fileName.endsWith("/")
  const name = directory ? entry.fileName.slice(0, -1) : entry.fileName
  const destination = resolve(root, name)
  requireExtractedPathContained(root, destination)
  if (directory) {
    await mkdir(destination, { mode: 0o700, recursive: true })
    return
  }
  await mkdir(dirname(destination), { mode: 0o700, recursive: true })
  const source = await zip.openReadStreamPromise(entry)
  const mode = zipEntryMode(entry)
  await pipeline(
    source,
    createWriteStream(destination, { flags: "wx", mode }),
    {
      signal,
    }
  )
  await chmod(destination, mode)
}

function zipEntryMode(entry: Entry): number {
  const unixMode = (entry.externalFileAttributes >>> 16) & 0xffff
  return 0o600 | (unixMode & 0o111)
}

function requireExtractedPathContained(root: string, candidate: string): void {
  const normalizedRoot = resolve(root)
  const normalizedCandidate = resolve(candidate)
  if (
    normalizedCandidate !== normalizedRoot &&
    !normalizedCandidate.startsWith(`${normalizedRoot}${sep}`)
  ) {
    throw archiveExtractionError(
      "unsafe_archive_path",
      "The archive contains a path outside its destination"
    )
  }
}

function directUnarchiveDestination(
  requestedDestination: string,
  archivedName: string
): string {
  const archivedExtension = extname(archivedName)
  return !archivedExtension ||
    basename(requestedDestination)
      .toLowerCase()
      .endsWith(archivedExtension.toLowerCase())
    ? requestedDestination
    : `${requestedDestination}${archivedExtension}`
}

function archiveExtractionError(code: string, reason: string, cause?: unknown) {
  return makeFilesystemError(code, "mutation.unarchive", reason, cause)
}

async function archiveExtractionResult<TResult>(
  promise: PromiseLike<TResult>,
  signal: AbortSignal
): Promise<TResult> {
  const result = await Effect.runPromise(
    Effect.result(promiseEffect(() => promise))
  )
  if (Result.isFailure(result)) {
    throw archiveExtractionCause(result.failure, signal)
  }
  return result.success
}

function archiveExtractionCause(
  cause: unknown,
  signal: AbortSignal
): RelayFilesystemError {
  if (cause instanceof RelayFilesystemError) return cause
  if (signal.aborted) return archiveExtractionCancelled()
  return isFilesystemIoError(cause)
    ? systemFilesystemFailure("io_error", "mutation.unarchive", cause)
    : archiveExtractionError(
        "invalid_archive",
        "The archive could not be extracted",
        cause
      )
}

function archiveExtractionCancelled() {
  return archiveExtractionError(
    "archive_cancelled",
    "Archive extraction was cancelled"
  )
}

function closeHandleEffect(file: FileHandle, operation: string) {
  return filesystemOperation(operation, () => file.close()).pipe(
    Effect.catch((cause) =>
      Effect.logWarning("Relay filesystem handle cleanup failed", cause)
    )
  )
}

function cleanupPathEffect(path: string) {
  return filesystemOperation("cleanup.temporary", () =>
    rm(path, { force: true })
  ).pipe(
    Effect.catch((cause) =>
      Effect.logWarning("Relay temporary-file cleanup failed", cause)
    )
  )
}

function cleanupExtractionEffect(path: string) {
  return filesystemOperation("cleanup.extraction", () =>
    rm(path, { force: true, recursive: true })
  ).pipe(
    Effect.catch((cause) =>
      Effect.logWarning("Relay extraction cleanup failed", cause)
    )
  )
}

function prepareFileWrite(
  lowerPath: string,
  current: Buffer,
  content: string,
  force: boolean
) {
  return Effect.tryPromise({
    try: async () => {
      if (lowerPath.endsWith(".snbt")) {
        if (!force) parseSnbt(content)
        return Buffer.from(content, "utf8")
      }

      if (!isBinaryNbtPath(lowerPath)) return Buffer.from(content, "utf8")

      const compressed = isGzip(current)
      const decodedCurrent = compressed
        ? await gunzipAsync(current, {
            maxOutputLength: MAX_FILE_BYTES,
          })
        : current
      const currentNbt = tryDecodeNbt(decodedCurrent)

      const rawText = currentNbt ? null : decodeUtf8(decodedCurrent)
      const rawSnbt = rawText !== null && looksLikeSnbt(rawText)
      if (!currentNbt && !rawSnbt) return Buffer.from(content, "utf8")

      const converted = Result.try(() => {
        const tag = parseSnbt(content, { binaryCompatible: true })
        return encodeNbt({ name: currentNbt?.name ?? "", tag })
      })
      if (Result.isFailure(converted)) {
        if (force) {
          const rawContent = Buffer.from(content, "utf8")
          return compressed
            ? gzipAsync(rawContent, { level: zlibConstants.Z_BEST_SPEED })
            : rawContent
        }
        throw converted.failure
      }
      return compressed
        ? gzipAsync(converted.success, { level: zlibConstants.Z_BEST_SPEED })
        : converted.success
    },
    catch: (cause) =>
      // The encoder's diagnostic, not words written for whoever asked.
      systemFilesystemFailure("invalid_snbt", "write.nbt", cause),
  })
}

function isBinaryNbtPath(lowerPath: string) {
  return (
    lowerPath.endsWith(".dat") ||
    lowerPath.endsWith(".dat_old") ||
    lowerPath.endsWith(".nbt")
  )
}

function isGzip(source: Uint8Array) {
  return source[0] === 0x1f && source[1] === 0x8b
}

function tryDecodeNbt(source: Uint8Array) {
  return Result.getOrNull(Result.try(() => decodeNbt(source)))
}

function decodeUtf8(source: Uint8Array) {
  return Result.getOrNull(
    Result.try(() => new TextDecoder("utf-8", { fatal: true }).decode(source))
  )
}

function looksLikeSnbt(source: string) {
  const first = source.trimStart()[0]
  return first === "{" || first === "["
}

function filesystemFailure(code: string, operation: string, reason: string) {
  return Effect.fail(makeFilesystemError(code, operation, reason))
}

// A refusal in words the Relay wrote for whoever asked, which Hearth may
// pass on.
function makeFilesystemError(
  code: string,
  operation: string,
  reason: string,
  cause?: unknown
) {
  return RelayFilesystemError.make({
    code,
    operation,
    reason,
    refusal: true,
    ...(cause === undefined ? {} : { cause }),
  })
}

// A failure carrying the system's or a library's own text, which can name
// the Relay's paths: Hearth reports it rather than passing it on.
function systemFilesystemFailure(
  code: string,
  operation: string,
  cause: unknown
) {
  return RelayFilesystemError.make({
    code,
    operation,
    reason: errorMessage(cause),
    refusal: false,
    cause,
  })
}

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : "Filesystem operation failed"
}

function isMissingFile(cause: unknown): boolean {
  return Boolean(
    cause &&
    typeof cause === "object" &&
    "code" in cause &&
    cause.code === "ENOENT"
  )
}

function isAlreadyExists(cause: unknown): boolean {
  return Boolean(
    cause &&
    typeof cause === "object" &&
    "code" in cause &&
    cause.code === "EEXIST"
  )
}

function isFolderNotEmpty(cause: unknown): boolean {
  return Boolean(
    cause &&
    typeof cause === "object" &&
    "code" in cause &&
    (cause.code === "ENOTEMPTY" || cause.code === "EEXIST")
  )
}

function folderNotEmpty() {
  return makeFilesystemError(
    "directory_not_empty",
    "mutation.delete",
    "A folder to delete isn't empty: delete it recursively to delete what's in it too"
  )
}

function isFilesystemIoError(cause: unknown): boolean {
  return Boolean(
    cause &&
    typeof cause === "object" &&
    "code" in cause &&
    typeof cause.code === "string" &&
    /^E[A-Z\d]+$/u.test(cause.code)
  )
}

function validateRelativePath(path: string) {
  if (
    path &&
    !path.includes("\0") &&
    !path.startsWith("/") &&
    !path.split(/[\\/]/u).includes("..")
  ) {
    return Effect.void
  }
  return filesystemFailure("invalid_path", "path", "Invalid relative path")
}

function ensureContained(root: string, candidate: string) {
  const normalizedRoot = resolve(root)
  const normalizedCandidate = resolve(candidate)
  return normalizedCandidate === normalizedRoot ||
    normalizedCandidate.startsWith(`${normalizedRoot}${sep}`)
    ? Effect.void
    : filesystemFailure(
        "path_outside_instance",
        "path",
        // Includes absolute links in host files: they resolve inside the
        // Relay's container, not on the host.
        "This path or a link in it leads outside these files"
      )
}

// A transfer archive: every entry under its path in the root, with its
// mode, gzipped as it's written, hashed and counted on the way to disk.
async function writeTransferArchive(
  root: string,
  destination: string,
  entries: ReadonlyArray<ArchiveDownloadEntry>,
  signal: AbortSignal
): Promise<{ entries: number; sha256: string; size: number }> {
  const archive = createTarPack()
  const hash = createHash("sha256")
  let size = 0
  const written = pipeline(
    archive,
    createGzip({ level: zlibConstants.Z_BEST_SPEED }),
    async function* (chunks: AsyncIterable<Buffer>) {
      for await (const chunk of chunks) {
        hash.update(chunk)
        size += chunk.byteLength
        yield chunk
      }
    },
    createWriteStream(destination, { flags: "wx", mode: 0o600 }),
    { signal }
  )
  // A failure on either side ends both: the archive stops, and so does the
  // entry being added, which would otherwise wait on it forever.
  const packing: {
    failEntry: ((cause: unknown) => void) | null
    stopped: unknown
  } = { failEntry: null, stopped: null }
  const stop = (cause: unknown) => {
    if (packing.stopped !== null) return
    packing.stopped = cause ?? new Error("Packing the transfer stopped")
    archive.destroy(
      cause instanceof Error ? cause : new Error("Packing the transfer stopped")
    )
    packing.failEntry?.(packing.stopped)
  }
  const addEntry = (
    add: (
      settled: (cause?: Error | null) => void,
      rejectEntry: (cause: unknown) => void
    ) => void
  ) =>
    new Promise<void>((resolveEntry, rejectEntry) => {
      if (packing.stopped !== null) {
        rejectEntry(packing.stopped)
        return
      }
      packing.failEntry = rejectEntry
      add((cause) => (cause ? rejectEntry(cause) : resolveEntry()), rejectEntry)
    }).then(() => {
      packing.failEntry = null
    })
  const added = tapPromiseError(async () => {
    for (const entry of entries) {
      if (signal.aborted) throw signal.reason
      // Named under the selection, as an archive download names them, so a
      // copied folder lands as that folder.
      const name = entry.name
      if (entry.kind === "directory") {
        const metadata = await lstat(entry.absolute)
        if (!metadata.isDirectory()) throw transferEntryChanged(name)
        await addEntry((settled) => {
          archive.entry(
            {
              mode: metadata.mode & 0o777,
              name: `${name}/`,
              type: "directory",
            },
            settled
          )
        })
        continue
      }
      // Opened without following links and read through that one handle, so
      // a file swapped for a link after it was listed can't bring in what
      // the link points at. Without blocking, so one swapped for a pipe
      // fails the check below rather than waiting for a writer.
      const file = await open(
        entry.absolute,
        fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK
      )
      await ensuringPromise(
        async () => {
          const actual = await realpath(fileDescriptorPath(file))
          if (actual !== root && !actual.startsWith(`${root}${sep}`)) {
            throw transferEntryChanged(name)
          }
          const metadata = await file.stat()
          if (!metadata.isFile()) throw transferEntryChanged(name)
          const header = {
            mode: metadata.mode & 0o777,
            mtime: metadata.mtime,
            name,
            size: metadata.size,
            type: "file" as const,
          }
          await addEntry((settled, rejectEntry) => {
            if (metadata.size === 0) {
              archive.entry(header, Buffer.alloc(0), settled)
              return
            }
            const target = archive.entry(header, settled)
            // Exactly the size the header declares, should the file grow.
            const source = file.createReadStream({
              autoClose: false,
              end: metadata.size - 1,
              start: 0,
            })
            source.once("error", (cause) => {
              target.destroy(cause)
              rejectEntry(cause)
            })
            source.pipe(target)
          })
        },
        () => forkPromise(() => file.close())
      )
    }
    archive.finalize()
  }, stop)
  const [adding, writing] = await Promise.allSettled([
    added,
    tapPromiseError(() => written, stop),
  ])
  if (adding.status === "rejected") throw adding.reason
  if (writing.status === "rejected") throw writing.reason
  return { entries: entries.length, sha256: hash.digest("hex"), size }
}

function transferEntryChanged(name: string) {
  return makeFilesystemError(
    "file_changed",
    "transfer.pack",
    `${name} changed while it was being copied`
  )
}

// Installs a transfer archive into `path` under `root`. Every folder and
// file is made through a descriptor of its parent, opened without following
// links, so a running server swapping part of the tree for a link midway
// can't send a write, owner, or mode change outside its root. New files keep
// their modes, with at least their owner's access, and get the root's owner.
async function installTransferTree(input: {
  archive: string
  discarded: string
  owner: { gid: number; uid: number }
  path: string
  root: string
  signal: AbortSignal
}): Promise<void> {
  const { archive, owner, root, signal } = input
  const entries = await inspectTarGzArchive(archive, signal)
  const segments = input.path ? input.path.split("/").filter(Boolean) : []
  const name = segments.at(-1)
  const rootHandle = await open(
    root,
    fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW
  )
  const parents = new AnchoredDirectories(root, rootHandle)
  await ensuringPromise(
    async () => {
      // The folder's parents must already be there; the folder itself may
      // be missing, or must be empty.
      const parent = name
        ? await parents.open(segments.slice(0, -1), null)
        : null
      const destination =
        parent && name
          ? await prepareTransferDestination(root, parent, name, owner)
          : null
      const top = destination?.handle ?? rootHandle
      if (!destination) await requireEmptyDirectory(top)
      const tree = new AnchoredDirectories(root, top)
      const extracted = await Effect.runPromise(
        Effect.result(
          promiseEffect(() =>
            extractTarGzEntries(archive, entries, signal, (entry, inspected) =>
              extractTransferEntry(entry, inspected, tree, owner, signal)
            )
          )
        )
      )
      await tree.close()
      if (Result.isFailure(extracted)) {
        // What was written leaves the folder this install holds, by renames
        // the server can't redirect, and is removed where it can't reach.
        // A folder the install made then goes only if it's still empty, so
        // whatever has taken its name since keeps everything in it.
        const cleaned = await Effect.runPromise(
          Effect.result(
            promiseEffect(async () => {
              await discardTransferChildren(top, input.discarded)
              if (parent && name && destination?.created) {
                await Effect.runPromise(
                  Effect.ignore(
                    promiseEffect(() =>
                      rmdir(resolve(fileDescriptorPath(parent), name))
                    )
                  )
                )
              }
            })
          )
        )
        if (Result.isFailure(cleaned)) {
          await Effect.runPromise(
            Effect.logWarning("Relay transfer cleanup failed", cleaned.failure)
          )
        }
      }
      await destination?.handle.close()
      if (Result.isFailure(extracted)) throw extracted.failure
    },
    () => forkPromise(() => parents.close().then(() => rootHandle.close()))
  )
}

// Folders of an install held open along the current path, so each entry is
// made relative to its parent's descriptor. Entries arrive folder by folder,
// so only the current path stays open.
class AnchoredDirectories {
  readonly #root: string
  readonly #top: FileHandle
  readonly #open: Array<{ handle: FileHandle; name: string }> = []

  constructor(root: string, top: FileHandle) {
    this.#root = root
    this.#top = top
  }

  // Opens the folder at `segments` under the top, creating missing ones,
  // owned by `create`, when it's given.
  async open(
    segments: ReadonlyArray<string>,
    create: { gid: number; uid: number } | null
  ): Promise<FileHandle> {
    let depth = 0
    while (
      depth < this.#open.length &&
      depth < segments.length &&
      this.#open[depth]?.name === segments[depth]
    ) {
      depth += 1
    }
    while (this.#open.length > depth) await this.#open.pop()?.handle.close()
    for (const segment of segments.slice(depth)) {
      requireSafeSegment(segment)
      const parent = this.#open.at(-1)?.handle ?? this.#top
      const child = resolve(fileDescriptorPath(parent), segment)
      let made = false
      if (create) {
        const created = await Effect.runPromise(
          Effect.result(promiseEffect(() => mkdir(child, { mode: 0o755 })))
        )
        if (Result.isFailure(created) && !isAlreadyExists(created.failure)) {
          throw created.failure
        }
        made = Result.isSuccess(created)
      }
      const handle = await open(
        child,
        fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW
      )
      this.#open.push({ handle, name: segment })
      const actual = await realpath(fileDescriptorPath(handle))
      if (actual !== this.#root && !actual.startsWith(`${this.#root}${sep}`)) {
        throw unsafeTransferPath()
      }
      if (made && create && process.getuid?.() === 0) {
        await handle.chown(create.uid, create.gid)
      }
    }
    return this.#open.at(-1)?.handle ?? this.#top
  }

  async close(): Promise<void> {
    while (this.#open.length) await this.#open.pop()?.handle.close()
  }
}

// The folder a transfer installs into, under `parent`: created when
// missing, or taken as it is when empty. Only a folder this call made
// counts as created, so one another process made meanwhile must be empty
// too, and is never discarded with a failed install.
async function prepareTransferDestination(
  root: string,
  parent: FileHandle,
  name: string,
  owner: { gid: number; uid: number }
): Promise<{ created: boolean; handle: FileHandle }> {
  requireSafeSegment(name)
  const path = resolve(fileDescriptorPath(parent), name)
  const made = await Effect.runPromise(
    Effect.result(promiseEffect(() => mkdir(path, { mode: 0o755 })))
  )
  if (Result.isFailure(made) && !isAlreadyExists(made.failure)) {
    throw made.failure
  }
  const created = Result.isSuccess(made)
  // Its own handle, kept open past the walk that found it, or closed here
  // when the folder won't do.
  const folder = new AnchoredDirectories(root, parent)
  const prepared = await Effect.runPromise(
    Effect.result(
      promiseEffect(async () => {
        // Empty either way: another folder may have taken the new one's
        // name before it was opened.
        const handle = await folder.open([name], null)
        await requireEmptyDirectory(handle)
        if (created && process.getuid?.() === 0) {
          await handle.chown(owner.uid, owner.gid)
        }
        return handle
      })
    )
  )
  if (Result.isSuccess(prepared)) return { created, handle: prepared.success }
  await folder.close()
  if (created) {
    await Effect.runPromise(Effect.ignore(promiseEffect(() => rmdir(path))))
  }
  throw isNotFolder(prepared.failure)
    ? archiveExtractionError(
        "target_exists",
        "The transfer's destination is not a folder"
      )
    : prepared.failure
}

function isNotFolder(cause: unknown): boolean {
  return Boolean(
    cause &&
    typeof cause === "object" &&
    "code" in cause &&
    (cause.code === "ENOTDIR" || cause.code === "ELOOP")
  )
}

async function requireEmptyDirectory(handle: FileHandle): Promise<void> {
  const directory = await opendir(fileDescriptorPath(handle))
  const first = await directory.read()
  await directory.close()
  if (first) {
    throw archiveExtractionError(
      "target_exists",
      "The transfer's destination folder is not empty"
    )
  }
}

// Writes one entry of a transfer archive, keeping its mode with at least
// its owner's access, and giving it the root's owner.
async function extractTransferEntry(
  entry: TarEntry,
  inspected: TarArchiveEntry,
  tree: AnchoredDirectories,
  owner: { gid: number; uid: number },
  signal: AbortSignal
): Promise<void> {
  const mode =
    ((entry.header.mode ?? 0) & 0o777) |
    (inspected.kind === "directory" ? 0o700 : 0o600)
  const segments = inspected.name.split("/").filter(Boolean)
  if (inspected.kind === "directory") {
    await drainTarEntry(entry, signal)
    const folder = await tree.open(segments, owner)
    await folder.chmod(mode)
    return
  }
  const name = segments.at(-1) ?? ""
  requireSafeSegment(name)
  const parent = await tree.open(segments.slice(0, -1), owner)
  const file = await open(
    resolve(fileDescriptorPath(parent), name),
    fsConstants.O_WRONLY |
      fsConstants.O_CREAT |
      fsConstants.O_EXCL |
      fsConstants.O_NOFOLLOW,
    mode
  )
  // Mode and owner first, through the open file; the write then closes it,
  // however it ends.
  const prepared = await Effect.runPromise(
    Effect.result(
      promiseEffect(async () => {
        await file.chmod(mode)
        if (process.getuid?.() === 0) await file.chown(owner.uid, owner.gid)
      })
    )
  )
  if (Result.isFailure(prepared)) {
    await file.close()
    throw prepared.failure
  }
  await pipeline(entry, file.createWriteStream(), { signal })
}

function requireSafeSegment(segment: string): void {
  if (
    !segment ||
    segment === "." ||
    segment === ".." ||
    segment.includes("/")
  ) {
    throw unsafeTransferPath()
  }
}

function unsafeTransferPath() {
  return archiveExtractionError(
    "unsafe_archive_path",
    "The archive contains a path outside its destination"
  )
}

// Moves a failed install's folder out of the root, then removes it.
async function discardTransferPath(
  path: string,
  discarded: string
): Promise<void> {
  await mkdir(discarded, { mode: 0o700, recursive: true })
  const target = join(discarded, randomUUID())
  const moved = await Effect.runPromise(
    Effect.result(promiseEffect(() => rename(path, target)))
  )
  if (Result.isFailure(moved)) {
    // A root on another filesystem, as host files are, can't be renamed
    // out of, so what's there is removed in place.
    if (!isCrossDevice(moved.failure)) throw moved.failure
    await rm(path, { force: true, recursive: true })
    return
  }
  await rm(target, { force: true, recursive: true })
}

async function discardTransferChildren(
  folder: FileHandle,
  discarded: string
): Promise<void> {
  const anchored = fileDescriptorPath(folder)
  // Listed before any leaves, since moving entries out while reading the
  // folder can skip some.
  const names: Array<string> = []
  for await (const child of await opendir(anchored)) names.push(child.name)
  for (const name of names) {
    await discardTransferPath(resolve(anchored, name), discarded)
  }
}

function isCrossDevice(cause: unknown): boolean {
  return Boolean(
    cause &&
    typeof cause === "object" &&
    "code" in cause &&
    cause.code === "EXDEV"
  )
}
