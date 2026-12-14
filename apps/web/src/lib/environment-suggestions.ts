import { contextFields, referenceField } from "@workspace/contracts"
import { sourcePriority, type ValueSource } from "./shared-values"

export type EnvironmentSuggestion = { key: string; detail: string }

export function availableVariable(s: ValueSource, appId: string | undefined) {
  return (
    !!s.scope &&
    s.scope.kind !== "personal" &&
    (s.scope.kind !== "app" || s.scope.id === appId)
  )
}

// Only names and source identities enter the editor. An approved alias stays
// attached to its source, even after a rename or a closer match appears.
export function environmentSuggestions(
  target: { id: string; relayId: string },
  sources: readonly ValueSource[],
  links: readonly {
    appId: string
    alias: string | null
    name: string
    sourceId: string
  }[]
) {
  const suggestions = new Map<
    string,
    { detail: string; priority: number; count: number }
  >()
  function add(key: string, detail: string, priority = 0) {
    const old = suggestions.get(key)
    if (!old || priority < old.priority)
      suggestions.set(key, { detail, priority, count: 1 })
    else if (priority === old.priority) old.count++
  }
  const byId = new Map(sources.map((s) => [s.id, s]))
  const group = byId.get(target.id)?.groupId
  const pinned = new Map<string, string>()
  for (const link of links) {
    if (link.appId !== target.id) continue
    if (link.alias) pinned.set(link.alias, link.sourceId)
    else
      add(
        "var." + link.name,
        byId.get(link.sourceId)?.context ?? "App environment"
      )
  }
  function instance(alias: string, s: ValueSource) {
    const priority = sourcePriority(s, target, group)
    if (priority === undefined) return
    for (const field of s.fields)
      add(alias + "." + referenceField(field), s.label, priority)
  }
  for (const [alias, id] of pinned) {
    const s = byId.get(id)
    if (s) instance(alias, s)
  }
  const builtins = {
    self: "This App",
    relay: "This Relay",
    group: "Instance group",
    account: "Owner",
    domain: "Primary domain",
    git: "Git source",
    deploy: "Deployment",
    kiln: "Kiln",
    brick: "App Brick",
  }
  for (const [key, fields] of Object.entries(contextFields))
    for (const field of fields)
      add(key + "." + field, builtins[key as keyof typeof contextFields])
  for (const s of sources) {
    if (availableVariable(s, target.id)) add("var." + s.label, s.context, 1)
    else if (s.alias && !pinned.has(s.alias)) instance(s.alias, s)
  }
  return Array.from(suggestions, ([key, { count, detail }]) => ({
    key,
    detail: count > 1 ? count + " matches" : detail,
  }))
}

export function matchingReferences(
  options: readonly EnvironmentSuggestion[],
  value: string
) {
  const prefix = /^\{\{\s*([\w.-]*)$/u.exec(value)?.[1]?.toLowerCase()
  if (prefix === undefined) return []
  return options.filter((o) => o.key.toLowerCase().startsWith(prefix))
}
export function completionValue(key: string) {
  return "{{ " + key + " }}"
}
