import { z } from "zod"
import {
  resticS3BucketSchema,
  resticS3RegionSchema,
  appEnvironmentHolds,
} from "@workspace/contracts"

export const destinationInUseMessage =
  "An App already uses this bucket. Choose a separate bucket or remove the existing App first."

const key = z.string().min(1).max(2048).refine(appEnvironmentHolds)

// A destination is selected by ID. Only a driver that understands its kind
// can issue an App environment. Backup credentials never enter this registry.
export const appDestinationSchema = z.strictObject({
  kind: z.literal("s3"),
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
