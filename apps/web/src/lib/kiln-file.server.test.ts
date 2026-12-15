import { readFileSync } from "node:fs"
import {
  defaultAppConfig,
  parseYaml,
  readKilnFile,
  type AppConfig,
} from "@workspace/contracts"
import { Result } from "effect"
import { assert, describe, it } from "vite-plus/test"

import {
  kilnConfiguration,
  kilnConfigurationProblem,
  kilnVolume,
  type KilnFileHeld,
} from "@/lib/kiln-file.server"

// What a Kiln file takes, leaves and gives back of an App's configuration,
// each time it is read. Getting it wrong loses someone's own settings, or
// mounts their data somewhere else, without anyone having asked.

const app = { id: "a".repeat(12), name: "site" }
const fresh: AppConfig = { ...defaultAppConfig, sourceType: "github" }

function configured(
  document: Record<string, unknown>,
  from: { config?: AppConfig; held?: KilnFileHeld | null } = {}
) {
  const read = readKilnFile({
    format: "kiln.file/v1",
    build: { type: "dockerfile", path: "Dockerfile" },
    ...document,
  })
  if ("problem" in read) throw new Error(read.problem)
  return kilnConfiguration({
    app,
    config: from.config ?? fresh,
    connected: {},
    file: read.file,
    files: { "deploy/app.json": "{}" },
    held: from.held ?? null,
  })
}

const mountedAt = (config: AppConfig) =>
  Object.fromEntries(
    config.mounts.map((mount) => [
      mount.target,
      mount.source.type === "volume"
        ? mount.source.volumeId
        : mount.source.type,
    ])
  )

describe("kilnConfiguration", () => {
  it("leaves the lines of the environment its owner wrote", () => {
    const first = configured({ environment: { LEVEL: "info", MODE: "a" } })
    const edited = {
      ...first.config,
      environment: `${first.config.environment}# mine\nOWN=1\n`,
    }
    const next = configured(
      { environment: { LEVEL: "debug" } },
      { config: edited, held: first.held }
    )
    // The file's variable in its own place, the owner's lines as written.
    assert.equal(next.config.environment, "LEVEL=debug\n# mine\nOWN=1\n")
    assert.deepEqual(next.held.environment, ["LEVEL"])
    assert.sameMembers(next.changes, ["Changed LEVEL", "Removed MODE"])
  })

  it("mounts a volume by its name, wherever the file mounts it", () => {
    const photos = kilnVolume(app, "photos").id
    const cache = kilnVolume(app, "cache").id
    const first = configured({
      mounts: [
        { path: "/a", volume: "photos" },
        { path: "/b", volume: "cache" },
      ],
    })
    assert.deepEqual(mountedAt(first.config), { "/a": photos, "/b": cache })
    assert.sameMembers(
      first.volumes.map((volume) => volume.id),
      [photos, cache]
    )
    // Moved: the same volume, mounted somewhere else.
    const moved = configured(
      {
        mounts: [
          { path: "/srv/photos", volume: "photos" },
          { path: "/b", volume: "cache" },
        ],
      },
      { config: first.config, held: first.held }
    )
    assert.deepEqual(mountedAt(moved.config), {
      "/b": cache,
      "/srv/photos": photos,
    })
    // Exchanged: each volume goes with its name.
    const exchanged = configured(
      {
        mounts: [
          { path: "/b", volume: "photos" },
          { path: "/a", volume: "cache" },
        ],
      },
      { config: first.config, held: first.held }
    )
    assert.deepEqual(mountedAt(exchanged.config), { "/a": cache, "/b": photos })
  })

  it("takes away what it mounted, and no mount of its owner's", () => {
    const first = configured({
      mounts: [
        { path: "/data", volume: "data" },
        { path: "/etc/app.json", file: "deploy/app.json" },
      ],
    })
    const own = {
      id: "ownmount1",
      readOnly: true,
      service: null,
      source: { content: "mine", type: "file" as const },
      target: "/etc/mine",
    }
    const next = configured(
      {},
      {
        config: { ...first.config, mounts: [...first.config.mounts, own] },
        held: first.held,
      }
    )
    assert.deepEqual(next.config.mounts, [own])
    assert.deepEqual(next.held.mounts, [])
    // What it made a volume for, it makes nothing of now.
    assert.deepEqual(next.volumes, [])
  })
})

describe("the Kiln file's spec", () => {
  // People copy it into their repositories to start from.
  it("gives an example that is read, and makes an App's settings", () => {
    const spec = readFileSync(
      new URL("../../../../docs/kiln-file.md", import.meta.url),
      "utf8"
    )
    const example = /```yaml\n([\s\S]*?)```/u.exec(spec)?.[1] ?? ""
    const read = readKilnFile(Result.getOrThrow(parseYaml(example)))
    if ("problem" in read) throw new Error(read.problem)
    const made = kilnConfiguration({
      app,
      config: fresh,
      connected: {},
      file: read.file,
      files: {},
      held: null,
    })
    assert.isNull(kilnConfigurationProblem(made))
  })
})
