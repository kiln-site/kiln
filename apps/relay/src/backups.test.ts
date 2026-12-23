import { createHash, randomUUID } from "node:crypto"
import { createWriteStream, existsSync } from "node:fs"
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { pipeline } from "node:stream/promises"
import { createGzip } from "node:zlib"

import {
  relayCreateDatabaseSchema,
  type BackupCreateTaskInput,
  type BackupTaskInput,
  type RelayBackupTask,
} from "@workspace/contracts"
import { Effect } from "effect"
import { pack as tarPack } from "tar-stream"
import { expect, it, vi } from "vite-plus/test"
import ZipStream from "zip-stream"

vi.mock("./command.js", () => import("./test/docker.js"))

import {
  recoverInterruptedRestores,
  restorePortableInstanceBackup,
} from "./backup-restore.js"
import { BackupManager } from "./backups.js"
import { backupArchivePath } from "./backups/destinations/index.js"
import { TarRestoreFences } from "./backups/tar-restore-journal.js"
import { createCompressedDatabaseBackup } from "./database-backups.js"
import { RelayStateStore } from "./effect/state.js"
import { laneKeys, shared } from "./operation-lanes.js"
import { RestartWait } from "./restart-wait.js"
import { databaseBrick } from "./test/database-bricks.js"
import { fakeDocker } from "./test/docker.js"
import { testInstance } from "./test/fixtures.js"
import { FakeRestic } from "./test/restic.js"
import {
  relayHarness,
  TEST_NAMESPACE,
  type RelayHarness,
} from "./test/relay.js"

const volumeId = "3f9a21c4".padEnd(40, "0")

async function relay() {
  const harness = await relayHarness()
  // The helpers run the Relay's own image, found through its container.
  harness.config.selfContainer = "kiln-relay"
  fakeDocker.images.set("kiln-relay:test", {})
  fakeDocker.addContainer({ image: "kiln-relay:test", name: "kiln-relay" })
  // As the Relay does, read before any work and kept across the managers a
  // test starts, which stand for the Relay starting again.
  const fences = await TarRestoreFences.load(harness.config)
  harness.lanes.addRefusal((label, locks) => fences.refusal(label, locks))
  const restartWait = new RestartWait(harness.lanes, () => {})
  const manager = () =>
    Effect.runPromise(
      BackupManager.make({
        apps: {
          isRunning: async () => false,
          start: async () => {},
          stop: async () => {},
          volumes: async () => [],
        },
        config: harness.config,
        hostDataDirectory: async () => harness.config.dataDirectory,
        fences,
        restartWait,
        findInstance: async () => null,
        isInstanceStopped: async () => true,
        lanes: harness.lanes,
        volumes: harness.volumes,
      }).pipe(Effect.provideService(RelayStateStore, harness.state))
    )
  return { harness, manager, restartWait }
}

function runTask(manager: BackupManager, input: BackupTaskInput) {
  return Effect.runPromise(
    Effect.gen(function* () {
      yield* manager.enqueue(input)
      yield* manager.runPending()
      return (yield* manager.get(input.taskId))!
    })
  )
}

function createInput(
  target: BackupCreateTaskInput["target"],
  options: Partial<BackupCreateTaskInput> = {}
): BackupTaskInput {
  return {
    artifactKind: "tar_archive",
    backupId: randomUUID(),
    destination: { kind: "local" },
    exclude: [],
    kind: "create",
    maxBytes: null,
    mode: "full",
    reason: "manual",
    target,
    taskId: randomUUID(),
    ...options,
  }
}

function restoreInput(created: RelayBackupTask): BackupTaskInput {
  const result = created.result as { bytes: number; checksumSha256: string }
  return {
    backupId: created.backupId,
    kind: "restore",
    source: {
      bytes: result.bytes,
      checksumSha256: result.checksumSha256,
      kind: "local",
    },
    target: created.input.target,
    taskId: randomUUID(),
  }
}

function kilnVolume() {
  const volume = fakeDocker.addVolume({
    labels: {
      "kiln.relay.owner": TEST_NAMESPACE,
      "kiln.resource.kind": "volume",
      "kiln.volume.id": volumeId,
    },
    name: `${TEST_NAMESPACE}-kiln-3f9a21c4-db`,
  })
  volume.files.set("pgdata/PG_VERSION", "16")
  volume.files.set("pgdata/base/1", "rows")
  volume.directories.add("empty")
  volume.symlinks.set("current", "pgdata")
  volume.owners.set("", { gid: 999, mode: 0o700, uid: 999 })
  volume.owners.set("pgdata", { gid: 999, mode: 0o700, uid: 999 })
  volume.owners.set("pgdata/base/1", { gid: 999, mode: 0o600, uid: 999 })
  return volume
}

// What a volume holds, its folders whether named or implied by paths.
function snapshot(volume: ReturnType<typeof kilnVolume>) {
  const directories = new Set(volume.directories)
  for (const path of [...volume.files.keys(), ...volume.symlinks.keys()]) {
    const parts = path.split("/")
    for (let index = 1; index < parts.length; index += 1) {
      directories.add(parts.slice(0, index).join("/"))
    }
  }
  return {
    directories: [...directories].sort((left, right) =>
      left.localeCompare(right)
    ),
    files: Object.fromEntries(volume.files),
    owners: Object.fromEntries(
      [...volume.owners].filter(([path]) =>
        ["", "pgdata", "pgdata/base/1"].includes(path)
      )
    ),
    symlinks: Object.fromEntries(volume.symlinks),
  }
}

it("begins no restore while the Relay is about to go down", async () => {
  const { manager, restartWait } = await relay()
  const volume = kilnVolume()
  const reservation = restartWait.reserve()
  const backups = await manager()
  // Backups are made again when they're cut off, so they carry on.
  const created = await runTask(
    backups,
    createInput({ id: volumeId, kind: "volume" })
  )
  expect(created.status).toBe("succeeded")
  volume.files.set("pgdata/base/1", "newer rows")
  const restore = restoreInput(created)
  expect((await runTask(backups, restore)).status).toBe("queued")
  expect(volume.files.get("pgdata/base/1")).toBe("newer rows")

  reservation.finished()
  await Effect.runPromise(backups.runPending())
  const restored = await Effect.runPromise(backups.get(restore.taskId))
  expect(restored?.status).toBe("succeeded")
})

it("refuses a restore whose archive writes through a link it made or climbs out", async () => {
  const { harness, manager: start } = await relay()
  const volume = kilnVolume()
  const before = snapshot(volume)
  const manager = await start()

  for (const entries of [
    [
      { linkname: "/etc", name: "data/escape", type: "symlink" as const },
      { body: "owned", name: "data/escape/passwd", type: "file" as const },
    ],
    [{ body: "owned", name: "data/../outside", type: "file" as const }],
  ]) {
    const backupId = randomUUID()
    const input = await writeArchive(harness, backupId, entries)
    const restored = await runTask(manager, input)

    expect(restored).toMatchObject({
      error: expect.stringMatching(/symbolic link|unsafe path/u),
      status: "failed",
    })
    expect(snapshot(volume)).toEqual(before)
  }
})

it("leaves a volume as it was when a restore fails before swapping, and finishes one cut off while swapping when the Relay starts", async () => {
  const { harness, manager: start } = await relay()
  const volume = kilnVolume()
  const before = snapshot(volume)
  const manager = await start()
  const created = await runTask(
    manager,
    createInput({ id: volumeId, kind: "volume" })
  )
  volume.files.set("stray", "written since")
  const changed = snapshot(volume)

  fakeDocker.failNext({ command: "archive put" }, "no space left on device")
  const staged = await runTask(manager, restoreInput(created))
  expect(staged.status).toBe("failed")
  expect(snapshot(volume)).toEqual(changed)

  // The old files are cleared, and moving the restored ones in stops.
  fakeDocker.failNext({ command: "restore install" }, "killed")
  const cut = await runTask(manager, restoreInput(created))
  expect(cut).toMatchObject({
    error: expect.stringContaining("tries again when it next starts"),
    status: "failed",
  })
  expect(volume.files.has("stray")).toBe(false)
  // Nothing backs up or uses what's half restored meanwhile.
  const refusal = () =>
    harness.lanes.refusalFor("backup.create", [
      shared(laneKeys.volume(volumeId)),
    ])
  expect(refusal()).not.toBeNull()

  const restarted = await start()

  expect(refusal()).toBeNull()
  expect(snapshot(volume)).toEqual(before)
  expect(await Effect.runPromise(restarted.get(cut.taskId))).toMatchObject({
    error: null,
    result: { warnings: ["Finished after the Relay restarted"] },
    status: "succeeded",
  })
  expect(
    await readdir(join(harness.config.dataDirectory, "restores", "tar"))
  ).toEqual([])
})

// The helper has the volume at a folder of its own. A pattern naming that
// folder would leave out the whole volume, and the backup still succeed.
it("leaves out only what is in a volume", async () => {
  const { harness, manager: start } = await relay()
  kilnVolume()
  const restic = new FakeRestic(harness.config.dataDirectory)
  harness.config.resticPath = restic.path

  await runTask(
    await start(),
    createInput(
      { id: volumeId, kind: "volume" },
      {
        artifactKind: "restic_snapshot",
        destination: {
          kind: "restic",
          repository: { kind: "local" },
          repositoryPassword: "repo-secret",
        },
        exclude: ["volume", "/cache", "*.log"],
        mode: "incremental",
      }
    )
  )

  expect(restic.excludes).toEqual(
    expect.arrayContaining([
      "/volume/**/volume",
      "/volume/cache",
      "/volume/**/*.log",
    ])
  )
  for (const pattern of restic.excludes) {
    expect(pattern.startsWith("/volume/")).toBe(true)
  }
})

it("finishes a game server's restore cut off between moving its old files out and the new in", async () => {
  const { config } = await relayHarness()
  const taskId = randomUUID()
  const parent = config.rootDirectory
  const staging = resolve(parent, `.instance-1.kiln-restore-${taskId}`)
  const rollback = resolve(parent, `.instance-1.kiln-rollback-${taskId}`)
  const journals = resolve(config.dataDirectory, "restores")
  await mkdir(staging, { recursive: true })
  await mkdir(rollback, { recursive: true })
  await mkdir(journals, { recursive: true })
  await writeFile(resolve(staging, "server.txt"), "restored")
  await writeFile(resolve(rollback, "server.txt"), "original")
  await writeFile(
    resolve(journals, `${taskId}.json`),
    JSON.stringify({
      instanceDirectory: "instance-1",
      phase: "moved_original",
      taskId,
      version: 1,
    })
  )

  expect(await recoverInterruptedRestores(config)).toEqual([taskId])

  expect(
    await readFile(resolve(parent, "instance-1", "server.txt"), "utf8")
  ).toBe("restored")
  expect(existsSync(rollback)).toBe(false)
})

it("refuses a game server's backup with a path out of its folder", async () => {
  const { config } = await relayHarness()
  const backupId = randomUUID()
  const path = backupArchivePath(config, backupId)
  await mkdir(resolve(config.rootDirectory, "instance-1"), { recursive: true })
  await mkdir(join(path, ".."), { recursive: true })
  // The writer won't name one so, so a safe name of its length is replaced.
  const safe = "safe123.txt"
  const zip = new ZipStream({ forceZip64: true })
  const writing = pipeline(zip, createWriteStream(path))
  await new Promise<void>((written, failed) =>
    zip.entry(Buffer.from("unsafe"), { name: safe }, (cause) =>
      cause ? failed(cause) : written()
    )
  )
  zip.finalize()
  await writing
  const archive = Buffer.from(
    (await readFile(path)).toString("latin1").replaceAll(safe, "../evil.txt"),
    "latin1"
  )
  expect(archive.includes("../evil.txt")).toBe(true)
  await writeFile(path, archive)

  await expect(
    restorePortableInstanceBackup(
      config,
      {
        backupId,
        kind: "restore",
        source: {
          bytes: archive.byteLength,
          checksumSha256: createHash("sha256").update(archive).digest("hex"),
          kind: "local",
        },
        target: { id: "instance-1", kind: "instance" },
        taskId: randomUUID(),
      },
      testInstance(),
      () => undefined
    )
  ).rejects.toThrow()

  expect(existsSync(resolve(config.dataDirectory, "evil.txt"))).toBe(false)
  expect(existsSync(resolve(config.rootDirectory, "evil.txt"))).toBe(false)
})

// A dump cut short would otherwise be kept as a good backup.
it("keeps no backup of a database whose dump fails", async () => {
  const { config, databases } = await relayHarness()
  const databaseId = "d".repeat(12)
  await databases.create(
    relayCreateDatabaseSchema.parse({
      databaseName: "kiln_app",
      ...databaseBrick("postgres"),
      id: databaseId,
      name: "Main database",
      password: "correct-horse-battery-staple-1",
      username: "kiln_user",
    })
  )
  fakeDocker.programFailures.set("pg_dump", "pg_dump: error: query failed")
  const destination = join(config.dataDirectory, "backup.sql.gz")

  await expect(
    createCompressedDatabaseBackup(
      databases,
      {
        backupId: randomUUID(),
        maxBytes: null,
        target: { id: databaseId, kind: "database" },
      } as unknown as BackupCreateTaskInput,
      destination,
      { completed: 0, total: 0 }
    )
  ).rejects.toThrow()

  expect(existsSync(destination)).toBe(false)
})

// An archive as a tampered backup might hold, stored as the Relay keeps
// its backups, and the restore that names it.
async function writeArchive(
  harness: RelayHarness,
  backupId: string,
  entries: ReadonlyArray<{
    body?: string
    linkname?: string
    name: string
    type: "file" | "symlink"
  }>
): Promise<BackupTaskInput> {
  const path = backupArchivePath(harness.config, backupId)
  await mkdir(join(path, ".."), { recursive: true })
  const pack = tarPack()
  const writing = pipeline(pack, createGzip(), createWriteStream(path))
  const manifest = {
    artifactKind: "tar_archive",
    backupId,
    consistency: "live",
    createdAt: new Date().toISOString(),
    formatVersion: 1,
    mode: "full",
    target: { id: volumeId, kind: "volume" },
    volume: null,
  }
  pack.entry({ name: ".kiln-backup/manifest.json" }, JSON.stringify(manifest))
  pack.entry({ name: "data/", type: "directory" })
  for (const entry of entries) {
    if (entry.type === "symlink") {
      pack.entry({
        linkname: entry.linkname,
        name: entry.name,
        type: "symlink",
      })
    } else pack.entry({ name: entry.name }, entry.body ?? "")
  }
  pack.finalize()
  await writing
  const bytes = (await stat(path)).size
  const checksumSha256 = createHash("sha256")
    .update(await readFile(path))
    .digest("hex")
  return {
    backupId,
    kind: "restore",
    source: { bytes, checksumSha256, kind: "local" },
    target: { id: volumeId, kind: "volume" },
    taskId: randomUUID(),
  }
}
