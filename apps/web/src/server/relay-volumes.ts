import { createServerFn } from "@tanstack/react-start"

import {
  appVolumesInputSchema,
  createVolumeSchema,
  deleteVolumeSchema,
  renameVolumeSchema,
  targetSchema,
} from "@/lib/relay-volume-requests"
import { runOperationPromise } from "@/operations/operation"
import { requireEligibleResourceUser } from "@/server/auth"
import {
  appVolumesFor,
  createVolume,
  deleteVolumeFor,
  relayVolumesFor,
  renameVolume,
} from "@/server/relay-volumes.server"

// The Volumes pages' server functions, over what `relay-volumes.server.ts`
// reads and changes for them and the CLI alike.

export const getRelayVolumes = createServerFn({ method: "GET" })
  .validator(targetSchema)
  .handler(async ({ data }) =>
    relayVolumesFor(await requireEligibleResourceUser(), data.relayId)
  )

export const getAppVolumes = createServerFn({ method: "GET" })
  .validator(appVolumesInputSchema)
  .handler(async ({ data }) =>
    appVolumesFor(await requireEligibleResourceUser(), data)
  )

export const createRelayVolume = createServerFn({ method: "POST" })
  .validator(createVolumeSchema)
  .handler(async ({ data }) =>
    runOperationPromise(createVolume, data, {
      user: await requireEligibleResourceUser(),
    })
  )

export const renameRelayVolume = createServerFn({ method: "POST" })
  .validator(renameVolumeSchema)
  .handler(async ({ data }) =>
    runOperationPromise(renameVolume, data, {
      user: await requireEligibleResourceUser(),
    })
  )

export const deleteRelayVolume = createServerFn({ method: "POST" })
  .validator(deleteVolumeSchema)
  .handler(async ({ data }) =>
    deleteVolumeFor({ user: await requireEligibleResourceUser() }, data)
  )
