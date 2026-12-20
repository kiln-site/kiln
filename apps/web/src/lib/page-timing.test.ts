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

// The shell paints, then the table, then React loads. The buffered entries
// also contain an earlier empty state elsewhere in the shell.
function openDocument(withPaint: boolean) {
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
          ...(withPaint ? [{ identifier, element: row, startTime: 125 }] : []),
        ]
      }
    }
  )
  const clock = vi.spyOn(performance, "now").mockReturnValue(200)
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
  for (const frame of frames) frame(340)
  return performance.getEntriesByName(
    "kiln:page:table"
  )[0] as PerformanceMeasure
}

it("reports the table's own paint separately from hydration and other content", () => {
  const measure = openDocument(true)
  expect(measure.duration).toBe(125)
  expect(measure.detail["kiln.page.table_source"]).toBe("element")
})

it("keeps startup and a late table commit distinct from the shell frame", () => {
  openDocument(true)
  vi.mocked(performance.now).mockReturnValue(420)
  markPageCommit("table_commit")
  const duration = (name: string) =>
    performance.getEntriesByName(`kiln:page:${name}`)[0]?.duration
  expect(duration("client_entry")).toBe(200)
  expect(duration("shell_commit")).toBe(300)
  expect(duration("hydrated")).toBe(350)
  expect(duration("table_commit")).toBe(420)
})

it("identifies the frame estimate when no paint was observed for the table", () => {
  const measure = openDocument(false)
  expect(measure.duration).toBe(350)
  expect(measure.detail["kiln.page.table_source"]).toBe("frame")
})
