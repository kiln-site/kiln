import type { CliLogSelection } from "@workspace/contracts"
import { DateTime } from "effect"

type Line = { readonly timestamp: string | null; readonly text: string }

// A line without a time passes `since`.
export interface LogFilter {
  readonly keeps: (line: Line) => boolean
  readonly endsBefore: (line: Line) => boolean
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
