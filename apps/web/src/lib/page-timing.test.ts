import { afterEach, expect, it, vi } from "vite-plus/test"

import {
  finishPageOpen,
  markPageCommit,
  markPageMilestone,
  markPageStartup,
  startPageOpen,
} from "@/lib/page-timing"
import { modulesStartMark } from "@/lib/modules-start"
import { tableTimingAttributes } from "@/lib/table-timing"

afterEach(() => {
  finishPageOpen("left")
  for (const entry of performance.getEntriesByType("measure")) {
    if (entry.name.startsWith("kiln:page:"))
      performance.clearMeasures(entry.name)
  }
  performance.clearMarks(modulesStartMark)
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

// The buffered entries also contain an earlier empty state elsewhere in the shell.
it.each([
  { scenario: "before the compact list replaces the table", paint: 125 },
  { scenario: "after the first frame callback", paint: 325 },
])(
  "keeps the table paint reported $scenario distinct from the shell",
  ({ paint }) => {
    const clock = vi.spyOn(performance, "now").mockReturnValue(200)
    let presented = paint < 200
    let attached = true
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
            ...(presented
              ? [
                  {
                    identifier,
                    element: attached ? row : null,
                    startTime: paint,
                  },
                ]
              : []),
          ]
        }
      }
    )
    performance.mark(modulesStartMark, { startTime: 150 })
    markPageStartup("client_entry")
    clock.mockReturnValue(260)
    markPageStartup("hydrate_start")
    // A later render of the same component doesn't move it.
    clock.mockReturnValue(280)
    markPageStartup("hydrate_start")
    clock.mockReturnValue(300)
    const frames: FrameRequestCallback[] = []
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) =>
      frames.push(callback)
    )
    startPageOpen("/_app/backups/runs", "hard", 0)
    if (presented) attached = false
    markPageCommit("shell_commit")
    markPageMilestone("hydrated")
    clock.mockReturnValue(350)
    for (const frame of frames.splice(0)) frame(340)
    // Any outstanding presentation feedback arrives after the first frame.
    presented = true
    clock.mockReturnValue(370)
    for (const frame of frames.splice(0)) frame(360)
    clock.mockReturnValue(420)
    markPageCommit("table_commit")

    const measure = (name: string) =>
      performance.getEntriesByName(`kiln:page:${name}`)[0] as PerformanceMeasure
    expect(measure("modules_start").duration).toBe(150)
    expect(measure("client_entry").duration).toBe(200)
    expect(measure("hydrate_start").duration).toBe(260)
    expect(measure("shell_commit").duration).toBe(300)
    expect(measure("table").duration).toBe(paint)
    expect(measure("table").detail["kiln.page.table_source"]).toBe("element")
    expect(measure("hydrated").duration).toBe(350)
    expect(measure("table_commit").duration).toBe(420)
  }
)

it("counts a repeat visit only after the route opened successfully", () => {
  const visits = () =>
    performance
      .getEntriesByName("kiln:page:end")
      .map(
        (entry) => (entry as PerformanceMeasure).detail["kiln.page.route_visit"]
      )
  for (const result of ["cancelled", "ready", "ready"] as const) {
    startPageOpen("/_app/activity", "client", performance.now())
    finishPageOpen(result)
  }
  expect(visits()).toEqual(["first", "first", "repeat"])
})
