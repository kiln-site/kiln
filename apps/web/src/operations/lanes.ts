/**
 * Hearth's operation lanes (docs/hearth-operations.md): the same in-memory
 * kernel each Relay runs, one per process, since Hearth runs as one.
 */
import type { PermissionScopeType, ResourceType } from "@workspace/contracts"
import { createHash } from "node:crypto"

import {
  OperationLanes,
  exclusive,
  normalizeLocks,
  shared,
  type LaneLock,
} from "@workspace/operations"
import { Deferred, Effect, Exit } from "effect"

export { exclusive, shared, type LaneLock }

/** What a run in the lanes is, for refusals and slow-wait logs. */
export interface LaneOccupant {
  readonly id: string
  readonly name: string
  readonly doing: string
  startedAt: number | null
}

export type { Initiator } from "./current"

// A development reload loads this module again in the same process, whose
// operations still hold their locks; the process keeps one set of lanes.
const state = ((
  globalThis as typeof globalThis & {
    kilnHearthLanes?: {
      readonly lanes: OperationLanes
      readonly occupants: Map<string, LaneOccupant>
      ready: Deferred.Deferred<void>
    }
  }
).kilnHearthLanes ??= {
  lanes: new OperationLanes({
    maxWaiting: 1024,
    messages: { busy: "Hearth is too busy right now. Try again shortly." },
    waitAttribute: "operation.wait_ms",
  }),
  occupants: new Map(),
  // Open unless startup is taking back durable operations' locks.
  ready: (() => {
    const ready = Deferred.makeUnsafe<void>()
    Deferred.doneUnsafe(ready, Exit.void)
    return ready
  })(),
})

/** The kernel, for the pipeline. Features run operations instead. */
export const hearthLanes = state.lanes

/** Everything in the lanes, by its kernel label. */
export const laneOccupants: ReadonlyMap<string, LaneOccupant> = state.occupants

// Noted as the operation is admitted, in the same step, so nothing comes
// between.
export const occupy = (label: string, occupant: LaneOccupant): void => {
  state.occupants.set(label, occupant)
}

export const vacate = (label: string) =>
  Effect.sync(() => {
    state.occupants.delete(label)
  })

/**
 * Holds every admission from now until the returned effect runs, as
 * startup does while it takes back the locks of the durable operations a
 * previous Hearth left running, so nothing slips in ahead of them. Call it
 * before Hearth serves requests.
 */
export function closeLanes(): Effect.Effect<void> {
  const ready = Deferred.makeUnsafe<void>()
  state.ready = ready
  return Effect.sync(() => Deferred.doneUnsafe(ready, Exit.void))
}

/** Waits until the lanes are open. */
export const lanesOpen = Effect.suspend(() => Deferred.await(state.ready))

/**
 * A resource's lane key, such as `instance:<relay>/<id>`. A change to the
 * whole resource, such as deleting it, takes it exclusively.
 */
export const resourceKey = (
  kind: ResourceType | "volume",
  relayId: string,
  id: string
) => `${kind}:${relayId}/${id}`

/**
 * A Relay as a whole. Removing or pairing it takes it exclusively; a change
 * to one part of it, such as its proxy, takes that part (`partKey`).
 */
export const relayKey = (id: string) => `relay:${id}`

/**
 * A group of instances: who is in it and what it is called. Its members
 * have keys of their own.
 */
export const instanceGroupKey = (id: string) => `instance-group:${id}`

/** Hearth itself: updating it replaces its container. */
export const hearthKey = "hearth"

/**
 * Who may do what on a game server, database, App, or Relay: its people,
 * invitations and owner.
 */
export const accessKey = (
  kind: PermissionScopeType,
  relayId: string,
  id: string
) =>
  partKey(
    kind === "relay" ? relayKey(relayId) : resourceKey(kind, relayId, id),
    "access"
  )

/** A workspace: its people, its name, and what it may use. */
export const workspaceKey = (id: string) => `workspace:${id}`

/** A person's account and what they may do. */
export const userKey = (id: string) => `user:${id}`

// A value people choose, as a lane key may carry it.
const hashed = (value: string) =>
  createHash("sha256").update(value).digest("hex").slice(0, 32)

/**
 * An address someone is invited at, before or without an account. Hashed:
 * lane keys reach spans and logs, an address mustn't.
 */
export const emailKey = (email: string) => `email:${hashed(email)}`

/**
 * A domain managed outside Kiln, by its normalized name. Hashed, as an
 * address is: lane keys reach spans and logs, a domain mustn't.
 */
export const domainKey = (domain: string) => `domain:${hashed(domain)}`

/**
 * A part of something with a key of its own, such as a game server's DNS
 * (`instance:<relay>/<id>#dns`). Taking a part also takes the whole shared,
 * so taking the whole exclusively waits for, or turns away, every part.
 */
export const partKey = (whole: string, part: string) => `${whole}#${part}`

/**
 * Kiln's settings, held by everything that saves one or sends them to a
 * Relay, so a Relay that joins during a save is sent what the save left.
 */
export const settingsKey = partKey(hearthKey, "settings")

/**
 * The log drain, held by everything that saves it or sends it to a Relay, so
 * no Relay is left with one a save replaced.
 */
export const logDrainKey = partKey(hearthKey, "log-drain")

/**
 * What Relays watch of Kiln, held by everything that sends it to one, so none
 * is left with messages that newer ones replaced.
 */
export const kilnWatchKey = partKey(hearthKey, "kiln-watch")

/**
 * How a change holds what it changes (docs/hearth-operations.md):
 * - `"whole"`: replacing or removing it. Everything else on it is turned
 *   away until it ends.
 * - `{ part }`: one kind of everyday change that another of its kind
 *   mustn't interleave with, such as `"power"`. Another of the same kind
 *   waits for it; other work on it doesn't.
 * - `"shared"`: everyday work the Relay or the database already keeps in
 *   order. Only replacing or removing it stops it.
 */
export type LockPolicy = "shared" | "whole" | { readonly part: string }

export function lockAs(key: string, policy: LockPolicy): LaneLock {
  if (policy === "whole") return exclusive(key)
  if (policy === "shared") return shared(key)
  return exclusive(partKey(key, policy.part))
}

/** `locks`, with the whole shared for each part, normalized. */
export function withWholes(
  locks: ReadonlyArray<LaneLock>
): ReadonlyArray<LaneLock> {
  return normalizeLocks([
    ...locks,
    ...locks.flatMap((lock) => {
      const at = lock.key.indexOf("#")
      return at < 0 ? [] : [shared(lock.key.slice(0, at))]
    }),
  ])
}

/**
 * The locks of `wanted` that what's already held doesn't cover: one held
 * as strongly, or a part of a whole held exclusively, which nothing else
 * can hold any part of.
 */
export function uncovered(
  wanted: ReadonlyArray<LaneLock>,
  held: ReadonlyArray<LaneLock>
): ReadonlyArray<LaneLock> {
  const modes = new Map(held.map((lock) => [lock.key, lock.mode]))
  return wanted.filter((lock) => {
    const mode = modes.get(lock.key)
    if (mode === "exclusive" || (mode === "shared" && lock.mode === "shared"))
      return false
    const at = lock.key.indexOf("#")
    return !(at >= 0 && modes.get(lock.key.slice(0, at)) === "exclusive")
  })
}
