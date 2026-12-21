import { z } from "zod"
import { appEnvironmentHolds } from "@workspace/contracts/app-environment"
import {
  resticS3BucketSchema,
  resticS3RegionSchema,
} from "@workspace/contracts/backups"
import { instanceIdSchema } from "@workspace/contracts/instance-id"
import { storagePathSchema } from "@workspace/contracts/storage-grants"

export const destinationInUseMessage =
  "This storage path overlaps an existing App or backup destination. Choose a separate prefix or bucket."

const key = z.string().min(1).max(2048).refine(appEnvironmentHolds)

// A destination is selected by ID. Only a driver that understands its kind
// can issue an App environment. Backup credentials never enter this registry.
export const defaultAppStorageRoot = "kiln/storage"
// Explicit IDs never expand. "account" and "platform" follow the installing
// user's Relay permissions, which the App install and move operations check.
export const relayScopeSchema = z.union([
  z.literal("account"),
  z.literal("platform"),
  z
    .array(instanceIdSchema)
    .min(1)
    .transform((ids) => [...new Set(ids)].sort()),
])
export type RelayScope = z.infer<typeof relayScopeSchema>
export function includesRelay(scope: RelayScope, relayId: string) {
  return !Array.isArray(scope) || scope.includes(relayId)
}

export const appDestinationSchema = z.strictObject({
  kind: z.literal("s3"),
  relayScope: relayScopeSchema,
  objectPrefix: storagePathSchema.max(190).default(defaultAppStorageRoot),
  name: z.string().trim().min(1).max(100),
  endpoint: z.string().trim().min(1).max(2048),
  bucket: resticS3BucketSchema,
  region: resticS3RegionSchema,
  accessKeyId: key.max(512),
  secretAccessKey: key,
  forcePathStyle: z.boolean(),
  allowPrivateNetwork: z.boolean(),
})
export type Destination = z.infer<typeof appDestinationSchema>
