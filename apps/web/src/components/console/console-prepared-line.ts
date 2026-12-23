import type { RelayConsoleLine } from "@workspace/contracts"

import type { ConsoleDisplayLine } from "@/components/console/console-log-row"
import { redactSensitiveTextWithRanges } from "@/lib/redaction"

export interface PreparedConsoleLine {
  display: ConsoleDisplayLine
  searchText: string
}

// Lines never change once received, so each is redacted and lowercased once
// rather than on every keystroke and batch. Reusing the shown line also keeps
// its row from rendering again.
const redactedLines = new WeakMap<RelayConsoleLine, PreparedConsoleLine>()
const plainLines = new WeakMap<RelayConsoleLine, PreparedConsoleLine>()

export function prepareConsoleLine(
  line: RelayConsoleLine,
  redact: boolean
): PreparedConsoleLine {
  const cache = redact ? redactedLines : plainLines
  const cached = cache.get(line)
  if (cached) return cached
  const redacted = redact ? redactSensitiveTextWithRanges(line.text) : null
  const display: ConsoleDisplayLine = redacted?.redactions.length
    ? {
        ...line,
        text: redacted.text,
        segments: undefined,
        sensitiveTextRedactions: redacted.redactions,
      }
    : line
  const prepared = { display, searchText: display.text.toLowerCase() }
  cache.set(line, prepared)
  return prepared
}
