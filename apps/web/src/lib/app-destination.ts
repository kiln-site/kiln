import { z } from "zod"
import {
  resticS3BucketSchema,
  resticS3RegionSchema,
  appEnvironmentHolds,
  storagePathSchema,
  instanceIdSchema,
} from "@workspace/contracts"

export const destinationInUseMessage =
  "This storage path overlaps an existing App or backup destination. Choose a separate prefix or bucket."

const key = z.string().min(1).max(2048).refine(appEnvironmentHolds)

// A destination is selected by ID. Only a driver that understands its kind
// can issue an App environment. Backup credentials never enter this registry.
export const defaultAppStorageRoot = "kiln/storage"
export const appDestinationSchema = z.strictObject({
  kind: z.literal("s3"),
  relayId: instanceIdSchema,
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
