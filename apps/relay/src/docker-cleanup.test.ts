import { randomUUID } from "node:crypto"
import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"

import { Effect } from "effect"
import { describe, expect, it, vi } from "vite-plus/test"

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

describe("update leftovers", () => {
  const finished = update({
    batchId: "batch",
    component: "relay",
    requestedImage: "sha256:relay-new",
    startedAt: "2026-01-01T00:00:00.000Z",
    status: "succeeded",
  })

  function seedUpdate() {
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
    const helper = fakeDocker.addContainer({
      image: "ghcr.io/kiln-site/relay:latest",
      labels: { "io.kiln.update-helper": "true" },
      name: "kiln-updater-batch",
      startedAt: "2026-01-01T00:00:00.000Z",
    })
    return { backup, helper }
  }

  it("removes a finished update's helper and the container it set aside, and nothing else", async () => {
    const harness = await relayHarness()
    const cleanup = await cleanupWithUpdates(harness, [finished])
    const { backup, helper } = seedUpdate()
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
    const { backup } = seedUpdate()
    fakeDocker.container("kiln-updater-batch")!.name = "kiln-updater-old"
    // The image it's pulled, which nothing uses yet.
    fakeDocker.images.set("relay-next", { "io.kiln.component": "relay" })
    fakeDocker.untaggedImages.add("relay-next")

    await Effect.runPromise(cleanup.pass({ kind: "timer" }))

    expect(fakeDocker.container(backup.id)).toBeDefined()
    expect(fakeDocker.images.has("relay-next")).toBe(true)
  })
})

describe("cleanup a person asks for", () => {
  it("removes Kiln's unused images, and not one a person brought themselves", async () => {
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

    const cleaned = await Effect.runPromise(
      harness.cleanup.cleanNow({ buildCache: false, unknownImages: false })
    )
    expect(cleaned).toMatchObject({ images: 1 })
    expect([...fakeDocker.images.keys()]).toEqual(["someone/tool:1"])
  })
})
