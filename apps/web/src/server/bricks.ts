import { createServerFn } from "@tanstack/react-start"
import { Effect } from "effect"
import {
  type Brick,
  type BrickRecipe,
  appBrickProblem,
  brickIdExceedsRecommendedLength,
  groupBrickProblem,
  brickSchema,
  redactedBrickInputs,
  brickSourceSchema,
  instanceIdSchema,
  relayCreateInstanceSchema,
  relayInstanceNameSchema,
  relayInstanceSchema,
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
import {
  instanceScope,
  resolveScopeAuthorization,
} from "@/lib/scope-authorization.server"
import { grantHasPermission } from "@/lib/permissions"
import type { AccessGrant } from "@/lib/access-control"
import type { AuthenticatedUser } from "@/lib/auth-session"
import {
  hydrateBrickIcon,
  loadBrickSource,
  resolveBrickLink,
} from "@/lib/brick-catalog-source.server"
import {
  listCustomBricksEffect,
  saveCustomBrickEffect,
} from "@/effect/custom-bricks"
import type { PersistedRelay } from "@/lib/relay-registry"
import { listPersistedRelays } from "@/lib/relay-registry"
import { listMcJarVersionsEffect } from "@/effect/mcjarfiles"
import { provisionServer } from "@/lib/server-provisioning.server"
import { asServerDeployment } from "@/lib/server-deployments.server"
import { InvalidRequestError, PermissionDeniedError } from "@/effect/errors"
import { runAppEffect } from "@/effect/runtime"
import { promiseEffect } from "@/effect/promise"
import { reserveServerInstanceIdEffect } from "@/lib/provisioning.server"
import { dnsKey } from "@/lib/dns-operations"
import { exclusive, relayKey, resourceKey, shared } from "@/operations/lanes"
import {
  asking,
  operation,
  runOperationPromise,
  signedIn,
  type OperationCaller,
} from "@/operations/operation"
import { requireEligibleResourceUser } from "@/server/auth"
import { resourceOperation } from "@/server/resource-operation.server"
import {
  brickLibraryKey,
  visibleBrickCatalogs,
} from "@/server/brick-catalogs.server"
import {
  getInstanceStartupHandler,
  loadInstanceRecipe,
  requestRelay,
  requiredRelay,
  requiredRelayInstance,
} from "@/server/bricks.server"
import { instanceReplaced } from "@/server/instance-deploy.server"
import { relayResourceLimitsRequest } from "@/lib/resource-limits.server"
import {
  startupPowerPermission,
  startupResourceLimitsChanged,
  startupConfigurationChanged,
} from "@/lib/startup-permissions"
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
    idempotencyKey: z.uuid(),
    name: relayInstanceNameSchema,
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

// Holds the game server it creates, by the ID reserved for its request,
// and its Relay shared, so the Relay isn't removed meanwhile. The Relay
// is read once admitted, so one removed since can't gain the server.
const createInstance = operation<
  z.infer<typeof hearthCreateInstanceInputSchema> & { instanceId: string }
>()({
  name: "instance.create",
  doing: "Creating this game server",
  authorize: (args) =>
    asking(args).pipe(
      Effect.tap(({ person }) =>
        promiseEffect(() =>
          requireRelayPermission({
            permission: "instance.create",
            relayId: args.input.relayId,
            user: person,
          })
        )
      )
    ),
  locks: ({ input }) => [
    exclusive(
      resourceKey("instance", input.relayId, input.instanceId)
    ),
    shared(relayKey(input.relayId)),
  ],
  run: ({ context: { person, subject }, input }) =>
    promiseEffect(() => createInstanceHandler(person, input, subject)),
  audit: ({ input }) => ({
    id: input.instanceId,
    kind: "instance",
    relayId: input.relayId,
  }),
})

/**
 * Creates a game server for whoever asked, from a page or the CLI. Its ID is
 * reserved once, outside the operation, for the person's request, so the
 * same request sent again creates no second server.
 */
export async function createGameServerFor(
  caller: OperationCaller & { readonly user: AuthenticatedUser },
  data: z.infer<typeof hearthCreateInstanceInputSchema>
) {
  const instanceId = await runAppEffect(
    "instance.create.reserveId",
    reserveServerInstanceIdEffect(`${caller.user.id}:${data.idempotencyKey}`)
  )
  return runOperationPromise(createInstance, { ...data, instanceId }, caller)
}

export const createBrickInstance = createServerFn({ method: "POST" })
  .validator(hearthCreateInstanceInputSchema)
  .handler(async ({ data }) =>
    createGameServerFor({ user: await requireEligibleResourceUser() }, data)
  )

async function createInstanceHandler(
  user: AuthenticatedUser,
  data: z.infer<typeof hearthCreateInstanceInputSchema> & {
    instanceId: string
  },
  subject: string
) {
  const relay = await requiredRelay(data.relayId)
  await requireRelayProvisionAccess(user, relay)
  const recipeDefinition = await requiredVisibleRecipeDefinition(
    user,
    data.recipe
  )
  const {
    idempotencyKey,
    instanceId,
    limits,
    relayId: _,
    ...createInput
  } = data
  const input = relayCreateInstanceSchema.parse({
    ...createInput,
    ...relayResourceLimitsRequest(limits),
    recipeDefinition,
  })
  return provisionServer({
    create: input,
    idempotencyKey,
    instanceId,
    ownerId: user.id,
    relay,
    requestedBy: user.id,
    subject,
  })
}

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

// Startup weighs several permissions against what changes, so only reading
// its configuration is checked before the lanes; the run checks the rest.
export const changeInstanceStartup = resourceOperation({
  kind: "instance",
  id: (input: z.infer<typeof hearthUpdateInstanceStartupInputSchema>) =>
    input.instanceId,
  name: "instance.startup.update",
  lock: { part: "config" },
  // It provisions its domains afterwards.
  alsoLocks: (input) => [
    exclusive(
      dnsKey({
        relayId: input.relayId,
        resourceId: input.instanceId,
        resourceType: "instance",
      })
    ),
  ],
  doing: "Changing this game server's startup",
  permission: () => "instance.configuration.read",
  run: updateInstanceStartupHandler,
})

export const updateInstanceStartup = createServerFn({ method: "POST" })
  .validator(hearthUpdateInstanceStartupInputSchema)
  .handler(async ({ data }) =>
    runOperationPromise(changeInstanceStartup, data, {
      user: await requireEligibleResourceUser(),
    })
  )

async function updateInstanceStartupHandler(
  user: AuthenticatedUser,
  data: z.infer<typeof hearthUpdateInstanceStartupInputSchema>,
  subject: string
) {
  const relay = await requiredRelay(data.relayId)
  // Startup weighs read, configuration, limits, network, and power authority.
  // Resolve the grants once and answer every check from the local set.
  const authorization = await resolveScopeAuthorization({
    scope: instanceScope(relay.id, data.instanceId),
    user,
  })
  authorization.require("instance.configuration.read")
  const existing = await requiredRelayInstance(relay, data.instanceId)
  const submittedRecipe = data.recipe
  const recipeChanged = isBrickSourceChange(
    existing.brickSource,
    submittedRecipe
  )
  const recipeDefinition = recipeChanged
    ? await requiredVisibleRecipeDefinition(user, submittedRecipe)
    : null
  const { brick: previousRecipe } = await loadInstanceRecipe(relay, existing)
  const nextRecipe = recipeDefinition ?? previousRecipe
  const configurationChanged =
    recipeChanged ||
    startupConfigurationChanged(
      previousRecipe,
      nextRecipe,
      existing.variables ?? {},
      data.variables ?? {}
    )
  const limitsChanged = startupResourceLimitsChanged(
    previousRecipe,
    nextRecipe,
    existing.variables ?? {},
    data.variables ?? {}
  )
  if (configurationChanged)
    authorization.require("instance.configuration.write")
  if (limitsChanged) authorization.require("instance.limits.write")
  // Applying unchanged settings still rebuilds the container. A read grant
  // alone must never authorize this mutation.
  if (
    !configurationChanged &&
    !limitsChanged &&
    !authorization.allows("instance.limits.write")
  ) {
    authorization.require("instance.configuration.write")
  }
  const powerPermission = startupPowerPermission(existing, data)
  if (powerPermission) authorization.require(powerPermission)
  const {
    deploymentId: _untrustedDeploymentId,
    diskLimitBytes: _diskLimitBytes,
    limits: _limits,
    recipeDefinition: _untrustedRecipeDefinition,
    ...trustedData
  } = data
  const apply = (deploymentId?: string) =>
    requestRelay(
      relay,
      `/v1/instances/${encodeURIComponent(data.instanceId)}/startup`,
      {
        method: "PUT",
        body: JSON.stringify(
          relayUpdateInstanceStartupSchema.parse({
            ...trustedData,
            ...(recipeDefinition ? { recipeDefinition } : {}),
            ...(deploymentId ? { deploymentId } : {}),
          })
        ),
      },
      360_000,
      subject
    )
  // A change of Brick is a deployment; other startup changes aren't.
  const instance = relayInstanceSchema.parse(
    recipeDefinition
      ? await asServerDeployment(
          {
            brickId: recipeDefinition.metadata.id,
            brickName: recipeDefinition.metadata.name,
            instanceId: data.instanceId,
            relayId: relay.id,
            trigger: "brick",
            userId: user.id,
          },
          apply
        )
      : await apply()
  )
  return instanceReplaced(relay, instance)
}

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

// A custom Brick is read by whoever would run it: a Relay, for a game
// server's, and Hearth itself with no Relay named, for an App's or a
// group's, which it turns into what runs.
const customBrickInputSchema = z.object({
  relayId: relayIdSchema.optional(),
  source: brickSourceSchema,
})

// A person's own custom Bricks take their Brick library, as their catalog
// adds do; the database keeps one per source.
export const saveCustom = operation<z.infer<typeof customBrickInputSchema>>()({
  name: "customBrick.save",
  doing: "Saving a custom Brick",
  authorize: ({ input, user }) =>
    signedIn(user).pipe(
      Effect.tap((person) =>
        promiseEffect(async () => {
          requireBrickSourcePermission(person, "platform.bricks.add-custom")
          if (input.relayId !== undefined) {
            await requireRelayProvisionAccess(
              person,
              await requiredRelay(input.relayId)
            )
          }
        })
      )
    ),
  locks: ({ context: person }) => [exclusive(brickLibraryKey(person.id))],
  run: ({ context: person, input }) =>
    promiseEffect(() => saveCustomBrickHandler(person, input)),
  audit: ({ context: person }) => ({ id: person.id, kind: "user" }),
})

export const saveCustomBrick = createServerFn({ method: "POST" })
  .validator(customBrickInputSchema)
  .handler(async ({ data }) =>
    runOperationPromise(saveCustom, data, {
      user: await requireEligibleResourceUser(),
    })
  )

// The Brick at a link, as Hearth reads it: one it can install as an App or
// as a group. A game server's is a Relay's to read and to run.
async function hearthReadBrick(source: string): Promise<Brick> {
  const brick = await loadBrickSource(source)
  if (brick.kind !== "app" && brick.kind !== "group") {
    throw new Error(
      "This isn't an App's Brick. Add a game server's from Game Server."
    )
  }
  const problem =
    brick.kind === "group" ? groupBrickProblem(brick) : appBrickProblem(brick)
  if (problem !== null) throw new Error(problem)
  return brick
}

// The Brick at a link, as a Relay reads it: where Hearth says the link is
// read, which for one on GitHub is the commit its branch or tag is at.
async function relayReadBrick(
  relay: PersistedRelay,
  link: string
): Promise<Brick> {
  const { read, source } = await resolveBrickLink(link)
  const { brick } = parseImportedBrickFromRelay(
    await requestRelay(
      relay,
      `/v1/bricks/recipe?source=${encodeURIComponent(read.href)}`
    )
  )
  return hydrateBrickIcon({ ...brick, source })
}

async function saveCustomBrickHandler(
  user: AuthenticatedUser,
  data: z.infer<typeof customBrickInputSchema>
) {
  const brick =
    data.relayId === undefined
      ? await hearthReadBrick(data.source)
      : await relayReadBrick(await requiredRelay(data.relayId), data.source)
  const saved = await runAppEffect(
    "customBricks.save",
    saveCustomBrickEffect(user.id, brick)
  )
  return {
    brick: saved,
    brickIdExceedsRecommendation: brickIdExceedsRecommendedLength(
      brick.metadata.id
    ),
  }
}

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

async function requireRelayProvisionAccess(
  user: AuthenticatedUser,
  relay: PersistedRelay
): Promise<void> {
  await requireRelayPermission({
    user,
    relayId: relay.id,
    permission: "instance.create",
  })
}

function requireBrickSourcePermission(
  user: AuthenticatedUser,
  permission: "platform.bricks.add-custom"
): void {
  if (!hasPlatformPermission(user, permission)) {
    throw new PermissionDeniedError({
      message: "This action requires Bring your own Relay access",
    })
  }
}

export function isBrickSourceChange(
  existingSource: string | null | undefined,
  submittedSource: string | undefined
): submittedSource is string {
  return submittedSource !== undefined && submittedSource !== existingSource
}

async function requiredVisibleRecipeDefinition(
  user: AuthenticatedUser,
  source: string
) {
  const definition = await visibleRecipeDefinition(user, source)
  if (!definition) {
    throw new InvalidRequestError({
      message: "This Brick is not available in your catalogs",
    })
  }
  return definition
}

export function brickRecipeDefinition(brick: Brick): BrickRecipe {
  const { iconSvg: _iconSvg, source: _source, ...definition } = brick
  return definition
}

async function visibleRecipeDefinition(
  user: AuthenticatedUser,
  source: string
) {
  const brick = (await visibleGameServerBricks(user)).find(
    (candidate) => candidate.source === source
  )
  if (!brick) return null
  return brickRecipeDefinition(brick)
}

// The game servers' Bricks a person may run: their catalogs', and their own
// custom ones where they may use those. Another kind's Brick isn't one a
// game server runs.
async function visibleGameServerBricks(user: AuthenticatedUser) {
  const canUseCustomBricks = hasPlatformPermission(
    user,
    "platform.bricks.add-custom"
  )
  const [catalogs, customBricks] = await Promise.all([
    visibleBrickCatalogs(user),
    canUseCustomBricks
      ? runAppEffect("customBricks.list", listCustomBricksEffect(user.id))
      : Promise.resolve([]),
  ])
  return [
    ...catalogs.flatMap((catalog) => catalog.bricks),
    ...customBricks,
  ].filter((brick) => brick.kind === "game-server")
}

/**
 * The source of a game server's Brick a person may run, named by its
 * source or by its ID in their catalogs; null when none of theirs is.
 */
export async function visibleGameServerBrickSource(
  user: AuthenticatedUser,
  reference: string
): Promise<string | null> {
  const bricks = await visibleGameServerBricks(user)
  const bySource = bricks.find((brick) => brick.source === reference)
  if (bySource) return bySource.source
  const sources = new Set(
    bricks
      .filter((brick) => brick.metadata.id === reference)
      .map((brick) => brick.source)
  )
  if (sources.size > 1) {
    throw new InvalidRequestError({
      message: `More than one of your catalogs has a Brick ${reference}; name it by its URL`,
    })
  }
  return [...sources][0] ?? null
}
