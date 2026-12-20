import { afterEach, expect, it, vi } from "vite-plus/test"

import {
  finishPageOpen,
  markPageCommit,
  markPageMilestone,
  markPageStartup,
  startPageOpen,
} from "@/lib/page-timing"
import { tableTimingAttributes } from "@/lib/table-timing"

afterEach(() => {
  finishPageOpen("left")
  for (const entry of performance.getEntriesByType("measure")) {
    if (entry.name.startsWith("kiln:page:"))
      performance.clearMeasures(entry.name)
  }
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

// The buffered entries also contain an earlier empty state elsewhere in the shell.
it("records a late table paint and commit separately from the shell frame", () => {
  const clock = vi.spyOn(performance, "now").mockReturnValue(200)
  let presented = false
  const row = {}
  const table = {
    dataset: { pageTable: "ready", pageRows: "1" },
    querySelector: () => row,
  }
  vi.stubGlobal("document", {
    querySelector: (selector: string) =>
      selector === "[data-page-table]" ? table : null,
  })
  vi.stubGlobal(
    "PerformanceObserver",
    class {
      static supportedEntryTypes = ["element"]
      observe() {}
      disconnect() {}
      takeRecords() {
        const identifier = tableTimingAttributes.elementtiming
        return [
          { identifier, element: {}, startTime: 50 },
          ...(presented ? [{ identifier, element: row, startTime: 325 }] : []),
        ]
      }
    }
  )
  markPageStartup("client_entry")
  clock.mockReturnValue(300)
  const frames: FrameRequestCallback[] = []
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) =>
    frames.push(callback)
  )
  startPageOpen("/_app/backups/runs", "hard", 0)
  markPageCommit("shell_commit")
  markPageMilestone("hydrated")
  clock.mockReturnValue(350)
  for (const frame of frames.splice(0)) frame(340)
  // Presentation feedback arrives after the first frame callback.
  presented = true
  clock.mockReturnValue(370)
  for (const frame of frames.splice(0)) frame(360)
  clock.mockReturnValue(420)
  markPageCommit("table_commit")

  const measure = (name: string) =>
    performance.getEntriesByName(`kiln:page:${name}`)[0] as PerformanceMeasure
  expect(measure("client_entry").duration).toBe(200)
  expect(measure("shell_commit").duration).toBe(300)
  expect(measure("table").duration).toBe(325)
  expect(measure("table").detail["kiln.page.table_source"]).toBe("element")
  expect(measure("hydrated").duration).toBe(350)
  expect(measure("table_commit").duration).toBe(420)
})
