import { readFile, stat } from "node:fs/promises"
import { hostname } from "node:os"
import { join } from "node:path"

import type { RelayLogDrain, RelayLogDrainWrite } from "@workspace/contracts"
import { Effect, Fiber } from "effect"
import { expect, it, onTestFinished, vi } from "vite-plus/test"

vi.mock("./command.js", () => import("./test/docker.js"))

import { DockerEngine } from "./docker-engine.js"
import { LogDrain } from "./log-drain.js"
import { fakeDocker } from "./test/docker.js"
import { relayHarness } from "./test/relay.js"

const write = (drain: Partial<RelayLogDrain> = {}): RelayLogDrainWrite => ({
  drain: {
    address: { kind: "url", url: "https://loki.example.com" },
    auth: { kind: "basic", password: "first-secret", username: "kiln" },
    configuration: "first",
    instances: [],
    otherContainers: true,
    protocol: "loki",
    systemLogs: false,
    tenantId: null,
    ...drain,
  },
  installationId: "installation",
  keep: null,
})

async function fixture() {
  const harness = await relayHarness()
  const config = { ...harness.config, installationId: "installation" }
  fakeDocker.addContainer({
    image: "kiln/relay:test",
    name: config.selfContainer ?? hostname(),
    running: true,
  })
  return {
    configFile: join(
      config.dataDirectory,
      "log-drain",
      "config",
      "config.alloy"
    ),
    logDrain: new LogDrain(config, new DockerEngine(config.dockerSocket), {
      host: { enabled: false, runOnce: () => Effect.succeed("") },
      hostDataDirectory: async () => config.dataDirectory,
      lanes: harness.lanes,
      relayName: () => "Relay",
    }),
  }
}

it("won't be pointed somewhere by another installation's Hearth", async () => {
  const { logDrain } = await fixture()
  await expect(
    Effect.runPromise(
      logDrain.write({ ...write(), installationId: "another-installation" })
    )
  ).rejects.toThrow("installation")
  expect(await Effect.runPromise(logDrain.status())).toMatchObject({
    state: "off",
  })
})

it("keeps credentials to root, and drops a replaced destination before the new one is ready", async () => {
  const { configFile, logDrain } = await fixture()
  const starting = fakeDocker.hold({ command: "start" })
  const removing = fakeDocker.hold({ command: "rm" })
  await Effect.runPromise(logDrain.write(write()))
  const worker = Effect.runFork(logDrain.run())
  onTestFinished(() => Effect.runPromise(Fiber.interrupt(worker)))

  await starting.reached
  expect(await readFile(configFile, "utf8")).toContain("first-secret")
  expect((await stat(configFile)).mode & 0o077).toBe(0)
  starting.release()

  // An App that was never deployed, so there's nothing to send to yet.
  await Effect.runPromise(
    logDrain.write(
      write({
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
  )
  await removing.reached
  await expect(stat(configFile)).rejects.toThrow("ENOENT")
  removing.release()
})
