import { getRequest } from "@tanstack/react-start/server"
import { createServerFn } from "@tanstack/react-start"
import {
  appServiceLimitsSchema,
  hostedKinds,
  instanceIdSchema,
  relayInstancePortLeaseSchema,
  relayInstancePortProtocolSchema,
  relayPowerActionSchema,
  relayVolumeIdSchema,
  resourceLimitsInputSchema,
} from "@workspace/contracts"
import { z } from "zod"

import { deleteConfirmationSchema } from "@/lib/delete-confirmation"
import { runOperationPromise } from "@/operations/operation"
import { requireEligibleResourceUser } from "@/server/auth"
import {
  addInstancePort,
  deleteInstanceFor,
  instanceDeploy,
  instanceLimits,
  instancePower,
  instanceRename,
  removeInstancePort,
  updateInstancePort,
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

// A port's fields, as every kind's are asked; its kind refuses what it
// doesn't take, in its own words.
const portNumber = z.number().int().min(1).max(65_535)
const portFields = {
  name: z.string().max(256).optional(),
  protocol: relayInstancePortProtocolSchema.optional(),
  externalPort: portNumber.optional(),
  // A game server's public port its dialog already reserved.
  lease: relayInstancePortLeaseSchema
    .pick({ externalPort: true, id: true })
    .strict()
    .optional(),
}
// One port, named as its kind names it: a game server's allocation ID, an
// App's public port and protocol (`8080-tcp`).
const portName = z.string().min(1).max(64)

/** Adds a port to a game server or an App. */
export const createInstancePort = createServerFn({ method: "POST" })
  .validator(instanceInput.extend({ ...portFields, internalPort: portNumber }))
  .handler(async ({ data }) =>
    runOperationPromise(addInstancePort, data, {
      user: await requireEligibleResourceUser(),
    })
  )

/** Changes one of a game server's or an App's ports. */
export const saveInstancePort = createServerFn({ method: "POST" })
  .validator(
    instanceInput.extend({
      ...portFields,
      internalPort: portNumber.optional(),
      port: portName,
    })
  )
  .handler(async ({ data }) =>
    runOperationPromise(updateInstancePort, data, {
      user: await requireEligibleResourceUser(),
    })
  )

/** Removes one of a game server's or an App's ports. */
export const deleteInstancePort = createServerFn({ method: "POST" })
  .validator(instanceInput.extend({ port: portName }))
  .handler(async ({ data }) =>
    runOperationPromise(removeInstancePort, data, {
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
    deleteInstanceFor(
      { user: await requireEligibleResourceUser() },
      { ...data, headers: getRequest().headers }
    )
  )

/**
 * Where an instance's pages are, from its ID alone, for a URL someone
 * guessed: null when it names nothing the signed-in person may see.
 */
export const findInstancePage = createServerFn({ method: "GET" })
  .validator(z.strictObject({ id: instanceIdSchema }))
  .handler(async ({ data }) => {
    const user = await requireEligibleResourceUser()
    const [{ runAppEffect }, { instancePageEffect }] = await Promise.all([
      import("@/effect/runtime"),
      import("@/server/instance-reads.server"),
    ])
    return runAppEffect("instances.page", instancePageEffect(user, data.id))
  })
