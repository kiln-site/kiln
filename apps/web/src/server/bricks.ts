import { tagIds } from "@/lib/tags"
import { instanceAliasSchema } from "@workspace/contracts"
import { createServerFn } from "@tanstack/react-start"
import {
  type Brick,
  type BrickRecipe,
  brickIdExceedsRecommendedLength,
  brickSchema,
  redactedBrickInputs,
  brickSourceSchema,
  instanceIdSchema,
  relayCreateInstanceSchema,
  relayInstanceNameSchema,
  relayIdSchema,
  relaySnapshotSchema,
  relayUpdateInstanceStartupSchema,
} from "@workspace/contracts"
import { z } from "zod"

import {
  hasPlatformPermission,
  isPlatformAdmin,
  listUserGrants,
  requireRelayPermission,
} from "@/lib/access-control"
import { grantHasPermission } from "@/lib/permissions"
import type { AccessGrant } from "@/lib/access-control"
import type { AuthenticatedUser } from "@/lib/auth-session"
import { hydrateBrickIcon } from "@/lib/brick-catalog-source.server"
import { listCustomBricksEffect } from "@/effect/custom-bricks"
import type { PersistedRelay } from "@/lib/relay-registry"
import { listPersistedRelays } from "@/lib/relay-registry"
import { listMcJarVersionsEffect } from "@/effect/mcjarfiles"
import { runAppEffect } from "@/effect/runtime"
import { runOperationPromise } from "@/operations/operation"
import { requireEligibleResourceUser } from "@/server/auth"
import { visibleBrickCatalogs } from "@/server/brick-catalogs.server"
import {
  getInstanceStartupHandler,
  loadInstanceRecipe,
  requestRelay,
  requiredRelay,
} from "@/server/bricks.server"
// Server-only: used inside handlers alone, so none of it reaches a page.
import {
  changeInstanceStartup,
  createGameServerFor,
  requireBrickSourcePermission,
  requireRelayProvisionAccess,
  saveCustom,
} from "@/server/game-server-changes.server"
export {
  startupPowerPermission,
  startupResourceLimitsChanged,
  startupConfigurationChanged,
} from "@/lib/startup-permissions"

const brickVersionCatalogSchema = z.object({
  type: z.string().regex(/^[a-z0-9-]+$/u),
  variant: z.string().regex(/^[a-z0-9-]+$/u),
})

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
const recipeInputSchema = relayInputSchema.extend({ source: brickSourceSchema })
const instanceInputSchema = relayInputSchema.extend({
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

export const getBrickCatalog = createServerFn({ method: "GET" }).handler(
  async () => {
    const user = await requireEligibleResourceUser()
    const canAddCustomBrick = hasPlatformPermission(
      user,
      "platform.bricks.add-custom"
    )
    // A game server's: one saved for an App is offered where Apps are.
    const customBricksPromise = canAddCustomBrick
      ? runAppEffect("customBricks.list", listCustomBricksEffect(user.id)).then(
          (bricks) =>
            Promise.all(
              bricks
                .filter((brick) => brick.kind === "game-server")
                .map((brick) => hydrateBrickIcon(brick))
            )
        )
      : Promise.resolve([])
    const catalogsPromise = visibleBrickCatalogs(user)
    const grants = isPlatformAdmin(user) ? [] : await listUserGrants(user.id)
    const candidates = (await listPersistedRelays()).filter(
      (relay) => relay.enabled && canProvisionOnRelay(user, relay, grants)
    )
    const snapshots = await Promise.allSettled(
      candidates.map((relay) => requestRelay(relay, "/v1/snapshot"))
    )
    const relays = candidates.filter((_, index) => {
      const snapshot = snapshots[index]
      return (
        snapshot?.status === "fulfilled" &&
        relaySnapshotSchema.safeParse(snapshot.value).data?.node
          .canProvisionInstances === true
      )
    })
    const catalogs = await catalogsPromise
    const sources = new Set<string>()
    // Game servers', which this lists the Relays for.
    const bricks = catalogs.flatMap((catalog) =>
      catalog.bricks.filter((brick) => {
        if (brick.kind !== "game-server" || sources.has(brick.source)) {
          return false
        }
        sources.add(brick.source)
        return true
      })
    )
    return {
      relays,
      bricks,
      canAddCustomBrick,
      customBricks: await customBricksPromise,
    }
  }
)

export const getBrickIconPresentations = createServerFn({
  method: "GET",
}).handler(async () => {
  const user = await requireEligibleResourceUser()
  const canUseCustomBricks = hasPlatformPermission(
    user,
    "platform.bricks.add-custom"
  )
  const [catalogs, customBricks] = await Promise.all([
    visibleBrickCatalogs(user),
    canUseCustomBricks
      ? runAppEffect("customBricks.list", listCustomBricksEffect(user.id)).then(
          (bricks) =>
            Promise.all(bricks.map((brick) => hydrateBrickIcon(brick)))
        )
      : Promise.resolve([]),
  ])
  const sources = new Set<string>()
  const bricks = catalogs.flatMap((catalog) => catalog.bricks)
  bricks.push(...customBricks)
  const presentations = []
  for (const brick of bricks) {
    if (sources.has(brick.source)) continue
    sources.add(brick.source)
    presentations.push({
      id: brick.metadata.id,
      source: brick.source,
      ...(brick.metadata.color ? { color: brick.metadata.color } : {}),
      ...(brick.iconSvg ? { iconSvg: brick.iconSvg } : {}),
    })
  }
  return presentations
})

export const getBrickVersions = createServerFn({ method: "GET" })
  .validator(brickVersionCatalogSchema)
  .handler(async ({ data }) => {
    await requireEligibleResourceUser()
    return runAppEffect(
      "mcjarfiles.versions",
      listMcJarVersionsEffect(data.type, data.variant)
    )
  })

export const createBrickInstance = createServerFn({ method: "POST" })
  .validator(hearthCreateInstanceInputSchema)
  .handler(async ({ data }) =>
    createGameServerFor({ user: await requireEligibleResourceUser() }, data)
  )

export const getInstanceRecipe = createServerFn({ method: "GET" })
  .validator(instanceInputSchema)
  .handler(async ({ data }) => {
    const user = await requireEligibleResourceUser()
    const relay = await requiredRelay(data.relayId)
    await requireRelayPermission({
      user,
      relayId: relay.id,
      permission: "instance.configuration.read",
      instanceId: data.instanceId,
    })
    const snapshot = relaySnapshotSchema.parse(
      await requestRelay(relay, "/v1/snapshot")
    )
    const instance = snapshot.instances.find(
      (candidate) => candidate.id === data.instanceId
    )
    if (!instance) throw new Error("Instance not found")
    const recipe = await loadInstanceRecipe(relay, instance)
    return {
      content: JSON.stringify(recipePreview(recipe.brick), null, 2),
      name: recipe.brick.metadata.name,
      sourceUrl: externalRecipeUrl(recipe.brickSource),
    }
  })

export const getInstanceStartup = createServerFn({ method: "GET" })
  .validator(instanceInputSchema)
  .handler(async ({ data }) =>
    getInstanceStartupHandler(await requireEligibleResourceUser(), data)
  )

export const updateInstanceStartup = createServerFn({ method: "POST" })
  .validator(hearthUpdateInstanceStartupInputSchema)
  .handler(async ({ data }) =>
    runOperationPromise(changeInstanceStartup, data, {
      user: await requireEligibleResourceUser(),
    })
  )

function recipePreview(brick: z.infer<typeof brickSchema>) {
  const { iconSvg: _iconSvg, ...recipe } = brick
  return {
    ...recipe,
    ...(recipe.inputs ? { inputs: redactedBrickInputs(recipe.inputs) } : {}),
  }
}

function externalRecipeUrl(source: string) {
  const protocol = new URL(source).protocol
  return protocol === "http:" || protocol === "https:" ? source : null
}

export const loadBrickRecipe = createServerFn({ method: "POST" })
  .validator(recipeInputSchema)
  .handler(async ({ data }) => {
    const user = await requireEligibleResourceUser()
    requireBrickSourcePermission(user, "platform.bricks.add-custom")
    const relay = await requiredRelay(data.relayId)
    await requireRelayProvisionAccess(user, relay)
    const { brick } = parseImportedBrickFromRelay(
      await requestRelay(
        relay,
        `/v1/bricks/recipe?source=${encodeURIComponent(data.source)}`
      )
    )
    return hydrateBrickIcon(brick)
  })

export const saveCustomBrick = createServerFn({ method: "POST" })
  .validator(customBrickInputSchema)
  .handler(async ({ data }) =>
    runOperationPromise(saveCustom, data, {
      user: await requireEligibleResourceUser(),
    })
  )

export function parseImportedBrickFromRelay(value: unknown): {
  brick: Brick
  brickIdExceedsRecommendation: boolean
} {
  const brick = brickSchema.parse(value)
  return {
    brick,
    brickIdExceedsRecommendation: brickIdExceedsRecommendedLength(
      brick.metadata.id
    ),
  }
}

function canProvisionOnRelay(
  user: AuthenticatedUser,
  relay: PersistedRelay,
  grants: readonly AccessGrant[]
): boolean {
  return (
    isPlatformAdmin(user) ||
    grants.some(
      (grant) =>
        grant.relayId === relay.id &&
        grant.resourceType === "relay" &&
        grantHasPermission(grant, "instance.create")
    )
  )
}

export function isBrickSourceChange(
  existingSource: string | null | undefined,
  submittedSource: string | undefined
): submittedSource is string {
  return submittedSource !== undefined && submittedSource !== existingSource
}

export function brickRecipeDefinition(brick: Brick): BrickRecipe {
  const { iconSvg: _iconSvg, source: _source, ...definition } = brick
  return definition
}
