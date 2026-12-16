import {
  aNoun,
  instanceNouns,
  ResourceKind,
  scopeType,
  type RelayPowerAction,
  type ResourceType,
} from "@workspace/contracts"
import { Effect, Predicate, Schema } from "effect"

import { InvalidRequestError } from "@/effect/errors"
import {
  InstanceNotFoundError,
  locateInstanceEffect,
  type InstanceLocation,
} from "@/effect/instance-ids"
import type { AppServices } from "@/effect/runtime"
import type { ResourceDeletion } from "@/effect/resource-deletions"
import type {
  DeleteInput,
  Deletion,
  InstanceVerbs,
  LimitsInput,
  PortAddInput,
  PortRemoveInput,
  PortUpdateInput,
  Prepared,
  RenameInput,
  Verb,
} from "@/lib/instance-verbs/kind.server"
import {
  verbsOf,
  type InstanceDeployAnswer,
  type InstanceLimitsAnswer,
  type InstancePortAnswer,
  type InstancePowerAnswer,
  type InstanceRenameAnswer,
} from "@/lib/instance-verbs/registry.server"
import { locateReadableInstance } from "@/server/instance-reads.server"
import {
  awaitResourceDeletion,
  requestResourceDeletionEffect,
} from "@/lib/resource-deletion.server"
import {
  asking,
  operation,
  runOperationPromise,
  type Asker,
  type OperationCaller,
} from "@/operations/operation"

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

const nounOf = (kind: AnyKind) =>
  kind === "gateway" ? "gateway" : instanceNouns[kind]

// Finds the instance and its kind's verb: one the directory holds as
// another kind's or on another Relay than whoever asked was shown is not
// found, and a kind without the verb is refused by name. That refusal says
// what the instance is, so it is for whoever may read it alone: to anyone
// else it is not found, as an ID nothing has is, since no verb of its kind
// is there to check who may.
const locate = <V>(
  asker: Asker,
  input: InstanceTarget,
  of: (verbs: InstanceVerbs<AnyKind>) => V | undefined,
  lacks: (subject: string, kind: AnyKind) => string
) =>
  Effect.gen(function* () {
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
    const verb = verbs && of(verbs)
    if (!verb) {
      yield* locateReadableInstance(asker.person, target.id)
      return yield* new InvalidRequestError({
        message: lacks(aNoun(nounOf(target.kind)), target.kind),
      })
    }
    return { target, verb }
  })

// Recorded as scopes spell its kind, with every other change to it.
const auditOf = (target: InstanceLocation) => ({
  id: target.id,
  kind: target.kind === "gateway" ? target.kind : scopeType(target.kind),
  relayId: target.relayId,
})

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
  /** Why a kind that has no such verb can't be asked, from "A game server". */
  readonly lacks: (subject: string, kind: AnyKind) => string
}) =>
  operation<Input>()<
    Answer,
    unknown,
    AppServices,
    { readonly prepared: Prepared<Answer>; readonly target: InstanceLocation }
  >({
    name: verb.name,
    doing: (_input, { prepared }) => prepared.doing,
    authorize: (args) =>
      Effect.gen(function* () {
        const asker = yield* asking(args)
        const { target, verb: ask } = yield* locate(
          asker,
          args.input,
          verb.of,
          verb.lacks
        )
        const prepared = yield* ask(asker, target, args.input)
        return { prepared: prepared as Prepared<Answer>, target }
      }),
    locks: ({ context }) => context.prepared.locks,
    run: ({ context }) => context.prepared.run,
    // A kind whose verb says it changed nothing, as an App's port saved as
    // it already stood, made no change to show.
    changed: (answer) =>
      !(
        Predicate.isObject(answer) &&
        (answer as { readonly changed?: unknown }).changed === false
      ),
    audit: ({ context: { target } }) => auditOf(target),
  })

/** Starts, stops, restarts or kills an instance. */
export const instancePower = instanceVerb<
  InstanceTarget & { readonly action: RelayPowerAction },
  InstancePowerAnswer
>({
  name: "instance.power",
  of: (verbs) => verbs.power,
  lacks: (subject) => `${subject} isn't started or stopped this way`,
})

/** Deploys an instance again as it is set up. */
export const instanceDeploy = instanceVerb<
  InstanceTarget & { readonly noCache?: boolean | undefined },
  InstanceDeployAnswer
>({
  name: "instance.deploy",
  of: (verbs) => verbs.deploy,
  lacks: (subject) => `${subject} isn't deployed again this way`,
})

/** Changes an instance's resource limits. */
export const instanceLimits = instanceVerb<
  InstanceTarget & LimitsInput,
  InstanceLimitsAnswer
>({
  name: "instance.limits.update",
  of: (verbs) => verbs.limits,
  lacks: (subject) => `${subject} has no limits of its own`,
})

/** Renames an instance. */
export const instanceRename = instanceVerb<
  InstanceTarget & RenameInput,
  InstanceRenameAnswer
>({
  name: "instance.rename",
  of: (verbs) => verbs.rename,
  lacks: (subject) => `${subject} isn't renamed this way`,
})

// What a kind without ports of its own is told. A database's one public
// port opens with its first public name, which is one of its domains.
const noPorts = (subject: string, kind: AnyKind) =>
  kind === "database"
    ? `${subject} has no ports of its own: its one public port opens with its first public name. Add a domain to it instead.`
    : `${subject} has no ports of its own`

/**
 * An instance's ports, as its Network page lists them, for a kind that has
 * ports of its own: a game server's and an App's. It changes nothing, so
 * it is a read, not an operation; its kind's verb checks who may.
 */
export const readInstancePorts = Effect.fn("Instances.ports")(function* (
  asker: Asker,
  input: InstanceTarget
) {
  const { target, verb } = yield* locate(
    asker,
    input,
    (verbs) => verbs.ports,
    noPorts
  )
  return yield* verb(asker, target)
})

/**
 * Adds a port to an instance: a game server's, named, at a public port its
 * Relay reserves; an App's, published on its Relay when it next deploys.
 */
export const addInstancePort = instanceVerb<
  InstanceTarget & PortAddInput,
  InstancePortAnswer
>({
  name: "instance.port.add",
  of: (verbs) => verbs.addPort,
  lacks: noPorts,
})

/** Changes one of an instance's ports, named as its kind names them. */
export const updateInstancePort = instanceVerb<
  InstanceTarget & PortUpdateInput,
  InstancePortAnswer
>({
  name: "instance.port.update",
  of: (verbs) => verbs.updatePort,
  lacks: noPorts,
})

/** Removes one of an instance's ports, named as its kind names them. */
export const removeInstancePort = instanceVerb<
  InstanceTarget & PortRemoveInput,
  InstancePortAnswer
>({
  name: "instance.port.remove",
  of: (verbs) => verbs.removePort,
  lacks: noPorts,
})

/**
 * Deletes a game server, an App or a database. Once its kind's verb finds
 * the person may and has confirmed it, it starts the instance's deletion
 * (`resource.delete`), which outlives a restart and holds the instance
 * whole, in lanes of its own, until it ends; so this takes none. A tunnel
 * is deleted with its own page's `tunnel.remove`, and refused here.
 */
export const instanceDelete = operation<InstanceTarget & DeleteInput>()<
  ResourceDeletion,
  unknown,
  AppServices,
  {
    readonly asker: Asker
    readonly deletion: Deletion
    readonly resource: {
      readonly id: string
      readonly kind: ResourceType
      readonly relayId: string
    }
    readonly target: InstanceLocation
  }
>({
  name: "instance.delete",
  doing: (_input, { target }) => `Deleting this ${nounOf(target.kind)}`,
  authorize: (args) =>
    Effect.gen(function* () {
      const asker = yield* asking(args)
      const { target, verb } = yield* locate(
        asker,
        args.input,
        (verbs) => verbs.delete,
        (subject) => `${subject} isn't deleted this way`
      )
      const deletion = yield* verb(asker, target, {
        ...args.input,
        credentialId: args.actor.credentialId,
      })
      // Only a game server, an App or a database has the verb.
      if (!Schema.is(ResourceKind)(target.kind) || target.relayId === null) {
        return yield* Effect.die(new Error(`A ${target.kind} can't be deleted`))
      }
      const resource = {
        id: target.id,
        kind: scopeType(target.kind),
        relayId: target.relayId,
      }
      return { asker, deletion, resource, target }
    }),
  locks: () => [],
  run: ({ actor, context: { asker, deletion, resource } }) =>
    requestResourceDeletionEffect({
      ...deletion,
      credentialId: actor.credentialId,
      kind: resource.kind,
      relayId: resource.relayId,
      resourceId: resource.id,
      user: asker.person,
    }),
  audit: ({ context: { target } }) => auditOf(target),
})

/**
 * Deletes an instance for whoever asked, from a page or the CLI, and waits a
 * while for it to end. One that outlasts the wait goes on in the background
 * (`ResourceDeletionContinuesError`); one that stops says why
 * (`ResourceDeletionError`).
 */
export async function deleteInstanceFor(
  caller: OperationCaller,
  input: InstanceTarget & DeleteInput
): Promise<{ readonly deleted: true }> {
  const deletion = await runOperationPromise(instanceDelete, input, caller)
  await awaitResourceDeletion(deletion)
  return { deleted: true }
}
