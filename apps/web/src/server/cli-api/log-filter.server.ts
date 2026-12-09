import type { CliLogSelection } from "@workspace/contracts"
import { DateTime } from "effect"

type Line = { readonly timestamp: string | null; readonly text: string }

/**
 * The lines of a log the CLI asked for: those from `since` on, and those
 * whose text contains `grep` as written. A line without a time is kept
 * whatever `since` says, as nothing places it before then.
 */
export interface LogFilter {
  readonly keeps: (line: Line) => boolean
  // No line older than this one is kept, so reading further back is futile.
  readonly endsBefore: (line: Line) => boolean
  // It drops lines anywhere in a log, so its latest kept lines may be found
  // further back than its latest lines.
  readonly sparse: boolean
}

const time = (line: Line) =>
  line.timestamp === null ? null : Date.parse(line.timestamp)

export const logFilter = (
  selection: Pick<CliLogSelection, "since" | "grep">
): LogFilter => {
  const since =
    selection.since === undefined
      ? null
      : DateTime.toEpochMillis(selection.since)
  const { grep } = selection
  const recent = (line: Line) => {
    if (since === null) return true
    const at = time(line)
    return at === null || !(at < since)
  }
  return {
    keeps: (line) =>
      recent(line) && (grep === undefined || line.text.includes(grep)),
    endsBefore: (line) => !recent(line),
    sparse: grep !== undefined,
  }
}

/** Keeps everything. */
export const allLines: LogFilter = logFilter({})
