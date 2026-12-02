import { createServerFn } from "@tanstack/react-start"
import {
  appIdSchema,
  appNameSchema,
  brickSourceSchema,
  brickVariableValuesSchema,
  databaseIdSchema,
  newDatabaseNamesShape,
  relayVolumeIdSchema,
  relayDatabaseNameSchema,
  relayIdSchema,
} from "@workspace/contracts"
import type { RelayApp } from "@workspace/contracts"
import { z } from "zod"

import { detachAppBrickEffect } from "@/effect/managed-apps"
import { runAppEffect } from "@/effect/runtime"
import { requireRelayPermission } from "@/lib/access-control"
import { appOwnsVolume } from "@/lib/app-volumes"
import type { AuthenticatedUser } from "@/lib/auth-session"
import type { AccessPermission } from "@/lib/permissions"
import type { PersistedRelay } from "@/lib/relay-registry"
import { deleteConfirmationSchema } from "@/lib/delete-confirmation"
import { requireDeleteConfirmation } from "@/lib/delete-confirmation.server"
import {
  awaitResourceDeletion,
  requestResourceDeletion,
} from "@/lib/resource-deletion.server"
import { publishRealtimeChange } from "@/lib/realtime-source.server"
import {
  appConfigPatchSchema,
  authorizedApp,
  authorizedAppFor,
  getAppConfigHandler,
  getAppDirectoryHandler,
  getAppOwnerHandler,
  publishAppChange,
  updateAppConfigHandler,
} from "@/server/app-access"
import { readRelayVolumes } from "@/server/app-backups.server"
import { requireEligibleResourceUser } from "@/server/auth"
import { resourceOperation } from "@/server/resource-operation.server"
import { createAppFor } from "@/server/app-create.server"
import { connectDatabase } from "@/server/database-connections.server"
import { runOperationPromise } from "@/operations/operation"

const appInputSchema = z.strictObject({
  appId: appIdSchema,
  relayId: relayIdSchema,
})
const createAppInputSchema = z.strictObject({
  // The App Brick it is installed from, and its answers.
  brick: brickSourceSchema,
  // A database to connect it to from the start, a new one or one on its
  // Relay, whose credentials go in its environment.
  database: z
    .discriminatedUnion("kind", [
      z.strictObject({
        ...newDatabaseNamesShape,
        brick: brickSourceSchema,
        kind: z.literal("new"),
        variables: brickVariableValuesSchema.optional(),
        name: relayDatabaseNameSchema,
      }),
      z.strictObject({ id: databaseIdSchema, kind: z.literal("existing") }),
    ])
    .optional(),
  idempotencyKey: z.uuid(),
  name: appNameSchema,
  relayId: relayIdSchema,
  variables: brickVariableValuesSchema.optional(),
})
const appConfigInputSchema = appInputSchema.extend({
  config: appConfigPatchSchema,
})
const appNetworkInputSchema = appInputSchema.extend({
  connected: z.boolean(),
  databaseId: databaseIdSchema,
})

type AppInventoryStatus = "available" | "missing" | "unavailable"
export type AppListItem = RelayApp & {
  createdAt: string
  inventoryStatus: AppInventoryStatus
  name: string
  permissions: Array<AccessPermission>
  relayId: string
  relayName: string
}

export const getAppDirectory = createServerFn({ method: "GET" }).handler(
  async () => getAppDirectoryHandler(await requireEligibleResourceUser())
)

// The app's configuration. Its environment and the files it mounts carry
// secrets, so only people who can change the app see them.
export const getAppConfig = createServerFn({ method: "GET" })
  .validator(appInputSchema)
  .handler(async ({ data }) =>
    getAppConfigHandler(await requireEligibleResourceUser(), data)
  )

// Who created the app, for its Info rail. Their email only for those who can
// read the Relay's people.
export const getAppOwner = createServerFn({ method: "GET" })
  .validator(appInputSchema)
  .handler(async ({ data }) =>
    getAppOwnerHandler(await requireEligibleResourceUser(), data)
  )

// The Bricks an App can be installed from, for whoever is asked which.
export const getAppBricks = createServerFn({ method: "GET" }).handler(
  async () => {
    const user = await requireEligibleResourceUser()
    const { offeredAppBricks } = await import("@/server/app-bricks.server")
    return offeredAppBricks(user)
  }
)

export const createApp = createServerFn({ method: "POST" })
  .validator(createAppInputSchema)
  .handler(async ({ data }) =>
    createAppFor(await requireEligibleResourceUser(), data)
  )

// A host mount it adds also needs relay.files.write, which the run checks.
const changeAppConfig = resourceOperation({
  kind: "app",
  id: (input: z.infer<typeof appConfigInputSchema>) => input.appId,
  name: "app.config.update",
  lock: { part: "config" },
  doing: "Changing this App's configuration",
  permission: () => "app.manage",
  run: async (user, data) => {
    const config = await updateAppConfigHandler(user, data)
    publishAppChange(data.relayId, false)
    // Which volumes the app uses shows on the Relay's Volumes page.
    if (data.config.mounts) publishRelayVolumesChange(data.relayId)
    return { config }
  },
})

export const updateAppConfig = createServerFn({ method: "POST" })
  .validator(appConfigInputSchema)
  .handler(async ({ data }) =>
    runOperationPromise(changeAppConfig, data, {
      user: await requireEligibleResourceUser(),
    })
  )

// Stops the App following its Brick: it stays as it is, every part of it
// becomes its owner's to change, and it is offered no more of the Brick's
// revisions. There is no following it again.
const detachBrick = resourceOperation({
  kind: "app",
  id: (input: z.infer<typeof appInputSchema>) => input.appId,
  name: "app.brick.detach",
  lock: { part: "config" },
  doing: "Detaching this App from its Brick",
  permission: () => "app.manage",
  run: async (user, data) => {
    const { relay } = await authorizedAppFor(user, data, "app.manage")
    await runAppEffect(
      "apps.brick.detach",
      detachAppBrickEffect(relay.id, data.appId)
    )
    // A revision it was told of is no longer its to take.
    const { settleInstanceBrickNotificationsEffect } =
      await import("@/lib/instance-updates.server")
    await runAppEffect(
      "apps.brick.detach.settle",
      settleInstanceBrickNotificationsEffect(data.appId)
    )
    publishAppChange(relay.id, false)
    return { detached: true as const }
  },
})

export const detachAppBrick = createServerFn({ method: "POST" })
  .validator(appInputSchema)
  .handler(async ({ data }) =>
    runOperationPromise(detachBrick, data, {
      user: await requireEligibleResourceUser(),
    })
  )

// Connects the app to a database or disconnects it, now and on later
// deployments. The Relay keeps the connection; connecting or disconnecting
// a database also needs that database's network permission. It's the same
// change as from the database's end.
export const updateAppNetwork = createServerFn({ method: "POST" })
  .validator(appNetworkInputSchema)
  .handler(async ({ data }) =>
    runOperationPromise(
      connectDatabase,
      {
        connected: data.connected,
        databaseId: data.databaseId,
        member: { id: data.appId, kind: "app" },
        relayId: data.relayId,
      },
      { user: await requireEligibleResourceUser() }
    )
  )

// Deleting volumes with an App takes what deleting each alone does, and
// only volumes nothing else uses: one another App names or mounts stays.
async function requireOwnVolumes(
  user: AuthenticatedUser,
  relay: PersistedRelay,
  appId: string,
  volumeIds: ReadonlyArray<string>
): Promise<void> {
  await requireRelayPermission({
    permission: "relay.configure",
    relayId: relay.id,
    user,
  })
  const listing = await readRelayVolumes(relay, user.id)
  if (!listing.protection.ready) {
    throw new Error(
      "The Relay doesn't know yet which Apps use these volumes; delete them from Volumes once it does"
    )
  }
  for (const volumeId of volumeIds) {
    const volume = listing.volumes.find(({ id }) => id === volumeId)
    if (!volume || !appOwnsVolume(volume, appId)) {
      throw new Error(
        `${volume?.name ?? "A volume"} isn't this App's alone, so it can't be deleted with it`
      )
    }
  }
}

export const deleteApp = createServerFn({ method: "POST" })
  .validator(
    appInputSchema.extend(deleteConfirmationSchema.shape).extend({
      // Volumes to delete with it, of those only it uses.
      volumeIds: z.array(relayVolumeIdSchema).max(32).default([]),
    })
  )
  .handler(async ({ data }) => {
    const { app, relay, user } = await authorizedApp(data, "app.delete")
    await requireDeleteConfirmation({
      confirmation: data.confirmation,
      name: app.name,
      password: data.password,
      user,
    })
    if (data.volumeIds.length > 0) {
      await requireOwnVolumes(user, relay, data.appId, data.volumeIds)
    }
    // Frozen, then deleted, as one operation that goes on in the
    // background if it outlasts this request. Nothing is backed up first:
    // what an App keeps is on its volumes, which stay unless named here:
    // those are deleted once the App is gone, each as deleting it from
    // Volumes does.
    const deletion = await requestResourceDeletion({
      finalBackup: false,
      kind: "app",
      relayId: relay.id,
      resourceId: data.appId,
      storageId: null,
      user,
      volumeIds: data.volumeIds,
    })
    await awaitResourceDeletion(deletion)
    return { deleted: true }
  })

function publishRelayVolumesChange(relayId: string): void {
  publishRealtimeChange({
    audience: { kind: "relays", relayIds: [relayId] },
    scope: { relayId },
    topics: ["relay-volumes"],
    type: "hearth.invalidate",
  })
}
