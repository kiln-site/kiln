import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"

import { tunnelConfigSchema } from "@workspace/contracts"
import { expect, it, vi } from "vite-plus/test"

vi.mock("./command.js", () => import("./test/docker.js"))

import { fakeDocker } from "./test/docker.js"
import { relayHarness, TEST_NAMESPACE } from "./test/relay.js"

// Recent distributions' kernels have only nftables, which the Tailscale
// image's legacy iptables can't use.
it.each([
  { kernel: "legacy iptables", legacy: true },
  { kernel: "only nftables", legacy: false },
])(
  "lets a tunnel reach only its enabled servers, on a kernel with $kernel",
  async ({ legacy }) => {
    const harness = await relayHarness()
    fakeDocker.legacyIptables = legacy
    const id = "c".repeat(12)
    const directory = join(harness.config.rootDirectory, id)
    await mkdir(directory, { recursive: true })
    await writeFile(
      join(directory, "stack.json"),
      JSON.stringify(
        tunnelConfigSchema.parse({
          bindings: [
            {
              address: "10.165.57.10",
              enabled: true,
              memberId: `instance:${"d".repeat(12)}`,
            },
            {
              address: "10.165.57.11",
              enabled: false,
              memberId: `instance:${"e".repeat(12)}`,
            },
          ],
          brick: {
            id: "tailscale",
            images: {
              dns: "coredns/coredns:1.14.7",
              tailscale: "tailscale/tailscale:stable",
            },
            revision: 1,
            source: "https://bricks.example/bricks/tailscale.yml",
          },
          domains: ["test"],
          hostname: "private-network",
          id,
          name: "Private Network",
          subnet: "10.165.57.0/24",
          tailnetId: "f".repeat(12),
        })
      )
    )
    const name = harness.resources.tunnelContainer(id)
    fakeDocker.tailscale.machines.set(name, {
      ipv4: "100.64.0.9",
      loggedIn: true,
    })
    const container = fakeDocker.addContainer({
      image: "tailscale/tailscale:stable",
      labels: { "kiln.relay.owner": TEST_NAMESPACE },
      name,
      running: true,
    })

    await harness.lifecycle.reconcileTunnelFirewalls()

    expect(container.firewall.get("KILN-TAILSCALE")).toEqual([
      "-A KILN-TAILSCALE -d 10.165.57.10/32 -j RETURN",
      "-A KILN-TAILSCALE -j DROP",
    ])
    expect(container.firewall.get("FORWARD")).toEqual([
      "-A FORWARD -i tailscale0 -j KILN-TAILSCALE",
    ])
  }
)
