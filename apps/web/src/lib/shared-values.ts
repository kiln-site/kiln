import {
  APP_ENVIRONMENT_NAME_PATTERN,
  appEnvironmentReserved,
  brickConnectionTemplateNames,
  instanceIdSchema,
  relayIdSchema,
  type GroupConnection,
} from "@workspace/contracts"
import { z } from "zod"

export const variableName = z
  .string()
  .max(128)
  .regex(APP_ENVIRONMENT_NAME_PATTERN)
  .refine((name) => !appEnvironmentReserved(name), "Reserved environment name")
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
})
export const linkChange = z.union([
  link,
  link.extend({ source: referenceSchema, updateOnDeploy: z.boolean() }),
])
export interface ValueSource {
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
  url: "URL",
}

export type InstalledLink = {
  name: string
  sourceId: string
  field: keyof GroupConnection | "value"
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
      if (field) links.push({ name, sourceId, field })
    }
  }
  return links
}
