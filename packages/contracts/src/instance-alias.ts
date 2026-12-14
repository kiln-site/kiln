import { z } from "zod"

// Only the first segment is reserved. A variable can still be named "self".
export const contextFields = {
  self: ["id", "name", "alias", "url", "address", "host"],
  relay: ["id", "name", "hostname", "address"],
  group: ["id", "name"],
  account: ["id"],
  domain: ["primary", "url"],
  git: ["commit", "branch", "repository"],
  deploy: ["id", "timestamp"],
  kiln: ["version", "installation-id", "environment"],
  brick: ["id", "name", "version"],
} as const
export function isContext(key: string): key is keyof typeof contextFields {
  return Object.hasOwn(contextFields, key)
}
export const instanceAliasSchema = z
  .string()
  .regex(
    /^[a-z][a-z0-9-]{0,31}$/u,
    "Use lowercase letters, numbers and dashes, starting with a letter."
  )
  .refine(
    (key) => !isContext(key) && key !== "var" && key !== "env",
    "This alias is reserved by Kiln."
  )
export function suggestedAlias(name: string) {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+/u, "")
    .slice(0, 32)
    .replace(/-+$/u, "")
  return instanceAliasSchema.safeParse(slug).success
    ? slug
    : ("my-" + (slug || "instance")).slice(0, 32)
}

export function sourceReference(value: string | undefined) {
  const match = value?.match(
    /^\{\{\s*([a-z][a-z0-9-]{0,31})\.([a-z][a-z0-9-]*)\s*\}\}$/u
  )
  if (!match?.[1] || !match[2]) return
  const [, key, field] = match
  if (key === "var" || key === "env") return
  if (isContext(key)) {
    const allowed: readonly string[] = contextFields[key]
    if (!allowed.includes(field)) return
  } else if (
    ![
      "id",
      "name",
      "alias",
      "host",
      "port",
      "database",
      "username",
      "password",
      "url",
      "address",
    ].includes(field)
  )
    return
  return { key, field }
}

export function referenceField(field: string) {
  switch (field) {
    case "name":
      return "database"
    case "connection":
      return "url"
    case "title":
      return "name"
    default:
      return field
  }
}
