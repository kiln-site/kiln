import { afterEach, expect, it, vi } from "vite-plus/test"

import { nodeStorage } from "./node-storage.js"

const disk = vi.hoisted(() => ({
  blocks: 11_553_044,
  sectors: (45 * 1024 ** 3) / 512,
}))

vi.mock("node:fs/promises", () => ({
  statfs: async () => ({
    type: 0xef53,
    blocks: disk.blocks,
    bavail: disk.blocks - 10_000_000,
    bsize: 4096,
  }),
  stat: async (path: string) => {
    if (path === "/unavailable") return { dev: 0 }
    if (path === "/sys/dev/block/8:1/partition") return {}
    if (path.startsWith("/sys/")) throw new Error("No partition metadata")
    return { dev: 2049 }
  },
  readFile: async (path: string) => {
    if (path !== "/sys/dev/block/8:1/size") throw new Error("Unknown device")
    return `${disk.sectors}\n`
  },
}))

afterEach(() => {
  disk.blocks = 11_553_044
  disk.sectors = (45 * 1024 ** 3) / 512
  vi.useRealTimers()
})

it("notices a growing partition and clears the hint when the filesystem catches up", async () => {
  vi.useFakeTimers()
  const before = await nodeStorage("/instances")
  expect(before.largerPartitionBytes).toBeUndefined()

  disk.sectors = 417_331_167
  vi.advanceTimersByTime(120_000)
  expect(await nodeStorage("/instances")).toEqual({
    ...before,
    largerPartitionBytes: 213_673_557_504,
  })

  disk.blocks = 50_512_764
  expect(await nodeStorage("/instances")).toEqual({
    totalBytes: 206_900_281_344,
    usedBytes: before.usedBytes,
  })
})

it("keeps reporting disk usage without partition metadata", async () => {
  disk.sectors = 417_331_167
  expect(await nodeStorage("/unavailable")).toEqual({
    totalBytes: 47_321_268_224,
    usedBytes: 10_000_000 * 4096,
  })
})
