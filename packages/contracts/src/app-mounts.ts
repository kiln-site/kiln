import { z } from "zod"

import { appServiceNameSchema } from "./app-keys.js"
import { relayVolumeIdSchema } from "./relay-volumes.js"

const appContainerPathSchema = z
  .string()
  .max(512)
  .regex(/^\/[^\0:]*$/u, "Use an absolute path inside the container")

// The largest file an app can mount from its config.
export const APP_MOUNT_FILE_MAX_LENGTH = 100_000

// What an app mounts into its containers, which keep nothing else across
// deploys: one of the Relay's named volumes, a path on the node, or a file
// kept in the config.
export const appMountSourceSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("volume"), volumeId: relayVolumeIdSchema }),
  z.strictObject({
    path: z
      .string()
      .max(1_024)
      .regex(/^\/[^\0]*$/u, "Use an absolute path on the node"),
    type: z.literal("host"),
  }),
  z.strictObject({
    content: z.string().max(APP_MOUNT_FILE_MAX_LENGTH),
    template: z.boolean().optional(),
    type: z.literal("file"),
  }),
])

export const appMountSchema = z.strictObject({
  // Stable across edits; a file mount is kept on the Relay under it.
  id: z.string().regex(/^[a-z0-9]{8,32}$/u),
  readOnly: z.boolean(),
  // The Compose service it's mounted in, or null for every service and for
  // an image's or Dockerfile's one container.
  service: appServiceNameSchema.nullable(),
  source: appMountSourceSchema,
  target: appContainerPathSchema,
})

export const appMountsSchema = z
  .array(appMountSchema)
  .max(32)
  .refine(
    (mounts) =>
      new Set(mounts.map((mount) => mount.id)).size === mounts.length &&
      new Set(mounts.map((mount) => `${mount.service ?? ""}:${mount.target}`))
        .size === mounts.length,
    "Mount each path once"
  )
export type AppMount = z.infer<typeof appMountSchema>
export type AppMountSource = z.infer<typeof appMountSourceSchema>

// The name a file mount has on the node, which says which version of it a
// container has. It only tells versions apart, so a small hash will do; a
// mount's ID has no dash, which sets one with this name apart from one
// deployed before files carried it.
export function appMountFileName(mountId: string, content: string): string {
  let low = 0xdeadbeef
  let high = 0x41c6ce57
  for (let index = 0; index < content.length; index += 1) {
    const code = content.charCodeAt(index)
    low = Math.imul(low ^ code, 2_654_435_761)
    high = Math.imul(high ^ code, 1_597_334_677)
  }
  return `${mountId}-${(low >>> 0).toString(36)}${(high >>> 0).toString(36)}`
}
