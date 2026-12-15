import { instanceIdSchema } from "@workspace/contracts"
import { z } from "zod"

export const tagName = z
  .string()
  .trim()
  .min(1)
  .max(48)
  .regex(
    /^[\p{L}\p{N}][\p{L}\p{N} ._:-]*$/u,
    "Use letters, numbers, spaces, dots, dashes, underscores or colons."
  )
export const tagIds = z.array(z.uuid()).max(64)
const subjects = z
  .array(z.union([instanceIdSchema, z.uuid()]))
  .min(1)
  .max(256)
export const tagChange = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("create"), name: tagName }),
  z.strictObject({
    action: z.literal("edit"),
    id: z.uuid(),
    name: tagName,
  }),
  z.strictObject({ action: z.literal("delete"), id: z.uuid() }),
  z.strictObject({
    action: z.literal("assign"),
    subjects,
    add: tagIds,
    remove: tagIds,
  }),
])
export type TagChange = z.infer<typeof tagChange>

// Membership is shared. Each action chooses which kinds it can handle.
export function resourceMembers<
  T extends { kind: import("@workspace/contracts").InstanceKind },
>(tag: { members: T[] }) {
  return tag.members.filter(
    (m): m is Exclude<T, { kind: "relay" | "tunnel" }> =>
      m.kind !== "relay" && m.kind !== "tunnel"
  )
}
