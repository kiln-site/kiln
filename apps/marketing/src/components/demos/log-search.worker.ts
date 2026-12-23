import type { RelayConsoleLevel } from "@workspace/contracts"

import { redactSensitiveText } from "@/lib/redaction"

import { historyEntry, type LogHistory } from "~/components/demos/server-log"

export interface LogSearch {
  history: LogHistory
  levels: ReadonlySet<RelayConsoleLevel>
  // Lowercase.
  query: string
  redact: boolean
  // Which search a batch answers, as a newer one replaces the last.
  token: number
}

export interface LogMatches {
  done: boolean
  // Positions in the history, newest first.
  matches: Uint32Array<ArrayBuffer>
  token: number
}

// Lines looked at before a batch goes out. The first is small, so the
// newest matches show at once.
const firstBatch = 2_000
const batch = 20_000

let current = 0
let rest = () => {}
const turn = new MessageChannel()
turn.port1.onmessage = () => rest()

self.onmessage = (event: MessageEvent<LogSearch>) => {
  current = event.data.token
  scan(event.data, event.data.history.length, firstBatch)
}

function scan(search: LogSearch, end: number, size: number) {
  if (search.token !== current) return
  const start = Math.max(0, end - size)
  const matches = new Uint32Array(end - start)
  let found = 0
  for (let index = end - 1; index >= start; index -= 1) {
    if (matchesSearch(search, index)) matches[found++] = index
  }
  const done = start === 0
  const message: LogMatches = {
    done,
    matches: matches.slice(0, found),
    token: search.token,
  }
  self.postMessage(message, { transfer: [message.matches.buffer] })
  if (!done) {
    // Between batches, so a newer search can take over. A message rather than
    // a timer, which browsers slow down.
    rest = () => scan(search, start, batch)
    turn.port2.postMessage(null)
  }
}

function matchesSearch(search: LogSearch, index: number): boolean {
  const { level, text } = historyEntry(search.history, index)
  if (!search.levels.has(level)) return false
  if (!search.query) return true
  // Only players' addresses are censored, and they follow a "[/". Checking
  // for that first is far cheaper than looking for addresses everywhere.
  const shown =
    search.redact && text.includes("[/") ? redactSensitiveText(text) : text
  return shown.toLowerCase().includes(search.query)
}
