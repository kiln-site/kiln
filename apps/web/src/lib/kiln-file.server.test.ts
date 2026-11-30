import { readFileSync } from "node:fs"
import {
  defaultAppConfig,
  readKilnFile,
  type AppConfig,
} from "@workspace/contracts"
import { Effect } from "effect"
import { afterEach, assert, describe, it, vi } from "vite-plus/test"
import { parse } from "yaml"

import {
  heldByKilnFile,
  kilnConfiguration,
  kilnConfigurationProblem,
  kilnVolume,
  readKilnFileAtEffect,
  readKilnMountedFilesEffect,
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

describe("readKilnMountedFilesEffect", () => {
  afterEach(() => vi.unstubAllGlobals())

  it("refuses a file that isn't text, which it would keep changed", async () => {
    // GitHub, with one file of text and one in an older encoding.
    const repository: Record<string, Buffer> = {
      "deploy/app.json": Buffer.from('{"café":true}'),
      "deploy/legacy.conf": Buffer.from([0x63, 0x61, 0x66, 0xe9]),
      // A Kiln file whose one variable holds a byte that is no text.
      "kiln.yaml": Buffer.concat([
        Buffer.from(
          "format: kiln.file/v1\nbuild: { type: dockerfile, path: Dockerfile }\nenvironment: { NAME: caf"
        ),
        Buffer.from([0xe9]),
        Buffer.from(" }\n"),
      ]),
    }
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      const url = new URL(input instanceof Request ? input.url : String(input))
      const bytes =
        repository[
          decodeURIComponent(url.pathname).replace(
            "/repos/octo/site/contents/",
            ""
          )
        ]
      return bytes === undefined
        ? Response.json({ message: "Not Found" }, { status: 404 })
        : Response.json({
            content: bytes.toString("base64"),
            encoding: "base64",
            size: bytes.length,
            type: "file",
          })
    })
    const mounted = (file: string) => {
      const read = readKilnFile({
        format: "kiln.file/v1",
        build: { type: "dockerfile", path: "Dockerfile" },
        mounts: [{ path: "/etc/app.conf", file }],
      })
      if ("problem" in read) throw new Error(read.problem)
      return readKilnMountedFilesEffect("token", "octo/site", "main", read.file)
    }
    assert.deepEqual(await Effect.runPromise(mounted("deploy/app.json")), {
      "deploy/app.json": '{"café":true}',
    })
    const refused = await Effect.runPromise(
      Effect.flip(mounted("deploy/legacy.conf"))
    )
    assert.include(refused.message, "deploy/legacy.conf isn't UTF-8 text")
    // The Kiln file itself is read the same way, and said to have a
    // problem, as one that isn't YAML is.
    assert.deepEqual(
      await Effect.runPromise(
        readKilnFileAtEffect("token", "octo/site", "kiln.yaml", "main")
      ),
      { path: "kiln.yaml", problem: "It isn't UTF-8 text" }
    )
  })
})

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
    assert.equal(next.config.environment, "# mine\nOWN=1\nLEVEL=debug\n")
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

  it("takes a mount its owner had at a path the file comes to name", () => {
    const own = {
      id: "ownmount1",
      readOnly: false,
      service: null,
      source: { type: "volume" as const, volumeId: "b".repeat(40) },
      target: "/data",
    }
    const next = configured(
      { mounts: [{ path: "/data", volume: "data" }] },
      { config: { ...fresh, mounts: [own] } }
    )
    assert.deepEqual(mountedAt(next.config), {
      "/data": kilnVolume(app, "data").id,
    })
  })

  it("leaves a limit it stops setting as it last was", () => {
    const first = configured({ limits: { memory: "512M", cpu: 1 } })
    const next = configured(
      { limits: { cpu: 2 } },
      { config: first.config, held: first.held }
    )
    assert.deepEqual(next.config.serviceLimits, {
      app: { cpuMillis: 2000, memoryBytes: 512 * 1024 ** 2 },
    })
    assert.deepEqual(next.held.limits, { "": ["cpu"] })
  })

  it("leaves how an App starts as its owner has it, until the file says", () => {
    const own = {
      ...fresh,
      command: "npm run prod",
      healthcheck: { command: "curl -f localhost" },
    }
    const untold = configured({}, { config: own })
    assert.equal(untold.config.command, "npm run prod")
    assert.deepEqual(untold.config.healthcheck, own.healthcheck)
    assert.deepEqual(untold.held.holds, [])
    const said = configured(
      { command: "node server.js" },
      { config: untold.config, held: untold.held }
    )
    assert.equal(said.config.command, "node server.js")
    assert.deepEqual(said.config.healthcheck, own.healthcheck)
    // And stops saying it: its image's own, and its owner's to set again.
    const unsaid = configured({}, { config: said.config, held: said.held })
    assert.equal(unsaid.config.command, "")
    assert.deepEqual(unsaid.held.holds, [])
  })

  it("publishes its ports beside those its owner published", () => {
    const own = {
      containerPort: 9000,
      hostPort: 9000,
      protocol: "tcp" as const,
    }
    const first = configured(
      { ports: [{ containerPort: 25, hostPort: 2525 }] },
      { config: { ...fresh, ports: [own] } }
    )
    assert.deepEqual(first.config.ports, [
      own,
      { containerPort: 25, hostPort: 2525, protocol: "tcp" },
    ])
    const next = configured({}, { config: first.config, held: first.held })
    assert.deepEqual(next.config.ports, [own])
  })

  it("says when what it makes couldn't be saved beside its owner's", () => {
    const own = Array.from({ length: 31 }, (_, index) => ({
      id: `ownmount${String(index).padStart(2, "0")}`,
      readOnly: true,
      service: null,
      source: { content: "mine", type: "file" as const },
      target: `/etc/mine-${index}`,
    }))
    const config = { ...fresh, mounts: own }
    assert.isNull(
      kilnConfigurationProblem(
        configured({ mounts: [{ path: "/a", volume: "a" }] }, { config })
      )
    )
    const crowded = configured(
      {
        mounts: [
          { path: "/a", volume: "a" },
          { path: "/b", volume: "b" },
        ],
      },
      { config }
    )
    assert.match(kilnConfigurationProblem(crowded) ?? "", /mounts/u)
  })
})

describe("heldByKilnFile", () => {
  it("holds what the file set against a change by hand, and nothing else", () => {
    const { config, held } = configured({
      environment: { LEVEL: "info" },
      limits: { memory: "512M" },
      mounts: [{ path: "/data", volume: "data" }],
      ports: [{ containerPort: 25, hostPort: 2525 }],
    })
    const changed = (next: Partial<AppConfig>) =>
      heldByKilnFile(config, { ...config, ...next }, held)
    // Its owner's to add to, and to change what the file didn't say.
    assert.isNull(changed({ environment: `${config.environment}OWN=1\n` }))
    assert.isNull(changed({ command: "npm run prod" }))
    assert.isNull(
      changed({
        serviceLimits: {
          app: { cpuMillis: 1000, memoryBytes: 512 * 1024 ** 2 },
        },
      })
    )
    assert.isNull(
      changed({
        ports: [
          ...config.ports,
          { containerPort: 9000, hostPort: 9000, protocol: "tcp" },
        ],
      })
    )
    // The file's to change.
    assert.isNotNull(changed({ sourceType: "image" }))
    assert.isNotNull(changed({ environment: "LEVEL=debug\n" }))
    assert.isNotNull(changed({ mounts: [] }))
    assert.isNotNull(
      changed({
        mounts: config.mounts.map((mount) => ({ ...mount, readOnly: true })),
      })
    )
    assert.isNotNull(changed({ ports: [] }))
    assert.isNotNull(
      changed({
        serviceLimits: { app: { cpuMillis: null, memoryBytes: 1024 ** 3 } },
      })
    )
    const started = configured({ command: "node server.js" })
    assert.isNotNull(
      heldByKilnFile(
        started.config,
        { ...started.config, command: "npm start" },
        started.held
      )
    )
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
    const read = readKilnFile(parse(example))
    if ("problem" in read) throw new Error(read.problem)
    const made = kilnConfiguration({
      app,
      config: fresh,
      file: read.file,
      files: {},
      held: null,
    })
    assert.isNull(kilnConfigurationProblem(made))
  })
})
