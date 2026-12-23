import * as React from "react"
import { flushSync } from "react-dom"
import { ArrowDown } from "lucide-react"

import { Button } from "@workspace/ui/components/button"

import { ConsoleLogRow } from "@/components/console/console-log-row"
import type { ConsoleUiStore } from "@/components/console/console-stores"
import { ConsoleTooltip } from "@/components/console/console-tooltip"

import {
  scrollerHeight,
  toDistance,
  toScrolled,
} from "~/components/demos/log-scroll-map"
import { rowHeight, type LogView } from "~/components/demos/log-view"

// Rows drawn past each edge of the console.
const overscan = 12
// Rows in the page's HTML, enough to fill the console.
const firstRows = 24
// Dragging the scrollbar moves further than this at once, and a wheel or a
// finger doesn't.
const jump = 8_000

const noMeasure = () => {}

// Hearth's log rows over a list far longer than Hearth ever holds. Its cost
// is the rows on screen, however long the log.
//
// The scroller runs bottom to top (`column-reverse`), so the newest line is in
// view before any script runs, and rows that turn out taller than expected
// push up what's above them instead of moving what's being read. The drawn
// rows hang from a line of no height, placed by its distance from the end of
// the log. New output moves that line with a transform and rows join and leave
// at either end of it, so the browser never sees the page's layout shift.
//
// The scroller is shorter than a very long log (log-scroll-map.ts). Scrolling
// still moves the rows pixel for pixel, by drawing them `shift` nearer the end
// than they are, and once it rests the scrollbar moves to where it belongs.
export function LogViewport({
  uiStore,
  view,
}: {
  uiStore: ConsoleUiStore
  view: LogView
}) {
  React.useSyncExternalStore(view.subscribe, view.getVersion, view.getVersion)
  const query = React.useSyncExternalStore(
    uiStore.subscribe,
    uiStore.getQuerySnapshot,
    uiStore.getQuerySnapshot
  )
  const timeMode = React.useSyncExternalStore(
    uiStore.subscribe,
    uiStore.getTimeModeSnapshot,
    uiStore.getTimeModeSnapshot
  )
  const wrapLines = React.useSyncExternalStore(
    uiStore.subscribe,
    uiStore.getWrapLinesSnapshot,
    uiStore.getWrapLinesSnapshot
  )
  const scrollerRef = React.useRef<HTMLDivElement>(null)
  const blockRef = React.useRef<HTMLDivElement>(null)
  // The rows drawn, or null to follow the end of the log.
  const [reading, setReading] = React.useState<{
    from: number
    shift: number
    to: number
  } | null>(null)
  const [visibleRows, setVisibleRows] = React.useState(firstRows)
  const [, remeasured] = React.useReducer((count: number) => count + 1, 0)
  // While reading, the lowest line in view and how far it's cut off, which
  // stay where they are as lines are added and measured below.
  const anchorRef = React.useRef<{ cut: number; position: number } | null>(null)
  const scrolledRef = React.useRef(0)
  const shiftRef = React.useRef(0)
  const startedRef = React.useRef(false)

  const first = view.first()
  const last = view.end() - 1
  const shift = reading?.shift ?? 0
  const to = reading ? Math.min(reading.to, last) : last
  const from = Math.max(
    first,
    reading ? Math.min(reading.from, to) : last - visibleRows - overscan
  )
  const grown = view.grown()
  const rows: Array<number> = []
  for (let position = from; position <= to; position += 1) rows.push(position)

  React.useLayoutEffect(() => {
    const scroller = scrollerRef.current
    const block = blockRef.current
    if (!scroller || !block) return
    let news = false
    for (const row of block.children) {
      if (!(row instanceof HTMLElement)) continue
      if (view.measure(Number(row.dataset.index), row.offsetHeight)) news = true
    }
    if (news) remeasured()
    // Scrolled before the page's scripts ran: the effect below picks it up.
    if (!startedRef.current) return
    const anchor = anchorRef.current
    // Scrolled since the last scroll event: the next one is on its way.
    if (anchor && Math.abs(scrolledRef.current + scroller.scrollTop) > 1) return
    const scrolled = anchor
      ? view.below(Math.max(first, Math.min(anchor.position, last))) +
        anchor.cut -
        shift
      : 0
    if (Math.abs(scrolled + scroller.scrollTop) > 1) {
      scroller.scrollTop = -scrolled
      scrolledRef.current = -scroller.scrollTop
    }
  })

  const follow = React.useCallback(() => {
    anchorRef.current = null
    shiftRef.current = 0
    setReading(null)
  }, [])

  React.useEffect(() => {
    const scroller = scrollerRef.current
    if (!scroller) return

    // Draws the rows at a distance from the end of the log.
    function read(distance: number, nextShift: number) {
      if (!scroller) return
      const position = view.positionAt(distance)
      anchorRef.current = { cut: distance - view.below(position), position }
      const from = view.positionAt(distance + scroller.clientHeight) - overscan
      const next = { from, shift: nextShift, to: position + overscan }
      flushSync(() =>
        setReading((current) =>
          current?.from === next.from &&
          current.shift === next.shift &&
          current.to === next.to
            ? current
            : next
        )
      )
      shiftRef.current = nextShift
    }

    function rest() {
      if (anchorRef.current) {
        const distance = scrolledRef.current + shiftRef.current
        const nextShift = distance - toScrolled(distance, view.height())
        if (Math.abs(nextShift - shiftRef.current) > 1)
          read(distance, nextShift)
      }
      view.release()
    }

    let idle: number | undefined
    function onScroll() {
      if (!scroller) return
      const scrolled = Math.max(0, -scroller.scrollTop)
      const jumped = Math.abs(scrolled - scrolledRef.current) > jump
      scrolledRef.current = scrolled
      window.clearTimeout(idle)
      if (scrolled <= 8) {
        shiftRef.current = 0
        view.release()
        if (anchorRef.current) flushSync(follow)
        return
      }
      view.hold()
      idle = window.setTimeout(rest, 200)
      const distance = jumped
        ? toDistance(scrolled, view.height())
        : scrolled + shiftRef.current
      read(distance, distance - scrolled)
    }

    let width = scroller.clientWidth
    const resized = new ResizeObserver(() => {
      setVisibleRows(Math.ceil(scroller.clientHeight / rowHeight))
      if (scroller.clientWidth === width) return
      width = scroller.clientWidth
      view.resetHeights()
    })
    resized.observe(scroller)
    startedRef.current = true
    if (scroller.scrollTop !== 0) onScroll()
    scroller.addEventListener("scroll", onScroll, { passive: true })
    return () => {
      window.clearTimeout(idle)
      view.release()
      resized.disconnect()
      scroller.removeEventListener("scroll", onScroll)
    }
  }, [follow, view])

  // Wrapping changes every row's height.
  const wrappedRef = React.useRef(wrapLines)
  React.useLayoutEffect(() => {
    if (wrappedRef.current === wrapLines) return
    wrappedRef.current = wrapLines
    view.resetHeights()
  }, [view, wrapLines])

  // Different lines have different positions, so start from the newest.
  const filters = React.useSyncExternalStore(
    uiStore.subscribe,
    uiStore.getFilterSnapshot,
    uiStore.getFilterSnapshot
  )
  React.useLayoutEffect(follow, [filters, follow])

  return (
    <div className="relative min-h-0 flex-1 bg-background">
      <div
        ref={scrollerRef}
        className={`[container-type:inline-size] absolute inset-0 flex flex-col-reverse overscroll-contain font-mono text-[0.6875rem] [overflow-anchor:none] selection:bg-primary/25 sm:text-xs ${wrapLines ? "overflow-x-hidden overflow-y-auto" : "overflow-auto"}`}
      >
        <div
          className="relative w-full shrink-0"
          style={{ height: scrollerHeight(view.height()) }}
        >
          <div
            ref={blockRef}
            className={`absolute left-0 flex h-0 flex-col justify-end *:shrink-0 ${wrapLines ? "w-full" : "w-max min-w-full"}`}
            style={{
              bottom: view.below(to) - shift - grown,
              transform: `translateY(${-grown}px)`,
            }}
          >
            {rows.map((position) => {
              const line = view.list.at(position)
              return line ? (
                <ConsoleLogRow
                  key={line.id}
                  appearance="console"
                  elapsedFrom={null}
                  index={position}
                  line={line}
                  measureElement={noMeasure}
                  query={query}
                  start={null}
                  timeMode={timeMode}
                  uiStore={uiStore}
                  wrapLines={wrapLines}
                />
              ) : null
            })}
          </div>
        </div>
      </div>

      {reading ? (
        <div className="absolute right-4 bottom-4 z-20">
          <ConsoleTooltip content="Jump to the latest output and resume following.">
            <Button
              size="icon-lg"
              className="shadow-xl shadow-black/35"
              aria-label="Jump to latest output"
              onClick={follow}
            >
              <ArrowDown />
            </Button>
          </ConsoleTooltip>
        </div>
      ) : null}

      {view.matches() === 0 ? (
        <div className="absolute inset-0 grid place-items-center text-center">
          <div>
            <p className="text-sm font-semibold">No matching output</p>
            <p className="mt-1 text-xs text-muted-foreground">
              Adjust the search or log-level filters.
            </p>
          </div>
        </div>
      ) : null}
    </div>
  )
}
