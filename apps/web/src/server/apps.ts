import { tagIds } from "@/lib/tags"
import { environmentEditsSchema } from "@/lib/shared-values"
import { sourceSelections, variableName } from "@/lib/shared-values"
import { instanceAliasSchema } from "@workspace/contracts"
import { createServerFn } from "@tanstack/react-start"
import {
  appIdSchema,
  appNameSchema,
  appRepositoryPathSchema,
  brickSourceSchema,
  brickVariableValuesSchema,
  databaseIdSchema,
  MAXIMUM_APP_FILE_LENGTH,
  githubBranchNameSchema,
  githubRepositoryNameSchema,
  newDatabaseNamesShape,
  relayDatabaseNameSchema,
  relayIdSchema,
} from "@workspace/contracts"
import type { RelayApp } from "@workspace/contracts"
import { z } from "zod"

import { detachAppBrickEffect } from "@/effect/managed-apps"
import { appValueLinks } from "@/effect/value-links"
import { runAppEffect } from "@/effect/runtime"
import { appMountChangesSchema } from "@/lib/app-mount-changes"
import type { AccessPermission } from "@/lib/permissions"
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
import { connectDatabase } from "@/server/database-connections.server"
import { runOperationPromise } from "@/operations/operation"

const appInputSchema = z.strictObject({
  appId: appIdSchema,
  relayId: relayIdSchema,
})
export const createAppInputSchema = z.strictObject({
  references: sourceSelections.optional(),
  sharedVariables: z
    .array(z.strictObject({ name: variableName, sourceId: z.uuid() }))
    .max(1024)
    .optional(),
  alias: instanceAliasSchema.optional(),
  // The App Brick it is installed from, and its answers.
  brick: brickSourceSchema,
  deploy: z.boolean().optional(),
  // A database to connect it to from the start, a new one or one on its
  // Relay, whose credentials go in its environment.
  database: z
    .discriminatedUnion("kind", [
      z.strictObject({
        ...newDatabaseNamesShape,
        alias: instanceAliasSchema.optional(),
        brick: brickSourceSchema,
        kind: z.literal("new"),
        variables: brickVariableValuesSchema.optional(),
        // The App's own when left out.
        name: relayDatabaseNameSchema.optional(),
      }),
      z.strictObject({ id: databaseIdSchema, kind: z.literal("existing") }),
    ])
    .optional(),
  tagIds: tagIds.optional(),
  idempotencyKey: z.uuid(),
  name: appNameSchema,
  relayId: relayIdSchema,
  // Where the file its Brick builds is: a repository branch, or the file.
  source: z
    .discriminatedUnion("kind", [
      z.strictObject({
        autoDeploy: z.boolean().optional(),
        branch: githubBranchNameSchema.optional(),
        connectionId: z.uuid().optional(),
        kind: z.literal("repository"),
        path: appRepositoryPathSchema.optional(),
        repository: githubRepositoryNameSchema,
      }),
      z.strictObject({
        content: z.string().min(1).max(MAXIMUM_APP_FILE_LENGTH),
        kind: z.literal("file"),
      }),
    ])
    .optional(),
  variables: brickVariableValuesSchema.optional(),
})
// What a page may change of an App's configuration. Its ports change one at
// a time, as every kind's do (`saveInstancePort` and the rest), so a list of
// them is refused here.
const appConfigInputSchema = appInputSchema.extend({
  environmentEdits: environmentEditsSchema.optional(),
  config: appConfigPatchSchema.omit({ ports: true }),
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
