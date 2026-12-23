import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { it as effectIt } from "@effect/vitest"
import { Effect } from "effect"
import { afterEach, describe, expect } from "vite-plus/test"

import { SystemUpdateManager } from "./system-updates.js"
import { fakeDocker } from "./test/docker.js"
import { KILN_IMAGE_SOURCE } from "./update-container.js"

const targetImage = `ghcr.io/kiln-site/relay@sha256:${"a".repeat(64)}`
const installationId = "0b7e5f0e-6d0f-4a4f-9a51-0f1f6c1d2a3b"

/** Updates on a machine running a Relay and a Hearth, with a release to take. */
async function updates(
  options: Omit<
    ConstructorParameters<typeof SystemUpdateManager>[0],
    "dockerSocket"
  >,
  hooks: ConstructorParameters<typeof SystemUpdateManager>[1] = {}
) {
  const labels = (component: string, version: string) => ({
    "io.kiln.component": component,
    "org.opencontainers.image.source": KILN_IMAGE_SOURCE,
    "org.opencontainers.image.version": version,
  })
  for (const component of ["relay", "hearth"]) {
    fakeDocker.addContainer({
      hostname: `${component}-hostname`,
      image: `ghcr.io/kiln-site/${component}:latest`,
      labels: labels(component, "0.1.0-nightly.1"),
      name: `kiln-${component}`,
      running: true,
    })
  }
  fakeDocker.images.set(targetImage, labels("relay", "0.1.0-nightly.18"))
  return new SystemUpdateManager(
    { ...options, dockerSocket: await fakeDocker.listen() },
    hooks
  )
}

afterEach(() => {
  fakeDocker.reset()
})

const relayUpdate = {
  helperImage: targetImage,
  targetContainer: "kiln-relay",
  targetImage,
  version: "0.1.0",
}

describe("system updates", () => {
  // The helper runs the new Relay's image, so what it is started with is a
  // contract between versions.
  effectIt.effect("starts the new release's helper as it expects", () =>
    withTemporaryDataDirectory((dataDirectory) =>
      Effect.gen(function* () {
        const manager = yield* Effect.promise(() => updates({ dataDirectory }))

        const operation = yield* manager.start(relayUpdate)

        expect(operation).toMatchObject({ status: "running", version: "0.1.0" })
        const helper = fakeDocker.container(`kiln-updater-${operation.batchId}`)
        expect(helper?.env).toEqual({
          KILN_CONTAINER_LOG_LIMIT: "100m",
          KILN_UPDATE_BATCH_ID: operation.batchId,
          KILN_UPDATE_DATA_DIR: join(dataDirectory, "updates"),
        })
        expect(helper?.state.running).toBe(true)
        expect(helper?.volumesFrom[0]).toBe(
          fakeDocker.container("kiln-relay")!.id
        )
      })
    )
  )

  effectIt.effect("rejects a container labeled for another installation", () =>
    withTemporaryDataDirectory((dataDirectory) =>
      Effect.gen(function* () {
        const manager = yield* Effect.promise(() =>
          updates({ dataDirectory, installationId })
        )
        fakeDocker.container("kiln-hearth")!.labels["io.kiln.installation"] =
          "another-installation"

        const inspection = yield* manager.inspect("hearth-hostname")

        expect(inspection.sameInstallation).toBe(false)
        expect(inspection.eligible).toBe(false)
      })
    )
  )

  // The installer starts the Relay without the installation label, and Kiln
  // installed on it fixes the installation ID: refusing itself, it could
  // never update again.
  effectIt.effect("updates its own unlabeled container, but no other", () =>
    withTemporaryDataDirectory((dataDirectory) =>
      Effect.gen(function* () {
        const manager = yield* Effect.promise(() =>
          updates(
            { dataDirectory, installationId, installationIdConfigured: true },
            {
              ownContainer: Effect.sync(
                () => fakeDocker.container("kiln-relay")!.id
              ),
            }
          )
        )

        expect(yield* manager.inspect("relay-hostname")).toMatchObject({
          eligible: true,
          sameInstallation: true,
        })
        expect(yield* manager.inspect("hearth-hostname")).toMatchObject({
          eligible: false,
          sameInstallation: false,
        })
      })
    )
  )
})

function withTemporaryDataDirectory<A, E, R>(
  use: (directory: string) => Effect.Effect<A, E, R>
) {
  return Effect.acquireUseRelease(
    Effect.promise(() => mkdtemp(join(tmpdir(), "kiln-system-updates-"))),
    use,
    (directory) =>
      Effect.promise(() => rm(directory, { force: true, recursive: true }))
  )
}
