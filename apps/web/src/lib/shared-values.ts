import {
  APP_ENVIRONMENT_NAME_PATTERN,
  appEnvironmentReserved,
  brickConnectionTemplateNames,
  sourceReference,
  isContext,
  instanceIdSchema,
  instanceAliasSchema,
  referenceField,
  relayIdSchema,
} from "@workspace/contracts"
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
  kind: z.enum(["personal", "group", "relay", "app"]),
  id: z.string().min(1).max(64),
})
export const variableChange = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("create"),
    scope: scopeSchema,
    name: variableName,
    value: z.string().min(1).max(8192),
  }),
  z.strictObject({
    action: z.literal("replace"),
    id: z.uuid(),
    value: z.string().min(1).max(8192),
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
  alias?: string
  groupId?: string
  canRename?: boolean
  id: string
  kind: ValueScope["kind"] | "database" | "server" | "node"
  label: string
  scope?: ValueScope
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

// Return all equally close choices. Ranking never grants access and never
// silently breaks ties. An existing selection stays pinned to its ID.
export function aliasCandidates(
  sources: readonly ValueSource[],
  target: { id?: string; relayId: string },
  key: string,
  field: string,
  sourceId?: string
) {
  const ownGroup = target.id
    ? sources.find((s) => s.id === target.id)?.groupId
    : undefined
  const candidates = sources.filter(
    (s) =>
      !s.scope &&
      s.id !== target.id &&
      (s.kind !== "database" || s.relayId === target.relayId) &&
      (sourceId ? s.id === sourceId : s.alias === key) &&
      s.fields.some((f) => referenceField(f) === field)
  )
  const group = ownGroup ? candidates.filter((s) => s.groupId === ownGroup) : []
  if (group.length) return group
  const local = candidates.filter((s) => s.relayId === target.relayId)
  return local.length ? local : candidates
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
