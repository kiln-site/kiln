import type { ResourceType } from "@workspace/contracts"
import { Effect } from "effect"

import type { ConfigurationSummary } from "@/lib/activity"
import { promiseEffect } from "@/effect/promise"
import { requireRelayPermission } from "@/lib/access-control"
import type { AuthenticatedUser } from "@/lib/auth-session"
import type { AccessPermission } from "@/lib/permissions"
import {
  lockAs,
  resourceKey,
  type LaneLock,
  type LockPolicy,
} from "@/operations/lanes"
import { asking, operation, type PersonCaller } from "@/operations/operation"

/**
 * A change to one game server, database or App, as an operation, holding
 * the resource as `lock` says. The person's permission on it is checked
 * before any lane is taken, so a refusal tells nothing to one who may not
 * change it; the run keeps any further checks.
 */
export const resourceOperation = <
  Input extends { readonly relayId: string },
  A,
>(definition: {
  readonly kind: ResourceType
  readonly id: (input: Input) => string
  readonly name: string
  readonly doing: string | ((input: Input) => string)
  readonly permission: (input: Input) => AccessPermission
  readonly lock: LockPolicy | ((input: Input) => LockPolicy)
  readonly alsoLocks?: (input: Input) => ReadonlyArray<LaneLock>
  /**
   * The change, for the person who asked and as a Relay is told they did,
   * and the caller, credential included, for the operations it runs.
   */
  readonly run: (
    user: AuthenticatedUser,
    input: Input,
    subject: string,
    caller: PersonCaller
  ) => Promise<A>
  /** Whether a run that succeeded changed anything (`Operation.changed`). */
  readonly changed?: (result: A) => boolean
  readonly summary?: (result: A) => ConfigurationSummary
}) =>
  operation<Input>()({
    name: definition.name,
    doing: definition.doing,
    authorize: (args) =>
      asking(args).pipe(
        Effect.tap(({ person }) =>
          promiseEffect(() =>
            requireRelayPermission({
              [`${definition.kind}Id`]: definition.id(args.input),
              permission: definition.permission(args.input),
              relayId: args.input.relayId,
              user: person,
            })
          )
        )
      ),
    locks: ({ input }) => [
      lockAs(
        resourceKey(definition.kind, input.relayId, definition.id(input)),
        typeof definition.lock === "function"
          ? definition.lock(input)
          : definition.lock
      ),
      ...(definition.alsoLocks?.(input) ?? []),
    ],
    run: ({ actor, context: { person, subject }, input }) =>
      promiseEffect(() =>
        definition.run(person, input, subject, {
          credentialId: actor.credentialId,
          user: person,
        })
      ),
    ...(definition.summary ? { summary: definition.summary } : {}),
    ...(definition.changed ? { changed: definition.changed } : {}),
    audit: ({ input }) => ({
      id: definition.id(input),
      kind: definition.kind,
      relayId: input.relayId,
    }),
  })
