import { createHash, randomBytes } from "node:crypto"
import { posix } from "node:path"

import {
  appMountSchema,
  appMountsSchema,
  type AppMount,
} from "@workspace/contracts"

import { InvalidRequestError } from "@/effect/errors"
import type {
  AppMountChange,
  AppMountName,
  AppMountSourceInput,
} from "@/lib/app-mount-changes"

// What an App mounts, changed one mount at a time in the list its
// configuration saves, for its page and the CLI alike (`AppMountChange`).

/** A volume a change makes for a mount, by the ID its key gives it. */
export interface NewMountVolume {
  readonly id: string
  readonly name: string
}

/** Its mounts with the changes made, and the volumes they need made. */
export interface AppMountsChanged {
  readonly mounts: Array<AppMount>
  /** False when every change already stood as asked. */
  readonly changed: boolean
  /** The new volumes what it mounts now names, to make before it saves. */
  readonly volumes: Array<NewMountVolume>
}

const refused = (message: string) => new InvalidRequestError({ message })

// The same mount, however its fields were ordered when it was made.
const sameMounts = (
  left: ReadonlyArray<AppMount>,
  right: ReadonlyArray<AppMount>
) =>
  left.length === right.length &&
  left.every(
    (mount, index) =>
      JSON.stringify(appMountSchema.parse(mount)) ===
      JSON.stringify(appMountSchema.parse(right[index]))
  )

// A path in a container as Docker takes it: without `.`, `..`, repeated
// slashes, or a slash at its end, so two spellings of one path are one.
export const containerPath = (path: string) => {
  const normal = posix.normalize(path)
  return normal.length > 1 ? normal.replace(/\/+$/u, "") : normal
}

/**
 * The ID a new volume made for a mount has: its App's and its key's, so a
 * save tried again finds the volume the first try made. Apart from the IDs
 * a Kiln file or a Brick gives its volumes.
 */
export const newMountVolumeId = (appId: string, key: string) =>
  createHash("sha1").update(`kiln.mount.volume\n${appId}\n${key}`).digest("hex")

/** Every new volume the changes ask for, whether or not they keep it. */
export function newMountVolumes(
  appId: string,
  changes: ReadonlyArray<AppMountChange>
): Array<NewMountVolume> {
  const volumes = new Map<string, NewMountVolume>()
  for (const change of changes) {
    const source =
      change.kind === "add"
        ? change.mount.source
        : change.kind === "update"
          ? change.source
          : undefined
    if (source?.type !== "new-volume") continue
    const id = newMountVolumeId(appId, source.key)
    if (!volumes.has(id)) volumes.set(id, { id, name: source.name })
  }
  return [...volumes.values()]
}

const serviceName = (service: string | null) => service ?? "every service"

// Where it is in the list.
function namedMount(
  mounts: ReadonlyArray<AppMount>,
  named: AppMountName
): number {
  if ("id" in named) {
    const at = mounts.findIndex((mount) => mount.id === named.id)
    if (at === -1) throw refused("That mount isn't there anymore")
    return at
  }
  const target = containerPath(named.target)
  const at = mounts.flatMap((mount, index) =>
    containerPath(mount.target) === target &&
    (named.service === undefined || mount.service === named.service)
      ? [index]
      : []
  )
  if (at.length === 1) return at[0]!
  if (at.length === 0) {
    throw refused(
      named.service === undefined
        ? `Nothing is mounted at ${target}`
        : `Nothing is mounted at ${target} in ${serviceName(named.service)}`
    )
  }
  const services = at.map((index) => serviceName(mounts[index]!.service))
  throw refused(
    `${target} is mounted in more than one service (${services.join(", ")}). Name the service too, or the mount by its ID.`
  )
}

// Mounts that mount a path a second time in one service, by that service
// and path: one path, however it's spelled, as `namedMount` finds it, and
// one mounted for every service is in each service's containers too.
function collidingMounts(mounts: ReadonlyArray<AppMount>) {
  const seen = new Set<string>()
  const everywhere = new Set(
    mounts.flatMap((mount) =>
      mount.service === null ? [containerPath(mount.target)] : []
    )
  )
  const colliding: Array<{ key: string; mount: AppMount }> = []
  for (const mount of mounts) {
    const path = containerPath(mount.target)
    const key = `${mount.service ?? ""}:${path}`
    if (seen.has(key) || (mount.service !== null && everywhere.has(path))) {
      colliding.push({ key, mount })
    }
    seen.add(key)
  }
  return colliding
}

/**
 * The mounts with the changes made, in order. A mount is named once at each
 * path in each service; an App mounts at most 32 things.
 */
export function changedAppMounts(
  appId: string,
  mounts: ReadonlyArray<AppMount>,
  changes: ReadonlyArray<AppMountChange>
): AppMountsChanged {
  const made = new Map<string, NewMountVolume>()
  const source = (input: AppMountSourceInput): AppMount["source"] => {
    if (input.type !== "new-volume") return input
    const volumeId = newMountVolumeId(appId, input.key)
    made.set(volumeId, { id: volumeId, name: input.name })
    return { type: "volume", volumeId }
  }
  const next = [...mounts]
  for (const change of changes) {
    if (change.kind === "add") {
      const { id, ...fields } = change.mount
      const mount: AppMount = {
        ...fields,
        id: id ?? randomBytes(8).toString("hex"),
        source: source(fields.source),
        target: containerPath(fields.target),
      }
      // One already saved under its ID is this one saved before, as when
      // an answer was lost and the save was tried again; so is one without
      // an ID that stands at its path as asked.
      const saved =
        id === undefined
          ? next.findIndex((m) => sameMounts([{ ...m, id: mount.id }], [mount]))
          : next.findIndex((m) => m.id === id)
      if (saved === -1) next.push(mount)
      else if (!sameMounts([{ ...next[saved]!, id: mount.id }], [mount])) {
        throw refused("Another mount already has this ID")
      }
      continue
    }
    const at = namedMount(next, change.named)
    if (change.kind === "remove") {
      next.splice(at, 1)
      continue
    }
    const current = next[at]!
    next[at] = {
      ...current,
      ...(change.readOnly === undefined ? {} : { readOnly: change.readOnly }),
      ...(change.service === undefined ? {} : { service: change.service }),
      ...(change.source === undefined ? {} : { source: source(change.source) }),
      ...(change.target === undefined
        ? {}
        : { target: containerPath(change.target) }),
    }
  }
  // Settings saved before such a mount was refused may already have one;
  // a change may keep it, so another of its mounts can still be changed,
  // but never add one, even at a path that already had two.
  const allowed = new Map<string, number>()
  for (const { key } of collidingMounts(mounts)) {
    allowed.set(key, (allowed.get(key) ?? 0) + 1)
  }
  const added = collidingMounts(next).find(({ key }) => {
    const left = allowed.get(key) ?? 0
    allowed.set(key, left - 1)
    return left <= 0
  })
  if (added) {
    throw refused(
      added.mount.service === null
        ? `${added.mount.target} is mounted more than once`
        : `${added.mount.target} is mounted more than once in ${added.mount.service}`
    )
  }
  const parsed = appMountsSchema.safeParse(next)
  if (!parsed.success) {
    throw refused(
      next.length > 32
        ? "An App mounts at most 32 things"
        : (parsed.error.issues[0]?.message ?? "These mounts can't be saved")
    )
  }
  const kept = new Set(
    parsed.data.flatMap((mount) =>
      mount.source.type === "volume" ? [mount.source.volumeId] : []
    )
  )
  return {
    changed: !sameMounts(parsed.data, mounts),
    mounts: parsed.data,
    volumes: [...made.values()].filter(({ id }) => kept.has(id)),
  }
}

/**
 * Whether mounts mount a path on the node the saved ones don't, in the same
 * place and as read-only. A path on the node reaches anything on it, so
 * mounting one anew takes the permission that edits the host's files.
 */
export function mountsNewHostPath(
  saved: ReadonlyArray<AppMount>,
  mounts: ReadonlyArray<AppMount>
): boolean {
  const key = (mount: AppMount) =>
    mount.source.type === "host"
      ? JSON.stringify([
          mount.service,
          mount.target,
          mount.source.path,
          mount.readOnly,
        ])
      : null
  const existing = new Set(saved.map(key))
  return mounts.some((mount) => {
    const mounted = key(mount)
    return mounted !== null && !existing.has(mounted)
  })
}

const mountedVolumeIds = (mounts: ReadonlyArray<AppMount>) =>
  mounts.flatMap((mount) =>
    mount.source.type === "volume" ? [mount.source.volumeId] : []
  )

/**
 * The volumes mounts name that the saved ones don't. One already on its
 * Relay holds what the Apps that use it keep, or what one since deleted
 * kept, so mounting it reaches their files; one made for them now, under
 * its key's ID, may be one an earlier try made and others use since.
 */
export function newlyMountedVolumes(
  saved: ReadonlyArray<AppMount>,
  mounts: ReadonlyArray<AppMount>
): Array<string> {
  const known = new Set(mountedVolumeIds(saved))
  return [...new Set(mountedVolumeIds(mounts))].filter((id) => !known.has(id))
}

/**
 * Every volume the changes mount, made now or already there, which a
 * change holds so that who uses it can't change while it's decided.
 */
export function changedMountVolumeIds(
  appId: string,
  changes: ReadonlyArray<AppMountChange>
): Array<string> {
  const ids = new Set(newMountVolumes(appId, changes).map(({ id }) => id))
  for (const change of changes) {
    const source =
      change.kind === "add"
        ? change.mount.source
        : change.kind === "update"
          ? change.source
          : undefined
    if (source?.type === "volume") ids.add(source.volumeId)
  }
  return [...ids]
}
