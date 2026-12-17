import { z } from "zod"

// Scheduled cleanups can narrow the Relay's policy, never opt into
// deleting unknown images or bypassing the cache and image safeguards.
export const dockerCleanupSelectionSchema = z
  .strictObject({
    managedImages: z.boolean(),
    appImages: z.boolean(),
    buildCache: z.boolean(),
    minUsedPercent: z.number().int().min(1).max(100).optional(),
  })
  .refine(
    ({ managedImages, appImages, buildCache }) =>
      managedImages || appImages || buildCache,
    "Choose at least one item to clean up."
  )

export type DockerCleanupSelection = z.infer<
  typeof dockerCleanupSelectionSchema
>
