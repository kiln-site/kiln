import {
  APP_ENVIRONMENT_NAME_PATTERN,
  appEnvironmentReserved,
} from "@workspace/contracts/app-environment"
import { brickConnectionTemplateNames } from "@workspace/contracts/brick-recipe"
import {
  sourceReference,
  isContext,
  instanceAliasSchema,
  referenceField,
} from "@workspace/contracts/instance-alias"
import {
  instanceIdSchema,
  relayIdSchema,
} from "@workspace/contracts/instance-id"
import { z } from "zod"

export const variableName = z
  .string()
  .max(128)
  .regex(APP_ENVIRONMENT_NAME_PATTERN)
  .refine((name) => !appEnvironmentReserved(name), "Reserved environment name")
export const sourceSelections = z
  .array(
    z.strictObject({
      name: variableName,
      sourceId: instanceIdSchema,
      alias: instanceAliasSchema,
      field: z.string().max(32),
    })
  )
  .max(1024)
export type SourceSelections = z.infer<typeof sourceSelections>
export const scopeSchema = z.strictObject({
  kind: z.enum(["personal", "group", "relay", "app", "tag"]),
  id: z.string().min(1).max(64),
})
export const variableNotesLimit = 1000
const variableNotes = z.string().max(variableNotesLimit).trim()
export const variableChange = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("create"),
    scope: scopeSchema,
    name: variableName,
    value: z.string().min(1).max(8192),
    notes: variableNotes.optional(),
  }),
  z.strictObject({
    action: z.literal("replace"),
    id: z.uuid(),
    value: z.string().min(1).max(8192),
    notes: variableNotes.optional(),
  }),
  z.strictObject({
    action: z.literal("notes"),
    id: z.uuid(),
    notes: variableNotes,
  }),
  z.strictObject({ action: z.literal("delete"), id: z.uuid() }),
])
export const referenceSchema = z.strictObject({
  id: z.union([instanceIdSchema, z.uuid()]),
  field: z.enum([
    ...brickConnectionTemplateNames,
    "value",
    "address",
    "hostname",
    "alias",
    "id",
    "title",
    "domain",
    "url",
  ]),
})
export const pasteSchema = z.union([
  referenceSchema,
  z.strictObject({ id: instanceIdSchema, field: z.literal("yaml") }),
  z.strictObject({
    id: instanceIdSchema,
    field: z.literal("environment"),
    name: variableName,
    source: referenceSchema,
  }),
])
export type ValueReference = z.infer<typeof referenceSchema>
export type ValueScope = z.infer<typeof scopeSchema>
// A draft may release only the exact source the editor opened. Approvals
// are explicit, and are checked again on the server with the App config.
export const environmentEditsSchema = z.strictObject({
  release: z
    .array(
      z.strictObject({
        name: variableName,
        sourceId: referenceSchema.shape.id,
        revision: z.number().int(),
      })
    )
    .max(1024),
  approve: z
    .array(
      z.strictObject({
        name: variableName,
        source: referenceSchema,
        alias: instanceAliasSchema.optional(),
      })
    )
    .max(1024),
})
export type EnvironmentEdits = z.infer<typeof environmentEditsSchema>
const link = z.strictObject({
  appId: instanceIdSchema,
  relayId: relayIdSchema,
  name: variableName,
  source: referenceSchema.nullable(),
  alias: instanceAliasSchema.optional(),
})
export const linkChange = z.union([
  link,
  link.extend({ source: referenceSchema, updateOnDeploy: z.boolean() }),
])
export interface ValueSource {
  tagMembers?: string[]
  tagIds?: string[]
  alias?: string
  groupId?: string
  id: string
  kind: ValueScope["kind"] | "database" | "server" | "node"
  label: string
  scope?: ValueScope
  notes?: string
  context: string
  relayId?: string
  fields: Array<ValueReference["field"]>
}
export const fieldLabels: Record<ValueReference["field"], string> = {
  host: "Host",
  port: "Port",
  name: "Database",
  username: "Username",
  password: "Password",
  connection: "Connection URL",
  value: "Value",
  address: "Address",
  hostname: "Hostname",
  id: "Instance ID",
  title: "Name",
  alias: "Alias",
  domain: "Primary domain",
  url: "URL",
}

export type InstalledLink = {
  alias?: string
  name: string
  sourceId: string
  field: ValueReference["field"]
  manual?: boolean
}
// Only a whole field is a direct link. A composed value is still the
// recipe's to evaluate with its own inputs and escaping rules.
export function connectionField(name: string, template: string) {
  const match = /^\{\{\s*(\w+)\s*\}\}$/u.exec(template)
  if (!match || !variableName.safeParse(name).success) return
  return brickConnectionTemplateNames.find((f) => f === match[1])
}

export function connectionLinks(
  connect: Readonly<Record<string, Readonly<Record<string, string>>>>,
  bound: Readonly<Record<string, string>>
) {
  const links: InstalledLink[] = []
  for (const [key, entries] of Object.entries(connect)) {
    const sourceId = bound[key]
    if (!sourceId) continue
    for (const [name, template] of Object.entries(entries)) {
      const field = connectionField(name, template)
      if (field) links.push({ name, sourceId, field, alias: key })
    }
  }
  return links
}

// Both the picker and inline completion rank candidates within the same field.
export function sourcePriority(
  s: ValueSource,
  target: { id?: string; relayId: string },
  group: string | undefined,
  tags?: readonly string[]
) {
  if (
    s.scope ||
    s.id === target.id ||
    (s.kind === "database" && s.relayId !== target.relayId)
  )
    return
  if (group && s.groupId === group) return 1
  if (tags?.some((id) => s.tagIds?.includes(id))) return 2
  return s.relayId === target.relayId ? 3 : 4
}

// Return all equally close choices. Ranking never grants access and never
// silently breaks ties. An existing selection stays pinned to its ID.
export function aliasCandidates(
  sources: readonly ValueSource[],
  target: { id?: string; relayId: string },
  key: string,
  field: string,
  sourceId?: string
) {
  const own = target.id ? sources.find((s) => s.id === target.id) : undefined
  const matches: ValueSource[] = []
  let best = Infinity
  for (const s of sources) {
    if (sourceId ? s.id !== sourceId : s.alias !== key) continue
    const rank = sourcePriority(s, target, own?.groupId, own?.tagIds)
    if (rank === undefined || rank > best || !sourceField(s, field)) continue
    if (rank < best) matches.length = 0
    best = rank
    matches.push(s)
  }
  return matches
}

export type RequestedField = { name: string; alias: string; field: string }
export function requestedFields(entries: Iterable<[string, string]>) {
  const requests: RequestedField[] = []
  for (const [name, value] of entries) {
    const ref = sourceReference(value)
    if (ref && !isContext(ref.key))
      requests.push({ name, alias: ref.key, field: ref.field })
  }
  return requests
}
export function sourceField(s: ValueSource, field: string) {
  return s.fields.find((f) => referenceField(f) === field)
}
