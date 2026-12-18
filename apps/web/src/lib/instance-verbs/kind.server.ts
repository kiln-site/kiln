import {
  relayControlDeadlineMs,
  scopeType,
  type AccessPermission,
  type RelayControlOperation,
  type RelayPowerAction,
  type ResourceKind,
} from "@workspace/contracts"
import { Effect } from "effect"
import type { z } from "zod"

import { InvalidRequestError } from "@/effect/errors"
import type { InstanceLocation } from "@/effect/instance-ids"
import { promiseEffect } from "@/effect/promise"
import type { AppServices } from "@/effect/runtime"
import { requireRelayPermissionEffect } from "@/lib/access-control"
import type { DeleteConfirmation } from "@/lib/delete-confirmation"
import { relayRpc } from "@/lib/relay-connection"
import { activeRelay, type PersistedRelay } from "@/lib/relay-registry"
import {
  lockAs,
  resourceKey,
  type LaneLock,
  type LockPolicy,
} from "@/operations/lanes"
import type { RestoreGuard } from "@/lib/configuration-revisions.server"
import type { Asker } from "@/operations/operation"

// What every instance can be asked to do (docs/instances.md): power, deploy
// again, change its limits, rename, delete. Each is one operation for every
// kind (`server/instance-verbs.server.ts`), and what differs by kind, who
// may, what it holds and the work itself, is one set of verbs per kind here.

/**
 * An instance of one kind, as the directory found it: on its Relay, or for
 * a tunnel on none. The directory says what an ID is, not that the
 * instance still exists, so each verb finds that out from the instance's
 * own record or its Relay before it changes anything.
 */
export interface Located<Kind extends InstanceLocation["kind"]> {
  readonly id: string
  readonly kind: Kind
  readonly relayId: Kind extends "tunnel" ? null : string
}

/** What a verb does for someone who may: what it holds, and the change. */
export interface Prepared<A> {
  /** What it's doing, for whoever its locks turn away. */
  readonly doing: string
  /** What it changes, as lane keys. */
  readonly locks: ReadonlyArray<LaneLock>
  /** The change, run once its lanes are held. */
  readonly run: Effect.Effect<A, unknown, AppServices>
}

/**
 * One verb for one kind. It checks the person may do it to this instance
 * and reads what its locks depend on, taking nothing yet: the operation
 * takes the lanes it names and then runs it, and asks again once it has
 * waited its turn, since what it read may have changed meanwhile.
 */
export type Verb<Kind extends InstanceLocation["kind"], Input, A> = (
  asker: Asker,
  target: Located<Kind>,
  input: Input
) => Effect.Effect<Prepared<A>, unknown, AppServices>

export interface PowerInput {
  readonly action: RelayPowerAction
}

export interface DeployInput {
  /** Builds every layer afresh, for a kind that builds its image. */
  readonly noCache?: boolean | undefined
}

export interface RenameInput {
  readonly restore?: RestoreGuard
  readonly name: string
}

/**
 * Deleting an instance: the confirmation every deletion asks, and what its
 * kind may take with it.
 */
export interface DeleteInput extends DeleteConfirmation {
  readonly headers?: Headers
  readonly credentialId?: string | null
  /** A final backup first, where its kind takes one. */
  readonly createBackup: boolean
  /** Where that backup goes: a destination, or null for its Relay's disk. */
  readonly storageId: string | null
  /** Volumes only it uses, deleted once it's gone, for an App. */
  readonly volumeIds: ReadonlyArray<string>
}

/**
 * What a kind's deletion asks for once the person may delete it and has
 * confirmed it: whether a final backup is taken first, where it goes, and
 * the volumes that go after it.
 */
export interface Deletion {
  readonly finalBackup: boolean
  readonly storageId: string | null
  readonly volumeIds?: ReadonlyArray<string>
}

/**
 * Deleting one kind: it checks the person may delete this instance, and
 * back it up first if that's asked, and asks the confirmation, before
 * anything is recorded. The deletion it asks for is the same for every
 * kind (`resource.delete`).
 */
export type DeleteVerb<Kind extends InstanceLocation["kind"]> = (
  asker: Asker,
  target: Located<Kind>,
  input: DeleteInput
) => Effect.Effect<Deletion, unknown, AppServices>

/**
 * Limits as the instance's kind takes them, which its verb reads
 * (`asked`): a patch of a game server's or a database's, where one left out
 * stays as it is; every one of an App's services' (`serviceLimits`), or a
 * patch of one of them (`service`, `limits`).
 */
export interface LimitsInput {
  readonly restore?: RestoreGuard
  readonly limits?: unknown
  readonly service?: unknown
  readonly serviceLimits?: unknown
}

/**
 * One of an instance's ports, as its Network page lists it: a game
 * server's game port, one its Brick opens or one added to it, or a port an
 * App publishes.
 */
export interface InstancePort {
  /**
   * How a change names it: a game server's allocation ID, or an App's
   * public port and protocol (`8080-tcp`).
   */
  readonly id: string
  /** A game server's port's name; an App's have none. */
  readonly name: string | null
  readonly kind: "primary" | "brick" | "custom" | "published"
  /** Null for a game port that isn't configured. */
  readonly internalPort: number | null
  /** Null until it has one: a game port pending a restart has none yet. */
  readonly externalPort: number | null
  readonly protocol: "tcp" | "udp" | "both" | null
  /** Where players reach a game server's; null for an App's. */
  readonly address: string | null
  /**
   * Open while it's published and running. A game port assigned while the
   * game server ran opens when it next restarts; an App's saved since it
   * last deployed waits for its next deploy (`pending-deploy`), and one
   * whose Relay didn't say is `unknown`.
   */
  readonly status:
    | "open"
    | "stopped"
    | "pending-restart"
    | "not-configured"
    | "pending-deploy"
    | "unknown"
}

/**
 * Reading an instance's ports, for someone who may read them. It holds
 * nothing, so it isn't an operation.
 */
export type PortsRead<Kind extends InstanceLocation["kind"]> = (
  asker: Asker,
  target: Located<Kind>
) => Effect.Effect<
  { readonly ports: ReadonlyArray<InstancePort> },
  unknown,
  AppServices
>

/**
 * A public port its Relay already reserved for a game server's port
 * change, as its Network page's dialog holds one while it's open: the
 * reservation's ID and the port it holds. Whoever reserved it gives it
 * back; the change saves with it and reserves none of its own.
 */
export interface PortLease {
  readonly id: string
  readonly externalPort: number
}

/**
 * A port to add. A game server's is named, and TCP unless a protocol is
 * given, at the public port asked for, one already reserved for it
 * (`lease`), or one its Relay picks. An App's has no name, is TCP or UDP,
 * and is published on its internal port unless a public port is given.
 * Each kind refuses what it doesn't take.
 */
export interface PortAddInput {
  readonly name?: string | undefined
  readonly internalPort: number
  readonly protocol?: "tcp" | "udp" | "both" | undefined
  readonly externalPort?: number | undefined
  readonly lease?: PortLease | undefined
}

/** One port, named as its kind names it (`InstancePort.id`), and what changes. */
export interface PortUpdateInput {
  readonly port: string
  readonly name?: string | undefined
  readonly internalPort?: number | undefined
  readonly protocol?: "tcp" | "udp" | "both" | undefined
  readonly externalPort?: number | undefined
  readonly lease?: PortLease | undefined
}

/** One port to remove, named as its kind names it. */
export interface PortRemoveInput {
  readonly port: string
}

/**
 * A kind's verbs. One it leaves out is one that kind doesn't have, as a
 * tunnel has no limits of its own.
 */
export interface InstanceVerbs<Kind extends InstanceLocation["kind"]> {
  readonly kind: Kind
  /** What one is called in a sentence: "this game server". */
  readonly noun: string
  readonly power?: Verb<Kind, PowerInput, unknown>
  readonly deploy?: Verb<Kind, DeployInput, unknown>
  readonly limits?: Verb<Kind, LimitsInput, unknown>
  readonly rename?: Verb<Kind, RenameInput, unknown>
  readonly delete?: DeleteVerb<Kind>
  readonly ports?: PortsRead<Kind>
  readonly addPort?: Verb<Kind, PortAddInput, unknown>
  readonly updatePort?: Verb<Kind, PortUpdateInput, unknown>
  readonly removePort?: Verb<Kind, PortRemoveInput, unknown>
}

/**
 * A verb on a game server, a database or an App: whoever holds its
 * permission there may, on the instance itself or through its Relay, and it
 * holds the instance as `lock` says. The person's permission is checked
 * before any lane is taken, so a refusal tells nothing to one who may not
 * change it.
 */
export const resourceVerb =
  <Kind extends ResourceKind, Input, A>(definition: {
    readonly doing: string
    readonly permission: (input: Input) => AccessPermission
    readonly lock: LockPolicy
    /** What it holds besides the instance. */
    readonly alsoLocks?: (
      target: Located<Kind>,
      input: Input
    ) => ReadonlyArray<LaneLock>
    readonly run: (
      asker: Asker,
      target: Located<Kind>,
      input: Input
    ) => Effect.Effect<A, unknown, AppServices>
  }): Verb<Kind, Input, A> =>
  (asker, target, input) =>
    requireRelayPermissionEffect({
      [`${scopeType(target.kind)}Id`]: target.id,
      permission: definition.permission(input),
      relayId: target.relayId,
      user: asker.person,
    }).pipe(
      Effect.as({
        doing: definition.doing,
        locks: [
          lockAs(
            resourceKey(scopeType(target.kind), target.relayId, target.id),
            definition.lock
          ),
          ...(definition.alsoLocks?.(target, input) ?? []),
        ],
        run: definition.run(asker, target, input),
      })
    )

/** A kind that deletes nothing with it is asked to delete no volumes. */
export const withoutVolumes = (input: DeleteInput, noun: string) =>
  input.volumeIds.length > 0
    ? Effect.fail(
        new InvalidRequestError({
          message: `Deleting a ${noun} deletes no volumes with it`,
        })
      )
    : Effect.void

/** The Relay something is on, which must be paired and not paused. */
export const relayOf = (target: { readonly relayId: string }) =>
  promiseEffect(() => activeRelay(target.relayId))

/**
 * One change asked of a Relay for the person who asked, answered with what
 * the Relay says the instance is now.
 */
export const askRelay = <A>(
  relay: PersistedRelay,
  operation: RelayControlOperation,
  payload: unknown,
  decode: (answer: unknown) => A,
  asker: Asker,
  timeoutMs = relayControlDeadlineMs(operation)
) =>
  promiseEffect(() =>
    relayRpc(relay, operation, payload, timeoutMs, asker.subject)
  ).pipe(
    Effect.flatMap((answer) =>
      Effect.try({ try: () => decode(answer), catch: (cause) => cause })
    )
  )

/**
 * What was asked, read as one kind takes it: its own limits, or a name as
 * long as its kind allows.
 */
export const asked = <Schema extends z.ZodType>(
  schema: Schema,
  input: unknown,
  refusal: string
): Effect.Effect<z.infer<Schema>, InvalidRequestError> =>
  Effect.try({
    try: () => schema.parse(input),
    catch: () => new InvalidRequestError({ message: refusal }),
  })
