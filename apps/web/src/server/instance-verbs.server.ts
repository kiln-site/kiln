import {
  instanceNouns,
  scopeType,
  type RelayPowerAction,
} from "@workspace/contracts"
import { Effect } from "effect"

import {
  InstanceNotFoundError,
  locateInstanceEffect,
  type InstanceLocation,
} from "@/effect/instance-ids"
import type { AppServices } from "@/effect/runtime"
import type { AuthenticatedUser } from "@/lib/auth-session"
import type { AuditActor } from "@/lib/hearth-audit.server"
import type {
  InstanceVerbs,
  LimitsInput,
  Prepared,
  Verb,
} from "@/lib/instance-verbs/kind.server"
import {
  verbsOf,
  type InstanceDeployAnswer,
  type InstanceLimitsAnswer,
  type InstancePowerAnswer,
  type InstanceRenameAnswer,
} from "@/lib/instance-verbs/registry.server"
import { operation, signedIn } from "@/operations/operation"

// What every instance can be asked to do, each one operation for every
// kind (docs/instances.md). Whoever asks names the instance by its ID
// alone: the directory says what it is and where, and its kind's verbs
// (`lib/instance-verbs`) say who may, what the change holds, and do it.

type AnyKind = InstanceLocation["kind"]

/**
 * The instance to change. Its ID alone finds it. Whoever was shown one, as
 * a page is, also says what they were shown: its kind and the Relay it is
 * on, or none for a tunnel. Where the directory holds that ID as another
 * kind's or on another Relay, as when two records share one, it is not the
 * instance they meant, and it is refused before anything is asked of it.
 */
export interface InstanceTarget {
  readonly id: string
  readonly kind?: AnyKind | undefined
  readonly relayId?: string | null | undefined
}

// How a Relay is told who asked: the person, or for the CLI the link the
// person asked through as well, as its own requests name it.
const relaySubject = (actor: AuditActor, person: AuthenticatedUser) =>
  actor.kind === "cli" && actor.credentialId
    ? `cli/${actor.credentialId}/${person.id}`
    : person.id

const nounOf = (kind: AnyKind) =>
  kind === "gateway" ? "gateway" : instanceNouns[kind]

/**
 * An operation every kind has: finds the instance, and asks its kind's verb
 * who may and what it holds before any lane is taken. Its kind's verb is
 * asked again once it has waited its turn.
 */
const instanceVerb = <Input extends InstanceTarget, Answer>(verb: {
  readonly name: string
  readonly of: (
    verbs: InstanceVerbs<AnyKind>
  ) => Verb<AnyKind, Input, unknown> | undefined
  /** Why a kind that has no such verb can't be asked. */
  readonly lacks: (noun: string) => string
}) =>
  operation<Input>()<
    Answer,
    unknown,
    AppServices,
    { readonly prepared: Prepared<Answer>; readonly target: InstanceLocation }
  >({
    name: verb.name,
    doing: (_input, { prepared }) => prepared.doing,
    authorize: ({ actor, input, user }) =>
      Effect.gen(function* () {
        const person = yield* signedIn(user)
        const target = yield* locateInstanceEffect(input.id)
        if (
          (input.kind !== undefined && input.kind !== target.kind) ||
          (input.relayId !== undefined && input.relayId !== target.relayId)
        ) {
          return yield* new InstanceNotFoundError({ id: input.id })
        }
        // One name for every kind, so its kind is said beside it.
        yield* Effect.annotateCurrentSpan({
          "instance.id": target.id,
          "instance.kind": target.kind,
        })
        const verbs = verbsOf(target.kind)
        const ask = verbs && verb.of(verbs)
        if (!ask) {
          return yield* Effect.fail(new Error(verb.lacks(nounOf(target.kind))))
        }
        const prepared = yield* ask(
          { person, subject: relaySubject(actor, person) },
          target,
          input
        )
        return { prepared: prepared as Prepared<Answer>, target }
      }),
    locks: ({ context }) => context.prepared.locks,
    run: ({ context }) => context.prepared.run,
    // Recorded as scopes spell its kind, with every other change to it.
    audit: ({ context: { target } }) => ({
      id: target.id,
      kind: target.kind === "gateway" ? target.kind : scopeType(target.kind),
      relayId: target.relayId,
    }),
  })

/** Starts, stops, restarts or kills an instance. */
export const instancePower = instanceVerb<
  InstanceTarget & { readonly action: RelayPowerAction },
  InstancePowerAnswer
>({
  name: "instance.power",
  of: (verbs) => verbs.power,
  lacks: (noun) => `A ${noun} isn't started or stopped this way`,
})

/** Deploys an instance again as it is set up. */
export const instanceDeploy = instanceVerb<
  InstanceTarget & { readonly noCache?: boolean | undefined },
  InstanceDeployAnswer
>({
  name: "instance.deploy",
  of: (verbs) => verbs.deploy,
  lacks: (noun) => `A ${noun} isn't deployed again this way`,
})

/** Changes an instance's resource limits. */
export const instanceLimits = instanceVerb<
  InstanceTarget & LimitsInput,
  InstanceLimitsAnswer
>({
  name: "instance.limits.update",
  of: (verbs) => verbs.limits,
  lacks: (noun) => `A ${noun} has no limits of its own`,
})

/** Renames an instance. */
export const instanceRename = instanceVerb<
  InstanceTarget & { readonly name: string },
  InstanceRenameAnswer
>({
  name: "instance.rename",
  of: (verbs) => verbs.rename,
  lacks: (noun) => `A ${noun} isn't renamed this way`,
})
