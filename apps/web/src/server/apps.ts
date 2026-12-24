import { environmentEditsSchema } from "@/lib/shared-values"
import { createServerFn } from "@tanstack/react-start"
import {
  appIdSchema,
  brickInputValueSchema,
  databaseIdSchema,
  relayIdSchema,
} from "@workspace/contracts"
import type { RelayApp } from "@workspace/contracts"
import { z } from "zod"

import { detachAppBrickEffect } from "@/effect/managed-apps"
import { appValueLinks } from "@/effect/value-links"
import { runAppEffect } from "@/effect/runtime"
import { appMountChangesSchema } from "@/lib/app-mount-changes"
import type { AccessPermission } from "@/lib/permissions"
import { appRegistryLoginIdsSchema } from "@/lib/registry-logins"
import {
  appConfigPatchSchema,
  authorizedAppFor,
  changeAppConfig,
  changeAppMounts,
  getAppConfigHandler,
  getAppDirectoryHandler,
  getAppOwnerHandler,
  publishAppChange,
} from "@/server/app-access"
import { requireEligibleResourceUser } from "@/server/auth"
import { resourceOperation } from "@/server/resource-operation.server"
import { createAppFor, failureMessage } from "@/server/app-create.server"
import { createAppInputSchema } from "@/server/app-inputs.server"
import { connectDatabase } from "@/server/database-connections.server"
import { runOperationPromise } from "@/operations/operation"

const appInputSchema = z.strictObject({
  appId: appIdSchema,
  relayId: relayIdSchema,
})
// What a page may change of an App's configuration. Its ports change one at
// a time, as every kind's do (`saveInstancePort` and the rest), so a list of
// them is refused here.
const appConfigInputSchema = appInputSchema.extend({
  environmentEdits: environmentEditsSchema.optional(),
  config: appConfigPatchSchema.omit({ ports: true }),
  registryLogins: appRegistryLoginIdsSchema.optional(),
})
const appMountsInputSchema = appInputSchema.extend({
  changes: appMountChangesSchema,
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
  .handler(async ({ data }) => {
    const saved = await getAppConfigHandler(
      await requireEligibleResourceUser(),
      data
    )
    const links = saved.environmentHidden
      ? []
      : await runAppEffect("apps.config.links", appValueLinks(data.appId))
    // One source field can have multiple separately frozen snapshots.
    const counts = new Map<string, number>()
    for (const l of links) {
      const field = l.reference_alias + "." + l.field
      counts.set(field, (counts.get(field) ?? 0) + 1)
    }
    return {
      ...saved,
      environmentLinks: links.map((l) => ({
        name: l.name,
        installed: Boolean(l.installed),
        sourceId: l.source_id,
        revision: Number(l.updated_at),
        field: l.field,
        alias:
          counts.get(l.reference_alias + "." + l.field) === 1
            ? l.reference_alias
            : null,
      })),
    }
  })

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
  .handler(async ({ data }) => {
    const { deployFailure, sourceFailure, ...created } = await createAppFor(
      { user: await requireEligibleResourceUser() },
      data
    )
    return {
      ...created,
      deployError: failureMessage(deployFailure),
      sourceError: failureMessage(sourceFailure),
    }
  })

export const updateAppConfig = createServerFn({ method: "POST" })
  .validator(appConfigInputSchema)
  .handler(async ({ data }) =>
    runOperationPromise(changeAppConfig, data, {
      user: await requireEligibleResourceUser(),
    })
  )

// Adds, changes or removes what the App mounts, a mount at a time, in the
// mounts saved now; changes apply on its next deploy.
export const updateAppMounts = createServerFn({ method: "POST" })
  .validator(appMountsInputSchema)
  .handler(async ({ data }) =>
    runOperationPromise(changeAppMounts, data, {
      user: await requireEligibleResourceUser(),
    })
  )

const appBrickSettingsInputSchema = appInputSchema.extend({
  // Null takes an answer away.
  settings: z.record(z.string().max(64), brickInputValueSchema.nullable()),
})

// The questions its Brick asked when the App was installed, and which can be
// answered again. The answers are part of its environment, so only people
// who can change it see them, and a secret's never leaves the server.
export const getAppBrickSettings = createServerFn({ method: "GET" })
  .validator(appInputSchema)
  .handler(async ({ data }) => {
    const { app } = await authorizedAppFor(
      await requireEligibleResourceUser(),
      data,
      "app.manage"
    )
    const { readAppBrickSettings } =
      await import("@/server/app-brick-settings.server")
    return readAppBrickSettings(app)
  })

const configureBrick = resourceOperation({
  kind: "app",
  id: (input: z.infer<typeof appBrickSettingsInputSchema>) => input.appId,
  name: "app.brick.configure",
  lock: { part: "config" },
  doing: "Changing this App's Brick settings",
  permission: () => "app.manage",
  run: async (user, data, subject) => {
    const { app, relay } = await authorizedAppFor(user, data, "app.manage")
    const { saveAppBrickSettings } =
      await import("@/server/app-brick-settings.server")
    const saved = await saveAppBrickSettings(app, data.settings, subject)
    publishAppChange(relay.id, false)
    return saved
  },
  changed: ({ image, variables }) => image || variables > 0,
  summary: ({ image, variables }) => ({
    fields: image ? ["image"] : [],
    variables,
  }),
})

// Changes apply on its next deploy.
export const updateAppBrickSettings = createServerFn({ method: "POST" })
  .validator(appBrickSettingsInputSchema)
  .handler(async ({ data }) => {
    const { config } = await runOperationPromise(configureBrick, data, {
      user: await requireEligibleResourceUser(),
    })
    return { config }
  })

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
  run: async (user, data, subject) => {
    const { relay } = await authorizedAppFor(user, data, "app.manage")
    await runAppEffect(
      "apps.brick.detach",
      detachAppBrickEffect(relay.id, data.appId, subject)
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
