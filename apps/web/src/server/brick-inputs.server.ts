import { z } from "zod"

import {
  brickSourceSchema,
  instanceAliasSchema,
  instanceIdSchema,
  relayCreateInstanceSchema,
  relayIdSchema,
  relayInstanceNameSchema,
  relayUpdateInstanceStartupSchema,
} from "@workspace/contracts"

import { tagIds } from "@/lib/tags"

// What the Brick server functions in server/bricks.ts accept, and the CLI
// with them. Only their validators use these, and the client build drops
// validators, so the stubs browsers load at startup don't build them. Take
// their types from here too; see server/schedule-inputs.server.ts.

const relayInputSchema = z.object({ relayId: relayIdSchema })
export const hearthCreateInstanceInputSchema = relayCreateInstanceSchema
  .omit({ recipeDefinition: true })
  .extend({
    ...relayInputSchema.shape,
    tagIds: tagIds.optional(),
    idempotencyKey: z.uuid(),
    name: relayInstanceNameSchema,
    alias: instanceAliasSchema.optional(),
  })
  .strict()
export const recipeInputSchema = relayInputSchema.extend({
  source: brickSourceSchema,
})
export const instanceInputSchema = relayInputSchema.extend({
  instanceId: instanceIdSchema,
})
export const hearthUpdateInstanceStartupInputSchema =
  relayUpdateInstanceStartupSchema
    .extend(instanceInputSchema.shape)
    .strict()
    .superRefine((value, context) => {
      if (value.recipeDefinition !== undefined) {
        context.addIssue({
          code: "custom",
          message: "Brick definitions are resolved by Hearth",
          path: ["recipeDefinition"],
        })
      }
      if (value.limits !== undefined || value.diskLimitBytes !== undefined) {
        context.addIssue({
          code: "custom",
          message: "Limits are changed on their own",
          path: ["limits"],
        })
      }
    })

// A custom Brick is read by whoever would run it: a Relay, for a game
// server's, and Hearth itself with no Relay named, for an App's or a
// group's, which it turns into what runs.
export const customBrickInputSchema = z.object({
  relayId: relayIdSchema.optional(),
  source: brickSourceSchema,
})
