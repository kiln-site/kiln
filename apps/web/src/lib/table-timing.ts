// Element Timing observes the text's own block, not the row containing it.
// Keep this dependency light for empty states outside the table component.
export const tableTimingAttributes = { elementtiming: "kiln-table" }

// Capture a buffered paint before hydration can replace the desktop table
// with a compact list. A detached block loses its Element Timing reference.
// If the browser hasn't presented the text yet, try again on the next frame.
export function captureServerTablePaint(table: HTMLElement) {
  if (
    typeof PerformanceObserver === "undefined" ||
    !PerformanceObserver.supportedEntryTypes?.includes("element")
  )
    return
  const marker = table.querySelector(
    `[elementtiming="${tableTimingAttributes.elementtiming}"]`
  )
  if (!marker) return
  const paint = serverTablePaint(marker)
  return () => paint ?? serverTablePaint(marker)
}

function serverTablePaint(marker: Element) {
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
      return entry.startTime
  }
}
