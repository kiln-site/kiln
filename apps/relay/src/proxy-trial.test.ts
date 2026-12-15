import { readFile } from "node:fs/promises"
import { join } from "node:path"

import { expect, it, onTestFinished, vi } from "vite-plus/test"

vi.mock("./command.js", () => import("./test/docker.js"))

import { fakeDocker } from "./test/docker.js"
import { relayHarness } from "./test/relay.js"

const id = "t".repeat(43)
const answer = "a".repeat(43)

// A Relay in Hearth mode, as one added without opening ports starts out.
async function hearthRelay() {
  process.env.HOSTNAME = "kiln-relay-under-test"
  onTestFinished(() => {
    delete process.env.HOSTNAME
    fakeDocker.reset()
  })
  const harness = await relayHarness({
    KILN_RELAY_HOST: "203.0.113.7",
    KILN_RELAY_TRAEFIK_IMAGE: "traefik:v3.6",
  })
  fakeDocker.addNetwork({ name: "bridge" })
  const relayContainer = fakeDocker.addContainer({
    image: "kiln-relay",
    name: "kiln-relay-under-test",
    networks: ["bridge"],
    running: true,
  })
  relayContainer.networks.set("bridge", {
    aliases: [],
    ipAddress: "172.17.0.2",
  })
  const traefik = () => fakeDocker.container(harness.resources.traefikContainer)
  const proxyFile = join(harness.config.dataDirectory, "proxy.json")
  return {
    harness,
    publishListener: () => {
      relayContainer.portBindings["4100/tcp"] = [
        { HostIp: "0.0.0.0", HostPort: "4100" },
      ]
    },
    relayNetworks: () => [...relayContainer.networks.keys()],
    savedMode: async () =>
      (JSON.parse(await readFile(proxyFile, "utf8")) as { mode: string }).mode,
    start: () =>
      harness.lifecycle.startProxyTrial({ answer, id, upstreamTls: true }),
    traefik,
  }
}

it("reports the host TCP ports that prevent a proxy from starting", async () => {
  const relay = await hearthRelay()
  const service = fakeDocker.addContainer({
    image: "nginx",
    name: "site",
    running: true,
  })
  service.portBindings["80/tcp"] = [{ HostIp: "0.0.0.0", HostPort: "8080" }]
  service.portBindings["80/udp"] = [{ HostIp: "0.0.0.0", HostPort: "80" }]
  service.portBindings["8443/tcp"] = [{ HostIp: "0.0.0.0", HostPort: "443" }]

  const { ports } = await relay.harness.lifecycle.proxyDiagnostics()
  expect(ports).toEqual([
    { port: 80, available: true, owner: null },
    { port: 443, available: false, owner: "site" },
  ])
})

it("stays in Hearth mode with nothing left behind when a trial ends", async () => {
  const relay = await hearthRelay()
  expect(await relay.start()).toBeNull()
  expect(relay.traefik()?.state.running).toBe(true)

  await relay.harness.lifecycle.stopProxyTrial(id)

  expect(relay.traefik()).toBeUndefined()
  expect(relay.harness.lifecycle.proxyTrialAnswer(id)).toBeNull()
  expect(await relay.savedMode()).toBe("hearth")
})

// Joining a network can take a Relay's live connections down with it, and
// Hearth's connection is what carries the trial.
it("leaves the Relay on the networks it was on, from start to finish", async () => {
  const relay = await hearthRelay()
  await relay.start()
  expect(relay.relayNetworks()).toEqual(["bridge"])
  expect(relay.traefik()?.networks.has("bridge")).toBe(true)

  await relay.harness.lifecycle.requestProxyTrialCertificate(id)
  await relay.harness.lifecycle.stopProxyTrial(id)

  expect(relay.relayNetworks()).toEqual(["bridge"])
})

it("keeps Traefik and starts next in Traefik mode once committed", async () => {
  const relay = await hearthRelay()
  await relay.start()
  await relay.harness.lifecycle.requestProxyTrialCertificate(id)

  expect(await relay.harness.lifecycle.commitProxyTrial(id)).toBeNull()

  expect(await relay.savedMode()).toBe("traefik")
  expect(relay.traefik()?.state.running).toBe(true)
  // Traefik leaves the Relay's network; the Relay stays on its own.
  expect(relay.traefik()?.networks.has("bridge")).toBe(false)
  expect(relay.relayNetworks()).toEqual(["bridge"])
})

it("refuses a stale trial's steps once another took over", async () => {
  const relay = await hearthRelay()
  await relay.start()
  await relay.harness.lifecycle.stopProxyTrial(id)

  expect(
    await relay.harness.lifecycle.requestProxyTrialCertificate(id)
  ).not.toBeNull()
  expect(await relay.harness.lifecycle.commitProxyTrial(id)).not.toBeNull()
  expect(await relay.savedMode()).toBe("hearth")
})

// Traefik mode refuses to start with the listener published, so committing
// would leave a Relay that can't come back.
it("starts no trial when the Relay's listener is published", async () => {
  const relay = await hearthRelay()
  relay.publishListener()

  expect(await relay.start()).toContain("published")

  expect(relay.traefik()).toBeUndefined()
  expect(await relay.savedMode()).toBe("hearth")
})

it("can't be undone once committed, as by a late stop", async () => {
  const relay = await hearthRelay()
  await relay.start()
  await relay.harness.lifecycle.requestProxyTrialCertificate(id)
  await relay.harness.lifecycle.commitProxyTrial(id)

  await relay.harness.lifecycle.stopProxyTrial(id)

  expect(relay.traefik()?.state.running).toBe(true)
  expect(await relay.savedMode()).toBe("traefik")
})

// A new Traefik without an ACME email registers a new Let's Encrypt account,
// which Let's Encrypt can briefly not know: saving a Relay's connection,
// which saves its proxy settings as they were, used to replace Traefik, and
// the next certificate failed until someone restarted it.
it("keeps Traefik running when its settings are saved unchanged", async () => {
  const relay = await hearthRelay()
  await relay.start()
  await relay.harness.lifecycle.requestProxyTrialCertificate(id)
  await relay.harness.lifecycle.commitProxyTrial(id)
  const settings = await relay.harness.lifecycle.proxySettings()
  const running = relay.traefik()?.id

  await relay.harness.lifecycle.configureProxy(settings, [])
  expect(relay.traefik()?.id).toBe(running)
  expect(relay.traefik()?.state.running).toBe(true)

  // What Traefik starts with still starts a new one.
  await relay.harness.lifecycle.configureProxy(
    { ...settings, acmeEmail: "ops@example.test" },
    []
  )
  expect(relay.traefik()?.id).not.toBe(running)
  expect(relay.traefik()?.state.running).toBe(true)
})
