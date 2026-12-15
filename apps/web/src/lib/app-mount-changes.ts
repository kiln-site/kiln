import {
  appMountSchema,
  appMountSourceSchema,
  relayVolumeNameSchema,
} from "@workspace/contracts"
import { z } from "zod"

// One change to what an App mounts: a mount added, changed or removed, as
// its page and the CLI ask for one. Each is made in the mounts saved when
// it is, so a mount someone else saved meanwhile is kept.

/**
 * One mount, by its ID, as the App page names it, or by where it is
 * mounted, as a Kiln file and the CLI do. Left out, `service` names the one
 * mount at that path, in whichever service it is.
 */
export const appMountNameSchema = z.union([
  z.strictObject({ id: appMountSchema.shape.id }),
  z.strictObject({
    service: appMountSchema.shape.service.optional(),
    target: appMountSchema.shape.target,
  }),
])

/**
 * What a mount mounts, or a new volume made for it with this name. `key`
 * names the making: asked again with the same key, as a save tried again
 * after a failure is, it finds the volume it made rather than making
 * another.
 */
export const appMountSourceInputSchema = z.discriminatedUnion("type", [
  ...appMountSourceSchema.options,
  z.strictObject({
    key: z.string().regex(/^[a-z0-9]{8,32}$/u),
    name: relayVolumeNameSchema,
    type: z.literal("new-volume"),
  }),
])

export const appMountChangeSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("add"),
    mount: z.strictObject({
      // Given one by the save when left out.
      id: appMountSchema.shape.id.optional(),
      readOnly: appMountSchema.shape.readOnly,
      service: appMountSchema.shape.service,
      source: appMountSourceInputSchema,
      target: appMountSchema.shape.target,
    }),
  }),
  // What it leaves out stays as it is.
  z.strictObject({
    kind: z.literal("update"),
    named: appMountNameSchema,
    readOnly: appMountSchema.shape.readOnly.optional(),
    service: appMountSchema.shape.service.optional(),
    source: appMountSourceInputSchema.optional(),
    target: appMountSchema.shape.target.optional(),
  }),
  // Unmounted; a volume it mounted stays, with what it holds.
  z.strictObject({ kind: z.literal("remove"), named: appMountNameSchema }),
])

/** Changes made together, in order, as one save. */
export const appMountChangesSchema = z
  .array(appMountChangeSchema)
  .min(1)
  .max(32)

export type AppMountName = z.infer<typeof appMountNameSchema>
export type AppMountSourceInput = z.infer<typeof appMountSourceInputSchema>
export type AppMountChange = z.infer<typeof appMountChangeSchema>
