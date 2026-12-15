import { afterEach, expect, it, vi } from "vite-plus/test"

import { expandFilesystem, inspectFilesystem } from "./filesystem-expansion.js"
import { HostShell } from "./host-shell.js"
import { nodeStorage } from "./node-storage.js"

const disk = vi.hoisted(() => ({
  blocks: 11_553_044,
  sectors: (45 * 1024 ** 3) / 512,
}))

vi.mock("node:fs/promises", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:fs/promises")>()),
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

it("refuses expansion without host access, after external growth, or without a verified increase", async () => {
  const config = { dockerSocket: "/unused", resourceNamespace: null }
  disk.sectors = 417_331_167
  const disabled = new HostShell({ ...config, hostAccess: false })
  const token = "a".repeat(64)
  await expect(expandFilesystem("/data", disabled, token)).rejects.toThrow(
    /host access/i
  )

  const host = new HostShell({ ...config, hostAccess: true })
  const script = vi
    .spyOn(host, "runScript")
    .mockResolvedValue(token + " /dev/sda1 /")
  await expect(
    expandFilesystem("/data", host, "a".repeat(63) + '"')
  ).rejects.toThrow()
  const plan = await inspectFilesystem("/data", host)
  script.mockResolvedValue("expanded")
  await expect(expandFilesystem("/data", host, plan.token)).rejects.toThrow(
    /verify a larger/
  )
  disk.blocks = 50_512_764
  await expect(expandFilesystem("/data", host, plan.token)).rejects.toThrow(
    /No larger partition/
  )
})
