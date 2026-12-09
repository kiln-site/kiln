import { availableParallelism, totalmem } from "node:os"

import {
  CPU_LIMIT_MILLIS_PER_CORE,
  relayDiskAllocationAvailableBytes,
  ResourceKind,
  scopeType,
  type RelayCapacity,
  type RelayCapacityInstance,
  type ResourceLimitKey,
  type ResourceLimits,
  type ResourceType,
} from "@workspace/contracts"
import { Schema } from "effect"

export { widestResourceLimits } from "@workspace/contracts"

import type { RelayConfig } from "./config.js"
import { RelayRefusalError } from "./effect/errors.js"
import {
  WORKLOAD_SLICE_LABEL,
  type ContainerSpec,
} from "./docker-container-spec.js"

// Resource limits for any container the Relay creates. Docker keeps the
// memory and CPU limits in the container's HostConfig, so those are read
// back from it. Kiln enforces disk limits itself, so a label records them.

/** The disk limit Kiln enforces: bytes, or `none`. */
export const DISK_LIMIT_LABEL = "kiln.limits.disk-bytes"

const NANO_CPUS_PER_MILLI = 1_000_000

/** What's left free by default for Kiln and the OS, beside a Relay alone. */
const NODE_RESERVED_MEMORY_BYTES = 1024 ** 3
/** The same with Hearth, its database and its cache on the node. */
const PLATFORM_RESERVED_MEMORY_BYTES = 2 * 1024 ** 3

/** Makes a workload the likelier victim of a node-wide out-of-memory kill. */
const WORKLOAD_OOM_SCORE_ADJ = 300

/** The memory and CPU parts of a container's spec. */
export function containerLimitSpec(
  limits: ResourceLimits
): Pick<ContainerSpec, "memory" | "memorySwap" | "nanoCpus"> {
  return {
    // A swap limit equal to memory leaves the container no swap.
    ...(limits.memoryBytes !== null && {
      memory: String(limits.memoryBytes),
      memorySwap: String(limits.memoryBytes),
    }),
    ...(limits.cpuMillis !== null && {
      nanoCpus: limits.cpuMillis * NANO_CPUS_PER_MILLI,
    }),
  }
}

/**
 * What a container being recreated takes in place of its old limits. Docker
 * reads 0 as no limit, and refuses a reservation above the memory limit.
 */
export function containerLimitHostConfig(
  limits: ResourceLimits,
  memoryReservation: unknown
): Record<string, number> {
  const memory = limits.memoryBytes ?? 0
  return {
    Memory: memory,
    MemorySwap: memory,
    NanoCpus: (limits.cpuMillis ?? 0) * NANO_CPUS_PER_MILLI,
    ...(typeof memoryReservation === "number" &&
      limits.memoryBytes !== null && {
        MemoryReservation: Math.min(memoryReservation, limits.memoryBytes),
      }),
  }
}

export function resourceLimitLabels(
  limits: ResourceLimits
): Record<string, string> {
  return {
    [DISK_LIMIT_LABEL]:
      limits.diskBytes === null ? "none" : String(limits.diskBytes),
  }
}

/**
 * The limits a container runs with. A container without a disk label takes
 * `fallbackDiskBytes`: older game servers recorded theirs elsewhere.
 */
export function containerResourceLimits(
  container: {
    readonly Config?: {
      readonly Labels?: Record<string, string | undefined> | null
    }
    readonly HostConfig?: {
      readonly Memory?: number
      readonly NanoCpus?: number
    } | null
  },
  fallbackDiskBytes: number | null = null
): ResourceLimits {
  const memory = container.HostConfig?.Memory ?? 0
  const nanoCpus = container.HostConfig?.NanoCpus ?? 0
  return {
    cpuMillis: nanoCpus > 0 ? Math.round(nanoCpus / NANO_CPUS_PER_MILLI) : null,
    diskBytes: diskLimitLabel(
      container.Config?.Labels?.[DISK_LIMIT_LABEL],
      fallbackDiskBytes
    ),
    memoryBytes: memory > 0 ? memory : null,
  }
}

function diskLimitLabel(
  value: string | undefined,
  fallback: number | null
): number | null {
  if (value === "none") return null
  if (!value || !/^\d+$/u.test(value)) return fallback
  const bytes = Number(value)
  return Number.isSafeInteger(bytes) && bytes > 0 ? bytes : fallback
}

export interface ResourceAllocation {
  readonly id: string
  /** The limits that count against the node. */
  readonly limits: ResourceLimits
  /** Whether its container runs now. A stopped one still counts. */
  readonly running: boolean
  /** A game server's limits saved for its next restart, if any. */
  readonly pendingLimits?: ResourceLimits | null
}

/** One entry the node counts: a source's, or a reservation in its place. */
interface CountedAllocation extends ResourceAllocation {
  readonly kind: string
}

/**
 * Every instance's limits on this node, whatever its kind, so limits set on
 * one kind leave room for the others. Each kind registers where its limits
 * come from.
 */
/** How the node's memory limit on workloads stands, for Hearth to show. */
export interface WorkloadLimitStatus {
  /** The limit in force, or null when workloads have none. */
  readonly limitBytes: number | null
  /** The limit the node's reserve asks for. */
  readonly targetBytes: number
  /** Running workloads outside it, which it doesn't hold. */
  readonly outsideCount: number
}

export class ResourceAllocations {
  readonly #config: Pick<RelayConfig, "mode" | "reservedMemoryBytes">
  #workloadSlice: string | null = null
  #workloadLimitBytes: number | null = null
  #workloadsOutside = 0
  readonly #sources = new Map<
    string,
    () => Promise<ReadonlyArray<ResourceAllocation>>
  >()
  // Limits held for instances whose containers are being replaced or
  // created, newest last.
  readonly #reservations: Array<{
    readonly id: string
    readonly kind: string
    readonly limits: ResourceLimits
  }> = []

  constructor(config: Pick<RelayConfig, "mode" | "reservedMemoryBytes">) {
    this.#config = config
  }

  /** The memory instances' limits may assign, after the node's reserve. */
  get assignableMemoryBytes(): number {
    return Math.max(totalmem() - this.#reservedMemoryBytes(), 0)
  }

  /** What's left free for Kiln and the OS, which no limit may assign. */
  #reservedMemoryBytes(): number {
    return (
      this.#config.reservedMemoryBytes ??
      Math.min(
        this.#config.mode === "platform"
          ? PLATFORM_RESERVED_MEMORY_BYTES
          : NODE_RESERVED_MEMORY_BYTES,
        totalmem() / 2
      )
    )
  }

  /** Where new workloads run from now on, and the limit in force. */
  setWorkloadLimit(slice: string | null, limitBytes: number | null): void {
    this.#workloadSlice = slice
    this.#workloadLimitBytes = limitBytes
  }

  setWorkloadsOutside(count: number): void {
    this.#workloadsOutside = count
  }

  get workloadLimit(): WorkloadLimitStatus {
    return {
      limitBytes: this.#workloadLimitBytes,
      outsideCount: this.#workloadsOutside,
      targetBytes: this.assignableMemoryBytes,
    }
  }

  /** What a game server, App, or database's container is created with. */
  workloadSpec(): Pick<ContainerSpec, "cgroupParent" | "oomScoreAdj"> {
    return {
      ...(this.#workloadSlice && { cgroupParent: this.#workloadSlice }),
      oomScoreAdj: WORKLOAD_OOM_SCORE_ADJ,
    }
  }

  /** Whether a container with these labels would move by being recreated. */
  wouldMoveWorkload(labels: Readonly<Record<string, string>>): boolean {
    return (
      this.#workloadSlice !== null &&
      labels[WORKLOAD_SLICE_LABEL] !== this.#workloadSlice
    )
  }

  register(
    kind: string,
    source: () => Promise<ReadonlyArray<ResourceAllocation>>
  ): void {
    this.#sources.set(kind, source)
  }

  /**
   * Holds an instance's limits until the returned release, standing in for
   * whatever its containers report meanwhile, so a container briefly gone
   * during a replacement frees nothing. Take it holding the allocations
   * lane, after checking the limits fit.
   */
  reserve(kind: string, id: string, limits: ResourceLimits): () => void {
    const reservation = { id, kind, limits }
    this.#reservations.push(reservation)
    return () => {
      const index = this.#reservations.indexOf(reservation)
      if (index !== -1) this.#reservations.splice(index, 1)
    }
  }

  /** The limits of every instance but this one. */
  async others(
    kind: string,
    id: string
  ): Promise<ReadonlyArray<ResourceLimits>> {
    return (await this.#counted()).flatMap((entry) =>
      entry.kind === kind && entry.id === id ? [] : [entry.limits]
    )
  }

  /**
   * How the node's capacity stands, counted as every limit is checked:
   * what limits may assign, what they hold, and what is left.
   */
  async capacity(nodeDiskBytes: number): Promise<RelayCapacity> {
    return relayCapacity({
      cores: availableParallelism(),
      entries: await this.#counted(),
      memoryBytes: totalmem(),
      nodeDiskBytes,
      reservedMemoryBytes: this.#reservedMemoryBytes(),
    })
  }

  // Every entry that counts against the node. An instance holding a
  // reservation counts that in place of what its containers report.
  async #counted(): Promise<ReadonlyArray<CountedAllocation>> {
    const key = (entryKind: string, entryId: string) =>
      `${entryKind}:${entryId}`
    // One reservation counts per instance, its newest.
    const reserved = new Map(
      this.#reservations.map((reservation) => [
        key(reservation.kind, reservation.id),
        reservation,
      ])
    )
    const lists = await Promise.all(
      [...this.#sources].map(async ([kind, source]) =>
        (await source()).map((allocation) => ({ ...allocation, kind }))
      )
    )
    const reported = lists.flat()
    return [
      ...reported.filter((entry) => !reserved.has(key(entry.kind, entry.id))),
      ...[...reserved.values()].map((reservation) => {
        const own = reported.filter(
          (entry) =>
            entry.kind === reservation.kind && entry.id === reservation.id
        )
        return {
          id: reservation.id,
          kind: reservation.kind,
          limits: reservation.limits,
          pendingLimits: own.find((entry) => entry.pendingLimits)
            ?.pendingLimits,
          running: own.some((entry) => entry.running),
        }
      }),
    ]
  }
}

/** How the node's capacity stands, as `relay.capacity.read` answers. */
function relayCapacity(input: {
  readonly cores: number
  readonly entries: ReadonlyArray<CountedAllocation>
  readonly memoryBytes: number
  readonly nodeDiskBytes: number
  readonly reservedMemoryBytes: number
}): RelayCapacity {
  const { entries } = input
  const total = (
    key: ResourceLimitKey,
    which: (entry: CountedAllocation) => boolean = () => true
  ) =>
    sumLimit(
      entries.filter(which).map((entry) => entry.limits),
      key
    )
  const running = (entry: CountedAllocation) => entry.running
  const stopped = (entry: CountedAllocation) => !entry.running
  const memoryPoolBytes = Math.max(
    input.memoryBytes - input.reservedMemoryBytes,
    0
  )
  const diskPoolBytes = relayDiskAllocationAvailableBytes(
    input.nodeDiskBytes,
    0
  )
  // An App counts each container; it's listed once, with their sum.
  const instances = new Map<string, RelayCapacityInstance>()
  for (const entry of entries) {
    const type = scopeTypeOfAllocation(entry.kind)
    if (!type) continue
    const id = `${type}:${entry.id}`
    const listed = instances.get(id)
    instances.set(id, {
      id: entry.id,
      kind: type,
      limits: listed ? addedLimits(listed.limits, entry.limits) : entry.limits,
      pendingLimits: listed?.pendingLimits ?? entry.pendingLimits ?? null,
      running: (listed?.running ?? false) || entry.running,
    })
  }
  return {
    cpu: {
      allocatedMillis: total("cpuMillis"),
      cores: input.cores,
      limitMillis: input.cores * CPU_LIMIT_MILLIS_PER_CORE,
    },
    disk: {
      allocatedBytes: total("diskBytes"),
      allocatedRunningBytes: total("diskBytes", running),
      allocatedStoppedBytes: total("diskBytes", stopped),
      assignableBytes: relayDiskAllocationAvailableBytes(
        input.nodeDiskBytes,
        total("diskBytes")
      ),
      poolBytes: diskPoolBytes,
      reservedBytes: input.nodeDiskBytes - diskPoolBytes,
      totalBytes: input.nodeDiskBytes,
    },
    instances: [...instances.values()],
    memory: {
      allocatedBytes: total("memoryBytes"),
      allocatedRunningBytes: total("memoryBytes", running),
      allocatedStoppedBytes: total("memoryBytes", stopped),
      assignableBytes: Math.max(memoryPoolBytes - total("memoryBytes"), 0),
      poolBytes: memoryPoolBytes,
      reservedBytes: input.memoryBytes - memoryPoolBytes,
      totalBytes: input.memoryBytes,
    },
  }
}

// The kind each source registers under, as the Relay protocol spells it.
function scopeTypeOfAllocation(kind: string): ResourceType | null {
  return isResourceKind(kind) ? scopeType(kind) : null
}

const isResourceKind = Schema.is(ResourceKind)

// Two sets of limits held together. No limit adds nothing.
function addedLimits(left: ResourceLimits, right: ResourceLimits) {
  const added = (key: ResourceLimitKey) =>
    left[key] === null && right[key] === null
      ? null
      : (left[key] ?? 0) + (right[key] ?? 0)
  return {
    cpuMillis: added("cpuMillis"),
    diskBytes: added("diskBytes"),
    memoryBytes: added("memoryBytes"),
  }
}

/**
 * Refuses limits the node can't honor, in words for whoever asked, who can
 * ask for less. Memory and disk are reserved: every container's limit
 * counts against the node's total. CPU is shared, so a limit only has to
 * fit the node's cores.
 */
export function assertResourceLimitsFit(input: {
  /** The memory instances may assign on this node. */
  readonly assignableMemoryBytes: number
  /** The instance's current disk limit, which it may keep. */
  readonly currentDiskBytes: number | null
  /**
   * The instance's current memory limit, which it may keep however full the
   * node has since become.
   */
  readonly currentMemoryBytes: number | null
  readonly limits: ResourceLimits
  readonly nodeDiskBytes: number
  /** Limits of every other container on the node. */
  readonly others: ReadonlyArray<ResourceLimits>
}): void {
  const { limits } = input
  const cores = availableParallelism()
  if (
    limits.cpuMillis !== null &&
    limits.cpuMillis > cores * CPU_LIMIT_MILLIS_PER_CORE
  ) {
    throw tooMuch(
      `CPU limit exceeds the node's ${cores} ${cores === 1 ? "core" : "cores"}`
    )
  }
  if (
    limits.memoryBytes !== null &&
    limits.memoryBytes > (input.currentMemoryBytes ?? 0)
  ) {
    const available =
      input.assignableMemoryBytes - sumLimit(input.others, "memoryBytes")
    if (limits.memoryBytes > available) {
      throw tooMuch(
        `Memory limit exceeds the node's assignable capacity (${formatAllocationBytes(Math.max(available, 0))} available)`
      )
    }
  }
  if (limits.diskBytes !== null) {
    const available = relayDiskAllocationAvailableBytes(
      input.nodeDiskBytes,
      sumLimit(input.others, "diskBytes"),
      input.currentDiskBytes ?? 0
    )
    if (limits.diskBytes > available) {
      throw tooMuch(
        `Disk limit exceeds the node's assignable capacity (${formatAllocationBytes(available)} available after the 10 GiB node reserve)`
      )
    }
  }
}

const tooMuch = (message: string) =>
  RelayRefusalError.make({ code: "invalid_input", message })

function sumLimit(
  limits: ReadonlyArray<ResourceLimits>,
  key: ResourceLimitKey
): number {
  return limits.reduce((total, current) => total + (current[key] ?? 0), 0)
}

export function formatAllocationBytes(bytes: number): string {
  const gibibytes = bytes / 1024 ** 3
  return `${gibibytes.toFixed(gibibytes >= 10 ? 0 : 1)} GiB`
}
