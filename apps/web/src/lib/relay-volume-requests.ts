import {
  appIdSchema,
  instanceIdSchema,
  relayIdSchema,
  relayVolumeIdSchema,
  relayVolumeNameSchema,
} from "@workspace/contracts"
import { z } from "zod"

import { deleteConfirmationSchema } from "@/lib/delete-confirmation"

// What a Relay's volumes are asked for and changed with, by its Volumes
// page, an App's, and the CLI alike.

export const targetSchema = z.object({ relayId: relayIdSchema })
export const volumeSchema = targetSchema.extend({
  volumeId: relayVolumeIdSchema,
})
export const appVolumesInputSchema = targetSchema.extend({ appId: appIdSchema })
export const createVolumeSchema = targetSchema.extend({
  name: relayVolumeNameSchema,
})
export const renameVolumeSchema = volumeSchema.extend({
  name: relayVolumeNameSchema,
})
export const deleteVolumeSchema = volumeSchema
  .extend(deleteConfirmationSchema.shape)
  .extend({
    createBackup: z.boolean().default(true),
    storageId: instanceIdSchema.nullable(),
  })
