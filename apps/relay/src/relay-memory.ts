import { readFile } from "node:fs/promises"

import type { RelayProcessMemory } from "@workspace/contracts"
import { Effect, Metric, Predicate } from "effect"

import { forkRelayEffect } from "./effect/runtime.js"

type ContainerMemory = NonNullable<RelayProcessMemory["container"]>

// In a cgroup v2 container with its own cgroup namespace (Docker's default),
// this is the Relay container's own cgroup.
const cgroupDirectory = "/sys/fs/cgroup"
const containerSampleTtlMs = 5_000
const metricsIntervalMs = 60_000

let containerSample: {
  readonly sampledAt: number
  readonly value: Promise<ContainerMemory | null>
} | null = null
let cgroupUnavailable = false
let smapsUnavailable = false
let metricsReportedAt = 0

// Each gauge reports the largest value its snapshots saw since the last
// report, so a spike between reports isn't lost.
const peakReadings: ReadonlyArray<
  readonly [
    gauge: ReturnType<typeof memoryGauge>,
    read: (memory: RelayProcessMemory) => number | null | undefined,
  ]
> = [
  [
    peakGauge("relay.memory.rss", "Relay process resident set"),
    (memory) => memory.process.rssBytes,
  ],
  [
    peakGauge("relay.memory.heap_used", "Relay V8 heap in use"),
    (memory) => memory.process.heapUsedBytes,
  ],
  [
    peakGauge(
      "relay.memory.heap_total",
      "Relay V8 heap committed, in use or not"
    ),
    (memory) => memory.process.heapTotalBytes,
  ],
  [
    peakGauge("relay.memory.external", "Relay memory outside V8"),
    (memory) => memory.process.externalBytes,
  ],
  [
    peakGauge(
      "relay.memory.array_buffers",
      "Relay ArrayBuffer and Buffer memory, part of external"
    ),
    (memory) => memory.process.arrayBuffersBytes,
  ],
  [
    peakGauge(
      "relay.memory.container.used",
      "Relay container memory, including page cache"
    ),
    (memory) => memory.container?.usedBytes,
  ],
  [
    peakGauge(
      "relay.memory.container.anon",
      "Relay container anonymous memory"
    ),
    (memory) => memory.container?.anonBytes,
  ],
  [
    peakGauge("relay.memory.container.file", "Relay container page cache"),
    (memory) => memory.container?.fileBytes,
  ],
  [
    memoryGauge("relay.memory.container.limit", "Relay container memory limit"),
    (memory) => memory.container?.limitBytes,
  ],
]
// -1 until a snapshot reports the value.
const peaks = peakReadings.map(() => -1)

const rssGauges = {
  anon: memoryGauge(
    "relay.memory.rss.anon",
    "Relay process resident anonymous memory: heaps, stacks and malloc arenas, read at each report"
  ),
  file: memoryGauge(
    "relay.memory.rss.file",
    "Relay process resident file-backed memory, mostly the Node binary and its libraries, read at each report"
  ),
}

/**
 * Samples the Relay's own memory for the 2-second node snapshot. Process
 * numbers are free to read; the cgroup files are cached for a few seconds and
 * skipped for good once `memory.current` is known not to exist.
 */
export async function relayProcessMemory(): Promise<RelayProcessMemory> {
  const usage = process.memoryUsage()
  return {
    process: {
      rssBytes: usage.rss,
      heapUsedBytes: usage.heapUsed,
      heapTotalBytes: usage.heapTotal,
      externalBytes: usage.external,
      arrayBuffersBytes: usage.arrayBuffers,
    },
    container: await containerMemory(),
  }
}

/**
 * Tracks each snapshot's memory and records the gauges at most once a minute,
 * with the peak of each value since the previous report.
 */
export function reportRelayMemoryMetrics(
  memory: RelayProcessMemory | undefined
): void {
  if (!memory) return
  for (let index = 0; index < peakReadings.length; index++) {
    const value = peakReadings[index]![1](memory)
    if (value != null && value > peaks[index]!) peaks[index] = value
  }
  const now = Date.now()
  if (now - metricsReportedAt < metricsIntervalMs) return
  metricsReportedAt = now
  const readings = peakReadings.map(
    ([gauge], index) => [gauge, peaks[index]!] as const
  )
  peaks.fill(-1)
  forkRelayEffect(
    "relay.memory.metrics",
    Effect.andThen(
      Effect.forEach(
        readings,
        ([gauge, value]) =>
          value < 0 ? Effect.void : Metric.update(gauge, value),
        { discard: true }
      ),
      reportRssSplit()
    )
  )
}

function peakGauge(name: string, description: string) {
  return memoryGauge(name, `${description}, peak over the reporting interval`)
}

function memoryGauge(name: string, description: string) {
  return Metric.gauge(name, {
    description: `${description}, in bytes`,
    attributes: { unit: "By" },
  })
}

// smaps_rollup sums the process's mappings page by page. `Anonymous` is the
// resident anonymous memory; the rest of `Rss` is file-backed (shared memory,
// which the Relay doesn't map, would count there too). Rss rather than
// Pss_File keeps the two adding up to resident memory and works on kernels
// before 5.9. It walks every mapping, so it's read only when reporting.
const reportRssSplit = Effect.fnUntraced(function* () {
  if (smapsUnavailable) return
  const rollup = yield* Effect.tryPromise({
    try: () => readFile("/proc/self/smaps_rollup", "utf8"),
    catch: (cause) => cause,
  }).pipe(
    Effect.catchIf(isMissingFile, () =>
      // Not Linux, or a kernel before 4.14; neither changes while the Relay
      // runs.
      Effect.sync(() => {
        smapsUnavailable = true
        return null
      })
    ),
    // Other failures skip this report.
    Effect.orElseSucceed(() => null)
  )
  if (rollup === null) return
  const rss = kibibytes(rssLine.exec(rollup))
  const anon = kibibytes(anonymousLine.exec(rollup))
  if (rss === null || anon === null) return
  yield* Metric.update(rssGauges.anon, anon * 1024)
  yield* Metric.update(rssGauges.file, Math.max(0, rss - anon) * 1024)
})

const rssLine = /^Rss:\s+(\d+) kB$/m
const anonymousLine = /^Anonymous:\s+(\d+) kB$/m

function kibibytes(match: RegExpExecArray | null): number | null {
  return match ? byteCount(match[1]!) : null
}

function containerMemory(): Promise<ContainerMemory | null> {
  if (cgroupUnavailable) return Promise.resolve(null)
  const now = Date.now()
  if (
    containerSample &&
    now - containerSample.sampledAt < containerSampleTtlMs
  ) {
    return containerSample.value
  }
  const value = Effect.runPromise(readContainerMemory())
  containerSample = { sampledAt: now, value }
  return value
}

const readContainerMemory = Effect.fnUntraced(function* () {
  const [current, max, stat] = yield* Effect.all(
    [
      readCgroupFile("memory.current").pipe(
        Effect.catchIf(isMissingFile, () =>
          // No memory.current means cgroup v1, a host process, or a host
          // cgroup namespace (the root cgroup has no memory.current); none of
          // these change while the Relay runs.
          Effect.sync(() => {
            cgroupUnavailable = true
            return null
          })
        ),
        // Other failures, such as EMFILE during heavy file activity, are
        // retried once the cached sample expires.
        Effect.orElseSucceed(() => null)
      ),
      readCgroupFile("memory.max").pipe(Effect.orElseSucceed(() => null)),
      readCgroupFile("memory.stat").pipe(Effect.orElseSucceed(() => null)),
    ],
    { concurrency: "unbounded" }
  )
  const usedBytes = current === null ? null : byteCount(current)
  if (usedBytes === null) return null
  const values = stat === null ? null : memoryStatValues(stat)
  return {
    usedBytes,
    limitBytes: max === null ? null : byteCount(max),
    anonBytes: values?.anon ?? null,
    fileBytes: values?.file ?? null,
    activeFileBytes: values?.active_file ?? null,
    inactiveFileBytes: values?.inactive_file ?? null,
    kernelBytes: values?.kernel ?? null,
  } satisfies ContainerMemory
})

const memoryStatKeys = new Set([
  "anon",
  "file",
  "active_file",
  "inactive_file",
  "kernel",
])

function memoryStatValues(stat: string): Partial<Record<string, number>> {
  const values: Partial<Record<string, number>> = {}
  for (const line of stat.split("\n")) {
    const separator = line.indexOf(" ")
    if (separator <= 0) continue
    const key = line.slice(0, separator)
    if (!memoryStatKeys.has(key)) continue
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
