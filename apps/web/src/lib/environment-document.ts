import { appEnvironmentVariables } from "@workspace/contracts"

export type EnvironmentLinks = readonly { name: string; installed: boolean }[]

function assignment(line: string) {
  const [name] = appEnvironmentVariables(line).keys()
  if (!name) return
  const start = line.indexOf("=") + 1
  return { name, prefix: line.slice(0, start), value: line.slice(start) }
}

// Never put recipe snapshots in editor text, search, diff or clipboard.
// A bare NAME= slot shows its source. Typing a literal replaces the slot.
export function environmentDocument(
  saved: string,
  installed: readonly string[]
) {
  const names = new Set(installed)
  const originals = new Map<string, string[]>()
  const text = saved
    .split("\n")
    .map((line) => {
      const entry = assignment(line)
      if (!entry || !names.has(entry.name)) return line
      const values = originals.get(entry.name) ?? []
      values.push(entry.value)
      originals.set(entry.name, values)
      return entry.prefix + (line.endsWith("\r") ? "\r" : "")
    })
    .join("\n")

  // Resolve from the bottom. Only the last assignment sets the variable.
  function* slots(lines: string[]) {
    const used = new Map<string, number>()
    for (let index = lines.length - 1; index >= 0; index--) {
      const entry = assignment(lines[index]!)
      if (!entry) continue
      const { name, prefix, value } = entry
      const values = originals.get(name)
      if (!values) continue
      const offset = (used.get(name) ?? 0) + 1
      used.set(name, offset)
      const original = values.at(-offset)
      if (original !== undefined && (value === "" || value === "\r"))
        yield { name, index, prefix, value: original, last: offset === 1 }
    }
  }
  return {
    text,
    positions(draft: string) {
      const positions = new Map<string, number>()
      for (const { name, index, last } of slots(draft.split("\n")))
        if (last) positions.set(name, index + 1)
      return positions
    },
    restore(draft: string) {
      if (draft === text) return saved
      const lines = draft.split("\n")
      for (const { index, prefix, value } of slots(lines))
        lines[index] = prefix + value
      return lines.join("\n")
    },
  }
}
