import { createServerFn } from "@tanstack/react-start"
import {
  appServiceLimitsSchema,
  hostedKinds,
  instanceIdSchema,
  relayPowerActionSchema,
  relayVolumeIdSchema,
  resourceLimitsInputSchema,
} from "@workspace/contracts"
import { z } from "zod"

import { deleteConfirmationSchema } from "@/lib/delete-confirmation"
import { runOperationPromise } from "@/operations/operation"
import { requireEligibleResourceUser } from "@/server/auth"
import {
  deleteInstanceFor,
  instanceDeploy,
  instanceLimits,
  instancePower,
  instanceRename,
} from "@/server/instance-verbs.server"

// What every instance can be asked to do, for every kind: each takes the
// instance a page shows and answers with it as it is now, under its kind
// (`kind`), as far as whoever asked may see it.

// The instance a page shows: its ID, with its kind and the Relay it is on,
// which the operation checks against the directory before anything changes.
const instanceInput = z.strictObject({
  id: instanceIdSchema,
  kind: z.enum([...hostedKinds, "gateway"]),
  relayId: instanceIdSchema.nullable(),
})

/** Starts, stops, restarts or kills an instance. */
export const powerInstance = createServerFn({ method: "POST" })
  .validator(instanceInput.extend({ action: relayPowerActionSchema }))
  .handler(async ({ data }) =>
    runOperationPromise(instancePower, data, {
      user: await requireEligibleResourceUser(),
    })
  )

/** Deploys an instance again as it is set up. */
export const deployInstance = createServerFn({ method: "POST" })
  .validator(instanceInput.extend({ noCache: z.boolean().optional() }))
  .handler(async ({ data }) =>
    runOperationPromise(instanceDeploy, data, {
      user: await requireEligibleResourceUser(),
    })
  )

/**
 * Changes an instance's resource limits, as its kind takes them: a game
 * server's or a database's own, or each of an App's services'.
 */
export const saveInstanceLimits = createServerFn({ method: "POST" })
  .validator(
    z.union([
      instanceInput.extend({ limits: resourceLimitsInputSchema }),
      instanceInput.extend({ serviceLimits: appServiceLimitsSchema }),
    ])
  )
  .handler(async ({ data }) =>
    runOperationPromise(instanceLimits, data, {
      user: await requireEligibleResourceUser(),
    })
  )

/** Renames an instance. Its kind says what a name may be. */
export const renameInstance = createServerFn({ method: "POST" })
  .validator(instanceInput.extend({ name: z.string().max(256) }))
  .handler(async ({ data }) =>
    runOperationPromise(instanceRename, data, {
      user: await requireEligibleResourceUser(),
    })
  )

/**
 * Deletes a game server, an App or a database, once its name is typed and
 * the account password given, and waits a while for it: a final backup
 * first where its kind takes one and it's asked for, and for an App the
 * volumes only it uses that are named.
 */
export const deleteInstance = createServerFn({ method: "POST" })
  .validator(
    instanceInput.extend(deleteConfirmationSchema.shape).extend({
      // Said every time: a final backup asked of a kind or an instance that
      // has none is refused, never skipped.
      createBackup: z.boolean(),
      storageId: instanceIdSchema.nullable().default(null),
      volumeIds: z.array(relayVolumeIdSchema).max(32).default([]),
    })
  )
  .handler(async ({ data }) =>
    deleteInstanceFor({ user: await requireEligibleResourceUser() }, data)
  )
