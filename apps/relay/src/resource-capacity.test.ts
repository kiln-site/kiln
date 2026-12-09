import { statfs } from "node:fs/promises"

import type { ResourceLimits } from "@workspace/contracts"
import { describe, expect, it, vi } from "vite-plus/test"

vi.mock("./command.js", () => import("./test/docker.js"))

import { relayHarness, type RelayHarness } from "./test/relay.js"

const MEBIBYTE = 1024 ** 2

// What `relay.capacity.read` answers, measured where it measures the disk.
async function capacity(harness: RelayHarness) {
  const filesystem = await statfs(harness.config.rootDirectory)
  return harness.docker.allocations.capacity(
    filesystem.blocks * filesystem.bsize
  )
}

async function server(
  harness: RelayHarness,
  id: string,
  seed: { readonly memoryBytes: number; readonly running: boolean }
) {
  await harness.seedServer({ id, ...seed })
  const instance = await harness.docker.findInstance(id)
  if (!instance) throw new Error(`${id} wasn't found`)
  return instance
}

const withMemory = (
  limits: ResourceLimits,
  memoryBytes: number
): ResourceLimits => ({ ...limits, memoryBytes })

describe("the node's capacity", () => {
  it("is what a limit is checked against, stopped servers included", async () => {
    const harness = await relayHarness()
    const pool = (await capacity(harness)).memory.poolBytes
    // A stopped server holds its limit as a running one does.
    await server(harness, "a".repeat(12), {
      memoryBytes: Math.floor(pool / 2 / MEBIBYTE) * MEBIBYTE,
      running: false,
    })
    const raised = await server(harness, "b".repeat(12), {
      memoryBytes: 512 * MEBIBYTE,
      running: true,
    })
    const before = await capacity(harness)
    expect(before.memory.allocatedStoppedBytes).toBeGreaterThan(0)
    expect(before.memory.assignableBytes).toBe(
      before.memory.poolBytes - before.memory.allocatedBytes
    )

    // What it can be given is all that's assignable, and not a byte more.
    const most =
      (raised.limits.memoryBytes ?? 0) + before.memory.assignableBytes
    await expect(
      harness.lifecycle.setInstanceLimits(
        raised,
        withMemory(raised.limits, most + 1)
      )
    ).rejects.toThrow(/assignable capacity/u)
    await harness.lifecycle.setInstanceLimits(
      raised,
      withMemory(raised.limits, most)
    )

    // Its new limit is held from here, though it applies at its restart.
    expect((await capacity(harness)).memory.assignableBytes).toBe(0)
    expect(
      (await capacity(harness)).instances.find(
        (instance) => instance.id === raised.id
      )
    ).toMatchObject({
      kind: "instance",
      limits: { memoryBytes: most },
      pendingLimits: { memoryBytes: most },
      running: true,
    })
  })
})
