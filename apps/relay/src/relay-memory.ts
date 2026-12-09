import {
  processMemoryReporter,
  readProcessRss,
} from "@workspace/telemetry/process-memory"
import { Effect, Metric } from "effect"

import { databaseBrowserWorkerPids } from "./database-browser.js"
import { forkRelayEffect } from "./effect/runtime.js"

const memory = processMemoryReporter({
  prefix: "relay.memory",
  subject: "Relay",
})

// The database browser's SQLite workers are processes of their own, so their
// memory counts in the container but not in the Relay's resident set.
const databaseBrowserWorkers = Metric.gauge(
  "relay.memory.database_browser.workers",
  {
    description: "Database browser worker processes running",
    attributes: { unit: "{process}" },
  }
)
const databaseBrowserRss = Metric.gauge("relay.memory.database_browser.rss", {
  description:
    "Resident set of the database browser's worker processes together, in bytes",
  attributes: { unit: "By" },
})

/**
 * Called on each 2-second node snapshot: samples the resident set, which is
 * free to read, to track its peak, and records the gauges at most once a
 * minute.
 */
export function reportRelayMemoryMetrics(): void {
  const report = memory.sample()
  if (report === undefined) return
  forkRelayEffect(
    "relay.memory.metrics",
    report.pipe(Effect.andThen(reportDatabaseBrowserWorkers))
  )
}

const reportDatabaseBrowserWorkers = Effect.gen(function* () {
  const pids = databaseBrowserWorkerPids()
  const resident = yield* Effect.forEach(pids, readProcessRss, {
    concurrency: "unbounded",
  })
  yield* Metric.update(databaseBrowserWorkers, pids.length)
  // A worker whose memory couldn't be read would make the sum a partial
  // total, so the gauge is cleared until every worker reads.
  yield* resident.some((rss) => rss === null)
    ? Metric.remove(databaseBrowserRss)
    : Metric.update(
        databaseBrowserRss,
        resident.reduce<number>((total, rss) => total + (rss ?? 0), 0)
      )
})
