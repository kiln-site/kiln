import { loadConfig } from "./config.js"
import { loadRelayTls } from "./effect/tls.js"
import { access, mkdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"

import {
  instanceTailscaleMemberId,
  tunnelConfigSchema,
  type TunnelConfig,
} from "@workspace/contracts"
import { Effect } from "effect"
import { describe, expect, it, vi } from "vite-plus/test"

vi.mock("./command.js", () => import("./test/docker.js"))

import { exclusive, laneKeys } from "./operation-lanes.js"
import { fakeDocker } from "./test/docker.js"
import {
  relayHarness,
  TEST_NAMESPACE,
  type RelayHarness,
} from "./test/relay.js"

const owner = { "kiln.relay.owner": TEST_NAMESPACE }
const tailnetId = "f".repeat(12)
// Kiln's `tailscale` Brick, as a tunnel made from it keeps it.
const tailscaleBrick = {
  id: "tailscale",
  images: {
    dns: "coredns/coredns:1.14.7",
    tailscale: "tailscale/tailscale:stable",
  },
  revision: 1,
  source: "https://bricks.example/bricks/tailscale.yml",
}

function stackConfig(
  id: string,
  overrides: Partial<TunnelConfig> = {}
): TunnelConfig {
  return tunnelConfigSchema.parse({
    bindings: [],
    brick: tailscaleBrick,
    domains: ["test"],
    hostname: "private-network",
    id,
    name: "Private Network",
    subnet: "10.165.55.0/24",
    tailnetId: tailnetId,
    ...overrides,
  })
}

/** Writes a stack that Relay already prepared for removal. */
async function preparedRemoval(harness: RelayHarness, config: TunnelConfig) {
  const directory = join(harness.config.rootDirectory, config.id)
  await mkdir(directory, { recursive: true })
  await writeFile(join(directory, "stack.json"), JSON.stringify(config))
  await writeFile(join(directory, ".removing"), "prepared\n")
  return directory
}

function stackContainer(harness: RelayHarness, id: string, running: boolean) {
  const name = harness.resources.tunnelContainer(id)
  fakeDocker.tailscale.machines.set(name, {
    ipv4: "100.64.0.9",
    loggedIn: true,
  })
  return fakeDocker.addContainer({
    image: "tailscale/tailscale:stable",
    labels: owner,
    name,
    running,
  })
}

/** Writes a stack as Relay saved it, with the DNS records Hearth last sent. */
async function savedStack(
  harness: RelayHarness,
  config: TunnelConfig,
  records: ReadonlyArray<{ address: string; name: string }>
) {
  const directory = join(harness.config.rootDirectory, config.id)
  await mkdir(directory, { recursive: true })
  await writeFile(join(directory, "stack.json"), JSON.stringify(config))
  await writeFile(
    join(directory, "dns-records.json"),
    JSON.stringify({ id: config.id, records })
  )
  return directory
}

const exists = (path: string) =>
  access(path).then(
    () => true,
    () => false
  )

describe("Tailscale stack removal", () => {
  it("preserves the machine identity when logout fails and logs out on retry", async () => {
    const harness = await relayHarness()
    const id = "b".repeat(12)
    const directory = await preparedRemoval(harness, stackConfig(id))
    const container = stackContainer(harness, id, true)
    fakeDocker.addNetwork({
      labels: { ...owner, "kiln.relay.network": `tailscale:${id}` },
      name: harness.resources.tunnelNetwork(id),
    })
    fakeDocker.tailscale.controlPlaneReachable = false

    await expect(harness.lifecycle.removeTunnel(id)).rejects.toThrow(
      "local identity was preserved for retry"
    )
    expect(await exists(join(directory, ".removing"))).toBe(true)
    expect(fakeDocker.tailscale.machines.get(container.name)?.loggedIn).toBe(
      true
    )

    // The container is gone before the retry, but its identity remains on disk.
    fakeDocker.removeContainer(container.name)
    const stateDirectory = join(
      harness.config.dataDirectory,
      "infrastructure",
      "tailscale-stacks",
      id,
      "state"
    )
    await mkdir(stateDirectory, { recursive: true })
    await writeFile(join(stateDirectory, "tailscaled.state"), "{}\n")
    fakeDocker.tailscale.controlPlaneReachable = true

    await harness.lifecycle.removeTunnel(id)

    expect(fakeDocker.tailscale.machines.get(container.name)?.loggedIn).toBe(
      false
    )
    expect(fakeDocker.container(container.name)).toBeUndefined()
    expect(await exists(directory)).toBe(false)
  })
})

describe("Tailscale stack forwarding", () => {
  const bound = "10.165.57.10"

  async function runningStack(harness: RelayHarness) {
    const id = "c".repeat(12)
    const directory = join(harness.config.rootDirectory, id)
    await mkdir(directory, { recursive: true })
    await writeFile(
      join(directory, "stack.json"),
      JSON.stringify(
        stackConfig(id, {
          bindings: [
            {
              address: bound,
              enabled: true,
              memberId: `instance:${"d".repeat(12)}`,
            },
            {
              address: "10.165.57.11",
              enabled: false,
              memberId: `instance:${"e".repeat(12)}`,
            },
          ],
          subnet: "10.165.57.0/24",
        })
      )
    )
    return stackContainer(harness, id, true)
  }

  const allowlist = [
    `-A KILN-TAILSCALE -d ${bound}/32 -j RETURN`,
    "-A KILN-TAILSCALE -j DROP",
  ]

  it("installs an allowlist for enabled servers that drops all other forwarded traffic", async () => {
    const harness = await relayHarness()
    const container = await runningStack(harness)

    await harness.lifecycle.reconcileTunnelFirewalls()

    expect(container.firewall.get("KILN-TAILSCALE")).toEqual(allowlist)
    expect(container.firewall.get("FORWARD")).toEqual([
      "-A FORWARD -i tailscale0 -j KILN-TAILSCALE",
    ])
  })

  // Recent distributions' kernels have only nftables, which the Tailscale
  // image's legacy iptables can't use.
  it("installs the allowlist through iptables-nft on a kernel without legacy iptables", async () => {
    const harness = await relayHarness()
    const container = await runningStack(harness)
    fakeDocker.legacyIptables = false

    await harness.lifecycle.reconcileTunnelFirewalls()

    expect(container.firewall.get("KILN-TAILSCALE")).toEqual(allowlist)
    expect(container.firewall.get("FORWARD")).toEqual([
      "-A FORWARD -i tailscale0 -j KILN-TAILSCALE",
    ])
  })
})

describe("Tailscale forwarding repair", () => {
  const stackId = "9".repeat(12)
  const serverId = "a".repeat(12)
  const otherServerId = "1".repeat(12)
  const binding = (
    memberId: string,
    _name: string,
    host: number,
    enabled: boolean
  ) => ({ address: `10.165.63.${host}`, enabled, memberId })
  const before = stackConfig(stackId, {
    bindings: [
      binding(instanceTailscaleMemberId(serverId), "paper", 10, true),
      binding(instanceTailscaleMemberId(otherServerId), "other", 14, false),
    ],
    subnet: "10.165.63.0/24",
  })

  it("leaves the rules an apply installs when it races a repair", async () => {
    const harness = await relayHarness()
    await savedStack(harness, before, [])
    for (const id of [serverId, otherServerId]) await harness.seedServer({ id })
    const stack = harness.resources.tunnelContainer(stackId)
    fakeDocker.tailscale.machines.set(stack, {
      ipv4: "100.64.0.9",
      loggedIn: true,
    })
    await harness.seedServer({
      id: stackId,
      image: "tailscale/tailscale:stable",
      labels: { "kiln.brick.id": "tailscale" },
      name: stack,
      running: true,
    })
    fakeDocker.addNetwork({
      labels: { ...owner, "kiln.relay.network": `tailscale:${stackId}` },
      name: harness.resources.tunnelNetwork(stackId),
    })

    // The repair stops as it first looks at the stack's rules.
    const looking = fakeDocker.hold({ command: "exec", target: stack })
    const repair = harness.lifecycle.reconcileTunnelFirewalls()
    await looking.reached
    const applying = harness.lanes.admit({
      label: "tunnel.apply",
      locks: [exclusive(laneKeys.instance(stackId))],
    })
    const applied = Effect.runPromise(
      applying.run(
        Effect.promise(() =>
          harness.lifecycle.applyTunnel({
            bindings: before.bindings.map(({ memberId }) => ({
              enabled: true,
              memberId,
            })),
            domains: before.domains,
            hostname: before.hostname,
            id: stackId,
            tailnetId,
            name: before.name,
          })
        )
      )
    )
    // Whatever the lanes let run beside the repair finishes before it goes on.
    if (applying.grantedAtOnce) await applied
    looking.release()
    await Promise.all([repair, applied])
    await harness.lifecycle.reconcileTunnelFirewalls()

    const saved = tunnelConfigSchema.parse(
      JSON.parse(
        await readFile(
          join(harness.config.rootDirectory, stackId, "stack.json"),
          "utf8"
        )
      )
    )
    expect(saved.bindings.every((member) => member.enabled)).toBe(true)
    expect(fakeDocker.container(stack)?.firewall.get("KILN-TAILSCALE")).toEqual(
      [
        ...saved.bindings.map(
          ({ address }) => `-A KILN-TAILSCALE -d ${address}/32 -j RETURN`
        ),
        "-A KILN-TAILSCALE -j DROP",
      ]
    )
  })
})

it("gives only the HTTPS proxy the tunnel address and withdraws it with its names", async () => {
  const harness = await relayHarness()
  const appId = "a".repeat(12)
  const id = "b".repeat(12)
  const address = "10.165.55.10"
  const memberId = "app:" + appId + ":app"
  const binding = { memberId, enabled: true, address, httpsPort: 8080 }
  const config = stackConfig(id, { bindings: [binding] })
  await savedStack(harness, config, [])
  stackContainer(harness, id, true)
  const network = harness.resources.tunnelNetwork(id)
  const appNetwork = harness.resources.appNetwork(appId)
  fakeDocker.addNetwork({ labels: owner, name: network })
  fakeDocker.addNetwork({ labels: owner, name: appNetwork })
  const issue = async (hostname: string) => {
    const material = await Effect.runPromise(
      loadRelayTls(
        loadConfig({
          KILN_RELAY_DATA_DIR: join(harness.config.dataDirectory, hostname),
          KILN_RELAY_HOST: hostname,
          KILN_RELAY_TLS_MODE: "managed",
          NODE_ENV: "production",
        })
      )
    )
    if (!material) throw new Error("No test certificate")
    return { memberId, chain: material.certificatePem, key: material.keyPem }
  }
  const certificates = [await issue("site.test")]
  const sync = (name: string) =>
    harness.lifecycle.syncTunnelDns({
      id,
      records: [{ address, name }],
      certificates,
    })
  expect((await sync("different.test")).httpsError).toMatch(/certificate/)
  await sync("site.test")
  const proxies = () =>
    [...fakeDocker.containers.values()].filter(
      (c) =>
        c.state.running && c.networks.has(appNetwork) && c.networks.has(network)
    )
  const records = [
    { address, name: "site.test" },
    { address, name: "app.kiln" },
  ]
  const both = await harness.lifecycle.syncTunnelDns({
    id,
    records,
    certificates: [...certificates, await issue("app.kiln")],
  })
  expect(both.httpsError).toBeNull()
  expect(proxies()).toHaveLength(1)
  // Never deploy half an alias set, or accept ambiguous chains.
  for (const incomplete of [certificates, [...certificates, ...certificates]]) {
    const result = await harness.lifecycle.syncTunnelDns({
      id,
      records,
      certificates: incomplete,
    })
    expect(result.httpsError).toMatch(/certificate/)
    expect(proxies()).toHaveLength(1)
  }
  expect((await sync("site.test")).httpsError).toBeNull()
  // An issuer failure leaves the healthy proxy running and still updates
  // direct members on this gateway.
  const partial = await harness.lifecycle.syncTunnelDns({
    id,
    certificates: [],
    records: [
      { address, name: "site.test" },
      { address: "10.165.55.11", name: "direct.test" },
    ],
  })
  expect(partial.httpsError).toMatch(/certificate/)
  const hosts = await readFile(
    join(harness.config.rootDirectory, id, "dns", "hosts"),
    "utf8"
  )
  expect(hosts).toContain("direct.test")
  expect(proxies()).toHaveLength(1)
  expect(
    await harness.lifecycle.tailscaleMemberships((m) => m === memberId)
  ).toEqual([])
  await harness.lifecycle.syncTunnelDns({ id, records: [], certificates: [] })
  expect(proxies()).toHaveLength(0)
})
