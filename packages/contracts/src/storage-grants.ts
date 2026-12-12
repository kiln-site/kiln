import { z } from "zod"
import { backupS3CredentialSchema } from "./backups.js"
import { instanceIdSchema } from "./instance-id.js"

export const storagePathSchema = z
  .string()
  .max(256)
  .regex(
    /^[a-zA-Z0-9_-][a-zA-Z0-9._-]*(?:\/[a-zA-Z0-9_-][a-zA-Z0-9._-]*)*$/u,
    "Use path segments with letters, digits, dots, dashes or underscores."
  )

const revisionSchema = z
  .string()
  .regex(/^(0|[1-9][0-9]{0,19})$/u)
  .refine((value) => value.length < 20 || value <= "18446744073709551615")
export const relayStorageReplySchema = z.strictObject({
  revision: revisionSchema,
  status: z.enum(["applied", "superseded"]),
})
export type RelayStorageReply = z.infer<typeof relayStorageReplySchema>

// A complete replacement for one authenticated Hearth. Only referenced
// providers travel to the Relay. An empty replacement revokes every grant.
export const relayStorageSyncSchema = z
  .strictObject({
    revision: revisionSchema,
    destinations: z.array(
      backupS3CredentialSchema.extend({
        id: instanceIdSchema,
        kind: z.literal("s3"),
      })
    ),
    grants: z.array(
      z.strictObject({
        appId: instanceIdSchema,
        destinationId: instanceIdSchema,
        secret: z.string().regex(/^[a-f0-9]{64}$/u),
        path: storagePathSchema,
        readOnly: z.boolean(),
      })
    ),
  })
  .refine(({ revision, destinations, grants }) => {
    if (revision === "0" && grants.length) return false
    const ids = new Set(destinations.map((d) => d.id))
    return (
      ids.size === destinations.length &&
      new Set(grants.map((g) => g.appId)).size === grants.length &&
      grants.every((g) => ids.has(g.destinationId)) &&
      new Set(grants.map((g) => g.destinationId)).size === ids.size
    )
  })
export type RelayStorageSync = z.infer<typeof relayStorageSyncSchema>
