import { randomUUID } from "node:crypto"
import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"

import {
  defaultAppConfig,
  defaultDockerPolicy,
  relayDeployAppSchema,
  type AppConfig,
} from "@workspace/contracts"
import { Effect } from "effect"
import { afterEach, describe, expect, it, vi } from "vite-plus/test"

const disk = vi.hoisted(() => ({
  available: 50,
  dockerAvailable: null as number | null,
  afterRead: null as number | null,
}))
vi.mock("node:fs/promises", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:fs/promises")>()),
  statfs: async (path: string) => {
    const bavail = path.endsWith("/var/lib/docker")
      ? (disk.dockerAvailable ?? disk.available)
      : disk.available
    disk.available = disk.afterRead ?? bavail
    return { bsize: 4096, blocks: 100, bavail }
  },
}))

vi.mock("./command.js", () => import("./test/docker.js"))

import { DockerCleanup } from "./docker-cleanup.js"
import { DockerEngine } from "./docker-engine.js"
import { SystemUpdateManager, type UpdateOperation } from "./system-updates.js"
import { fakeDocker } from "./test/docker.js"
import {
  relayHarness,
  TEST_NAMESPACE,
  type RelayHarness,
} from "./test/relay.js"

const appId = "d".repeat(12)

// Where the last deployment left the fake clock, so the next one starts
// a second later with its own deployment ID.
let clock = 0

afterEach(() => {
  disk.available = 50
  disk.afterRead = null
  disk.dockerAvailable = null
  vi.useRealTimers()
})

/**
 * A cleanup reading update records on disk, written as the update helper
 * writes them, through the Relay's own update manager.
 */
async function cleanupWithUpdates(
  harness: RelayHarness,
  operations: ReadonlyArray<UpdateOperation>
) {
  const directory = join(harness.config.dataDirectory, "updates")
  await mkdir(directory, { recursive: true })
  for (const operation of operations) {
    await writeFile(
      join(directory, `${operation.id}.json`),
      JSON.stringify(operation)
    )
  }
  const updates = new SystemUpdateManager(harness.config)
  return new DockerCleanup({
    config: harness.config,
    engine: new DockerEngine(harness.config.dockerSocket),
    lanes: harness.lanes,
    state: harness.state,
    updates: () => updates.cleanupState(),
  })
}

function update(
  fields: Pick<
    UpdateOperation,
    "component" | "requestedImage" | "startedAt" | "status"
  > &
    Partial<UpdateOperation>
): UpdateOperation {
  return {
    error: null,
    finishedAt: fields.status === "running" ? null : fields.startedAt,
    id: randomUUID(),
    previousImage: `ghcr.io/kiln-site/${fields.component}:latest`,
    targetContainer: `kiln-${fields.component}`,
    version: "0.1.0-nightly.2",
    ...fields,
  }
}

function appContainers() {
  return [...fakeDocker.containers.values()].filter(
    (container) => container.labels["kiln.app.id"] === appId
  )
}

async function deploy(harness: RelayHarness, config: Partial<AppConfig>) {
  vi.useFakeTimers({
    now: Math.max(Date.now(), clock + 1_000),
    toFake: ["Date", "setTimeout", "clearTimeout"],
  })
  await harness.apps.deploy(
    relayDeployAppSchema.parse({
      appId,
      config: { ...defaultAppConfig, image: "nginx:alpine", ...config },
      name: "Website",
    })
  )
  for (let step = 0; step < 10_000; step += 1) {
    const app = await harness.apps.get(appId)
    if (app.deployment?.state !== "running") {
      clock = Date.now()
      vi.useRealTimers()
      return app
    }
    await new Promise((resolve) => setImmediate(resolve))
    await vi.advanceTimersByTimeAsync(100)
  }
  throw new Error("The deployment never finished")
}

describe("leftover containers", () => {
  it("removes a replaced App container Docker refused once, after a restart, and keeps the one serving", async () => {
    const harness = await relayHarness()
    await harness.apps.create({ id: appId, name: "Website" })
    fakeDocker.images.set("nginx:alpine", {})
    await deploy(harness, {})
    const [first] = appContainers()
    fakeDocker.failNext(
      { command: "rm", target: first!.id },
      "removal of container is already in progress"
    )

    const second = await deploy(harness, { command: "serve --v2" })

    expect(second.deployment?.state).toBe("succeeded")
    expect(appContainers()).toHaveLength(2)
    const serving = appContainers().find(
      (container) => container.id !== first!.id
    )
    expect(serving?.state.running).toBe(true)

    const restarted = await harness.restart()
    // Targeted steps leave container retries to a full pass.
    await Effect.runPromise(
      restarted.cleanup.pass(
        { kind: "worker" },
        { managedImages: true, appImages: true, buildCache: true }
      )
    )
    expect(appContainers()).toHaveLength(2)
    await Effect.runPromise(restarted.cleanup.pass({ kind: "timer" }))

    expect(appContainers().map((container) => container.id)).toEqual([
      serving!.id,
    ])
    expect(await Effect.runPromise(harness.state.listDockerCleanups())).toEqual(
      []
    )
  })
})

describe("update leftovers", () => {
  const finished = update({
    batchId: "batch",
    component: "relay",
    requestedImage: "sha256:relay-new",
    startedAt: "2026-01-01T00:00:00.000Z",
    status: "succeeded",
  })

  function seedUpdate(helper: {
    readonly state: "created" | "exited" | "running"
  }) {
    fakeDocker.addContainer({
      image: "ghcr.io/kiln-site/relay:latest",
      labels: { "io.kiln.component": "relay" },
      name: "kiln-relay",
      running: true,
    })
    const backup = fakeDocker.addContainer({
      image: "ghcr.io/kiln-site/relay:old",
      labels: { "io.kiln.component": "relay" },
      name: "kiln-relay-kiln-backup-1767225600000",
      startedAt: "2026-01-01T00:00:00.000Z",
    })
    const container = fakeDocker.addContainer({
      image: "ghcr.io/kiln-site/relay:latest",
      labels: { "io.kiln.update-helper": "true" },
      name: "kiln-updater-batch",
      running: helper.state === "running",
      ...(helper.state === "exited" && {
        startedAt: "2026-01-01T00:00:00.000Z",
      }),
    })
    return { backup, helper: container }
  }

  it("removes a finished update's helper and the container it set aside, and nothing else", async () => {
    const harness = await relayHarness()
    const cleanup = await cleanupWithUpdates(harness, [finished])
    const { backup, helper } = seedUpdate({ state: "exited" })
    // Named like a set-aside container, but not one: a person's own, one
    // whose replacement isn't running, and another installation's; and a
    // helper of an update this Relay has no record of.
    fakeDocker.addContainer({ name: "web", running: true })
    const own = fakeDocker.addContainer({ name: "web-kiln-backup-1" })
    fakeDocker.addContainer({
      labels: { "io.kiln.component": "hearth" },
      name: "kiln-hearth",
    })
    const unreplaced = fakeDocker.addContainer({
      labels: { "io.kiln.component": "hearth" },
      name: "kiln-hearth-kiln-backup-1",
    })
    fakeDocker.addContainer({
      labels: { "io.kiln.component": "hearth" },
      name: "other-hearth",
      running: true,
    })
    const foreign = fakeDocker.addContainer({
      labels: {
        "io.kiln.component": "hearth",
        "io.kiln.installation": "another-installation",
      },
      name: "other-hearth-kiln-backup-1",
    })
    // From before installation labels, by an update this Relay didn't make.
    fakeDocker.addContainer({
      labels: { "io.kiln.component": "hearth" },
      name: "unlabeled-hearth",
      running: true,
    })
    const unlabeled = fakeDocker.addContainer({
      labels: { "io.kiln.component": "hearth" },
      name: "unlabeled-hearth-kiln-backup-1",
    })
    const unknownHelper = fakeDocker.addContainer({
      labels: { "io.kiln.update-helper": "true" },
      name: "kiln-updater-someone-elses",
      startedAt: "2026-01-01T00:00:00.000Z",
    })

    await Effect.runPromise(cleanup.pass({ kind: "timer" }))

    expect(fakeDocker.container(backup.id)).toBeUndefined()
    expect(fakeDocker.container(helper.id)).toBeUndefined()
    for (const kept of [own, unreplaced, foreign, unlabeled, unknownHelper]) {
      expect(fakeDocker.container(kept.id)).toBeDefined()
    }
    expect(fakeDocker.container("kiln-relay")?.state.running).toBe(true)
  })

  it("leaves the set-aside container while an update's helper is made or runs, since it may roll back to it", async () => {
    for (const state of ["created", "running"] as const) {
      const harness = await relayHarness()
      const cleanup = await cleanupWithUpdates(harness, [finished])
      const { backup, helper } = seedUpdate({ state })

      await Effect.runPromise(cleanup.pass({ kind: "timer" }))

      expect(fakeDocker.container(backup.id)).toBeDefined()
      expect(fakeDocker.container(helper.id)).toBeDefined()
      fakeDocker.reset()
    }
  })

  it("leaves everything while an update's record says it runs, before its helper exists", async () => {
    const harness = await relayHarness()
    const cleanup = await cleanupWithUpdates(harness, [
      update({
        component: "relay",
        requestedImage: "sha256:relay-next",
        startedAt: "2026-01-02T00:00:00.000Z",
        status: "running",
      }),
    ])
    const { backup } = seedUpdate({ state: "exited" })
    fakeDocker.container("kiln-updater-batch")!.name = "kiln-updater-old"
    // The image it's pulled, which nothing uses yet.
    fakeDocker.images.set("relay-next", { "io.kiln.component": "relay" })
    fakeDocker.untaggedImages.add("relay-next")

    await Effect.runPromise(cleanup.pass({ kind: "timer" }))

    expect(fakeDocker.container(backup.id)).toBeDefined()
    expect(fakeDocker.images.has("relay-next")).toBe(true)
  })
})

describe("leftovers from before updates were recorded", () => {
  it("removes a helper and set-aside container stopped over a day, and none that stopped since", async () => {
    const harness = await relayHarness()
    const dayAgo = new Date(Date.now() - 25 * 60 * 60_000).toISOString()
    const hourAgo = new Date(Date.now() - 60 * 60_000).toISOString()
    fakeDocker.addContainer({
      image: "ghcr.io/kiln-site/relay:latest",
      labels: { "io.kiln.component": "relay" },
      name: "kiln-relay",
      running: true,
    })
    const stopped = (
      name: string,
      labels: Record<string, string>,
      at: string
    ) =>
      fakeDocker.addContainer({
        finishedAt: at,
        image: "ghcr.io/kiln-site/relay:old",
        labels,
        name,
        startedAt: at,
      })
    const relay = { "io.kiln.component": "relay" }
    const helper = { "io.kiln.update-helper": "true" }
    const oldBackup = stopped(
      "kiln-relay-kiln-backup-1700000000000",
      relay,
      dayAgo
    )
    const newBackup = stopped(
      "kiln-relay-kiln-backup-1767225600000",
      relay,
      hourAgo
    )
    const oldHelper = stopped("kiln-updater-legacy", helper, dayAgo)
    const newHelper = stopped("kiln-updater-recent", helper, hourAgo)
    // Kiln's game servers share the prefix, and a stopped one stays; so
    // does a container labelled as a helper that isn't named like one.
    const server = stopped("kiln-e1534cce", {}, dayAgo)
    const odd = stopped("not-an-updater", helper, dayAgo)

    await Effect.runPromise(harness.cleanup.pass({ kind: "timer" }))

    expect(fakeDocker.container(oldBackup.id)).toBeUndefined()
    expect(fakeDocker.container(oldHelper.id)).toBeUndefined()
    for (const kept of [newBackup, newHelper, server, odd]) {
      expect(fakeDocker.container(kept.id)).toBeDefined()
    }
  })
})

describe("unused images", () => {
  it("removes an image none of Kiln's containers has used for a day, and never one Kiln didn't run", async () => {
    const harness = await relayHarness()
    const owned = { "kiln.relay.owner": TEST_NAMESPACE }
    const server = fakeDocker.addContainer({
      image: "ghcr.io/example/yolks:java_21",
      labels: {
        ...owned,
        [harness.config.serverIdLabel]: "e".repeat(32),
        "kiln.relay.managed": "true",
      },
      name: "kiln-test-kiln-eeeeeeee",
      running: true,
    })
    // A stopped database still uses its image.
    fakeDocker.addContainer({
      image: "postgres:17",
      labels: { ...owned, "kiln.database.id": "f".repeat(32) },
      name: "kiln-test-database",
    })
    // A person's own container, and an image they pulled.
    const theirs = fakeDocker.addContainer({
      image: "someone/app:1",
      name: "their-app",
    })
    fakeDocker.images.set("someone/tool:1", {})
    const pass = () =>
      Effect.runPromise(harness.cleanup.pass({ kind: "timer" }))
    await pass()

    // The game server is deleted, and so is the person's container.
    fakeDocker.removeContainer(server.name)
    fakeDocker.removeContainer(theirs.name)
    // A schedule from Hearth must respect the grace period, even though a
    // manual cleanup would already remove the game server's image.
    const scheduled = await Effect.runPromise(
      harness.cleanup.pass({ kind: "worker" })
    )
    expect(scheduled).toMatchObject({ images: 0, error: null })
    expect(fakeDocker.images.has("ghcr.io/example/yolks:java_21")).toBe(true)

    vi.useFakeTimers({
      now: Date.now() + 25 * 60 * 60_000,
      toFake: ["Date"],
    })
    await pass()

    expect([...fakeDocker.images.keys()].sort()).toEqual(
      ["postgres:17", "someone/app:1", "someone/tool:1"].sort()
    )
  })
})

describe("cleanup a person asks for", () => {
  it("removes Kiln's unused images at once, and only what a person chose besides", async () => {
    const harness = await relayHarness()
    const database = fakeDocker.addContainer({
      image: "postgres:16",
      labels: {
        "kiln.database.id": "f".repeat(32),
        "kiln.relay.owner": TEST_NAMESPACE,
      },
      name: "kiln-test-database",
    })
    await Effect.runPromise(harness.cleanup.pass({ kind: "timer" }))
    // The database is deleted a moment ago; someone pulled their own image.
    fakeDocker.removeContainer(database.name)
    fakeDocker.images.set("someone/tool:1", {})
    fakeDocker.buildCache = [
      { InUse: false, Size: 5_000_000 },
      { InUse: true, Size: 2_000_000 },
    ]

    const kilnOnly = await Effect.runPromise(
      harness.cleanup.cleanNow({ buildCache: false, unknownImages: false })
    )
    expect(kilnOnly).toMatchObject({ buildCacheBytes: 0, images: 1 })
    expect([...fakeDocker.images.keys()]).toEqual(["someone/tool:1"])
    expect(fakeDocker.buildCache).toHaveLength(2)

    const everything = await Effect.runPromise(
      harness.cleanup.cleanNow({ buildCache: true, unknownImages: true })
    )
    expect(everything).toMatchObject({ buildCacheBytes: 5_000_000, images: 1 })
    expect(fakeDocker.images.size).toBe(0)
    expect(fakeDocker.buildCache).toEqual([{ InUse: true, Size: 2_000_000 }])
  })
})

it("expires a burst of superseded builds and keeps the latest failure separately across restart", async () => {
  const harness = await relayHarness()
  const tags = []
  for (let i = 0; i < 8; i++) {
    const deploymentId = `2026121300000${i}`
    const tag = `kiln-app-${appId}:${deploymentId}`
    tags.push(tag)
    fakeDocker.images.set(tag, {
      "kiln.app.id": appId,
      "kiln.relay.owner": TEST_NAMESPACE,
    })
    fakeDocker.imageCreated.set(tag, Math.floor(Date.now() / 1000))
    await Effect.runPromise(
      harness.cleanup.recordDeployment({
        appId,
        deploymentId,
        imageIds: [`sha256:${tag}`],
        failed: i >= 6,
      })
    )
  }
  const restarted = await harness.restart()
  await Effect.runPromise(restarted.cleanup.pruneAppImages(appId))
  expect([...fakeDocker.images.keys()]).toEqual([tags[4], tags[5], tags[7]])
  vi.useFakeTimers({ now: Date.now() + 25 * 60 * 60_000, toFake: ["Date"] })
  await Effect.runPromise(restarted.cleanup.pass({ kind: "timer" }))
  expect([...fakeDocker.images.keys()]).toEqual([tags[4], tags[5]])
  await Effect.runPromise(
    restarted.cleanup.savePolicy({
      previous: defaultDockerPolicy,
      policy: { ...defaultDockerPolicy, appRetention: { [appId]: 1 } },
    })
  )
  await Effect.runPromise(restarted.cleanup.pruneAppImages(appId))
  expect([...fakeDocker.images.keys()]).toEqual([tags[5]])
})

describe("automatic Docker cleanup", () => {
  it("limits scheduled cleanup to the selected images and cache above the disk threshold", async () => {
    const harness = await relayHarness()
    const database = "postgres:16"
    fakeDocker.images.set(database, {})
    fakeDocker.images.set("someone/tool:1", {})
    await Effect.runPromise(
      harness.state.noteDockerImagesUsed(
        [{ imageId: "sha256:" + database, owner: "database:abc" }],
        Date.now() - 25 * 60 * 60_000
      )
    )
    const tags = []
    for (const deploymentId of ["20261213000001", "20261213000002"]) {
      const tag = `kiln-app-${appId}:${deploymentId}`
      tags.push(tag)
      fakeDocker.images.set(tag, {
        "kiln.app.id": appId,
        "kiln.relay.owner": TEST_NAMESPACE,
      })
      await Effect.runPromise(
        harness.cleanup.recordDeployment({
          appId,
          deploymentId,
          imageIds: [`sha256:${tag}`],
          failed: false,
        })
      )
    }
    fakeDocker.apiVersion = "1.48"
    fakeDocker.buildCache = [{ InUse: false, Size: 42, unusedHours: 72 }]
    const worker = { kind: "worker" } as const
    const cache = { managedImages: false, appImages: false, buildCache: true }
    disk.available = 10
    await Effect.runPromise(harness.cleanup.pass(worker, cache))
    expect(fakeDocker.buildCache).toHaveLength(1)
    await Effect.runPromise(
      harness.cleanup.savePolicy({
        previous: defaultDockerPolicy,
        policy: {
          ...defaultDockerPolicy,
          pruneCache: true,
          appRetention: { [appId]: 1 },
        },
      })
    )
    const apps = {
      appImages: true,
      managedImages: false,
      buildCache: false,
      minUsedPercent: 91,
    }
    await Effect.runPromise(harness.cleanup.pass(worker, apps))
    expect([...fakeDocker.images.keys()]).toEqual([
      database,
      "someone/tool:1",
      ...tags,
    ])
    disk.available = 9
    await Effect.runPromise(harness.cleanup.pass(worker, apps))
    expect([...fakeDocker.images.keys()]).toEqual([
      database,
      "someone/tool:1",
      tags[1],
    ])
    expect(fakeDocker.buildCache).toHaveLength(1)
    await Effect.runPromise(harness.cleanup.pass(worker, cache))
    expect(fakeDocker.buildCache).toHaveLength(0)
    expect(fakeDocker.images.has(database)).toBe(true)
    await Effect.runPromise(
      harness.cleanup.pass(worker, {
        managedImages: true,
        appImages: false,
        buildCache: false,
      })
    )
    expect([...fakeDocker.images.keys()]).toEqual(["someone/tool:1", tags[1]])
  })

  it("requires opt-in and a bounded Engine, and preserves recent and busy cache before builds", async () => {
    const harness = await relayHarness()
    disk.available = 12
    fakeDocker.buildCache = [
      { InUse: false, Size: 100, unusedHours: 48 },
      { InUse: false, Size: 20, unusedHours: 27 },
      { InUse: true, Size: 50, unusedHours: 72 },
    ]
    fakeDocker.images.set("someone/tool:1", {})
    await Effect.runPromise(harness.cleanup.beforeBuild(() => {}))
    expect(fakeDocker.buildCache).toHaveLength(3)
    const policy = { ...defaultDockerPolicy, pruneCache: true, cacheHours: 36 }
    await expect(
      Effect.runPromise(
        harness.cleanup.savePolicy({ previous: defaultDockerPolicy, policy })
      )
    ).rejects.toThrow(/Docker Engine/)
    fakeDocker.apiVersion = "1.48"
    await Effect.runPromise(
      harness.cleanup.savePolicy({ previous: defaultDockerPolicy, policy })
    )
    fakeDocker.apiVersion = "1.47"
    const restarted = await harness.restart()
    await expect(
      Effect.runPromise(
        restarted.cleanup.savePolicy({
          previous: defaultDockerPolicy,
          policy: defaultDockerPolicy,
        })
      )
    ).rejects.toThrow(/changed/)
    await Effect.runPromise(restarted.cleanup.pass({ kind: "timer" }))
    expect(fakeDocker.buildCache).toHaveLength(3)
    fakeDocker.apiVersion = "1.48"
    fakeDocker.info.DockerRootDir = "/var/lib/docker"
    const ready = await harness.restart()
    disk.dockerAvailable = 16
    await Effect.runPromise(ready.cleanup.beforeBuild(() => {}))
    expect(fakeDocker.buildCache).toHaveLength(3)
    disk.dockerAvailable = 15
    await Effect.runPromise(ready.cleanup.beforeBuild(() => {}))
    expect(fakeDocker.buildCache.map((record) => record.Size)).toEqual([20, 50])
    expect([...fakeDocker.images.keys()]).toEqual(["someone/tool:1"])
  })

  it("relaxes only the unused image grace at critical pressure and stops at the target", async () => {
    const harness = await relayHarness()
    fakeDocker.apiVersion = "1.48"
    const policy = {
      ...defaultDockerPolicy,
      pruneCache: true,
      criticalPercent: 90,
      targetPercent: 80,
    }
    await Effect.runPromise(
      harness.cleanup.savePolicy({ previous: defaultDockerPolicy, policy })
    )
    for (const image of ["postgres:16", "postgres:17"]) {
      fakeDocker.images.set(image, {})
      await Effect.runPromise(
        harness.state.noteDockerImagesUsed(
          [{ imageId: "sha256:" + image, owner: "database:abc" }],
          Date.now()
        )
      )
    }
    disk.available = 11
    await Effect.runPromise(harness.cleanup.pass({ kind: "timer" }))
    expect(fakeDocker.images.size).toBe(2)
    fakeDocker.buildCache = [{ InUse: false, Size: 42, unusedHours: 72 }]
    disk.available = 10
    disk.afterRead = 20
    await Effect.runPromise(harness.cleanup.pass({ kind: "timer" }))
    expect(fakeDocker.images.size).toBe(1)
    expect(fakeDocker.buildCache).toHaveLength(1)
  })
})

it("lets a deployment finish while an unrelated manual cache cleanup is running", async () => {
  const harness = await relayHarness()
  await harness.apps.create({ id: appId, name: "Website" })
  fakeDocker.images.set("nginx:alpine", {})
  const prune = fakeDocker.hold({ command: "builder prune" })
  const cleaning = Effect.runPromise(
    harness.cleanup.cleanNow({ buildCache: true, unknownImages: false })
  )
  try {
    await prune.reached
    expect((await deploy(harness, {})).deployment?.state).toBe("succeeded")
  } finally {
    prune.release()
    await cleaning
  }
})
