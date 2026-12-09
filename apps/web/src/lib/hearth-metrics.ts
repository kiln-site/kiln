import {
  type ProcessMemoryReporter,
  processMemoryReporter,
} from "@workspace/telemetry/process-memory"
import { Effect, Fiber, Metric } from "effect"

import { forkAppWorker } from "@/effect/runtime"

/**
 * What Hearth's own process spends. Read from the process, so it reports
 * however Hearth was deployed and whether or not a Relay shares its host. A
 * Relay on its host also reports the container, as `hearth` in
 * `relay.container.*`, which is where the database and cache report.
 */
export interface HearthHeldMemory {
  /**
   * Listeners subscribed to Hearth's realtime changes: browsers' realtime,
   * account-status and terminal streams, and Hearth's own workers.
   */
  readonly realtimeSubscriptions: number
  /** Desktop sockets open between browsers and Relays through Hearth. */
  readonly desktopSockets: number
  /** Entries in each of Hearth's long-lived in-memory stores, by name. */
  readonly stores: Readonly<Record<string, number>>
}

const cpuTime = Metric.counter("hearth.cpu.time", {
  description: "CPU time Hearth's process used; its rate is cores in use",
  attributes: { unit: "s" },
  incremental: true,
})

const realtimeSubscriptions = Metric.gauge("hearth.realtime.subscriptions", {
  description:
    "Listeners subscribed to Hearth's realtime changes: browser streams and Hearth's own workers",
  attributes: { unit: "{subscription}" },
})
const desktopSockets = Metric.gauge("hearth.desktop.connections", {
  description: "Desktop websockets open between browsers and Relays",
  attributes: { unit: "{connection}" },
})
const storeEntries = Metric.gauge("hearth.store.entries", {
  description: "Entries in Hearth's long-lived in-memory stores, by store",
  attributes: { unit: "{entry}" },
})

const sampleInterval = "15 seconds"

declare global {
  var kilnHearthMetricsWorker: Fiber.Fiber<void> | undefined
  // One per process: it observes garbage collections from its creation.
  var kilnHearthMemory: ProcessMemoryReporter | undefined
}

/**
 * Records Hearth's CPU and realtime streams every fifteen seconds, and its
 * memory and stores once a minute.
 */
export function startHearthMetrics(held: () => HearthHeldMemory) {
  let cpu = process.cpuUsage()
  const memory = (globalThis.kilnHearthMemory ??= processMemoryReporter({
    prefix: "hearth.memory",
    subject: "Hearth",
  }))
  globalThis.kilnHearthMetricsWorker ??= forkAppWorker(
    Effect.suspend(() => {
      const previous = cpu
      cpu = process.cpuUsage()
      const spent = cpu.user - previous.user + cpu.system - previous.system
      const holding = held()
      const report = memory.sample()
      return Effect.all(
        [
          Metric.update(cpuTime, spent / 1e6),
          Metric.update(realtimeSubscriptions, holding.realtimeSubscriptions),
          Metric.update(desktopSockets, holding.desktopSockets),
          ...(report === undefined
            ? []
            : [
                report,
                ...Object.entries(holding.stores).map(([store, entries]) =>
                  Metric.update(
                    Metric.withAttributes(storeEntries, { store }),
                    entries
                  )
                ),
              ]),
        ],
        { discard: true }
      )
    }).pipe(Effect.andThen(Effect.sleep(sampleInterval)), Effect.forever)
  )
}

/** Runtime disposal does not interrupt forked workers, so stop it first. */
export function stopHearthMetrics(): Promise<void> {
  const worker = globalThis.kilnHearthMetricsWorker
  globalThis.kilnHearthMetricsWorker = undefined
  return worker ? Effect.runPromise(Fiber.interrupt(worker)) : Promise.resolve()
}

// In development, a reloaded module starts a worker running its new code.
if (import.meta.hot) import.meta.hot.dispose(() => stopHearthMetrics())
