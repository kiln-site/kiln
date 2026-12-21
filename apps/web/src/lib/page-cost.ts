/**
 * What the browser reported during a page open, including long animation
 * frames and script responses.
 * Two buffered PerformanceObservers keep a short history of plain numbers,
 * never URLs or script names, so a long session holds a bounded amount.
 *
 * Main-thread cost comes from Long Animation Frames (Chromium). Other
 * browsers report no main-thread attributes rather than zeros. An open the
 * tab spent partly in the background is marked hidden: browsers throttle
 * frames and timers there, so its timings don't describe a page in use.
 */

interface LongFrame {
  start: number
  end: number
  blocking: number
}

interface ScriptLoad {
  end: number
  bytes: number
  transferred: number
  cached: boolean
}

// Long frames are rare between opens; this covers several. A production
// fresh tab loads a few dozen scripts, and a development one hundreds.
const frameHistory = 200
const scriptHistory = 500
// Hearth's own code: built chunks, or modules Vite serves in development.
const scriptPath = /\.(?:m?js|[jt]sx?)$/u

const frames: Array<LongFrame> = []
const scripts: Array<ScriptLoad> = []
let frameObserver: PerformanceObserver | undefined
let scriptObserver: PerformanceObserver | undefined
let watching = false
// Times the tab spent in the background, and when the current one began.
const hiddenPeriods: Array<{ start: number; end: number }> = []
let hiddenSince: number | undefined

/** Starts keeping the history, including what happened before the call. */
export function watchPageCost(): void {
  if (watching || typeof PerformanceObserver === "undefined") return
  watching = true
  if (typeof document !== "undefined") {
    // A tab opened in the background has been hidden since it began.
    if (document.visibilityState === "hidden") hiddenSince = 0
    document.addEventListener("visibilitychange", () => {
      const now = performance.now()
      if (document.visibilityState === "hidden") {
        hiddenSince ??= now
        return
      }
      if (hiddenSince === undefined) return
      hiddenPeriods.push({ start: hiddenSince, end: now })
      trim(hiddenPeriods, frameHistory)
      hiddenSince = undefined
    })
  }
  const supported = PerformanceObserver.supportedEntryTypes ?? []
  if (supported.includes("long-animation-frame")) {
    frameObserver = new PerformanceObserver((list) =>
      addFrames(list.getEntries())
    )
    frameObserver.observe({ type: "long-animation-frame", buffered: true })
  }
  if (supported.includes("resource")) {
    scriptObserver = new PerformanceObserver((list) =>
      addScripts(list.getEntries())
    )
    scriptObserver.observe({ type: "resource", buffered: true })
  }
}

/**
 * The cost of the time from `start` to `end`. Long frames count when they
 * overlap it, such as the frame that handled the click; a frame still
 * running at `end` has not been reported yet and is left out. Scripts count
 * when their response ended within it.
 */
export function pageCost(
  start: number,
  end: number
): Record<string, number | boolean> {
  flush()
  const cost: Record<string, number | boolean> = {}
  if (watching && typeof document !== "undefined") {
    cost["kiln.page.hidden"] =
      (hiddenSince !== undefined && hiddenSince < end) ||
      hiddenPeriods.some((period) => period.start < end && period.end > start)
  }
  if (frameObserver) {
    let count = 0
    let blocking = 0
    let longest = 0
    for (const frame of frames) {
      if (frame.end <= start || frame.start >= end) continue
      count++
      blocking += frame.blocking
      longest = Math.max(longest, frame.end - frame.start)
    }
    cost["kiln.page.long_frames"] = count
    cost["kiln.page.blocking_ms"] = Math.round(blocking)
    cost["kiln.page.longest_frame_ms"] = Math.round(longest)
  }
  if (scriptObserver) {
    let count = 0
    let cached = 0
    let bytes = 0
    let transferred = 0
    for (const script of scripts) {
      if (script.end < start || script.end > end) continue
      count++
      if (script.cached) cached++
      bytes += script.bytes
      transferred += script.transferred
    }
    cost["kiln.page.scripts"] = count
    cost["kiln.page.scripts_cached"] = cached
    cost["kiln.page.script_kb"] = Math.round(bytes / 1024)
    cost["kiln.page.script_transfer_kb"] = Math.round(transferred / 1024)
  }
  return cost
}

/** When the last script to arrive by `time` did, if any did. */
export function lastScriptBy(time: number): number | undefined {
  flush()
  let last: number | undefined
  for (const script of scripts) {
    if (script.end <= time && (last === undefined || script.end > last))
      last = script.end
  }
  return last
}

// Entries the browser has recorded but not yet delivered to the callback.
function flush() {
  if (frameObserver) addFrames(frameObserver.takeRecords())
  if (scriptObserver) addScripts(scriptObserver.takeRecords())
}

function addFrames(entries: ReadonlyArray<PerformanceEntry>) {
  for (const entry of entries) {
    const { blockingDuration } = entry as PerformanceEntry & {
      blockingDuration?: number
    }
    frames.push({
      start: entry.startTime,
      end: entry.startTime + entry.duration,
      blocking: blockingDuration ?? 0,
    })
  }
  trim(frames, frameHistory)
}

function addScripts(entries: ReadonlyArray<PerformanceEntry>) {
  for (const entry of entries) {
    const resource = entry as PerformanceResourceTiming
    if (!scriptPath.test(pathOf(resource.name))) continue
    scripts.push({
      end: resource.responseEnd,
      bytes: resource.encodedBodySize,
      transferred: resource.transferSize,
      // The HTTP cache, memory cache, or service worker answered.
      cached: resource.transferSize === 0 && resource.encodedBodySize > 0,
    })
  }
  trim(scripts, scriptHistory)
}

function pathOf(url: string) {
  const query = url.search(/[?#]/u)
  return query === -1 ? url : url.slice(0, query)
}

function trim(history: Array<unknown>, size: number) {
  if (history.length > size) history.splice(0, history.length - size)
}
