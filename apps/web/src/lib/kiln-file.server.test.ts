import {
  brickInstallAnswers,
  defaultAppConfig,
  kilnFileInstall,
  readKilnFile,
  type AppConfig,
} from "@workspace/contracts"
import { assert, describe, it } from "vite-plus/test"

import { heldByAppBrick, type AppBrickRecord } from "@/effect/managed-apps"
import { kilnConfiguration } from "@/lib/kiln-file.server"

// What a followed Kiln file takes, leaves and gives back of an App's
// configuration, commit after commit. Getting it wrong loses someone's own
// settings, or unmounts their data, without anyone having asked.

const app = { id: "a".repeat(12), name: "site" }

function configured(
  document: Record<string, unknown>,
  from: { config?: AppConfig; held?: AppBrickRecord | null } = {}
) {
  const read = readKilnFile(
    { format: "kiln.brick/v2", kind: "app", ...document },
    { fullName: "acme/site" }
  )
  if ("problem" in read) throw new Error(read.problem)
  const answers = brickInstallAnswers(read.file.recipe, {}, () => "made")
  const made = kilnFileInstall(read.file, answers)
  if ("problem" in made) throw new Error(made.problem)
  return kilnConfiguration({
    answers,
    app,
    commit: "c".repeat(40),
    config: from.config ?? { ...defaultAppConfig, sourceType: "github" },
    domains: made.install.domains,
    files: made.install.files.flatMap((file) =>
      "content" in file ? [file] : []
    ),
    held: from.held ?? null,
    install: made.install,
    name: "site",
    path: "kiln.yaml",
    source: "https://raw.githubusercontent.com/acme/site/main/kiln.yaml",
  })
}

const deploy = (parts: Record<string, unknown> = {}) => ({
  deploy: { type: "dockerfile", path: "Dockerfile", ...parts },
})

describe("kilnConfiguration", () => {
  it("leaves the lines of the environment its owner wrote", () => {
    const first = configured(deploy({ env: { LEVEL: "info", MODE: "a" } }))
    const edited = {
      ...first.config,
      environment: `${first.config.environment}# mine\nOWN=1\n`,
    }
    const next = configured(deploy({ env: { LEVEL: "debug" } }), {
      config: edited,
      held: first.record,
    })
    assert.equal(next.config.environment, "# mine\nOWN=1\nLEVEL=debug\n")
    assert.deepEqual(next.record.environment, ["LEVEL"])
    assert.sameMembers(next.changes, ["Changed LEVEL", "Removed MODE"])
  })

  it("unmounts a folder it no longer keeps and makes nothing of its volume", () => {
    const first = configured(deploy({ volumes: ["/data", "/cache"] }))
    assert.deepEqual(
      first.volumes.map(({ folder }) => folder),
      ["/data", "/cache"]
    )
    const next = configured(deploy({ volumes: ["/data"] }), {
      config: first.config,
      held: first.record,
    })
    assert.deepEqual(
      next.config.mounts.map((mount) => mount.target),
      ["/data"]
    )
    // Nothing to make: the folder it still keeps is on its volume already.
    assert.deepEqual(next.volumes, [])
    assert.deepEqual(next.record.volumes, ["/data"])
  })

  it("keeps a named folder's volume when the folder moves", () => {
    const volumeAt = (path: string) => {
      const made = configured(deploy({ volumes: [{ path, name: "data" }] }))
      return made.volumes[0]?.id
    }
    assert.equal(volumeAt("/data"), volumeAt("/var/data"))
    assert.notEqual(
      configured(deploy({ volumes: ["/data"] })).volumes[0]?.id,
      configured(deploy({ volumes: ["/var/data"] })).volumes[0]?.id
    )
  })

  it("leaves a folder on the volume its owner put it on", () => {
    const first = configured(deploy({ volumes: ["/data"] }))
    const moved = {
      ...first.config,
      mounts: first.config.mounts.map((mount) => ({
        ...mount,
        source: { type: "volume" as const, volumeId: "b".repeat(40) },
      })),
    }
    const next = configured(deploy({ volumes: ["/data"] }), {
      config: moved,
      held: first.record,
    })
    assert.deepEqual(next.config.mounts, moved.mounts)
    assert.deepEqual(next.volumes, [])
  })

  it("takes away the files it mounted, and no mount of its owner's", () => {
    const first = configured(
      deploy({ files: [{ path: "/etc/a", content: "a" }] })
    )
    const own = {
      id: "ownmount1",
      readOnly: true,
      service: null,
      source: { content: "mine", type: "file" as const },
      target: "/etc/mine",
    }
    const next = configured(deploy(), {
      config: { ...first.config, mounts: [...first.config.mounts, own] },
      held: first.record,
    })
    assert.deepEqual(next.config.mounts, [own])
    assert.deepEqual(next.record.file?.files, [])
  })

  it("leaves a limit it stops setting as it last was", () => {
    const first = configured({
      ...deploy(),
      settings: { limits: { memory: "512M", cpu: 1 } },
    })
    const next = configured(
      { ...deploy(), settings: { limits: { cpu: 2 } } },
      { config: first.config, held: first.record }
    )
    assert.deepEqual(next.config.serviceLimits, {
      app: { cpuMillis: 2000, memoryBytes: 512 * 1024 ** 2 },
    })
    assert.deepEqual(next.record.file?.limits, { "": ["cpu"] })
  })

  it("holds what it set against a change made by hand, and nothing else", () => {
    const { config, record } = configured({
      ...deploy({
        env: { LEVEL: "info" },
        files: [{ path: "/etc/a", content: "a" }],
        volumes: ["/data"],
      }),
      settings: { limits: { memory: "512M" } },
    })
    const changed = (next: Partial<AppConfig>) =>
      heldByAppBrick(config, { ...config, ...next }, record)
    assert.isNull(changed({ environment: `${config.environment}OWN=1\n` }))
    assert.isNotNull(changed({ environment: "LEVEL=debug\n" }))
    assert.isNotNull(
      changed({
        mounts: config.mounts.filter((mount) => mount.target !== "/etc/a"),
      })
    )
    assert.isNotNull(
      changed({
        mounts: config.mounts.filter((mount) => mount.target !== "/data"),
      })
    )
    assert.isNotNull(
      changed({
        serviceLimits: { app: { cpuMillis: null, memoryBytes: 1024 ** 3 } },
      })
    )
    // The CPU limit is its owner's: the file sets only memory.
    assert.isNull(
      changed({
        serviceLimits: {
          app: { cpuMillis: 1000, memoryBytes: 512 * 1024 ** 2 },
        },
      })
    )
  })
})
