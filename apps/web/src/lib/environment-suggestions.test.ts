import { test, expect } from "vite-plus/test"
import {
  environmentSuggestions,
  matchingReferences,
  completionValue,
} from "./environment-suggestions"
import type { ValueSource } from "./shared-values"
import { sourceReference } from "@workspace/contracts"

test("completing an approved source keeps the same instance even after a rename and a new local match", () => {
  const target = { id: "stats", relayId: "one" }
  const db: ValueSource = {
    kind: "database",
    id: "old",
    label: "Oak",
    alias: "oak",
    relayId: "one",
    context: "",
    fields: ["name", "connection", "password"],
  }
  const sources: ValueSource[] = [
    db,
    { ...db, id: "new", label: "Pine", alias: "mysql", groupId: "pine" },
    { ...db, id: "remote", alias: "other", relayId: "two" },
    {
      ...target,
      kind: "app",
      label: "Stats",
      context: "",
      groupId: "pine",
      alias: "stats",
      fields: ["id"],
    },
  ]
  const options = environmentSuggestions(target, sources, [
    { appId: "stats", name: "URL", sourceId: "old", alias: "mysql" },
  ])
  const matches = matchingReferences(options, "{{ mysql.")
  expect(matches.map((m) => m.detail)).toEqual(["Oak", "Oak", "Oak"])
  expect(
    matches.map((m) => sourceReference(completionValue(m.key))?.field)
  ).toEqual(["database", "url", "password"])
  expect(matchingReferences(options, "{{ other.")).toHaveLength(0)
  // A literal containing braces must not be treated as a partial reference.
  expect(matchingReferences(options, "secret{{")).toEqual(
    matchingReferences(options, "")
  )
})

test("only suggests Personal values to owned Apps and keeps App variables local", () => {
  const sources: ValueSource[] = (["personal", "app", "relay"] as const).map(
    (kind) => ({
      id: kind,
      label: kind.toUpperCase(),
      scope: { kind, id: "other" },
      kind,
      context: kind,
      fields: ["value"],
    })
  )
  const keys = (id: string) =>
    matchingReferences(
      environmentSuggestions({ id, relayId: "one" }, sources, [], ["stats"]),
      "{{ var."
    ).map((m) => m.key)
  expect(keys("stats")).toEqual(["var.PERSONAL", "var.RELAY"])
  expect(keys("managed")).toEqual(["var.RELAY"])
})

test("editing a filled reference keeps its current choice and offers other fields in context", () => {
  const options = environmentSuggestions(
    { id: "stats", relayId: "one" },
    [
      {
        kind: "database",
        id: "one",
        label: "Pinewood MySQL",
        alias: "mysql",
        context: "",
        relayId: "one",
        fields: ["name", "connection", "host", "password"],
      },
    ],
    []
  )
  const initial = matchingReferences(options, "", "DB_PASS")
  expect(initial[0]?.key).toBe("mysql.password")
  expect(
    matchingReferences(options, "mysql.h", "DB_PASS").map((m) => m.key)
  ).toEqual(["mysql.host"])
  expect(matchingReferences(options, "plain-text", "DB_PASS")).toEqual(initial)
  expect(matchingReferences(options, "{", "DB_PASS")).toEqual(initial)
  expect(matchingReferences(options, "{{", "DB_PASS")[0]?.key).toBe(
    "mysql.password"
  )
  expect(matchingReferences(options, "{{ pinewood host")[0]?.key).toBe(
    "mysql.host"
  )
  const filled = matchingReferences(options, "{{ mysql.host }}", "DB_PASS")
  expect(filled[0]?.key).toBe("mysql.host")
  expect(filled[1]?.key).toBe("mysql.password")
  expect(matchingReferences(options, "{{ mysql.h }")[0]?.key).toBe("mysql.host")
})
