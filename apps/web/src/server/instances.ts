import { createServerFn } from "@tanstack/react-start"
import {
  appServiceLimitsSchema,
  instanceIdSchema,
  relayPowerActionSchema,
  resourceLimitsInputSchema,
} from "@workspace/contracts"
import { z } from "zod"

import { runOperationPromise } from "@/operations/operation"
import { requireEligibleResourceUser } from "@/server/auth"
import {
  instanceDeploy,
  instanceLimits,
  instancePower,
  instanceRename,
} from "@/server/instance-verbs.server"

// What every instance can be asked to do, for every kind: each takes the
// instance's ID alone and answers with the instance as it is now, under its
// kind (`kind`), as far as whoever asked may see it.

const instanceInput = z.strictObject({ id: instanceIdSchema })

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
