import { applyInstallTags } from "@/server/tags.server"
import { initializeAlias } from "@/effect/instance-aliases"
import { createHash } from "node:crypto"

import {
  appBrickProblem,
  brickIdExceedsRecommendedLength,
  brickSchema,
  groupBrickProblem,
  relayCreateInstanceSchema,
  relayInstanceSchema,
  relayUpdateInstanceStartupSchema,
  type Brick,
} from "@workspace/contracts"
import { Effect } from "effect"
import type { z } from "zod"

import {
  listCustomBricksEffect,
  saveCustomBrickEffect,
} from "@/effect/custom-bricks"
import { InvalidRequestError, PermissionDeniedError } from "@/effect/errors"
import { promiseEffect } from "@/effect/promise"
import { runAppEffect } from "@/effect/runtime"
import {
  hasPlatformPermission,
  requireRelayPermission,
} from "@/lib/access-control"
import type { ConfigurationSummary } from "@/lib/activity"
import type { AuthenticatedUser } from "@/lib/auth-session"
import {
  hydrateBrickIcon,
  loadBrickSource,
  resolveBrickLink,
} from "@/lib/brick-catalog-source.server"
import { dnsKey } from "@/lib/dns-operations"
import { reserveServerInstanceIdEffect } from "@/lib/provisioning.server"
import type { PersistedRelay } from "@/lib/relay-registry"
import { relayResourceLimitsRequest } from "@/lib/resource-limits.server"
import {
  instanceScope,
  resolveScopeAuthorization,
} from "@/lib/scope-authorization.server"
import { asServerDeployment } from "@/lib/server-deployments.server"
import { provisionServer } from "@/lib/server-provisioning.server"
import {
  startupConfigurationChanged,
  startupPowerPermission,
  startupResourceLimitsChanged,
} from "@/lib/startup-permissions"
import { exclusive, relayKey, resourceKey, shared } from "@/operations/lanes"
import {
  asking,
  operation,
  runOperationPromise,
  signedIn,
  type PersonCaller,
} from "@/operations/operation"
import {
  brickLibraryKey,
  visibleBrickCatalogs,
} from "@/server/brick-catalogs.server"
import { namedBrick } from "@/server/visible-bricks.server"
import { brickRecipeDefinition, isBrickSourceChange } from "@/server/bricks"
import type {
  customBrickInputSchema,
  hearthCreateInstanceInputSchema,
  hearthUpdateInstanceStartupInputSchema,
} from "@/server/brick-inputs.server"
import {
  loadInstanceRecipe,
  requestRelay,
  requiredRelay,
  requiredRelayInstance,
} from "@/server/bricks.server"
import { instanceReplaced } from "@/server/instance-deploy.server"
import { resourceOperation } from "@/server/resource-operation.server"

// What changes a game server's Brick or creates one, each the operation its
// page and the CLI run alike, and how a Brick is found among those a person
// may run. Server-only: the page's server functions (`server/bricks.ts`) use
// these inside their handlers.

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
    exclusive(resourceKey("instance", input.relayId, input.instanceId)),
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
  caller: PersonCaller,
  { tagIds, ...data }: z.infer<typeof hearthCreateInstanceInputSchema>
) {
  const scope = `${caller.user.id}:${data.idempotencyKey}`
  const instanceId = await runAppEffect(
    "instance.create.reserveId",
    reserveServerInstanceIdEffect(scope, caller.credentialId)
  )
  // The Relay keeps its own key for the request, scoped the same way, so
  // two people's requests never meet there either.
  const { instance, tags } = await runOperationPromise(
    createInstance,
    { ...data, idempotencyKey: scopedIdempotencyKey(scope), instanceId },
    caller
  )
  return {
    ...instance,
    ...(await applyInstallTags(caller, [{ id: instance.id, tags, tagIds }])),
  }
}

// A key as the Relay takes one (a UUID), the same for the same scope.
function scopedIdempotencyKey(scope: string): string {
  const hex = createHash("sha256").update(scope).digest("hex")
  const variant = ((Number.parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16)
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    `8${hex.slice(13, 16)}`,
    `${variant}${hex.slice(17, 20)}`,
    hex.slice(20, 32),
  ].join("-")
}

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
  const tags = recipeDefinition.tags ?? []
  const {
    idempotencyKey,
    instanceId,
    limits,
    relayId: _,
    alias,
    ...createInput
  } = data
  const input = relayCreateInstanceSchema.parse({
    ...createInput,
    ...relayResourceLimitsRequest(limits),
    recipeDefinition,
  })
  await runAppEffect(
    "server.alias",
    initializeAlias(instanceId, data.name, alias ?? recipeDefinition.alias)
  )
  const instance = await provisionServer({
    create: input,
    idempotencyKey,
    instanceId,
    ownerId: user.id,
    relay,
    requestedBy: user.id,
    subject,
  })
  return { instance, tags }
}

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
  summary: ({ summary }) => summary,
})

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
  // What's asked is a patch: variables given are merged into the ones its
  // Relay has now, read under the lane every startup change holds, so two
  // changes to different variables never undo each other. Another Brick
  // starts from its own defaults, plus what's given. A page sends them all.
  const variables = recipeChanged
    ? { ...data.variables }
    : { ...existing.variables, ...data.variables }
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
      variables
    )
  const limitsChanged = startupResourceLimitsChanged(
    previousRecipe,
    nextRecipe,
    existing.variables ?? {},
    variables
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
            variables,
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
  const before = existing.variables ?? {}
  const after = instance.variables ?? {}
  const summary: ConfigurationSummary = {
    fields: recipeChanged ? ["brick"] : [],
    variables: [
      ...new Set([...Object.keys(before), ...Object.keys(after)]),
    ].filter((key) => before[key] !== after[key]).length,
  }
  if (!summary.fields.length && !summary.variables)
    summary.fields.push("rebuild")
  return { ...(await instanceReplaced(relay, instance)), summary }
}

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

// The Brick at a link, as Hearth reads it: one it can install as an App or
// as a group. A game server's is a Relay's to read and to run.
async function hearthReadBrick(source: string): Promise<Brick> {
  const brick = await loadBrickSource(source)
  if (brick.kind !== "app" && brick.kind !== "group") {
    throw new InvalidRequestError({
      message:
        "This isn't an App's Brick. Add a game server's from Game Server.",
    })
  }
  const problem =
    brick.kind === "group" ? groupBrickProblem(brick) : appBrickProblem(brick)
  if (problem !== null) throw new InvalidRequestError({ message: problem })
  return brick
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

export async function requireRelayProvisionAccess(
  user: AuthenticatedUser,
  relay: PersistedRelay
): Promise<void> {
  await requireRelayPermission({
    user,
    relayId: relay.id,
    permission: "instance.create",
  })
}

export function requireBrickSourcePermission(
  user: AuthenticatedUser,
  permission: "platform.bricks.add-custom"
): void {
  if (!hasPlatformPermission(user, permission)) {
    throw new PermissionDeniedError({
      message: "This action requires Bring your own Relay access",
    })
  }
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

async function visibleRecipeDefinition(
  user: AuthenticatedUser,
  source: string
) {
  const brick = namedBrick(
    await visibleGameServerBricks(user),
    source,
    (it) => it
  )
  if (!brick) return null
  return brickRecipeDefinition(brick)
}

/**
 * The game servers' Bricks a person may run: their catalogs', and their
 * own custom ones where they may use those, each catalog's copy its own,
 * since a Relay reads each. Another kind's Brick isn't one a game server
 * runs.
 */
export async function visibleGameServerBricks(user: AuthenticatedUser) {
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
