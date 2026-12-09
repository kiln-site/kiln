/**
 * What a Hearth or Relay process holds in memory, and its container, as
 * OpenTelemetry gauges under one prefix (`relay.memory`, `hearth.memory`).
 * Reported once a minute; everything is read at the moment of the report, so
 * the gauges can be compared with each other, except the resident set's peak,
 * which is sampled between reports.
 *
 * A reading that is unavailable clears its gauge rather than leaving the last
 * one exported. Node-only readings are left out under Bun, which doesn't
 * measure them the way V8 does; Bun reports its own heap instead.
 */
import { readFile } from "node:fs/promises"
import { type PerformanceEntry, PerformanceObserver } from "node:perf_hooks"
import { getHeapSpaceStatistics, getHeapStatistics } from "node:v8"

import { Effect, Metric, Predicate } from "effect"

export interface ProcessMemoryOptions {
  /** Prefix of every gauge, such as `relay.memory`. */
  readonly prefix: string
  /** Who the process is in descriptions, such as `Relay`. */
  readonly subject: string
}

export interface ProcessMemoryReporter {
  /**
   * Samples the resident set, which is free to read, to track its peak, and
   * returns the report once a minute has passed since the last one.
   */
  readonly sample: () => Effect.Effect<void> | undefined
}

/**
 * The cgroup v2 accounting of the process's container, which also counts
 * page cache the kernel charged to it (for example from walking directories
 * or reading files for backups).
 */
interface ContainerMemory {
  /** `memory.current`: everything charged to the cgroup. */
  readonly usedBytes: number
  /** `memory.max`, or null when the cgroup is unlimited. */
  readonly limitBytes: number | null
  /** From `memory.stat`. */
  readonly stat: Partial<Record<MemoryStatKey, number>>
}

interface MemoryReading {
  readonly process: NodeJS.MemoryUsage
  /** Null outside a cgroup v2 container, or when it can't be read. */
  readonly container: ContainerMemory | null
}

type MemoryGauge = Metric.Gauge<number>

// In a cgroup v2 container with its own cgroup namespace (Docker's default),
// this is the container's own cgroup.
const cgroupDirectory = "/sys/fs/cgroup"
const reportIntervalMs = 60_000
const objectTypesReported = 10

// Bun reports no ArrayBuffers, leaves Buffers out of external memory, and
// its heap statistics aren't V8's estimate of what's resident or V8's heap
// spaces, so a compiled Relay exports none of those.
const v8Memory = process.versions.bun === undefined

// What the process reads once; shared by every reporter in it.
let cgroupUnavailable = false
let smapsUnavailable = false

export function processMemoryReporter({
  prefix,
  subject,
}: ProcessMemoryOptions): ProcessMemoryReporter {
  const bytes = (name: string, description: string) =>
    gauge(`${prefix}.${name}`, `${description}, in bytes`, "By")

  // Read together at each report. A value the reading lacks clears its gauge.
  const readings: ReadonlyArray<
    readonly [
      gauge: MemoryGauge,
      read: (memory: MemoryReading) => number | null | undefined,
    ]
  > = [
    [
      bytes("rss", `${subject} process resident set`),
      (memory) => memory.process.rss,
    ],
    [
      bytes("heap_used", `${subject} JavaScript heap in use`),
      (memory) => memory.process.heapUsed,
    ],
    [
      bytes(
        "heap_total",
        `${subject} JavaScript heap committed, in use or not`
      ),
      (memory) => memory.process.heapTotal,
    ],
    [
      bytes(
        "external",
        `${subject} native memory tracked by V8, including ArrayBuffers and Buffers`
      ),
      (memory) => (v8Memory ? memory.process.external : null),
    ],
    [
      bytes(
        "array_buffers",
        `${subject} ArrayBuffer and Buffer memory, part of external`
      ),
      (memory) => (v8Memory ? memory.process.arrayBuffers : null),
    ],
    [
      bytes(
        "container.used",
        `${subject} container memory, including page cache`
      ),
      (memory) => memory.container?.usedBytes,
    ],
    [
      bytes("container.anon", `${subject} container anonymous memory`),
      (memory) => memory.container?.stat.anon,
    ],
    [
      bytes("container.file", `${subject} container page cache`),
      (memory) => memory.container?.stat.file,
    ],
    [
      bytes(
        "container.kernel",
        `${subject} container kernel memory: page tables, slab, stacks and the like`
      ),
      (memory) => memory.container?.stat.kernel,
    ],
    [
      bytes("container.sock", `${subject} container network socket buffers`),
      (memory) => memory.container?.stat.sock,
    ],
    [
      bytes(
        "container.shmem",
        `${subject} container shared memory and tmpfs, part of page cache`
      ),
      (memory) => memory.container?.stat.shmem,
    ],
    [
      bytes("container.limit", `${subject} container memory limit`),
      (memory) => memory.container?.limitBytes,
    ],
  ]

  const rssPeakGauge = bytes(
    "rss.peak",
    `${subject} process resident set, highest of the snapshots since the last report`
  )
  const rssGauges = {
    anon: bytes(
      "rss.anon",
      `${subject} process resident anonymous memory: heaps, stacks and malloc arenas`
    ),
    file: bytes(
      "rss.file",
      `${subject} process resident file-backed memory, mostly its executable and libraries`
    ),
  }
  const v8 = v8Memory ? v8Reporter(prefix, subject, bytes) : null
  const jsc = v8Memory ? null : jscReporter(prefix, subject, bytes)

  // The highest resident set sampled since the last report.
  let rssPeak = 0
  let reportedAt = 0

  // smaps_rollup sums the process's mappings page by page. `Anonymous` is the
  // resident anonymous memory; the rest of `Rss` is file-backed (shared
  // memory, which neither app maps, would count there too). Rss rather than
  // Pss_File keeps the two adding up to resident memory and works on kernels
  // before 5.9. It walks every mapping, so it's read only when reporting.
  const reportRssSplit = Effect.fnUntraced(function* () {
    const clear = Effect.andThen(
      Metric.remove(rssGauges.anon),
      Metric.remove(rssGauges.file)
    )
    if (smapsUnavailable) return
    const rollup = yield* Effect.tryPromise({
      try: () => readFile("/proc/self/smaps_rollup", "utf8"),
      catch: (cause) => cause,
    }).pipe(
      Effect.catchIf(isMissingFile, () =>
        // Not Linux, or a kernel before 4.14; neither changes while the
        // process runs.
        Effect.sync(() => {
          smapsUnavailable = true
          return null
        })
      ),
      // Other failures skip this report.
      Effect.orElseSucceed(() => null)
    )
    if (rollup === null) return yield* clear
    const rss = kibibytes(rssLine.exec(rollup))
    const anon = kibibytes(anonymousLine.exec(rollup))
    if (rss === null || anon === null) return yield* clear
    yield* Metric.update(rssGauges.anon, anon * 1024)
    yield* Metric.update(rssGauges.file, Math.max(0, rss - anon) * 1024)
  })

  const report = (peak: number) =>
    Effect.gen(function* () {
      const memory: MemoryReading = {
        process: process.memoryUsage(),
        container: yield* readContainerMemory(),
      }
      for (const [metric, read] of readings) {
        const value = read(memory)
        yield* value == null
          ? Metric.remove(metric)
          : Metric.update(metric, value)
      }
      yield* Metric.update(rssPeakGauge, Math.max(peak, memory.process.rss))
      yield* reportRssSplit()
      if (v8) yield* v8.report()
      if (jsc) yield* jsc.report()
    })

  return {
    sample: () => {
      const rss = process.memoryUsage.rss()
      if (rss > rssPeak) rssPeak = rss
      const now = Date.now()
      if (now - reportedAt < reportIntervalMs) return undefined
      reportedAt = now
      const peak = rssPeak
      rssPeak = 0
      return report(peak)
    },
  }
}

/**
 * V8's heap spaces, its contexts and its garbage collections. Node only:
 * Bun answers `node:v8` with JavaScriptCore's heap in place of V8's spaces
 * and contexts, and emits no `gc` performance entries.
 */
function v8Reporter(
  prefix: string,
  subject: string,
  bytes: (name: string, description: string) => MemoryGauge
) {
  const heapPhysical = bytes(
    "heap_physical",
    `${subject} V8 heap resident in memory, V8's own estimate`
  )
  const spaceUsed = bytes(
    "heap.space.used",
    `${subject} V8 heap in use, by heap space`
  )
  const spaceCommitted = bytes(
    "heap.space.committed",
    `${subject} V8 heap committed, by heap space`
  )
  const nativeContexts = gauge(
    `${prefix}.v8.native_contexts`,
    `${subject} V8 native contexts, one per realm such as the main one or a vm context`,
    "{context}"
  )
  const detachedContexts = gauge(
    `${prefix}.v8.detached_contexts`,
    `${subject} V8 contexts detached but not yet collected; one that stays above zero is a leak`,
    "{context}"
  )
  const gcCount = Metric.counter(`${prefix}.gc.count`, {
    description: `${subject} garbage collections, by gc.kind`,
    attributes: { unit: "{collection}" },
    incremental: true,
  })
  const gcPauseTime = Metric.counter(`${prefix}.gc.pause_time`, {
    description: `${subject} time spent paused for garbage collection, by gc.kind, in seconds`,
    attributes: { unit: "s" },
    incremental: true,
  })

  // Collections since the last report, by kind. The observer only adds to
  // these, so nothing runs per collection beyond the addition.
  const collections = new Map<string, { count: number; ms: number }>()
  new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) {
      const kind = gcKind(entry)
      const pending = collections.get(kind)
      if (pending) {
        pending.count += 1
        pending.ms += entry.duration
      } else {
        collections.set(kind, { count: 1, ms: entry.duration })
      }
    }
  }).observe({ entryTypes: ["gc"] })

  return {
    report: Effect.fnUntraced(function* () {
      const heap = getHeapStatistics()
      yield* Metric.update(heapPhysical, heap.total_physical_size)
      yield* Metric.update(nativeContexts, heap.number_of_native_contexts)
      yield* Metric.update(detachedContexts, heap.number_of_detached_contexts)
      for (const space of getHeapSpaceStatistics()) {
        const attributes = { space: space.space_name.replace(/_space$/u, "") }
        yield* Metric.update(
          Metric.withAttributes(spaceUsed, attributes),
          space.space_used_size
        )
        yield* Metric.update(
          Metric.withAttributes(spaceCommitted, attributes),
          space.space_size
        )
      }
      for (const [kind, pending] of collections) {
        const attributes = { "gc.kind": kind }
        yield* Metric.update(
          Metric.withAttributes(gcCount, attributes),
          pending.count
        )
        yield* Metric.update(
          Metric.withAttributes(gcPauseTime, attributes),
          pending.ms / 1000
        )
      }
      collections.clear()
    }),
  }
}

// perf_hooks' NODE_PERFORMANCE_GC_* flags.
const gcKinds: ReadonlyArray<readonly [flag: number, kind: string]> = [
  [1, "minor"],
  [4, "major"],
  [8, "incremental"],
  [16, "weakcb"],
]

function gcKind(entry: PerformanceEntry): string {
  const detail = Predicate.hasProperty(entry, "detail") ? entry.detail : null
  const flags =
    Predicate.hasProperty(detail, "kind") && Predicate.isNumber(detail.kind)
      ? detail.kind
      : 0
  return gcKinds.find(([flag]) => flags === flag)?.[1] ?? "other"
}

interface JscHeapStats {
  readonly heapSize: number
  readonly heapCapacity: number
  readonly extraMemorySize: number
  readonly objectCount: number
  readonly protectedObjectCount: number
  readonly objectTypeCounts: Readonly<Record<string, number>>
}

/**
 * JavaScriptCore's heap under Bun, from `bun:jsc`. Its `mimalloc` statistics
 * are left out: in the compiled Relay they read several times the container's
 * memory limit.
 */
function jscReporter(
  prefix: string,
  subject: string,
  bytes: (name: string, description: string) => MemoryGauge
) {
  const jsc = process.getBuiltinModule("bun:jsc") as
    | { readonly heapStats: () => JscHeapStats }
    | undefined
  if (!jsc) return null
  const count = (name: string, description: string) =>
    gauge(`${prefix}.${name}`, description, "{object}")
  const gauges = {
    heapSize: bytes(
      "jsc.heap_size",
      `${subject} JavaScriptCore heap in use, including its extra memory`
    ),
    heapCapacity: bytes(
      "jsc.heap_capacity",
      `${subject} JavaScriptCore heap capacity, in use or not, including its extra memory`
    ),
    extraMemory: bytes(
      "jsc.extra_memory",
      `${subject} native memory JavaScriptCore objects report holding, such as ArrayBuffers and strings; part of the heap size and capacity`
    ),
    objects: count("jsc.objects", `${subject} JavaScriptCore heap objects`),
    protectedObjects: count(
      "jsc.protected_objects",
      `${subject} JavaScriptCore objects protected from collection by native code`
    ),
    objectsByType: count(
      "jsc.objects.by_type",
      `${subject} JavaScriptCore heap objects of the ${objectTypesReported} most numerous types, by type. Diagnostic: which types are reported can change between reports`
    ),
  }
  // The types the last report named, so ones that dropped out are cleared.
  let reportedTypes: ReadonlyArray<string> = []

  return {
    report: Effect.fnUntraced(function* () {
      // Walks the whole heap, blocking: about 30 ms for 2.3 million objects
      // on an M-series Mac, so a few tens of milliseconds once a minute.
      const stats = jsc.heapStats()
      yield* Metric.update(gauges.heapSize, stats.heapSize)
      yield* Metric.update(gauges.heapCapacity, stats.heapCapacity)
      yield* Metric.update(gauges.extraMemory, stats.extraMemorySize)
      yield* Metric.update(gauges.objects, stats.objectCount)
      yield* Metric.update(gauges.protectedObjects, stats.protectedObjectCount)
      const types = Object.entries(stats.objectTypeCounts)
        .sort(([, a], [, b]) => b - a)
        .slice(0, objectTypesReported)
      for (const type of reportedTypes) {
        if (!types.some(([name]) => name === type)) {
          yield* Metric.remove(
            Metric.withAttributes(gauges.objectsByType, { type })
          )
        }
      }
      for (const [type, objects] of types) {
        yield* Metric.update(
          Metric.withAttributes(gauges.objectsByType, { type }),
          objects
        )
      }
      reportedTypes = types.map(([type]) => type)
    }),
  }
}

function gauge(name: string, description: string, unit: string): MemoryGauge {
  return Metric.gauge(name, { description, attributes: { unit } })
}

const rssLine = /^Rss:\s+(\d+) kB$/m
const anonymousLine = /^Anonymous:\s+(\d+) kB$/m

function kibibytes(match: RegExpExecArray | null): number | null {
  return match ? byteCount(match[1]!) : null
}

/** A process's resident set from its `/proc/<pid>/status`, or null. */
export const readProcessRss = (pid: number): Effect.Effect<number | null> =>
  Effect.tryPromise({
    try: () => readFile(`/proc/${pid}/status`, "utf8"),
    catch: (cause) => cause,
  }).pipe(
    Effect.map((status) => {
      const kib = kibibytes(vmRssLine.exec(status))
      return kib === null ? null : kib * 1024
    }),
    // Gone, or not Linux.
    Effect.orElseSucceed(() => null)
  )

const vmRssLine = /^VmRSS:\s+(\d+) kB$/m

const readContainerMemory = Effect.fnUntraced(function* () {
  if (cgroupUnavailable) return null
  const [current, max, stat] = yield* Effect.all(
    [
      readCgroupFile("memory.current").pipe(
        Effect.catchIf(isMissingFile, () =>
          // No memory.current means cgroup v1, a host process, or a host
          // cgroup namespace (the root cgroup has no memory.current); none of
          // these change while the process runs.
          Effect.sync(() => {
            cgroupUnavailable = true
            return null
          })
        ),
        // Other failures, such as EMFILE during heavy file activity, are
        // retried at the next report.
        Effect.orElseSucceed(() => null)
      ),
      readCgroupFile("memory.max").pipe(Effect.orElseSucceed(() => null)),
      readCgroupFile("memory.stat").pipe(Effect.orElseSucceed(() => null)),
    ],
    { concurrency: "unbounded" }
  )
  const usedBytes = current === null ? null : byteCount(current)
  if (usedBytes === null) return null
  return {
    usedBytes,
    limitBytes: max === null ? null : byteCount(max),
    stat: stat === null ? {} : memoryStatValues(stat),
  } satisfies ContainerMemory
})

const memoryStatKeys = ["anon", "file", "kernel", "sock", "shmem"] as const
type MemoryStatKey = (typeof memoryStatKeys)[number]

function memoryStatValues(
  stat: string
): Partial<Record<MemoryStatKey, number>> {
  const values: Partial<Record<MemoryStatKey, number>> = {}
  for (const line of stat.split("\n")) {
    const separator = line.indexOf(" ")
    if (separator <= 0) continue
    const key = memoryStatKeys.find((name) => name === line.slice(0, separator))
    if (key === undefined) continue
    const value = byteCount(line.slice(separator + 1))
    if (value !== null) values[key] = value
  }
  return values
}

/** `memory.max` reads `max` when unlimited, which maps to null. */
function byteCount(value: string): number | null {
  const parsed = Number(value.trim())
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null
}

function isMissingFile(cause: unknown): boolean {
  return (
    Predicate.hasProperty(cause, "code") &&
    (cause.code === "ENOENT" || cause.code === "ENOTDIR")
  )
}

function readCgroupFile(name: string): Effect.Effect<string, unknown> {
  return Effect.tryPromise({
    try: () => readFile(`${cgroupDirectory}/${name}`, "utf8"),
    catch: (cause) => cause,
  })
}
