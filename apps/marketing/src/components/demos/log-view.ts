import type { RelayConsoleLine } from "@workspace/contracts"

import type { ConsoleDisplayLine } from "@/components/console/console-log-row"
import { prepareConsoleLine } from "@/components/console/console-prepared-line"
import {
  consoleLevels,
  type ConsoleFilterSnapshot,
  type ConsoleLineList,
} from "@/components/console/console-stores"

import type {
  LogMatches,
  LogSearch,
} from "~/components/demos/log-search.worker"
import type { ServerLog } from "~/components/demos/server-log"

export const rowHeight = 30
// Lines that can follow the history, about ten hours of them.
const maxLive = 65_536
const maxCachedLines = 2_000

// The lines the console shows, by position. Positions count up from the
// oldest line of the history and carry on into the live lines after it, so a
// line keeps its place as others arrive. While filtered, the matches in the
// history sit against its end and more are added above them.
//
// Rows are `rowHeight` tall until they're drawn and turn out to wrap. Only
// the difference is kept, so nothing here grows with the history.
export function createLogView(log: ServerLog) {
  const historyLength = log.history.length
  let first = 0
  // Matches in the history, newest first, or null while every line shows.
  let older: Uint32Array | null = null
  let olderCount = 0
  const received: Array<RelayConsoleLine> = []
  let live = received
  let filters: ConsoleFilterSnapshot | null = null
  let extra = createSums(historyLength + maxLive)
  const measured = new Map<number, number>()
  const historyLines = new Map<number, RelayConsoleLine>()

  let worker: Worker | undefined
  let token = 0
  let pending: {
    found: number
    matches: Uint32Array
    onDone: () => void
  } | null = null

  let held: Array<RelayConsoleLine> | null = null

  let version = 0
  const listeners = new Set<() => void>()
  function changed() {
    version += 1
    for (const listener of listeners) listener()
  }

  function resetHeights() {
    if (measured.size === 0) return
    measured.clear()
    extra = createSums(historyLength + maxLive)
  }

  function historyLine(index: number): RelayConsoleLine {
    const cached = historyLines.get(index)
    if (cached) return cached
    if (historyLines.size >= maxCachedLines) historyLines.clear()
    const line = log.at(index)
    historyLines.set(index, line)
    return line
  }

  function lineAt(position: number): RelayConsoleLine | undefined {
    if (position < first) return undefined
    if (position >= historyLength) return live[position - historyLength]
    return historyLine(older ? older[historyLength - 1 - position]! : position)
  }

  function matchesFilters(line: RelayConsoleLine): boolean {
    if (!filters) return true
    const query = filters.query.trim().toLowerCase()
    return (
      filters.levels.has(line.level) &&
      (!query ||
        prepareConsoleLine(line, filters.redactSensitive).searchText.includes(
          query
        ))
    )
  }

  const end = () => historyLength + live.length
  const display = (line: RelayConsoleLine): ConsoleDisplayLine =>
    prepareConsoleLine(line, filters?.redactSensitive ?? true).display
  // Space between a line's bottom edge and the end of the log.
  const below = (position: number) =>
    (end() - 1 - position) * rowHeight + extra.after(position)

  function add(lines: ReadonlyArray<RelayConsoleLine>) {
    const added = lines.slice(0, maxLive - received.length)
    if (added.length === 0) return
    received.push(...added)
    if (live !== received) live.push(...added.filter(matchesFilters))
    changed()
  }

  const view = {
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    getVersion: () => version,
    first: () => first,
    end,
    // Every line, whatever the filters show.
    total: () => historyLength + received.length,
    matches: () => end() - first,
    // For the console's selection, which reads lines by position.
    list: {
      at: (position) => {
        const line = lineAt(position)
        return line && display(line)
      },
      get length() {
        return end()
      },
    } satisfies ConsoleLineList,

    append(lines: ReadonlyArray<RelayConsoleLine>) {
      if (held) held.push(...lines)
      else add(lines)
    },
    // Keeps new lines back while someone scrolls through older ones. Adding
    // them moves the scroll position, which would stop a phone's momentum.
    hold() {
      held ??= []
    },
    release() {
      const lines = held
      held = null
      if (lines) add(lines)
    },

    // Shows what matches. The history is searched off the main thread and
    // what was shown stays until its first matches are in.
    filter(next: ConsoleFilterSnapshot, onDone: () => void) {
      filters = next
      token += 1
      const query = next.query.trim().toLowerCase()
      if (!query && next.levels.size === consoleLevels.length) {
        pending = null
        if (older) {
          older = null
          olderCount = 0
          first = 0
          live = received
          resetHeights()
        }
        changed()
        onDone()
        return
      }
      pending = {
        found: 0,
        matches: new Uint32Array(historyLength),
        onDone,
      }
      worker ??= startWorker()
      worker.postMessage({
        history: log.history,
        levels: next.levels,
        query,
        redact: next.redactSensitive,
        token,
      } satisfies LogSearch)
    },

    below,
    height: () => (end() - first) * rowHeight + extra.after(first - 1),
    // How much taller live lines have made the log.
    grown: () => below(historyLength - 1),
    // The line at a distance from the end of the log.
    positionAt(distance: number): number {
      let low = first
      let high = end() - 1
      while (low < high) {
        const middle = (low + high) >> 1
        if (below(middle) <= distance) high = middle
        else low = middle + 1
      }
      return low
    },
    // Records how tall a drawn line is; true when that's news.
    measure(position: number, height: number): boolean {
      const before = measured.get(position) ?? rowHeight
      if (before === height || height === 0) return false
      measured.set(position, height)
      extra.add(position, height - before)
      return true
    },
    resetHeights() {
      resetHeights()
      changed()
    },
    dispose() {
      worker?.terminate()
      worker = undefined
    },
  }

  function startWorker() {
    const started = new Worker(
      new URL("./log-search.worker.ts", import.meta.url),
      { type: "module" }
    )
    started.onmessage = ({ data }: MessageEvent<LogMatches>) => {
      if (data.token !== token || !pending) return
      const { matches, onDone } = pending
      if (older !== matches) {
        // An early batch with nothing in it isn't worth an empty console.
        if (data.matches.length === 0 && !data.done) return
        older = matches
        live = received.filter(matchesFilters)
        resetHeights()
      }
      matches.set(data.matches, pending.found)
      pending.found += data.matches.length
      olderCount = pending.found
      first = historyLength - olderCount
      if (data.done) pending = null
      changed()
      if (data.done) onDone()
    }
    return started
  }

  return view
}

export type LogView = ReturnType<typeof createLogView>

// Running sums over the few rows whose height isn't the usual one, in a
// Fenwick tree made when the first turns up.
function createSums(size: number) {
  let tree: Float64Array | undefined
  let total = 0
  return {
    add(position: number, value: number) {
      tree ??= new Float64Array(size + 1)
      total += value
      for (let index = position + 1; index <= size; index += index & -index) {
        tree[index]! += value
      }
    },
    // The sum past a position.
    after(position: number): number {
      if (!tree) return 0
      let sum = 0
      for (let index = position + 1; index > 0; index -= index & -index) {
        sum += tree[index]!
      }
      return total - sum
    },
  }
}
