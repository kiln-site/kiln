import { Effect } from "effect"

import { listIconIndexEffect } from "@/effect/icons"
import { runAppEffect } from "@/effect/runtime"
import { requireWorkspaceManagerEffect } from "@/effect/workspace-changes"
import { shownWorkspacesEffect } from "@/effect/workspaces"
import {
  isPlatformAdmin,
  listUserGrantsEffect,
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
    return { relay: null, user, group }
  }
  // A workspace's, as its name: seen by whoever is shown it, and changed by
  // whoever manages it.
  if (subject.kind === "workspace") {
    if (access === "edit") {
      await runAppEffect(
        "icons.workspace",
        requireWorkspaceManagerEffect(user, subject.id)
      )
    } else if (!isPlatformAdmin(user)) {
      const { workspaceIds } = await runAppEffect(
        "icons.workspace",
        shownToEffect(user)
      )
      if (!workspaceIds.has(subject.id)) throw new Error("Workspace not found")
    }
    return { relay: null, user }
  }
  const relay = await activeRelay(subject.relayId)
  await requireRelayPermission({
    user,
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
    permission: filePermissions[subject.kind],
    ...permissionTarget(subject),
  })
}

// What someone may do with each instance, and the workspaces they're shown
// with their owners, which for a platform administrator is all of them.
const shownToEffect = Effect.fn("icons.shownTo")(function* (
  user: AuthenticatedUser
) {
  if (isPlatformAdmin(user))
    return {
      can: yield* memberAccessEffect(user),
      ownerIds: new Set<string>(),
      workspaceIds: new Set<string>(),
    }
  const grants = yield* listUserGrantsEffect(user.id)
  const [can, shown] = yield* Effect.all(
    [
      memberAccessEffect(user, grants),
      shownWorkspacesEffect(
        user.id,
        grants.map(({ relayId }) => relayId)
      ),
    ],
    { concurrency: 2 }
  )
  return { can, ...shown }
})

/**
 * The icons `user` may see: the game servers, apps, and databases they can
 * read, the groups any of those are in, the workspaces they're shown, the
 * pictures of those workspaces' owners, which they show without an icon, their
 * own picture, and, for platform administrators, everyone's.
 */
export async function iconIndexFor(user: AuthenticatedUser) {
  const admin = isPlatformAdmin(user)
  // What reads a group's member reads the instance's own icon too.
  const { can, ownerIds, workspaceIds } = await runAppEffect(
    "icons.index.access",
    shownToEffect(user)
  )
  const readable = (subject: InstanceIconSubject) =>
    can(
      { instanceId: subject.id, kind: subject.kind, relayId: subject.relayId },
      "read"
    )
  const index = await runAppEffect(
    "icons.index",
    listIconIndexEffect((subject) => {
      if (admin) return true
      if (subject.kind === "user")
        return subject.id === user.id || ownerIds.has(subject.id)
      if (subject.kind === "workspace") return workspaceIds.has(subject.id)
      return readable(subject)
    })
  )
  return { ...index, everyone: admin, selfId: user.id } satisfies IconIndex
}
