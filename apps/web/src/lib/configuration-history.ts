import { z } from "zod"

import {
  formatCpuLimit,
  formatDiskLimit,
  formatMemoryLimit,
} from "@/lib/resource-limits"

export const historySection = z.enum(["name", "limits"])
export type Section = z.infer<typeof historySection>
const value = z.union([z.string(), z.number(), z.null()])
export const fieldsSchema = z.record(z.string(), value)
export type Fields = z.infer<typeof fieldsSchema>
export const changesSchema = z.array(
  z.object({ path: z.string(), before: value, after: value })
)
export type Change = z.infer<typeof changesSchema>[number]

// No limit and an absent App service entry mean the same thing. A slash
// separates a service from a key, and cannot occur in a service name.
export function differences(before: Fields, after: Fields): Change[] {
  return [...new Set([...Object.keys(before), ...Object.keys(after)])]
    .sort()
    .flatMap((path) => {
      const left = before[path] ?? null
      const right = after[path] ?? null
      return left === right ? [] : [{ path, before: left, after: right }]
    })
}

export function applyChanges(fields: Fields, changes: Change[]): Fields {
  return {
    ...fields,
    ...Object.fromEntries(changes.map((change) => [change.path, change.after])),
  }
}

export const sectionLabel = { name: "Display name", limits: "Resource limits" }
export function fieldLabel(path: string) {
  const [field, service] = path.split("/").reverse()
  const label =
    field === "cpuMillis"
      ? "CPU"
      : field === "memoryBytes"
        ? "Memory"
        : field === "diskBytes"
          ? "Disk"
          : "Display name"
  // A Compose service can be named "app" too. A revision contains only
  // edited fields, so a lone service path does not imply a single-service App.
  return service ? `${service} · ${label}` : label
}

export function changeValue(path: string, amount: Change["before"]) {
  if (typeof amount === "string") return amount
  if (path.endsWith("cpuMillis")) return formatCpuLimit(amount)
  return path === "diskBytes"
    ? formatDiskLimit(amount)
    : formatMemoryLimit(amount)
}

export function changeSummary(changes: Change[]) {
  return changes
    .map(
      (c) =>
        `${fieldLabel(c.path)} · ${changeValue(c.path, c.before)} → ${changeValue(c.path, c.after)}`
    )
    .join(", ")
}
