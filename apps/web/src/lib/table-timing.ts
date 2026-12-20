// Element Timing observes the text's own block, not the row containing it.
// Keep this dependency light for empty states outside the table component.
export const tableTimingAttributes = { elementtiming: "kiln-table" }

export function serverTableMarker(table: HTMLElement) {
  return table.querySelector(
    `[elementtiming="${tableTimingAttributes.elementtiming}"]`
  )
}

// A paint can reach the performance timeline after the frame that displayed
// the text. Read the buffered entry for this exact block, even if React has
// since replaced it with the compact list.
export function serverTablePaint(marker: Element) {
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
