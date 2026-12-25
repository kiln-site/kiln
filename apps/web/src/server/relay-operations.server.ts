import { relayRoutesSchema } from "@/lib/relay-routes"
import { Effect } from "effect"
import {
  instanceIdSchema,
  relayConnectionSettingsSchema,
  relayIdSchema as relayFingerprintSchema,
  relayJoinIdPattern,
  relayNameSchema,
  type AccessPermission,
} from "@workspace/contracts"
import { z } from "zod"

import {
  stageRevision,
  type RestoreGuard,
} from "@/lib/configuration-revisions.server"
import { PermissionDeniedError } from "@/effect/errors"
import { promiseEffect } from "@/effect/promise"
import {
  managesRelayRoomEffect,
  requireWorkspaceForRelay,
} from "@/effect/workspaces"
import { isPlatformAdmin, isRelayCreator } from "@/lib/access-control"
import type { AuthenticatedUser } from "@/lib/auth-session"
import {
  relayScope,
  resolveScopeAuthorization,
} from "@/lib/scope-authorization.server"
import { exclusive, partKey, relayKey } from "@/operations/lanes"
import { operation, signedIn } from "@/operations/operation"

// The Relay operations that both Hearth's pages and the CLI's API run:
// renaming a Relay, changing where Hearth reaches it, and confirming a
// Relay that answered a join.

// What changing a Relay's connection takes: Edit connection sends the whole
// address, the CLI only what it changes. What's left out stays as the row
// has it when the change is saved, not as anyone read it before.
export const changeRelayConnectionSchema = z
  .object({ id: relayFingerprintSchema })
  .extend(relayConnectionSettingsSchema.partial().shape)
  .extend({
    controlDial: z.enum(["hearth", "relay"]).optional(),
    controlFallback: z.boolean().optional(),
    controlRoutes: relayRoutesSchema.optional(),
    uptimeChecks: z.boolean().optional(),
    uptimePool: z.boolean().optional(),
  })

export const renameRelaySchema = z.object({
  name: relayNameSchema,
  relayId: relayFingerprintSchema,
})

export const relayJoinIdSchema = z.object({
  joinId: z.string().regex(relayJoinIdPattern),
})

export const confirmRelayJoinSchema = relayJoinIdSchema.extend({
  envelopeDigest: z.string().regex(/^[\da-f]{64}$/u),
  installation: z.enum(["keep", "use"]),
  name: z.string().trim().max(120).nullable(),
  // On when left out. A Relay Hearth already has keeps what it has.
  uptimeChecks: z.boolean().optional(),
  // The first of theirs with room when left out.
  workspaceId: instanceIdSchema.optional(),
})

/**
 * Whether someone may add Relays: to a workspace they manage whose limits
 * allow any, or as an administrator or Relay Creator. Which has room for one
 * is decided as it's added.
 */
export const mayAddRelaysEffect = (user: AuthenticatedUser) =>
  isPlatformAdmin(user) || isRelayCreator(user)
    ? Effect.succeed(true)
    : managesRelayRoomEffect(user.id)

// The person an operation runs for, who may add Relays.
export const relayCreator = (user: AuthenticatedUser | null) =>
  signedIn(user).pipe(
    Effect.tap((person) =>
      Effect.flatMap(mayAddRelaysEffect(person), (may) =>
        may
          ? Effect.void
          : new PermissionDeniedError({
              message:
                "Adding a Relay takes Relay Creator access, or a workspace you own or administer that allows Relays.",
            })
      )
    )
  )

// The person an operation runs for and their authority on the Relay,
// resolved once so later checks stay local to the set.
export const relayAdministration = (
  user: AuthenticatedUser | null,
  relayId: string,
  permission: AccessPermission = "relay.configure"
) =>
  signedIn(user).pipe(
    Effect.flatMap((person) =>
      promiseEffect(async () => {
        const authorization = await resolveScopeAuthorization({
          scope: relayScope(relayId),
          user: person,
        })
        authorization.require(permission)
        return { authorization, user: person }
      })
    )
  )

// One part of a Relay, for an operation's locks: its `settings` (name,
// pausing, connection), `proxy`, `tailscale`, or `connections`.
export const relayPart = (relayId: string, part: string) =>
  partKey(relayKey(relayId), part)

export const relayAudit = (relayId: string) => ({
  id: relayId,
  kind: "relay",
  relayId,
})

/** Changes where Hearth reaches a Relay, as Edit connection does. */
export const changeRelayConnectionOperation = operation<
  z.infer<typeof changeRelayConnectionSchema>
>()({
  name: "relay.connection.update",
  doing: "Changing this Relay's settings",
  authorize: ({ input, user }) => relayAdministration(user, input.id),
  locks: ({ input }) => [exclusive(relayPart(input.id, "settings"))],
  run: ({ input, context: { user } }) =>
    promiseEffect(async () => {
      const { updatePersistedRelay } = await import("@/lib/relay-registry")
      return updatePersistedRelay({
        ...input,
        canRestrict: isPlatformAdmin(user),
      })
    }),
  audit: ({ input }) => relayAudit(input.id),
})

/** Renames a Relay, which the Relay itself takes first. */
export const renameRelayOperation = operation<
  z.infer<typeof renameRelaySchema> & { restore?: RestoreGuard }
>()({
  name: "relay.rename",
  doing: "Changing this Relay's settings",
  authorize: ({ input, user }) => relayAdministration(user, input.relayId),
  locks: ({ input }) => [exclusive(relayPart(input.relayId, "settings"))],
  run: ({ context: { user }, input, subject }) =>
    Effect.gen(function* () {
      const { activeRelay, renamePersistedRelay } = yield* promiseEffect(
        () => import("@/lib/relay-registry")
      )
      const relay = yield* promiseEffect(() => activeRelay(input.relayId))
      const revision = yield* stageRevision(
        { person: user, subject: subject ?? user.id },
        { id: relay.id, kind: "relay", relayId: relay.id },
        "name",
        { name: relay.name },
        { name: input.name },
        input.restore
      )
      const result = yield* promiseEffect(() =>
        renamePersistedRelay(input, user.id)
      )
      yield* revision.confirm
      return { ...result, changed: revision.changed }
    }),
  changed: ({ changed }) => changed,
  audit: ({ input }) => relayAudit(input.relayId),
})

export const relayJoins = () =>
  promiseEffect(() => import("@/server/relay-join.server"))

/**
 * Adds the Relay that answered the join, or replaces the credentials of one
 * Hearth already has. Only the person who opened the join may, and only for
 * the announcement they reviewed, which `envelopeDigest` names.
 */
export const confirmRelayJoinOperation = operation<
  z.infer<typeof confirmRelayJoinSchema>
>()({
  name: "relay.join.confirm",
  doing: "Pairing this Relay",
  authorize: ({ input, user }) =>
    Effect.gen(function* () {
      const person = yield* relayCreator(user)
      const { relayJoinViewEffect } = yield* relayJoins()
      const join = yield* relayJoinViewEffect(person.id, input.joinId)
      const existing = join.announcement?.existingRelay
      if (existing) yield* relayAdministration(person, existing.id)
      else yield* requireWorkspaceForRelay(person, input.workspaceId)
      return {
        relayId: join.announcement?.relayFingerprint ?? null,
        user: person,
      }
    }),
  locks: ({ context }) =>
    context.relayId ? [exclusive(relayKey(context.relayId))] : [],
  run: ({ context: { user }, input }) =>
    relayJoins().pipe(
      Effect.flatMap(({ confirmRelayJoinEffect }) =>
        confirmRelayJoinEffect({
          canManageAnyRelay: isPlatformAdmin(user),
          envelopeDigest: input.envelopeDigest,
          installation: input.installation,
          joinId: input.joinId,
          name: input.name,
          uptimeChecks: input.uptimeChecks ?? true,
          userId: user.id,
          workspaceId: input.workspaceId ?? null,
        })
      )
    ),
  audit: ({ context }) =>
    context.relayId ? relayAudit(context.relayId) : null,
})
