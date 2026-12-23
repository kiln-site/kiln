import { chmod, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

import {
  brickRecipeSchema,
  defaultAppConfig,
  MINIMUM_INSTANCE_DISK_LIMIT_BYTES,
  relayCreateInstanceSchema,
  relayDeployAppSchema,
  type AppConfig,
  type RelayApp,
} from "@workspace/contracts"
import { Effect } from "effect"
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test"

vi.mock("./command.js", () => import("./test/docker.js"))

import { DockerEngine } from "./docker-engine.js"
import { fakeDocker } from "./test/docker.js"
import { composeVolumeId, RelayVolumes } from "./volumes.js"
import {
  relayHarness,
  TEST_NAMESPACE,
  type RelayHarness,
} from "./test/relay.js"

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
  id = appId
): Promise<RelayApp> {
  useDeploymentClock()
  await harness.apps.deploy(deployment(config, id))
  return settledDeployment(harness, id)
}

function deployment(config: Partial<AppConfig>, id = appId) {
  return relayDeployAppSchema.parse({
    appId: id,
    config: { ...defaultAppConfig, image: "nginx:alpine", ...config },
    name: "Website",
  })
}

function useDeploymentClock() {
  vi.useFakeTimers({
    now: Math.max(Date.now(), clock),
    toFake: ["Date", "setTimeout", "clearTimeout"],
  })
}

async function settledDeployment(
  harness: RelayHarness,
  id = appId
): Promise<RelayApp> {
  const [app] = await settledDeployments(harness, [id])
  return app!
}

async function settledDeployments(
  harness: RelayHarness,
  ids: ReadonlyArray<string>
): Promise<Array<RelayApp>> {
  // Docker and the filesystem are real I/O; each step lets them progress
  // before the clock moves on.
  for (let step = 0; step < 10_000; step += 1) {
    const apps = await Promise.all(ids.map((id) => harness.apps.get(id)))
    if (apps.every((app) => app.deployment?.state !== "running")) {
      clock = Date.now()
      vi.useRealTimers()
      return apps
    }
    await new Promise((resolve) => setImmediate(resolve))
    await vi.advanceTimersByTimeAsync(100)
  }
  throw new Error("The deployment never finished")
}

// `docker-compose config`, which Relay runs to read a Compose file: the file
// on stdin as JSON. Compose's `up` and buildx's `build` go through the fake
// daemon's `command()` boundary, which refuses the docker CLI.
async function composeConfigCommand(): Promise<() => Promise<void>> {
  const bin = await mkdtemp(join(tmpdir(), "kiln-compose-bin-"))
  const relay = fileURLToPath(new URL("../package.json", import.meta.url))
  await writeFile(
    join(bin, "docker-compose"),
    [
      "#!/usr/bin/env node",
      `const { Yaml } = require("module").createRequire(${JSON.stringify(relay)})("effect/encoding")`,
      "const parse = (text) => Yaml.parse(text).success",
      "const args = process.argv.slice(2)",
      'if (args.at(-3) !== "config") process.exit(1)',
      'let input = ""',
      'process.stdin.on("data", (chunk) => (input += chunk))',
      // The project it is run as names it, whatever name the file gives.
      'process.stdin.on("end", () => process.stdout.write(JSON.stringify({ ...parse(input), name: args[args.indexOf("-p") + 1] })))',
    ].join("\n")
  )
  await chmod(join(bin, "docker-compose"), 0o755)
  vi.stubEnv("PATH", `${bin}:${process.env.PATH ?? ""}`)
  return () => rm(bin, { force: true, recursive: true })
}

function relayVolumes(harness: RelayHarness) {
  return new RelayVolumes(
    harness.config,
    new DockerEngine(harness.config.dockerSocket),
    harness.state,
    () => harness.lifecycle.hostDataDirectory()
  )
}

function appContainers(id = appId) {
  return [...fakeDocker.containers.values()].filter(
    (container) => container.labels["kiln.app.id"] === id
  )
}

it("checks only this Relay's services for an App's routes, including stopped services", async () => {
  const { apps } = await createdApp()
  expect(await apps.routeContainers(appId)).toEqual([])
  const labels = {
    "kiln.app.id": appId,
    "kiln.app.service": "web",
    "kiln.relay.owner": TEST_NAMESPACE,
    "kiln.resource.kind": "app",
  }
  fakeDocker.addContainer({ name: "web", labels, networks: ["edge"] })
  fakeDocker.addContainer({
    name: "foreign",
    labels: { ...labels, "kiln.relay.owner": "another" },
  })
  expect(await apps.routeContainers(appId)).toEqual([
    { labels, networks: ["edge"], service: "web" },
  ])
  await expect(apps.routeContainers("b".repeat(12))).rejects.toThrow(
    "App not found"
  )
})

describe("rolling deployments", () => {
  it("stops the running container first when it writes to a mounted path, but not when it only reads one", async () => {
    const harness = await createdApp()
    const mounts = (readOnly: boolean) => [
      {
        id: "nodepath1",
        readOnly,
        service: null,
        source: { path: "/srv/shared", type: "host" as const },
        target: "/shared",
      },
    ]
    await deploy(harness, { mounts: mounts(false) })

    const writing = await deploy(harness, {
      command: "serve --v2",
      mounts: mounts(false),
    })
    expect(writing.deployment).toMatchObject({
      rolling: false,
      state: "succeeded",
    })

    const reading = await deploy(harness, {
      command: "serve --v3",
      mounts: mounts(true),
    })
    expect(reading.deployment).toMatchObject({
      rolling: true,
      state: "succeeded",
    })
    expect(appContainers()).toHaveLength(1)
  })

  // Two Prometheus containers on one state folder: the new one can't take
  // the old one's lock, so it must wait for the old one to stop.
  it("stops a Compose App's running containers first when a service binds a path on the node read-write", async () => {
    const removeCompose = await composeConfigCommand()
    const harness = await createdApp()
    const compose = (readOnly: boolean, image = "nginx:alpine") =>
      [
        "services:",
        "  prometheus:",
        `    image: ${image}`,
        "    volumes:",
        "      - type: bind",
        "        source: /srv/state/prometheus",
        "        target: /prometheus",
        ...(readOnly ? ["        read_only: true"] : []),
        "",
      ].join("\n")
    fakeDocker.images.set("nginx:stable", {})
    await deploy(harness, { compose: compose(false), sourceType: "compose" })

    const writing = await deploy(harness, {
      compose: compose(false, "nginx:stable"),
      sourceType: "compose",
    })
    expect(writing.deployment).toMatchObject({
      rolling: false,
      state: "succeeded",
    })

    const reading = await deploy(harness, {
      compose: compose(true),
      sourceType: "compose",
    })
    expect(reading.deployment).toMatchObject({
      rolling: true,
      state: "succeeded",
    })
    expect(appContainers()).toHaveLength(1)
    await removeCompose()
  })
})

// An App's Brick says how to tell it is ready, and its configuration
// carries that as its container's health check. A deployment waits on it:
// a new container that never passes it must not take the place of the one
// that works.
describe("an App whose configuration gives a health check", () => {
  const healthcheck = { command: "wget -qO- http://127.0.0.1/ >/dev/null" }

  async function checking(harness: RelayHarness) {
    useDeploymentClock()
    await harness.apps.deploy(deployment({ healthcheck }))
    return vi.waitUntil(
      async () => {
        const app = await harness.apps.get(appId)
        const running = app.containers.find((container) => container.running)
        return running && fakeDocker.container(running.id)
      },
      { timeout: 60_000 }
    )
  }

  it("keeps the last probe failure alongside the container log without publishing probe output", async () => {
    const harness = await createdApp()
    const container = await checking(harness)
    container.state.health = "unhealthy"
    container.state.healthLog = [
      { ExitCode: 7, Output: "Connection refused" },
      {
        ExitCode: 22,
        Output: [
          "Authorization: Bearer private-token",
          "curl: (22) The requested URL returned error: 503",
          "\u001b[31mhttps://user:private-password@example.test/",
          "private-body".repeat(1_000),
        ].join("\n"),
      },
    ]
    container.logs.push({
      text: "listening on port 80",
      time: new Date().toISOString(),
    })

    const failed = await settledDeployment(harness)
    const restored = await harness.restart()
    const log = await restored.apps.readDeployment(appId, failed.deployment!.id)
    const text = log?.lines.map((line) => line.text).join("\n")
    expect(text).toContain("listening on port 80")
    expect(text).toMatch(/exit.*22.*HTTP 503/iu)
    expect(text).not.toMatch(/connection refused/iu)
    expect(JSON.stringify(log)).not.toMatch(
      /private-|Authorization|example\.test|\\u001b/u
    )
    expect(JSON.stringify(failed)).not.toMatch(/private-|HTTP 503/u)
  })

  it("reports a failed probe when Docker still says starting at the deadline", async () => {
    const harness = await createdApp()
    const container = await checking(harness)
    container.state.health = "starting"
    container.state.healthLog = [{ ExitCode: 42, Output: "private-response" }]
    const inspect = fakeDocker.hold({
      command: "inspect",
      target: container.name,
    })
    await vi.advanceTimersByTimeAsync(5_000)
    await inspect.reached
    vi.setSystemTime(Date.now() + 11 * 60_000)
    inspect.release()

    const failed = await settledDeployment(harness)
    const log = await harness.apps.readDeployment(appId, failed.deployment!.id)
    expect(failed.deployment?.state).toBe("failed")
    expect(log?.lines.some((line) => /exit.*42/iu.test(line.text))).toBe(true)
    expect(JSON.stringify(log)).not.toContain("private-response")
  })

  it("doesn't read or remove another App's container that took the same name", async () => {
    const harness = await createdApp()
    const original = await checking(harness)
    fakeDocker.removeContainer(original.id)
    const other = fakeDocker.addContainer({
      labels: { ...original.labels, "kiln.app.id": "d".repeat(12) },
      name: original.name,
      running: true,
    })
    other.state.health = "unhealthy"
    other.state.healthLog = [{ ExitCode: 1, Output: "HTTP 403" }]
    other.logs.push({ text: "private-log", time: new Date().toISOString() })

    const failed = await settledDeployment(harness)
    const log = await harness.apps.readDeployment(appId, failed.deployment!.id)
    expect(failed.deployment?.state).toBe("failed")
    expect(JSON.stringify(log)).not.toMatch(/private-log|HTTP 403/u)
    expect(fakeDocker.container(other.id)?.state.running).toBe(true)
  })

  it("keeps the running container when the new one fails it", async () => {
    const harness = await createdApp()
    await deploy(harness, {
      sourceType: "dockerfile",
      dockerfile: "FROM nginx:alpine",
    })
    const [running] = appContainers()
    const built = await Effect.runPromise(
      new DockerEngine(harness.config.dockerSocket).inspectImage(running!.image)
    )
    // Whatever checks this image finds it unhealthy.
    fakeDocker.unhealthyImages.add("nginx:alpine")

    const failed = await deploy(harness, { command: "serve --v2", healthcheck })

    expect(failed.deployment).toMatchObject({ state: "failed" })
    expect(failed.deployment?.error).toContain("health check")
    expect(failed.containers[0]).toMatchObject({
      imageReference: running!.image,
      imageId: built.Id,
    })
    expect(appContainers().map((container) => container.id)).toEqual([
      running!.id,
    ])
    expect(running!.state.running).toBe(true)
  })
})

// Kiln's check goes over whatever the Compose file says, so a service whose
// file checks nothing still holds back a deployment that isn't well.
describe("a Compose service given a health check of its own", () => {
  let removeCompose: () => Promise<void>
  beforeEach(async () => {
    removeCompose = await composeConfigCommand()
  })
  afterEach(() => removeCompose())

  it("keeps the running service when the new one fails it", async () => {
    const harness = await createdApp()
    const compose = (image: string) =>
      ["services:", "  web:", `    image: ${image}`, ""].join("\n")
    fakeDocker.images.set("nginx:stable", {})
    fakeDocker.unhealthyImages.add("nginx:stable")
    await deploy(harness, {
      compose: compose("nginx:alpine"),
      sourceType: "compose",
    })
    const [running] = appContainers()

    const failed = await deploy(harness, {
      compose: compose("nginx:stable"),
      serviceHealthchecks: { web: { http: "/health", port: 80 } },
      sourceType: "compose",
    })

    expect(failed.deployment).toMatchObject({ state: "failed" })
    expect(appContainers().map((container) => container.id)).toEqual([
      running!.id,
    ])
    expect(running!.state.running).toBe(true)
  })
})

// The label a deployment leaves outlives the Relay's memory of it, so a
// check after a restart still says which revision runs.
describe("an App that follows a Brick", () => {
  it("says which revision of its Brick it runs, as its last deployment left it", async () => {
    const harness = await createdApp()
    const source = "https://bricks.test/blog.yml"
    const revision = async (number: number | null) => {
      useDeploymentClock()
      await harness.apps.deploy({
        ...deployment({}),
        ...(number === null ? {} : { brick: { revision: number, source } }),
      })
      await settledDeployment(harness)
      const [answer] = await harness.apps.checkImages(
        [{ appId, image: "nginx:alpine" }],
        new AbortController().signal
      )
      return answer?.brick
    }

    expect(await revision(1)).toEqual({ revision: 1, source })
    expect(await revision(2)).toEqual({ revision: 2, source })
    // Detached: deployed since as its own, it says nothing of a Brick.
    expect(await revision(null)).toBeUndefined()
  })
})

// Compose and buildx read their logins from a file. Two Apps deploying at once
// must never read each other's, and none may be left on the Relay after.
describe("an App's registry logins", () => {
  const otherId = "e".repeat(12)
  const login = (name: string) => ({
    password: `${name}-secret`,
    registry: "ghcr.io",
    username: name,
  })

  async function relayLoggedIn(harness: RelayHarness) {
    const directory = join(harness.config.dataDirectory, "docker-config")
    await mkdir(directory)
    await writeFile(
      join(directory, "config.json"),
      JSON.stringify({
        auths: {
          "https://ghcr.io/v2/": { auth: encoded("relay:relay-secret") },
          "quay.io": { auth: encoded("quay:quay-secret") },
        },
        credsStore: "desktop",
      })
    )
    vi.stubEnv("DOCKER_CONFIG", directory)
  }
  const encoded = (value: string) => Buffer.from(value).toString("base64")
  const leftBehind = (harness: RelayHarness) =>
    readdir(join(harness.config.dataDirectory, "registry-logins"))

  it("gives each deployment its own, beside the Relay's for other registries", async () => {
    const removeCompose = await composeConfigCommand()
    const harness = await createdApp()
    await harness.apps.create({ id: otherId, name: "Other" })
    await relayLoggedIn(harness)
    const compose = "services:\n  web:\n    image: nginx:alpine\n"

    // Neither finishes its build before the other has its login too.
    const build = fakeDocker.hold({ command: "buildx" })
    const up = fakeDocker.hold({ command: "compose" })
    useDeploymentClock()
    await harness.apps.deploy({
      ...deployment({
        dockerfile: "FROM ghcr.io/first/base",
        sourceType: "dockerfile",
      }),
      registryLogins: [login("first")],
    })
    await harness.apps.deploy({
      ...deployment({ compose, sourceType: "compose" }, otherId),
      registryLogins: [
        login("second"),
        { ...login("hub"), registry: "docker.io" },
      ],
    })
    await Promise.all([build.reached, up.reached])
    build.release()
    up.release()
    const apps = await settledDeployments(harness, [appId, otherId])

    expect(apps.map((app) => app.deployment?.state)).toEqual([
      "succeeded",
      "succeeded",
    ])
    const quay = { "quay.io": "quay:quay-secret" }
    expect(
      fakeDocker.toolLogins.find(({ tool }) => tool === "buildx")?.logins
    ).toEqual({ ...quay, "ghcr.io": "first:first-secret" })
    expect(
      fakeDocker.toolLogins.find(({ tool }) => tool === "compose")?.logins
    ).toEqual({
      ...quay,
      "ghcr.io": "second:second-secret",
      // Under each name an image can reach Docker Hub by.
      "https://index.docker.io/v1/": "hub:hub-secret",
      "registry-1.docker.io": "hub:hub-secret",
    })
    expect(await leftBehind(harness)).toEqual([])
    await removeCompose()
  })

  it("leaves none behind when the deployment fails, nor in its log", async () => {
    const harness = await createdApp()
    fakeDocker.failNext({ command: "buildx" }, "denied")
    useDeploymentClock()
    await harness.apps.deploy({
      ...deployment({
        dockerfile: "FROM ghcr.io/first/base",
        sourceType: "dockerfile",
      }),
      registryLogins: [login("first")],
    })
    const failed = await settledDeployment(harness)

    expect(failed.deployment?.state).toBe("failed")
    expect(await leftBehind(harness)).toEqual([])
    const log = await harness.apps.readDeployment(appId, failed.deployment!.id)
    expect(JSON.stringify([failed, log])).not.toContain("first-secret")
  })

  it("checks one image separately for Apps that log in differently", async () => {
    const harness = await createdApp()
    await harness.apps.create({ id: otherId, name: "Other" })
    const image = "ghcr.io/kiln/private:1"
    fakeDocker.images.set(image, {})
    for (const [id, name] of [
      [appId, "first"],
      [otherId, "second"],
    ] as const) {
      useDeploymentClock()
      await harness.apps.deploy({
        ...deployment({ image }, id),
        registryLogins: [login(name)],
      })
      await settledDeployment(harness, id)
    }
    // The registry lets only the first in.
    fakeDocker.allowedLogins.set("ghcr.io", "first")

    const checked = await harness.apps.checkImages(
      [
        { appId, image, registryLogins: [login("first")] },
        { appId: otherId, image, registryLogins: [login("second")] },
      ],
      new AbortController().signal
    )
    expect(checked.map(({ id, status }) => [id, status])).toEqual([
      [appId, "checked"],
      [otherId, "error"],
    ])
  })
})

describe("an App's published ports", () => {
  const serverId = "d".repeat(12)
  const web = (hostPort: number) => ({
    ports: [{ containerPort: 80, hostPort, protocol: "tcp" as const }],
  })

  async function harnessWithGamePorts(range: string) {
    const harness = await relayHarness({ KILN_RELAY_GAME_PORT_RANGE: range })
    await harness.apps.create({ id: appId, name: "Website" })
    fakeDocker.images.set("nginx:alpine", {})
    return harness
  }

  // A game server with one TCP port, which the Relay picks from its range.
  function createGameServer(harness: RelayHarness, start: boolean) {
    return harness.lifecycle.createInstanceWithId(
      serverId,
      relayCreateInstanceSchema.parse({
        diskLimitBytes: MINIMUM_INSTANCE_DISK_LIMIT_BYTES,
        name: "Game",
        recipe: "https://bricks.test/game.yml",
        recipeDefinition: brickRecipeSchema.parse({
          format: "kiln.brick/v2",
          kind: "game-server",
          metadata: {
            author: "Kiln",
            id: "game",
            name: "Game",
            summary: "Test recipe",
          },
          deploy: {
            type: "image",
            image: "example.test/game:latest",
            runtime: "Game",
            memory: "512M",
            pids: 128,
            volumes: ["/server"],
            ports: [{ name: "game", port: 7777, protocol: "tcp" }],
          },
          "game-server": { game: "Test" },
        }),
        start,
        variables: {},
      })
    )
  }

  it("stay the App's while it's stopped, so no game server is given one", async () => {
    const harness = await harnessWithGamePorts("30000-30000")
    await deploy(harness, web(30_000))
    await harness.apps.action({ action: "stop", appId })

    await expect(createGameServer(harness, false)).rejects.toThrow(
      /No game ports are available/u
    )
  })

  it("aren't taken from a stopped game server, or from a port someone is choosing", async () => {
    const harness = await harnessWithGamePorts("30000-30001")
    const server = await createGameServer(harness, false)
    const held = server.ports[0]!.externalPort
    const leased = await Effect.runPromise(
      harness.lifecycle.reserveInstancePortEffect(serverId, {
        protocol: "tcp",
      })
    )
    expect(new Set([held, leased.externalPort])).toEqual(
      new Set([30_000, 30_001])
    )

    for (const port of [held, leased.externalPort]) {
      const refused = await deploy(harness, web(port))
      expect(refused.deployment?.state).toBe("failed")
      expect(refused.deployment?.error).toContain(
        `Public port ${port}/tcp is already in use`
      )
    }
    expect(appContainers()).toEqual([])
  })
})

describe("deployment logs", () => {
  it("reads the latest deployment's log and those the Relay kept, and nothing outside them", async () => {
    const harness = await createdApp()
    const first = await deploy(harness, {})
    const second = await deploy(harness, { command: "serve --v2" })

    const latest = await harness.apps.readDeployment(
      appId,
      second.deployment!.id
    )
    const earlier = await harness.apps.readDeployment(
      appId,
      first.deployment!.id
    )

    expect(latest?.deployment).toMatchObject({ state: "succeeded" })
    expect(earlier?.lines.map((line) => line.text)).toContain(
      "Pulling nginx:alpine"
    )
    expect(await harness.apps.readDeployment(appId, "../../relay")).toBeNull()
  })
})

async function hostRoutes(config: RelayHarness["config"], ...routes: string[]) {
  config.hostRootDirectory = config.dataDirectory
  const net = join(config.dataDirectory, "proc/1/net")
  await mkdir(net, { recursive: true })
  await writeFile(
    join(net, "route"),
    [
      "Iface Destination Gateway Flags RefCnt Use Metric Mask",
      "eth0 00000000 0100000A 0003 0 0 0 00000000",
      ...routes,
    ].join("\n")
  )
}

describe("App network connections", () => {
  it("honors Docker pool sizes and falls back when a host route covers the automatic range", async () => {
    const { apps, config, resources } = await relayHarness()
    await hostRoutes(config)
    fakeDocker.info = {
      ServerVersion: "29.0.0",
      DefaultAddressPools: [{ Base: "10.55.0.0/16", Size: 26 }],
    }
    await apps.create({ id: appId, name: "Website" })
    expect(
      fakeDocker.networks.get(resources.appNetwork(appId))!.subnet
    ).toBeNull()
    fakeDocker.info = { ServerVersion: "29.0.0" }
    await hostRoutes(config, "eth0 0000000A 00000000 0001 0 0 0 000000FF")
    const other = "e".repeat(12)
    await apps.create({ id: other, name: "Other" })
    expect(fakeDocker.networks.get(resources.appNetwork(other))!.subnet).toBe(
      "0.0.0.0/24"
    )
  })

  it("releases earlier project allocations when a later network does not fit", async ({
    onTestFinished,
  }) => {
    onTestFinished(await composeConfigCommand())
    const harness = await relayHarness({
      KILN_RELAY_NETWORK_POOL: "10.64.0.0/23",
    })
    const { apps, config, resources } = harness
    await hostRoutes(config)
    await apps.create({ id: appId, name: "Website" })
    const result = await deploy(harness, {
      sourceType: "compose",
      compose:
        "services:\n  web:\n    image: nginx:alpine\n    networks: { frontend: {}, backend: {} }\nnetworks: { frontend: {}, backend: {} }\n",
    })
    expect(result.deployment?.state).toBe("failed")
    expect(result.deployment?.error).toMatch(/No free/u)
    const project = resources.appComposeProject(appId)
    expect(fakeDocker.networks.has(`${project}_frontend`)).toBe(false)
    expect(fakeDocker.networks.has(resources.appNetwork(appId))).toBe(true)
  })

  it("skips overlapping host and Docker ranges, then reuses a deleted App's subnet", async () => {
    const harness = await relayHarness({
      KILN_RELAY_NETWORK_POOL: "10.64.0.0/22",
    })
    const { apps, config, resources } = harness
    // A route to 10.64.0.0/23 and a Docker network inside 10.64.2.0/24.
    await hostRoutes(config, "eth0 0000400A 00000000 0001 0 0 0 00FEFFFF")
    fakeDocker.addNetwork({ name: "existing", subnet: "10.64.2.128/25" })
    const available = async () => {
      const { networkPool } = await Effect.runPromise(harness.cleanup.storage())
      return typeof networkPool === "string"
        ? networkPool
        : networkPool.available
    }
    expect(await available()).toBe(1)
    await apps.create({ id: appId, name: "Website" })
    const subnet = (id: string) =>
      fakeDocker.networks.get(resources.appNetwork(id))?.subnet
    expect(subnet(appId)).toBe("10.64.3.0/24")
    expect(await available()).toBe(0)
    const next = { id: "d".repeat(12), name: "Next" }
    await expect(apps.create(next)).rejects.toThrow(/No free/u)
    await apps.delete({ appId, deleteData: true })
    await apps.create(next)
    expect(subnet(next.id)).toBe("10.64.3.0/24")
    expect(fakeDocker.networks.has("existing")).toBe(true)
  })

  it("recovers from a concurrent allocation and keeps a Compose project isolated", async ({
    onTestFinished,
  }) => {
    onTestFinished(await composeConfigCommand())
    const harness = await relayHarness({
      KILN_RELAY_NETWORK_POOL: "10.64.0.0/22",
    })
    const { config, resources } = harness
    await hostRoutes(config)
    fakeDocker.failNext(
      { command: "network create" },
      "Pool overlaps with other one on this address space"
    )
    await harness.apps.create({ id: appId, name: "Website" })
    fakeDocker.images.set("nginx:alpine", {})
    const project = resources.appComposeProject(appId)
    const result = await deploy(harness, {
      sourceType: "compose",
      compose: `services:\n  web:\n    image: nginx:alpine\n    networks: { default: {}, backend: {} }\nnetworks:\n  default:\n    name: ${project}_default\n    ipam: {}\n  backend: {}\n`,
    })
    expect(result.deployment?.state).toBe("succeeded")
    const app = fakeDocker.networks.get(resources.appNetwork(appId))!
    const staging = fakeDocker.networks.get(`${project}_default`)!
    expect(staging.subnet).toMatch(/^10\.64\.[0-3]\.0\/24$/u)
    expect(staging.subnet).not.toBe(app.subnet)
    const backend = fakeDocker.networks.get(`${project}_backend`)!
    expect(backend.subnet).toMatch(/^10\.64\.[0-3]\.0\/24$/u)
    expect(new Set([backend.subnet, staging.subnet, app.subnet]).size).toBe(3)
    for (const network of [staging, backend]) {
      expect(appContainers()[0]!.networks.has(network.name)).toBe(true)
    }
    await harness.apps.delete({ appId, deleteData: true })
    expect(fakeDocker.networks.has(staging.name)).toBe(false)
    expect(fakeDocker.networks.has(backend.name)).toBe(false)
  })

  it("joins only granted App networks and can redeploy after a peer is removed", async ({
    onTestFinished,
  }) => {
    onTestFinished(await composeConfigCommand())
    const harness = await createdApp()
    const peer = "a".repeat(12)
    const other = "b".repeat(12)
    for (const id of [peer, other]) await harness.apps.create({ id, name: id })
    const launch = async () => {
      useDeploymentClock()
      await harness.apps.deploy({
        ...deployment({
          sourceType: "compose",
          compose: "services:\n  web:\n    image: nginx:alpine\n",
        }),
        peers: [peer],
      })
      const app = await settledDeployment(harness)
      expect(app.deployment?.state, app.deployment?.error ?? "deployment").toBe(
        "succeeded"
      )
      return appContainers()[0]!.networks
    }
    const before = await launch()
    expect(before.has(harness.resources.appNetwork(peer))).toBe(true)
    expect(before.has(harness.resources.appNetwork(other))).toBe(false)
    await harness.apps.delete({ appId: peer, deleteData: true })
    const after = await launch()
    expect(after.has(harness.resources.appNetwork(peer))).toBe(false)
    expect(after.has(harness.resources.appNetwork(appId))).toBe(true)
  })
})

describe("App volumes", () => {
  const declaresVolume = [
    "services:",
    "  db:",
    "    image: nginx:alpine",
    "    volumes:",
    "      - type: volume",
    "        source: data",
    "        target: /data",
    "volumes:",
    "  data: {}",
    "",
  ].join("\n")

  it("runs a Compose App's services in the node's workload slice", async () => {
    const removeCompose = await composeConfigCommand()
    const harness = await createdApp()
    const slice = "kilnworkloads.slice"
    harness.docker.allocations.setWorkloadLimit(slice, 1024 ** 3)

    await deploy(harness, {
      compose:
        "services:\n  web:\n    image: nginx:alpine\n    cgroup_parent: elsewhere\n",
      sourceType: "compose",
    })

    const [container] = [...fakeDocker.containers.values()].filter(
      (candidate) => candidate.labels["kiln.app.id"] === appId
    )
    expect(container?.cgroupParent).toBe(slice)
    expect(container?.labels["kiln.relay.workload-slice"]).toBe(slice)
    await removeCompose()
  })

  // What a Compose file declares is kept on a Kiln volume like any other:
  // found again by its ID however often it deploys, never made twice, and
  // never started empty beside its data.
  it("keeps what a Compose file declares on a Kiln volume, through redeploys", async () => {
    const removeCompose = await composeConfigCommand()
    const harness = await createdApp()
    const volumes = relayVolumes(harness)
    const listed = async () => (await Effect.runPromise(volumes.list())).volumes

    await deploy(harness, { compose: declaresVolume, sourceType: "compose" })
    const [made] = await listed()
    const id = composeVolumeId(appId, "data")
    expect(made).toMatchObject({
      id,
      kind: "kiln",
      name: "Website data",
      // Its file names it, whether or not a container mounts it.
      users: [{ appId, configured: true, mounted: true }],
    })
    expect(fakeDocker.volumes.get(made!.dockerName)?.labels).toMatchObject({
      "kiln.resource.kind": "volume",
      "kiln.volume.id": id,
    })
    // Compose made none of its own.
    expect([...fakeDocker.volumes.keys()]).toEqual([made!.dockerName])
    fakeDocker.volumes.get(made!.dockerName)!.files.set("/rows", "kept")

    // Running, so a deployment would roll over, but two copies can't share
    // the volume.
    const again = await deploy(harness, {
      compose: declaresVolume,
      sourceType: "compose",
    })
    expect(again.deployment).toMatchObject({
      rolling: false,
      state: "succeeded",
    })
    expect(await listed()).toEqual([
      expect.objectContaining({ dockerName: made!.dockerName, id }),
    ])
    expect(fakeDocker.volumes.get(made!.dockerName)?.files.get("/rows")).toBe(
      "kept"
    )
    // Named by its file, it can't be deleted from under the App.
    await expect(Effect.runPromise(volumes.delete(id))).rejects.toThrow(
      "configuration mounts this volume"
    )

    // A file that no longer declares it lets go of it, and it stays.
    await deploy(harness, {
      compose: "services:\n  db:\n    image: nginx:alpine\n",
      sourceType: "compose",
    })
    expect(await listed()).toEqual([expect.objectContaining({ id, users: [] })])
    await removeCompose()
  })

  it("refuses to deploy onto an empty volume when the one it kept is gone", async () => {
    const removeCompose = await composeConfigCommand()
    const harness = await createdApp()
    await deploy(harness, { compose: declaresVolume, sourceType: "compose" })
    const [dockerName] = [...fakeDocker.volumes.keys()]
    // Removed behind Kiln's back.
    fakeDocker.volumes.delete(dockerName!)
    // The App still names it, and its Relay says so.
    const volumes = relayVolumes(harness)
    const gone = composeVolumeId(appId, "data")
    expect((await Effect.runPromise(volumes.list())).missing).toEqual([
      { appId, volumeId: gone },
    ])

    const refused = await deploy(harness, {
      compose: declaresVolume,
      sourceType: "compose",
    })

    expect(refused.deployment).toMatchObject({ state: "failed" })
    expect(refused.deployment?.error).toContain("is gone from its Relay")
    expect(fakeDocker.volumes.size).toBe(0)
    await removeCompose()
  })

  it("refuses to deploy beside a volume Compose made for the same key before", async () => {
    const removeCompose = await composeConfigCommand()
    const harness = await createdApp()
    const old = `${TEST_NAMESPACE}-kiln-app-${appId}_data`
    fakeDocker.addVolume({
      labels: {
        "com.docker.compose.project": `${TEST_NAMESPACE}-kiln-app-${appId}`,
        "com.docker.compose.volume": "data",
      },
      name: old,
    })

    const refused = await deploy(harness, {
      compose: declaresVolume,
      sourceType: "compose",
    })

    expect(refused.deployment).toMatchObject({ state: "failed" })
    expect(refused.deployment?.error).toContain(old)
    // Nothing runs, and its data is where it was.
    expect(appContainers()).toEqual([])
    expect(fakeDocker.volumes.has(old)).toBe(true)
    // The volume made to move it to is no App's yet: a backup of the App
    // would take it, empty, for the data still in the old one.
    const made = (await Effect.runPromise(relayVolumes(harness).list())).volumes
    expect(made).toEqual([
      expect.objectContaining({
        id: composeVolumeId(appId, "data"),
        users: [],
      }),
    ])
    expect(refused.deployment?.error).toContain(made[0]!.dockerName)

    // With the old one gone, it deploys onto that volume, the App's now.
    fakeDocker.volumes.delete(old)
    const deployed = await deploy(harness, {
      compose: declaresVolume,
      sourceType: "compose",
    })
    expect(deployed.deployment).toMatchObject({ state: "succeeded" })
    expect(
      (await Effect.runPromise(relayVolumes(harness).list())).volumes
    ).toEqual([
      expect.objectContaining({
        dockerName: made[0]!.dockerName,
        users: [expect.objectContaining({ appId })],
      }),
    ])
    await removeCompose()
  })

  it("deletes an App without any volume it used", async () => {
    const removeCompose = await composeConfigCommand()
    const harness = await createdApp()
    const volumes = relayVolumes(harness)
    await deploy(harness, { compose: declaresVolume, sourceType: "compose" })
    const [dockerName] = [...fakeDocker.volumes.keys()]
    const id = composeVolumeId(appId, "data")

    await harness.apps.delete({ appId, deleteData: true })
    await Effect.runPromise(volumes.forgetApp("hearth-a", appId))

    expect(fakeDocker.volumes.has(dockerName!)).toBe(true)
    // No App's now, it can be deleted by whoever decides to.
    await Effect.runPromise(volumes.delete(id))
    expect(fakeDocker.volumes.has(dockerName!)).toBe(false)
    await removeCompose()
  })
})
