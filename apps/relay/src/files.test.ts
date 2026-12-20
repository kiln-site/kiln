import {
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises"
import { createHash } from "node:crypto"
import { tmpdir } from "node:os"
import { resolve } from "node:path"
import { buffer as consumeBuffer } from "node:stream/consumers"
import { gzipSync } from "node:zlib"
import { assert, describe, it } from "@effect/vitest"
import { Effect } from "effect"
import { pack as createTarPack, type Header as TarHeaders } from "tar-stream"
import ZipStream from "zip-stream"

import { encodeNbt } from "./nbt.js"
import { FilesystemDriver } from "./files.js"
import { RelayFilesystemError } from "./effect/errors.js"
import type { RelayInstanceConfig } from "./config.js"
import { testInstance, testRelayConfig } from "./test/fixtures.js"

const describeLinux = process.platform === "linux" ? describe : describe.skip

describeLinux("Relay direct file transfers", () => {
  it.effect(
    "saves modded SNBT as text without relaxing binary NBT writes",
    () =>
      withSetup(({ driver, instance, root }) =>
        Effect.gen(function* () {
          const path = "world/ftbchunks-world.snbt"
          const source = `{
  # Default: "default"
  ally_mode: "default"
  blocked_dimensions: ["minecraft:the_end"]
}
`
          const created = yield* driver.write(instance, path, {
            content: source,
          })
          const edited = source.replace(
            'ally_mode: "default"',
            'ally_mode: "forced_all"'
          )
          yield* driver.write(instance, path, {
            content: edited,
            expectedModifiedAt: created.modifiedAt,
          })
          assert.strictEqual(
            yield* fromPromise(() => readFile(resolve(root, path), "utf8")),
            edited
          )

          const binary = gzipSync(
            encodeNbt({ name: "", tag: { type: "compound", value: [] } })
          )
          const level = resolve(root, "world/level.dat")
          yield* fromPromise(() => writeFile(level, binary))
          const failure = yield* Effect.flip(
            driver.write(instance, "world/level.dat", { content: edited })
          )
          assert.strictEqual(failure.code, "invalid_snbt")
          assert.deepEqual(yield* fromPromise(() => readFile(level)), binary)
        })
      )
  )

  // A GitHub sync that keeps existing files commits only if the file is
  // still absent, or unchanged since it last wrote it. The checks happen at
  // commit, so a file the instance writes meanwhile survives.
  it.effect("keeps a file created or edited while an upload is in flight", () =>
    withSetup(({ driver, instance, root }) =>
      Effect.gen(function* () {
        const path = resolve(root, "server.properties")
        const failure = (
          effect: Effect.Effect<unknown, RelayFilesystemError>
        ) =>
          effect.pipe(
            Effect.flip,
            Effect.map((error) => error.code)
          )

        // Absent when the upload starts, created before it commits.
        assert.strictEqual(
          yield* failure(
            driver.upload(
              instance,
              "server.properties",
              (async function* () {
                await writeFile(path, "motd=instance\n")
                yield Buffer.from("motd=github\n")
              })(),
              () => true,
              null
            )
          ),
          "file_changed"
        )
        assert.strictEqual(
          yield* fromPromise(() => readFile(path, "utf8")),
          "motd=instance\n"
        )
        // What's there, so a caller can tell its own write from an edit.
        // The Git blob ID `git hash-object` gives this content.
        assert.strictEqual(
          (yield* driver.fingerprint(instance, "server.properties"))?.blob,
          createHash("sha1").update("blob 14\0motd=instance\n").digest("hex")
        )
        assert.isNull(yield* driver.fingerprint(instance, "missing.properties"))

        // Unchanged since the last upload: replaced.
        const before = Math.floor(
          (yield* fromPromise(() => stat(path))).mtimeMs
        )
        const replaced = yield* driver.upload(
          instance,
          "server.properties",
          chunks("motd=github\n"),
          () => true,
          before
        )
        assert.strictEqual(
          yield* fromPromise(() => readFile(path, "utf8")),
          "motd=github\n"
        )

        // Edited while the next upload streams: kept.
        assert.strictEqual(
          yield* failure(
            driver.upload(
              instance,
              "server.properties",
              (async function* () {
                await writeFile(path, "motd=edited\n")
                await utimes(path, new Date(), new Date(Date.now() + 60_000))
                yield Buffer.from("motd=newer\n")
              })(),
              () => true,
              Date.parse(replaced.modifiedAt)
            )
          ),
          "file_changed"
        )
        assert.strictEqual(
          yield* fromPromise(() => readFile(path, "utf8")),
          "motd=edited\n"
        )
      })
    )
  )

  it.effect("rejects unsafe and link archive entries without output", () =>
    withSetup(({ driver, instance, root }) =>
      Effect.gen(function* () {
        const cases = [
          {
            archive: "unsafe.tar.gz",
            destination: "unsafe-tar",
            expectedCode: "unsafe_archive_path",
            write: () =>
              writeTarGzArchive(resolve(root, "world", "unsafe.tar.gz"), [
                { content: "safe", name: "first.txt" },
                { content: "escape", name: "../escape.txt" },
              ]),
          },
          {
            archive: "link.tar.gz",
            destination: "link-tar",
            expectedCode: "unsupported_archive_entry",
            write: () =>
              writeTarGzArchive(resolve(root, "world", "link.tar.gz"), [
                {
                  linkname: "target.txt",
                  name: "linked.txt",
                  type: "symlink",
                },
              ]),
          },
          {
            archive: "unsafe.zip",
            destination: "unsafe-zip",
            expectedCode: "invalid_archive",
            write: () =>
              writeUnsafeZipArchive(resolve(root, "world", "unsafe.zip")),
          },
          {
            archive: "link.zip",
            destination: "link-zip",
            expectedCode: "unsupported_archive_entry",
            write: () =>
              writeZipArchive(resolve(root, "world", "link.zip"), [
                {
                  linkname: "target.txt",
                  name: "linked.txt",
                  type: "symlink",
                },
              ]),
          },
        ] as const

        for (const archiveCase of cases) {
          yield* fromPromise(archiveCase.write)
          const failure = yield* driver
            .mutate(instance, {
              operation: "unarchive",
              path: `world/${archiveCase.archive}`,
              destination: `world/${archiveCase.destination}`,
            })
            .pipe(Effect.flip)

          assert.instanceOf(failure, RelayFilesystemError)
          assert.strictEqual(failure.code, archiveCase.expectedCode)
          const worldEntries = yield* fromPromise(() =>
            readdir(resolve(root, "world"))
          )
          assert.notInclude(worldEntries, "escape.txt")
          assert.isFalse(
            worldEntries.some(
              (entry) =>
                entry === archiveCase.destination ||
                entry.startsWith(`${archiveCase.destination}.`)
            )
          )
        }
      })
    )
  )

  it.effect("refuses a final symlink for transfers and file actions", () =>
    withSetup(({ directory, driver, instance, root }) =>
      Effect.gen(function* () {
        const outside = resolve(directory, "outside.txt")
        yield* fromPromise(() => writeFile(outside, "sensitive"))
        yield* fromPromise(() =>
          symlink(outside, resolve(root, "world", "escape.txt"))
        )

        const downloadFailure = yield* driver
          .withDownload(instance, "world/escape.txt", () => Effect.void)
          .pipe(Effect.flip)
        assert.instanceOf(downloadFailure, RelayFilesystemError)

        const uploadFailure = yield* driver
          .upload(instance, "world/escape.txt", chunks("overwrite"))
          .pipe(Effect.flip)
        assert.instanceOf(uploadFailure, RelayFilesystemError)
        assert.strictEqual(uploadFailure.code, "not_a_file")

        const mutationFailure = yield* driver
          .mutate(instance, {
            operation: "duplicate",
            paths: ["world/escape.txt"],
          })
          .pipe(Effect.flip)
        assert.instanceOf(mutationFailure, RelayFilesystemError)
        assert.strictEqual(mutationFailure.code, "unsupported_file")
      })
    )
  )

  it.effect("keeps the original file when an upload fails partway", () =>
    withSetup(({ driver, instance, root }) =>
      Effect.gen(function* () {
        yield* driver.upload(instance, "world/data.txt", chunks("original"))

        const uploadFailure = yield* driver
          .upload(instance, "world/data.txt", failingChunks())
          .pipe(Effect.flip)
        assert.instanceOf(uploadFailure, RelayFilesystemError)

        const entries = yield* fromPromise(() =>
          readdir(resolve(root, "world"))
        )
        assert.deepEqual(entries, ["data.txt"])
        assert.strictEqual(
          yield* fromPromise(() =>
            readFile(resolve(root, "world", "data.txt"), "utf8")
          ),
          "original"
        )
      })
    )
  )

  // Folders are made inside the root only, never through a link.
  it.effect("makes folders inside the root, and never through a link", () =>
    withSetup(({ directory, driver, instance, root }) =>
      Effect.gen(function* () {
        yield* driver.mutate(instance, { operation: "mkdir", path: "a/b/c" })
        yield* driver.mutate(instance, { operation: "mkdir", path: "a/b" })
        assert.isTrue(
          (yield* fromPromise(() => stat(resolve(root, "a/b/c")))).isDirectory()
        )
        yield* driver.write(instance, "mods/config/kiln.toml", {
          content: "on = true\n",
        })
        assert.strictEqual(
          yield* fromPromise(() =>
            readFile(resolve(root, "mods/config/kiln.toml"), "utf8")
          ),
          "on = true\n"
        )

        const outside = resolve(directory, "outside")
        yield* fromPromise(() => mkdir(outside))
        yield* fromPromise(() => symlink(outside, resolve(root, "out")))
        for (const made of [
          Effect.asVoid(
            driver.mutate(instance, { operation: "mkdir", path: "out/escaped" })
          ),
          Effect.asVoid(
            driver.write(instance, "out/escaped/file.txt", { content: "x" })
          ),
        ]) {
          assert.instanceOf(yield* Effect.flip(made), RelayFilesystemError)
        }
        assert.deepEqual(yield* fromPromise(() => readdir(outside)), [])
      })
    )
  )

  it.effect("moves inside the root, from its folder as it is now", () =>
    withSetup(({ driver, instance, root }) =>
      Effect.gen(function* () {
        yield* fromPromise(() =>
          writeFile(resolve(root, "world", "level.dat"), "level")
        )
        yield* driver.mutate(instance, {
          operation: "rename",
          path: "world/level.dat",
          destination: "backup/level.dat",
        })
        yield* driver.mutate(instance, {
          operation: "rename",
          path: "backup",
          destination: "kept",
        })
        assert.strictEqual(
          yield* fromPromise(() =>
            readFile(resolve(root, "kept", "level.dat"), "utf8")
          ),
          "level"
        )

        // A folder above it that is a link isn't followed, even to a
        // folder inside the root.
        yield* fromPromise(async () => {
          await mkdir(resolve(root, "inside"))
          await writeFile(resolve(root, "inside", "notes.txt"), "notes")
          await symlink("inside", resolve(root, "linked"))
        })
        const refused = yield* driver
          .mutate(instance, {
            operation: "rename",
            path: "linked/notes.txt",
            destination: "notes.txt",
          })
          .pipe(Effect.flip)
        assert.instanceOf(refused, RelayFilesystemError)
        assert.strictEqual(refused.code, "not_a_directory")
        assert.deepEqual(
          yield* fromPromise(() => readdir(resolve(root, "inside"))),
          ["notes.txt"]
        )
      })
    )
  )

  it.effect(
    "deletes a folder that isn't empty only when asked to, and then nothing else",
    () =>
      withSetup(({ driver, instance, root }) =>
        Effect.gen(function* () {
          yield* fromPromise(async () => {
            await mkdir(resolve(root, "empty"))
            await writeFile(resolve(root, "world", "level.dat"), "level")
            await writeFile(resolve(root, "old.log"), "old")
          })
          const listed = () => fromPromise(() => readdir(root))

          const refused = yield* driver
            .mutate(instance, {
              operation: "delete",
              paths: ["old.log", "empty", "world"],
              recursive: false,
            })
            .pipe(Effect.flip)
          assert.strictEqual(refused.code, "directory_not_empty")
          assert.sameMembers(yield* listed(), ["empty", "old.log", "world"])

          // A missing path deletes nothing either.
          const missing = yield* driver
            .mutate(instance, {
              operation: "delete",
              paths: ["old.log", "gone.txt"],
            })
            .pipe(Effect.flip)
          assert.strictEqual(missing.code, "not_found")
          assert.sameMembers(yield* listed(), ["empty", "old.log", "world"])

          yield* driver.mutate(instance, {
            operation: "delete",
            paths: ["old.log", "empty"],
            recursive: false,
          })
          assert.deepEqual(yield* listed(), ["world"])
          yield* driver.mutate(instance, {
            operation: "delete",
            paths: ["world"],
            recursive: true,
          })
          assert.deepEqual(yield* listed(), [])
        })
      )
  )
})

function withSetup<TResult>(
  use: (setup: {
    directory: string
    driver: FilesystemDriver
    instance: RelayInstanceConfig
    root: string
  }) => Effect.Effect<TResult, unknown>
) {
  return Effect.acquireUseRelease(
    fromPromise(() => mkdtemp(resolve(tmpdir(), "kiln-files-test-"))),
    (directory) =>
      Effect.gen(function* () {
        const root = resolve(directory, "instances", "instance-1")
        yield* fromPromise(() =>
          mkdir(resolve(root, "world"), { recursive: true })
        )
        return yield* use({
          directory,
          driver: new FilesystemDriver(testRelayConfig(directory)),
          instance: testInstance(),
          root,
        })
      }),
    (directory) =>
      fromPromise(() => rm(directory, { force: true, recursive: true })).pipe(
        Effect.orDie
      )
  )
}

async function* chunks(value: string): AsyncIterable<Uint8Array> {
  yield Buffer.from(value)
}

async function* failingChunks(): AsyncIterable<Uint8Array> {
  yield Buffer.from("partial")
  throw new Error("upload stream failed")
}

async function writeTarGzArchive(
  path: string,
  entries: ReadonlyArray<{
    content?: string
    linkname?: string
    mode?: number
    name: string
    type?: TarHeaders["type"]
  }>
): Promise<void> {
  const archive = createTarPack()
  const packed = consumeBuffer(archive)
  for (const entry of entries) {
    archive.entry(
      {
        linkname: entry.linkname,
        mode: entry.mode,
        name: entry.name,
        type: entry.type ?? "file",
      },
      Buffer.from(entry.content ?? "")
    )
  }
  archive.finalize()
  await writeFile(path, gzipSync(await packed))
}

async function writeZipArchive(
  path: string,
  entries: ReadonlyArray<{
    content?: string
    linkname?: string
    name: string
    type?: "directory" | "file" | "symlink"
  }>
): Promise<void> {
  const archive = new ZipStream({ forceZip64: true })
  const packed = consumeBuffer(archive)
  for (const entry of entries) {
    await new Promise<void>((resolveEntry, rejectEntry) => {
      archive.entry(
        Buffer.from(entry.content ?? ""),
        {
          linkname: entry.linkname,
          name: entry.name,
          type: entry.type ?? "file",
        },
        (cause) => {
          if (cause) rejectEntry(cause)
          else resolveEntry()
        }
      )
    })
  }
  archive.finalize()
  await writeFile(path, await packed)
}

async function writeUnsafeZipArchive(path: string): Promise<void> {
  const safeName = "aa/escape.txt"
  const unsafeName = "../escape.txt"
  await writeZipArchive(path, [
    { content: "safe", name: "first.txt" },
    { content: "escape", name: safeName },
  ])
  const archive = await readFile(path)
  const safeBytes = Buffer.from(safeName)
  const unsafeBytes = Buffer.from(unsafeName)
  assert.strictEqual(safeBytes.length, unsafeBytes.length)
  let replacements = 0
  let offset = archive.indexOf(safeBytes)
  while (offset >= 0) {
    unsafeBytes.copy(archive, offset)
    replacements += 1
    offset = archive.indexOf(safeBytes, offset + safeBytes.length)
  }
  assert.isAtLeast(replacements, 2)
  await writeFile(path, archive)
}

function fromPromise<TResult>(run: () => Promise<TResult>) {
  return Effect.tryPromise({
    try: run,
    catch: (cause) => cause,
  })
}
