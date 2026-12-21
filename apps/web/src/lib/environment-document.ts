import {
  requestedFields,
  type RequestedField,
  type EnvironmentEdits,
} from "./shared-values"
import {
  appEnvironmentAssignment,
  appEnvironmentVariables,
  appVariableReference,
} from "@workspace/contracts/app-environment"
import {
  sourceReference,
  referenceField,
  isContext,
} from "@workspace/contracts/instance-alias"

export type EnvironmentLinks = readonly {
  name: string
  sourceId: string
  revision: number
  installed: boolean
  field: string
  alias: string | null
}[]

function placeholder(link: EnvironmentLinks[number]) {
  return link.alias
    ? "{{ " + link.alias + "." + referenceField(link.field) + " }}"
    : "{{ var." + link.name + " }}"
}

// Bindings added in the picker may change while the editor has unsaved work.
// Touch only their generated lines, before any trailing blank lines.
export function syncBindings(
  text: string,
  before: EnvironmentLinks,
  after: EnvironmentLinks
) {
  const names = new Set(after.map((l) => l.name))
  const removed = new Map(
    before
      .filter((l) => !l.installed && !names.has(l.name))
      .map((l) => [l.name, placeholder(l)])
  )
  const lines = text.split("\n").filter((line) => {
    const entry = appEnvironmentAssignment(line)
    return (
      !entry ||
      !removed.has(entry.name) ||
      (appVariableReference(entry.value) !== entry.name &&
        entry.value !== removed.get(entry.name))
    )
  })
  const present = appEnvironmentVariables(text)
  const previous = new Set(before.map((l) => l.name))
  const added = after.filter(
    (l) => !l.installed && !present.has(l.name) && !previous.has(l.name)
  )
  if (!added.length) return lines.join("\n")
  let end = lines.length
  while (end && !lines[end - 1]?.trim()) end--
  if (text === "") lines.length = 0
  const ending =
    lines[end - 1]?.endsWith("\r") && end < lines.length ? "\r" : ""
  lines.splice(
    end,
    0,
    ...added.map((l) => l.name + "=" + placeholder(l) + ending)
  )
  return lines.join("\n")
}

// Both views and the clipboard use the same source text. Recipe snapshots
// only return to the saved config for an unchanged reference under its own key.
export function environmentDocument(saved: string, links: EnvironmentLinks) {
  const byName = new Map(links.map((l) => [l.name, l]))
  const fields = new Map(
    links
      .filter((l) => l.alias)
      .map((l) => [l.alias + "." + referenceField(l.field), l.name])
  )
  const originals = new Map<string, string[]>()
  const lines = saved.split("\n").map((line) => {
    const entry = appEnvironmentAssignment(line)
    const link = entry && byName.get(entry.name)
    if (
      !link ||
      (!link.installed && appVariableReference(entry?.value) !== link.name)
    )
      return line
    const start = line.indexOf("=") + 1
    const values = originals.get(link.name) ?? []
    values.push(line.slice(start))
    originals.set(link.name, values)
    return (
      line.slice(0, start) +
      placeholder(link) +
      (line.endsWith("\r") ? "\r" : "")
    )
  })
  const existing = appEnvironmentVariables(saved)
  const generated = links.filter((l) => !l.installed && !existing.has(l.name))
  const text = syncBindings(lines.join("\n"), [], generated)
  function source(value: string, name?: string) {
    const field = sourceReference(value)
    const own = name && byName.get(name)
    if (
      own &&
      field &&
      own.alias === field.key &&
      referenceField(own.field) === field.field
    )
      return own.name
    return field
      ? fields.get(field.key + "." + field.field)
      : appVariableReference(value)
  }
  function releases(entries: Map<string, string>) {
    return links
      .filter(
        (l) =>
          !l.installed && source(entries.get(l.name) ?? "", l.name) !== l.name
      )
      .map(({ name, sourceId, revision }) => ({ name, sourceId, revision }))
  }
  function missing(
    entries: Map<string, string>,
    approved: EnvironmentEdits["approve"] = []
  ): RequestedField | undefined {
    const granted = new Set(approved.map((g) => g.name))
    const field = requestedFields(entries).find(
      (r) => !fields.has(r.alias + "." + r.field) && !granted.has(r.name)
    )
    if (field) return field
    for (const value of entries.values()) {
      const name = appVariableReference(value)
      if (name && !byName.has(name) && !granted.has(name))
        return { name, alias: "var", field: "value" }
    }
  }
  function problem(draft: string, approved: EnvironmentEdits["approve"] = []) {
    const entries = appEnvironmentVariables(draft)
    const granted = new Set(approved.map((g) => g.name))
    for (const [name, value] of entries) {
      if (
        value.startsWith("{{") &&
        !value.endsWith("}}") &&
        existing.get(name) !== value
      )
        return "Finish the reference for " + name + " before saving."
      if (!/^\{\{\s*[\w-]+\./u.test(value)) continue
      const ref = sourceReference(value)
      if (ref && isContext(ref.key)) continue
      const key = source(value, name)
      if (granted.has(ref ? name : (key ?? ""))) continue
      if (!key)
        return "Unknown source for " + name + ". Choose a source in Variables."
      const linked = byName.get(key)
      if (!linked || source(entries.get(key) ?? "", key) !== key)
        return "Choose a source for " + key + " in Variables."
    }
  }
  function restore(draft: string, approved: EnvironmentEdits["approve"] = []) {
    const newFields = new Set(
      approved.filter((g) => g.alias).map((g) => g.name)
    )
    if (draft === text) return saved
    const output = draft.split("\n")
    const used = new Map<string, number>()
    for (let i = output.length - 1; i >= 0; i--) {
      const line = output[i]!
      const entry = appEnvironmentAssignment(line)
      if (!entry) continue
      const { name, value } = entry
      const offset = (used.get(name) ?? 0) + 1
      used.set(name, offset)
      const key = source(value, name)
      const prefix = line.slice(0, line.indexOf("=") + 1)
      const original = originals.get(name)?.at(-offset)
      // The field grant owns the alias. Store its unique environment name
      // so two copies of the same field can later be frozen independently.
      if (newFields.has(name) && offset === 1)
        output[i] = prefix + "{{ var." + name + " }}"
      else if (key === name && original !== undefined)
        output[i] = prefix + original
      else if (key && key !== name && sourceReference(value))
        output[i] = prefix + "{{ var." + key + " }}"
    }
    return syncBindings(output.join("\n"), generated, [])
  }
  return { text, restore, source, problem, missing, releases }
}
