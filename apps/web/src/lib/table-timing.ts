// Element Timing observes the text's own block, not the row containing it.
// Keep this dependency light for empty states outside the table component.
export const tableTimingAttributes = { elementtiming: "kiln-table" }

// A document can paint the shell before the first row or empty/error text.
// Use the buffered entry for this table only. If the browser can't supply
// it, the caller reports the next frame as an estimate instead.
export function serverTablePaint(table: HTMLElement) {
  const marker = table.querySelector(
    `[elementtiming="${tableTimingAttributes.elementtiming}"]`
  )
  if (!marker) {
    // Tables without an instrumented row retain their historical estimate.
    const paint = performance.getEntriesByName(
      "first-contentful-paint",
      "paint"
    )[0]
    if (paint) return { at: paint.startTime, source: "fcp-estimate" }
    return
  }
  if (
    typeof PerformanceObserver === "undefined" ||
    !PerformanceObserver.supportedEntryTypes?.includes("element")
  )
    return
  const observer = new PerformanceObserver(() => {})
  observer.observe({ type: "element", buffered: true })
  const entries = observer.takeRecords()
  observer.disconnect()
  for (const entry of entries) {
    const { identifier, element } = entry as PerformanceEntry & {
      identifier: string
      element: Element | null
    }
    if (
      identifier === tableTimingAttributes.elementtiming &&
      element === marker &&
      entry.startTime > 0
    )
      return { at: entry.startTime, source: "element" }
  }
}
