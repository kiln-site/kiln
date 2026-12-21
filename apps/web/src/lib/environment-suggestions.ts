import {
  contextFields,
  referenceField,
} from "@workspace/contracts/instance-alias"
import { sourcePriority, type ValueSource } from "./shared-values"

export type ContextKey = keyof typeof contextFields
export const contextLabels = {
  self: "This App",
  relay: "This Relay",
  group: "Instance group",
  account: "Owner",
  git: "Git source",
  deploy: "Deployment",
  kiln: "Kiln",
  brick: "App Brick",
} satisfies Record<ContextKey, string>

export type EnvironmentSuggestion = {
  key: string
  detail: string
  priority: number
  search: string
}

export function availableVariable(
  s: ValueSource,
  appId: string | undefined,
  personalAppIds: readonly string[] = []
) {
  if (!s.scope) return false
  if (s.scope.kind === "tag") return !!appId && !!s.tagMembers?.includes(appId)
  if (s.scope.kind === "app") return s.scope.id === appId
  // During installation the person choosing a source will own the new App.
  return (
    s.scope.kind !== "personal" ||
    appId === undefined ||
    personalAppIds.includes(appId)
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
  }[],
  personalAppIds: readonly string[] = []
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
  function instance(alias: string, s: ValueSource, approved = false) {
    const priority = sourcePriority(
      s,
      target,
      group,
      byId.get(target.id)?.tagIds
    )
    if (priority === undefined) return
    for (const field of s.fields)
      add(alias + "." + referenceField(field), s.label, approved ? 0 : priority)
  }
  for (const [alias, id] of pinned) {
    const s = byId.get(id)
    if (s) instance(alias, s, true)
  }
  for (const [key, fields] of Object.entries(contextFields))
    for (const field of fields)
      add(key + "." + field, contextLabels[key as ContextKey], 4)
  for (const s of sources) {
    if (availableVariable(s, target.id, personalAppIds))
      add("var." + s.label, s.context, 1)
    else if (s.alias && !pinned.has(s.alias)) instance(s.alias, s)
  }

  return Array.from(suggestions, ([key, { count, detail, priority }]) => ({
    key,
    priority,
    search: (key + " " + detail).toLowerCase(),
    detail: count > 1 ? count + " matches" : detail,
  }))
}

// References occupy the entire value. Accept the intermediate states while
// backspacing, and allow an instance name or field to filter the list.
export function referenceQuery(value: string) {
  return /^\s*\{\{([\w. -]*)\}{0,2}\s*$/u.exec(value)?.[1]?.trim().toLowerCase()
}

const endings: Record<string, string> = {
  pass: "password",
  pwd: "password",
  user: "username",
  uri: "url",
  db: "database",
}

export function matchingReferences(
  options: readonly EnvironmentSuggestion[],
  value: string,
  name = ""
) {
  // A plain value is still editable as a literal. Offer name-based defaults
  // when the text isn't a search term or doesn't match a source.
  const reference = referenceQuery(value)
  const query =
    reference ?? (/^[\w. -]+$/u.test(value) ? value.trim().toLowerCase() : "")
  const exact =
    reference !== undefined &&
    value.trimEnd().endsWith("}}") &&
    options.some((o) => o.key.toLowerCase() === query)
  const words = query.split(/\s+/u)
  const variable = name.toLowerCase()
  const last = variable.split("_").at(-1) ?? ""
  const preferred = /(?:^|_)db_name$/u.test(variable)
    ? "database"
    : (endings[last] ?? last)
  const matches = []
  for (const item of options) {
    const key = item.key.toLowerCase()
    const [alias, field] = key.split(".")
    const same = key === query
    const filter = same
      ? 0
      : key.startsWith(query)
        ? 1
        : field?.startsWith(query)
          ? 2
          : words.every((w) => item.search.includes(w))
            ? 3
            : exact && alias === query.split(".")[0]
              ? 4
              : exact
                ? 5
                : 6
    if (filter === 6) continue
    const relevance =
      field === variable
        ? 0
        : field === preferred
          ? 1
          : variable.startsWith(alias + "_")
            ? 2
            : 3
    matches.push({ item, rank: filter * 100 + relevance * 10 + item.priority })
  }
  if (!matches.length && reference === undefined && query)
    return matchingReferences(options, "", name)
  return matches.sort((a, b) => a.rank - b.rank).map((m) => m.item)
}
export function completionValue(key: string) {
  return "{{ " + key + " }}"
}
