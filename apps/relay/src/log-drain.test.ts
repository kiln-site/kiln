import { readFile, stat, writeFile } from "node:fs/promises"
import { hostname } from "node:os"
import { join } from "node:path"

import type { RelayLogDrain } from "@workspace/contracts"
import { Effect, Fiber } from "effect"
import { expect, it, onTestFinished, vi } from "vite-plus/test"

vi.mock("./command.js", () => import("./test/docker.js"))

import { DockerEngine } from "./docker-engine.js"
import { LogDrain } from "./log-drain.js"
import { exclusive, laneKeys, OperationLanes } from "./operation-lanes.js"
import { operation, runOperation } from "./operations/operation.js"
import { relayOwnerLabels, relayResourceNames } from "./relay-resources.js"
import { fakeDocker } from "./test/docker.js"
import { relayHarness } from "./test/relay.js"

const INSTALLATION = "test-installation"

const drain = (change: Partial<RelayLogDrain> = {}): RelayLogDrain => ({
  address: { kind: "url", url: "https://loki.example.com" },
  auth: { kind: "basic", password: "first-secret", username: "kiln" },
  configuration: "first",
  instances: [],
  protocol: "loki",
  otherContainers: true,
  systemLogs: false,
  tenantId: null,
  ...change,
})

/** What the collector says of itself. */
const metrics = (...lines: Array<string>) =>
  fakeDocker.programOutputs.set("bash", lines.join("\n"))

async function fixture() {
  const harness = await relayHarness()
  const { lanes } = harness
  metrics("alloy_build_info 1")
  const config = { ...harness.config, installationId: INSTALLATION }
  fakeDocker.addContainer({
    image: "kiln/relay:test",
    name: config.selfContainer ?? hostname(),
    running: true,
  })
  const logDrain = new LogDrain(config, new DockerEngine(config.dockerSocket), {
    host: { enabled: false, runOnce: () => Effect.succeed("") },
    hostDataDirectory: async () => config.dataDirectory,
    lanes,
    relayName: () => "Relay",
  })
  const worker = Effect.runFork(logDrain.run())
  onTestFinished(() => Effect.runPromise(Fiber.interrupt(worker)))
  const folder = join(config.dataDirectory, "log-drain")
  return {
    collector: () => fakeDocker.container(relayResourceNames(config).logDrain),
    config,
    configFile: join(folder, "config", "config.alloy"),
    folder,
    // Where the collector remembers how far it read each container.
    position: join(folder, "data", "positions"),
    status: () => Effect.runPromise(logDrain.status()),
    write: (
      value: RelayLogDrain | null,
      { installationId = INSTALLATION, keep = null as string | null } = {}
    ) =>
      Effect.runPromise(
        runOperation(
          lanes,
          // As Hearth's request does, so the worker isn't halfway through.
          operation<void>()({
            locks: () => [exclusive(laneKeys.logDrain)],
            name: "test.log-drain.write",
            run: () => logDrain.write({ drain: value, installationId, keep }),
          }),
          undefined,
          { kind: "worker" }
        )
      ),
  }
}

const missing = (path: string) =>
  stat(path).then(
    () => false,
    () => true
  )

it("keeps credentials in a file only root reads, and takes them away with the collector", async () => {
  const { collector, configFile, folder, status, write } = await fixture()
  await write(drain())
  await vi.waitFor(() => expect(collector()?.state.running).toBe(true))
  expect(await readFile(configFile, "utf8")).toContain("first-secret")
  expect((await stat(configFile)).mode & 0o077).toBe(0)
  expect(JSON.stringify([collector(), await status()])).not.toContain(
    "first-secret"
  )

  await write(null)
  await vi.waitFor(async () => {
    expect(collector()).toBeUndefined()
    expect(await missing(folder)).toBe(true)
  })
})

it("won't be pointed somewhere by another installation's Hearth", async () => {
  const { collector, folder, write } = await fixture()
  await expect(
    write(drain(), { installationId: "another-installation" })
  ).rejects.toThrow("installation")
  expect(collector()).toBeUndefined()
  expect(await missing(folder)).toBe(true)
})

it("leaves a container that isn't Kiln's alone, and says it's in the way", async () => {
  const { collector, config, status, write } = await fixture()
  fakeDocker.addContainer({
    image: "someone/else",
    name: relayResourceNames(config).logDrain,
    running: true,
  })
  await write(drain())
  await vi.waitFor(async () =>
    expect(await status()).toMatchObject({ state: "failing" })
  )
  expect(collector()?.image).toBe("someone/else")
})

it("goes on where it was with new credentials, and starts over somewhere new", async () => {
  const { collector, configFile, position, write } = await fixture()
  await write(drain())
  await vi.waitFor(() => expect(collector()?.state.running).toBe(true))
  const first = collector()?.id
  await writeFile(position, "read so far")

  const rotated = {
    kind: "basic",
    password: "second-secret",
    username: "kiln",
  } as const
  await write(drain({ auth: rotated }))
  await vi.waitFor(() => expect(collector()?.reloads).toBe(1))
  expect(await readFile(configFile, "utf8")).toContain("second-secret")
  expect(collector()?.id).toBe(first)
  expect(await readFile(position, "utf8")).toBe("read so far")

  await write(
    drain({
      address: { kind: "url", url: "https://elsewhere.example.com" },
      auth: rotated,
    })
  )
  await vi.waitFor(() => {
    expect(collector()?.id).not.toBe(first)
    expect(collector()?.state.running).toBe(true)
  })
  expect(await missing(position)).toBe(true)
})

it("sends nothing more to a destination that was replaced, while the new one isn't ready", async () => {
  const { collector, configFile, status, write } = await fixture()
  await write(drain())
  await vi.waitFor(() => expect(collector()?.state.running).toBe(true))

  await write(
    drain({
      address: {
        appId: "a".repeat(12),
        kind: "app",
        port: 4318,
        service: "collector",
      },
      auth: { kind: "bearer", token: "app-token" },
      configuration: "second",
      protocol: "otlp",
    })
  )
  await vi.waitFor(async () => {
    expect(collector()).toBeUndefined()
    expect(await status()).toMatchObject({ state: "failing" })
  })
  expect(await missing(configFile)).toBe(true)
})

it("goes on while Hearth can't tell its App's address, unless it's another drain's", async () => {
  const { collector, write } = await fixture()
  await write(drain())
  await vi.waitFor(() => expect(collector()?.state.running).toBe(true))
  const first = collector()?.id

  await write(null, { keep: "first" })
  // Acted on after the write above, had that changed anything.
  await write(drain({ auth: { kind: "none" } }))
  await vi.waitFor(() => expect(collector()?.reloads).toBe(1))
  expect(collector()?.id).toBe(first)

  await write(null, { keep: "second" })
  await vi.waitFor(() => expect(collector()).toBeUndefined())
})

it("sends again what was refused once its credentials are right", async () => {
  const { collector, position, status, write } = await fixture()
  metrics(
    "alloy_build_info 1",
    'loki_write_dropped_entries_total{reason="ingester_error"} 22',
    'loki_write_request_duration_seconds_count{status_code="401"} 1'
  )
  await write(drain())
  await vi.waitFor(async () =>
    expect(await status()).toMatchObject({ dropped: 22, state: "failing" })
  )
  const first = collector()?.id
  await writeFile(position, "past what was refused")

  await write(
    drain({ auth: { kind: "basic", password: "right", username: "kiln" } })
  )
  await vi.waitFor(() => {
    expect(collector()?.id).not.toBe(first)
    expect(collector()?.state.running).toBe(true)
  })
  expect(await missing(position)).toBe(true)
})

it.each([
  {
    output: [
      "alloy_build_info 1",
      'loki_write_request_duration_seconds_count{status_code="401"} 1',
    ],
    when: "nobody had looked",
  },
  { output: [""], when: "the collector couldn't say" },
])("sends it again though $when", async ({ output }) => {
  const { collector, position, write } = await fixture()
  await write(drain())
  await vi.waitFor(() => expect(collector()?.state.running).toBe(true))
  const first = collector()?.id
  await writeFile(position, "past what was refused")
  metrics(...output)

  await write(
    drain({ auth: { kind: "basic", password: "right", username: "kiln" } })
  )
  await vi.waitFor(() => {
    expect(collector()?.id).not.toBe(first)
    expect(collector()?.state.running).toBe(true)
  })
  expect(await missing(position)).toBe(true)
})

it("goes on with the saved drain after a restart, on its App's network", async () => {
  const { collector, config, folder, write } = await fixture()
  const appId = "a".repeat(12)
  const network = relayResourceNames(config).appNetwork(appId)
  await write(
    drain({
      address: { appId, kind: "app", port: 4318, service: "collector" },
      auth: { kind: "bearer", token: "app-token" },
      protocol: "otlp",
    })
  )
  // Nothing to join until the App is deployed.
  await vi.waitFor(async () =>
    expect(await missing(join(folder, "drain.json"))).toBe(false)
  )
  expect(collector()).toBeUndefined()

  fakeDocker.addNetwork({
    labels: { ...relayOwnerLabels(config), "kiln.app.id": appId },
    name: network,
  })
  const restarted = new LogDrain(
    config,
    new DockerEngine(config.dockerSocket),
    {
      host: { enabled: false, runOnce: () => Effect.succeed("") },
      hostDataDirectory: async () => config.dataDirectory,
      lanes: new OperationLanes(),
      relayName: () => "Relay",
    }
  )
  const worker = Effect.runFork(restarted.run())
  onTestFinished(() => Effect.runPromise(Fiber.interrupt(worker)))
  await vi.waitFor(() => expect(collector()?.state.running).toBe(true))
  expect(collector()?.networks.has(network)).toBe(true)
})
