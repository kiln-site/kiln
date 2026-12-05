import { Effect } from "effect"

import { listIconIndexEffect } from "@/effect/icons"
import { listInstanceGroupsEffect } from "@/effect/instance-groups"
import { runAppEffect } from "@/effect/runtime"
import {
  isPlatformAdmin,
  requireRelayPermission,
  resourceTarget,
} from "@/lib/access-control"
import type { AuthenticatedUser } from "@/lib/auth-session"
import type { IconIndex, IconSubject, InstanceIconSubject } from "@/lib/icons"
import type { AccessPermission } from "@/lib/permissions"
import { activeRelay } from "@/lib/relay-registry"
import { requireEligibleResourceUser } from "@/server/auth"
import { memberAccessEffect } from "@/server/instance-group-access.server"
import { readInstanceGroupViewEffect } from "@/server/instance-group-change.server"

// Server-only helpers for icons, kept apart from the server functions in
// icons.ts so their server imports stay out of the client bundle.

type InstanceKind = InstanceIconSubject["kind"]

// Seeing an icon takes reading what it belongs to; changing one takes what
// renaming it does.
const readPermissions = {
  server: "instance.read",
  app: "app.read",
  database: "database.read",
} as const satisfies Record<InstanceKind, AccessPermission>

const editPermissions = {
  server: "instance.configuration.write",
  app: "app.manage",
  database: "database.delete",
} as const satisfies Record<InstanceKind, AccessPermission>

// Copying an icon from a file takes reading that file.
const filePermissions = {
  server: "instance.files.read",
  app: "instance.files.read",
} as const satisfies Partial<Record<InstanceKind, AccessPermission>>

const permissionTarget = (subject: InstanceIconSubject) =>
  resourceTarget(subject.kind, subject.relayId, subject.id)

/**
 * The signed-in user, once they may see (`read`) or change (`edit`) the
 * subject's icon, and its Relay. A user's own picture is theirs to change;
 * anyone signed in may see one.
 */
export async function authorizedIconSubject(
  subject: IconSubject,
  access: "edit" | "read"
) {
  return iconSubjectFor(await requireEligibleResourceUser(), subject, access)
}

/** What `authorizedIconSubject` checks, for a person already signed in. */
export async function iconSubjectFor(
  user: AuthenticatedUser,
  subject: IconSubject,
  access: "edit" | "read"
) {
  if (subject.kind === "user") {
    if (access === "edit" && subject.id !== user.id) {
      throw new Error("You can only change your own picture")
    }
    return { relay: null, user }
  }
  // A group's, as its name: seen by whoever sees a member, and changed by
  // whoever may rename it, which takes changing every member.
  if (subject.kind === "group") {
    const group = await runAppEffect(
      "icons.group",
      readInstanceGroupViewEffect(user, subject.id)
    )
    if (access === "edit" && !group.canRename) {
      throw new Error("Changing a group's icon takes changing every member")
    }
    return { relay: null, user }
  }
  const relay = await activeRelay(subject.relayId)
  await requireRelayPermission({
    user,
    relayId: subject.relayId,
    permission:
      access === "edit"
        ? editPermissions[subject.kind]
        : readPermissions[subject.kind],
    ...permissionTarget(subject),
  })
  return { relay, user }
}

/** Also requires reading the files an icon is copied from. */
export async function requireIconFileAccess(
  user: AuthenticatedUser,
  subject: InstanceIconSubject & { kind: "app" | "server" }
) {
  await requireRelayPermission({
    user,
    relayId: subject.relayId,
    permission: filePermissions[subject.kind],
    ...permissionTarget(subject),
  })
}

/**
 * The icons `user` may see: the game servers, apps, and databases they can
 * read, the groups any of those are in, their own picture, and, for
 * platform administrators, everyone's.
 */
export async function iconIndexFor(user: AuthenticatedUser) {
  const admin = isPlatformAdmin(user)
  // What reads a group's member reads the instance's own icon too.
  const [groups, can] = admin
    ? [[], () => true]
    : await runAppEffect(
        "icons.index.access",
        Effect.all([listInstanceGroupsEffect(), memberAccessEffect(user)], {
          concurrency: 2,
        })
      )
  const readable = (subject: InstanceIconSubject) =>
    can(
      { instanceId: subject.id, kind: subject.kind, relayId: subject.relayId },
      "read"
    )
  const visibleGroups = new Set(
    groups
      .filter((group) => group.members.some((member) => can(member, "read")))
      .map((group) => group.id)
  )
  const digests = await runAppEffect(
    "icons.index",
    listIconIndexEffect((subject) => {
      if (admin) return true
      if (subject.kind === "user") return subject.id === user.id
      if (subject.kind === "group") return visibleGroups.has(subject.id)
      return readable(subject)
    })
  )
  return { digests, everyone: admin, selfId: user.id } satisfies IconIndex
}
