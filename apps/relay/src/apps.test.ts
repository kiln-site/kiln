import { chmod, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  defaultAppConfig,
  relayDeployAppSchema,
  type AppConfig,
  type RelayApp,
} from "@workspace/contracts"
import { Effect } from "effect"
import {
  afterEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vite-plus/test"

vi.mock("./command.js", () => import("./test/docker.js"))

import { DockerEngine } from "./docker-engine.js"
import { fakeDocker } from "./test/docker.js"
import { relayHarness, type RelayHarness } from "./test/relay.js"

const appId = "c".repeat(12)

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
})

async function createdApp() {
  const harness = await relayHarness()
  await harness.apps.create({ id: appId, name: "Website" })
  fakeDocker.images.set("nginx:alpine", {})
  return harness
}

// Where the last deployment left the fake clock, so the next one starts
// later and gets its own time.
let clock = 0

// Deploys and lets the new container settle, under fake timers, until the
// deployment finishes.
async function deploy(
  harness: RelayHarness,
  config: Partial<AppConfig>,
  registryLogins: Array<{
    password: string
    registry: string
    username: string
  }> = []
): Promise<RelayApp> {
  vi.useFakeTimers({
    now: Math.max(Date.now(), clock),
    toFake: ["Date", "setTimeout", "clearTimeout"],
  })
  await harness.apps.deploy({
    ...relayDeployAppSchema.parse({
      appId,
      config: { ...defaultAppConfig, image: "nginx:alpine", ...config },
      name: "Website",
    }),
    registryLogins,
  })
  // Docker and the filesystem are real I/O; each step lets them progress
  // before the clock moves on.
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

describe("a Compose App's volumes", () => {
  // JSON, which YAML takes too, so reading it needs no parser.
  const declaresVolume = {
    compose: JSON.stringify({
      services: {
        db: {
          image: "nginx:alpine",
          volumes: [{ source: "data", target: "/data", type: "volume" }],
        },
      },
      volumes: { data: {} },
    }),
    sourceType: "compose",
  } as const

  // `docker-compose … -p <project> … config`, which reads the file on stdin
  // and answers it as JSON under the project's name. `up` goes to the fake
  // daemon instead.
  async function readsComposeFiles() {
    const bin = await mkdtemp(join(tmpdir(), "kiln-compose-bin-"))
    onTestFinished(() => rm(bin, { force: true, recursive: true }))
    const program = join(bin, "docker-compose")
    await writeFile(
      program,
      [
        "#!/bin/sh",
        'while [ "$1" != "-p" ]; do shift; done',
        "file=$(cat)",
        `printf '{"name":"%s",%s' "$2" "\${file#?}"`,
        "",
      ].join("\n")
    )
    await chmod(program, 0o755)
    vi.stubEnv("PATH", `${bin}:${process.env.PATH ?? ""}`)
  }

  it("keep their data through a redeploy, and outlive the App", async () => {
    await readsComposeFiles()
    const harness = await createdApp()
    const first = await deploy(harness, declaresVolume)
    expect(first.deployment).toMatchObject({ state: "succeeded" })
    const [made, ...others] = fakeDocker.volumes.keys()
    expect(others).toEqual([])
    fakeDocker.volumes.get(made!)!.files.set("/rows", "kept")

    const again = await deploy(harness, declaresVolume)
    expect(again.deployment).toMatchObject({ state: "succeeded" })
    // The same one, never an empty one beside it.
    expect([...fakeDocker.volumes.keys()]).toEqual([made])
    const [container] = [...fakeDocker.containers.values()].filter(
      ({ labels }) => labels["kiln.app.id"] === appId
    )
    expect(container?.mounts).toMatchObject([
      { destination: "/data", source: made },
    ])

    await harness.apps.delete({ appId, deleteData: true })
    expect(fakeDocker.volumes.get(made!)?.files.get("/rows")).toBe("kept")
  })

  it("are never replaced by an empty one when the one kept is gone", async () => {
    await readsComposeFiles()
    const harness = await createdApp()
    await deploy(harness, declaresVolume)
    expect(fakeDocker.volumes.size).toBe(1)
    // Removed behind Kiln's back.
    fakeDocker.volumes.clear()

    const refused = await deploy(harness, declaresVolume)

    expect(refused.deployment).toMatchObject({ state: "failed" })
    expect(refused.deployment?.error).toContain("is gone from its Relay")
    expect(fakeDocker.volumes.size).toBe(0)
  })
})

describe("an App's registry logins", () => {
  // Compose and buildx read their logins from a file.
  it("are not left on the Relay or in a log when the deployment fails", async () => {
    const harness = await createdApp()
    vi.stubEnv("DOCKER_CONFIG", join(harness.config.dataDirectory, "none"))
    fakeDocker.failNext({ command: "buildx" }, "denied")

    const failed = await deploy(
      harness,
      { dockerfile: "FROM ghcr.io/first/base", sourceType: "dockerfile" },
      [{ password: "first-secret", registry: "ghcr.io", username: "first" }]
    )

    expect(failed.deployment?.state).toBe("failed")
    // The build had it.
    expect(
      fakeDocker.toolLogins.find(({ tool }) => tool === "buildx")?.logins
    ).toEqual({ "ghcr.io": "first:first-secret" })
    expect(
      await readdir(join(harness.config.dataDirectory, "registry-logins"))
    ).toEqual([])
    const log = await harness.apps.readDeployment(appId, failed.deployment!.id)
    expect(log).not.toBeNull()
    expect(JSON.stringify([failed, log])).not.toContain("first-secret")
  })

  it("go to their own registry alone, as the Relay's do", async () => {
    const harness = await relayHarness()
    const directory = join(harness.config.dataDirectory, "docker-config")
    await mkdir(directory)
    const encoded = (value: string) => Buffer.from(value).toString("base64")
    await writeFile(
      join(directory, "config.json"),
      JSON.stringify({
        auths: {
          "ghcr.io": { auth: encoded("relay:relay-secret") },
          "quay.io": { auth: encoded("quay:quay-secret") },
        },
      })
    )
    vi.stubEnv("DOCKER_CONFIG", directory)
    const engine = new DockerEngine(harness.config.dockerSocket)
    const logins = [
      { password: "app-secret", registry: "ghcr.io", username: "app" },
    ]
    for (const image of [
      "ghcr.io/a/b:1",
      "quay.io/a/b:1",
      "ghcr.io.evil.test/a:1",
    ]) {
      await Effect.runPromise(engine.pullImage(image, { logins }))
    }

    expect(fakeDocker.pulls.get("ghcr.io/a/b:1")).toMatchObject({
      password: "app-secret",
      username: "app",
    })
    expect(fakeDocker.pulls.get("quay.io/a/b:1")).toMatchObject({
      password: "quay-secret",
      username: "quay",
    })
    expect(fakeDocker.pulls.get("ghcr.io.evil.test/a:1")).toBeNull()
  })
})
