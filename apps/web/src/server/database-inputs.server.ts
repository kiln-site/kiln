import { z } from "zod"

import {
  brickSourceSchema,
  brickVariableValuesSchema,
  instanceAliasSchema,
  newDatabaseNamesShape,
  relayDatabaseNameSchema,
  relayIdSchema,
} from "@workspace/contracts"

import { tagIds } from "@/lib/tags"

// What creating a database accepts, from a page or the CLI. Apart from
// server/databases.ts, whose stubs browsers load at startup, so they don't
// build it; see server/schedule-inputs.server.ts.

export const createDatabaseInputSchema = z.strictObject({
  alias: instanceAliasSchema.optional(),
  ...newDatabaseNamesShape,
  brick: brickSourceSchema,
  variables: brickVariableValuesSchema.optional(),
  // The same for every try of one create, so a retry gets the same ID.
  tagIds: tagIds.optional(),
  idempotencyKey: z.uuid(),
  name: relayDatabaseNameSchema,
  relayId: relayIdSchema,
})
