import { readFile, stat, statfs } from "node:fs/promises"

import type { RelayNode } from "@workspace/contracts"

import { recoverPromise } from "./effect/promise.js"

const EXT_MAGIC = 0xef53
const XFS_MAGIC = 0x58465342

// One data root per Relay. Cache the partition probe, including misses, but
// compare against live statfs totals so a filesystem resize clears the hint.
let partition:
  | { root: string; expires: number; reading: ReturnType<typeof readPartition> }
  | undefined

export async function nodeStorage(root: string): Promise<RelayNode["storage"]> {
  const { type, blocks, bsize, bavail } = await statfs(root)
  const totalBytes = blocks * bsize
  const storage = { totalBytes, usedBytes: totalBytes - bavail * bsize }
  if (type !== EXT_MAGIC && type !== XFS_MAGIC) return storage

  const now = Date.now()
  if (partition?.root !== root || partition.expires <= now) {
    partition = {
      root,
      expires: now + 60_000,
      reading: readPartition(root),
    }
  }
  const bytes = (await partition.reading)?.bytes
  // Filesystem metadata alone can account for several percent of a partition.
  if (bytes && hasRoom(bytes, totalBytes)) {
    return { ...storage, largerPartitionBytes: bytes }
  }
  return storage
}

function hasRoom(bytes: number, totalBytes: number) {
  return bytes - totalBytes >= Math.max(1024 ** 3, bytes * 0.1)
}

// Never select a device for a write from the cached reading or a request.
export async function expansionTarget(root: string) {
  const { type, blocks, bsize } = await statfs(root)
  const totalBytes = blocks * bsize
  const target = await readPartition(root)
  if (
    !target ||
    (type !== EXT_MAGIC && type !== XFS_MAGIC) ||
    !hasRoom(target.bytes, totalBytes) ||
    !Number.isSafeInteger(totalBytes) ||
    totalBytes <= 0
  ) {
    throw new Error("No larger partition was found for the Relay’s filesystem.")
  }
  return {
    ...target,
    totalBytes,
    filesystem: type === EXT_MAGIC ? "ext4" : "xfs",
  }
}

export function readPartition(root: string) {
  return recoverPromise(
    async () => {
      // Linux st_dev identifies the actual mount even for a Docker bind mount.
      // The 20-bit minor is split around the 12-bit major in the device number.
      const { dev } = await stat(root)
      const major = (dev >>> 8) & 0xfff
      const minor = (dev & 0xff) | ((dev >>> 12) & 0xfff00)
      const id = `${major}:${minor}`
      const device = `/sys/dev/block/${id}`
      // Only direct partitions have this attribute. Skip LVM, RAID and whole disks.
      await stat(`${device}/partition`)
      const sectors = Number(await readFile(`${device}/size`, "utf8"))
      const bytes = sectors * 512
      return Number.isSafeInteger(bytes) && bytes > 0 ? { bytes, id } : null
    },
    () => null
  )
}
