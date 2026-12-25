import { deletionRules } from "@/effect/security-policies"
import { publicBrickSource, scopeType } from "@workspace/contracts"
import { Effect } from "effect"

import {
  deleteInstanceGroupEffect,
  instanceGroupOfEffect,
  listInstanceGroupsEffect,
  loadInstanceGroupEffect,
  publishGroupChange,
  type InstanceGroup,
  type InstanceGroupMember,
  type NamedInstanceGroupMember,
} from "@/effect/instance-groups"
import { InvalidRequestError, PermissionDeniedError } from "@/effect/errors"
import { requireEmptyVariableScope } from "@/effect/value-links"
import { relayWorkspacesEffect } from "@/effect/workspaces"
import {
  grantsAllowPermission,
  isPlatformAdmin,
  listUserGrantsEffect,
  requireRelayPermissionEffect,
  resourceTarget,
} from "@/lib/access-control"
import { isAccountEnabled, isAccountVerified } from "@/lib/account-policy"
import type { AuthenticatedUser } from "@/lib/auth-session"
import { requireDeleteConfirmationEffect } from "@/lib/delete-confirmation.server"
import type { AccessPermission } from "@/lib/permissions"
import { requestResourceDeletionEffect } from "@/lib/resource-deletion.server"
import type { OwningWorkspace } from "@/lib/workspaces"
import {
  exclusive,
  instanceGroupKey,
  lockAs,
  resourceKey,
} from "@/operations/lanes"
import { operation, signedIn } from "@/operations/operation"

// A group has no people of its own: what someone may do with it follows
// from what they may do with its members. They see the members they may
// read, may take out the ones they may group, and may delete the group when
// they may delete every member.

/** What someone may do with a member of a group. */
export type MemberAction = "delete" | "group" | "read"

// Grouping an instance changes how it is kept, as its name does, so it
// takes the permission that renames it.
const access = {
  app: { delete: "app.delete", group: "app.manage", read: "app.read" },
  database: {
    delete: "database.delete",
    group: "database.delete",
    read: "database.read",
  },
  server: {
    delete: "instance.delete",
    group: "instance.configuration.write",
    read: "instance.read",
  },
} as const satisfies Record<
  InstanceGroupMember["kind"],
  Record<MemberAction, AccessPermission>
>

const memberTarget = (member: InstanceGroupMember) =>
  resourceTarget(member.kind, member.relayId, member.instanceId)

/** Requires that this person may do `action` with this member. */
export const requireMemberPermission = (
  user: AuthenticatedUser,
  member: InstanceGroupMember,
  action: MemberAction
) =>
  requireRelayPermissionEffect({
    ...memberTarget(member),
    permission: access[member.kind][action],
    user,
  })

/**
 * What this person may do with any member, from their grants loaded once:
 * a check per member that asks nothing more of the database. It answers
 * as `requireMemberPermission` does.
 */
export const memberAccessEffect = Effect.fn("instanceGroups.memberAccess")(
  function* (
    user: AuthenticatedUser,
    loaded?: Effect.Success<ReturnType<typeof listUserGrantsEffect>>
  ) {
    const able = isAccountEnabled(user) && isAccountVerified(user)
    const admin = able && isPlatformAdmin(user)
    const grants =
      able && !admin ? (loaded ?? (yield* listUserGrantsEffect(user.id))) : []
    return (member: InstanceGroupMember, action: MemberAction) =>
      able &&
      (admin ||
        grantsAllowPermission(
          grants,
          access[member.kind][action],
          memberTarget(member)
        ))
  }
)

/** What `memberAccessEffect` answers with. */
export type MemberAccess = Effect.Success<ReturnType<typeof memberAccessEffect>>

/**
 * The lane that keeps who a member is grouped with: joining or leaving a
 * group takes it, so two changes that move one instance go in turn, and
 * deleting the instance waits for them.
 */
export const memberGroupLock = (member: InstanceGroupMember) =>
  lockAs(
    resourceKey(scopeType(member.kind), member.relayId, member.instanceId),
    {
      part: "group",
    }
  )

/**
 * The group an instance is in, as this person may see it: the members they
 * may read, and whether they may delete it. Null for an instance in none.
 */
export const getInstanceGroupEffect = Effect.fn("instanceGroups.get")(
  function* (user: AuthenticatedUser, asked: InstanceGroupMember) {
    yield* Effect.annotateCurrentSpan({
      "instance.id": asked.instanceId,
      "instance.kind": asked.kind,
    })
    yield* requireMemberPermission(user, asked, "read")
    const group = yield* instanceGroupOfEffect(asked.instanceId)
    // An ID asked about as another kind, or on another Relay, than it is
    // was checked against the wrong permission.
    const found = group?.members.find(
      (member) => member.instanceId === asked.instanceId
    )
    if (
      !group ||
      found?.kind !== asked.kind ||
      found.relayId !== asked.relayId
    ) {
      return null
    }
    const can = yield* memberAccessEffect(user)
    const members: Array<NamedInstanceGroupMember> = group.members.filter(
      (member) => can(member, "read")
    )
    return {
      brick: publicGroupBrick(group.brick),
      canDelete: group.members.every((member) => can(member, "delete")),
      /** Whether this person may take the instance asked about out of it. */
      canRemove: can(found, "group"),
      /** Members this person may not see. */
      hidden: group.members.length - members.length,
      id: group.id,
      members,
      name: group.name,
    }
  }
)

/**
 * The Brick a group was made from, as anyone who sees a member may see it:
 * without the credentials, query or fragment its URL can carry.
 */
export const publicGroupBrick = (source: string | null) =>
  publicBrickSource(source ?? undefined) ?? null

/** The workspaces that own `members`, by name, each once. */
export const workspacesOf = (
  members: ReadonlyArray<{ readonly relayId: string }>,
  workspaces: ReadonlyMap<string, OwningWorkspace>
) =>
  [
    ...new Map(
      members.flatMap(({ relayId }) => {
        const workspace = workspaces.get(relayId)
        return workspace ? [[workspace.id, workspace] as const] : []
      })
    ).values(),
  ].sort((left, right) => left.name.localeCompare(right.name))

/**
 * Every group, as this person may see it: with the members they may read,
 * and left out when they may read none of them.
 */
export const listInstanceGroupsForEffect = Effect.fn("instanceGroups.listFor")(
  function* (user: AuthenticatedUser) {
    const [groups, can, workspaces] = yield* Effect.all(
      [
        listInstanceGroupsEffect(),
        memberAccessEffect(user),
        relayWorkspacesEffect(),
      ],
      { concurrency: 3 }
    )
    return groups.flatMap((group) => {
      const members = group.members.filter((member) => can(member, "read"))
      return members.length === 0
        ? []
        : [
            {
              brick: publicGroupBrick(group.brick),
              /** Members this person may not see, so can't choose with it. */
              hidden: group.members.length - members.length,
              id: group.id,
              members,
              name: group.name,
              /** Those that own the members they see. */
              workspaces: workspacesOf(members, workspaces),
            },
          ]
    })
  }
)

/**
 * A group this person can see, by its ID: one with a member they may read.
 * One they can't is as missing as one that's gone.
 */
export const visibleGroupEffect = Effect.fn("instanceGroups.visible")(
  function* (user: AuthenticatedUser, groupId: string) {
    yield* Effect.annotateCurrentSpan("instance_group.id", groupId)
    const [group, can] = yield* Effect.all(
      [loadInstanceGroupEffect(groupId), memberAccessEffect(user)],
      { concurrency: 2 }
    )
    if (!group || !group.members.some((member) => can(member, "read"))) {
      return yield* new InvalidRequestError({
        message: "This group no longer exists",
      })
    }
    return { can, group }
  }
)

export interface DeleteInstanceGroupInput {
  /** The group's name, typed to confirm. */
  confirmation: string
  /** The members to delete with it. The rest stay, in no group. */
  delete: ReadonlyArray<string>
  groupId: string
  password: string
}

// Holds the group and each member's place in it, so nothing joins or
// leaves it meanwhile. Each member it deletes is its own deletion, which
// takes that member's lanes once this ends.
export const deleteInstanceGroup = operation<DeleteInstanceGroupInput>()({
  name: "instance-group.delete",
  doing: "Deleting this group",
  authorize: ({ input, user }) =>
    Effect.gen(function* () {
      const person = yield* signedIn(user)
      // Someone who may delete every member may delete the group, whether
      // or not they may read them.
      const [group, can] = yield* Effect.all(
        [loadInstanceGroupEffect(input.groupId), memberAccessEffect(person)],
        { concurrency: 2 }
      )
      if (!group || !group.members.length) {
        return yield* new InvalidRequestError({
          message: "This group no longer exists",
        })
      }
      if (!group.members.every((member) => can(member, "delete"))) {
        return yield* new PermissionDeniedError({
          message: "Deleting a group takes deleting every member of it",
        })
      }
      return { group, user: person }
    }),
  locks: ({ context }) => [
    exclusive(instanceGroupKey(context.group.id)),
    ...context.group.members.map(memberGroupLock),
  ],
  run: ({ context, input }) => deleteGroup(context.user, context.group, input),
  audit: ({ input }) => ({ id: input.groupId, kind: "instance-group" }),
  publish: ({ context }) => publishGroupChange(context.group),
})

const deleteGroup = Effect.fn("instanceGroups.deleteWith")(function* (
  user: AuthenticatedUser,
  group: InstanceGroup,
  input: DeleteInstanceGroupInput
) {
  yield* requireDeleteConfirmationEffect({
    confirmation: input.confirmation,
    name: group.name,
    password: input.password,
    user,
  })
  yield* requireEmptyVariableScope("group", group.id)
  const doomed = group.members.filter((member) =>
    input.delete.includes(member.instanceId)
  )
  // Validate all members before scheduling the first irreversible change.
  for (const member of doomed) {
    const check = yield* deletionRules(
      user.id,
      {
        resourceId: member.instanceId,
        resourceType: scopeType(member.kind),
        relayId: member.relayId,
      },
      false
    )
    if (check === "twoFactor")
      return yield* new PermissionDeniedError({
        message:
          "Delete members requiring two-factor verification individually.",
      })
  }
  yield* Effect.annotateCurrentSpan("instance_group.deleting", doomed.length)
  // Asked for first: a member that can't be deleted now leaves the group
  // as it is, to try again.
  for (const member of doomed) {
    yield* requestResourceDeletionEffect({
      finalBackup: false,
      kind: scopeType(member.kind),
      // Runs once this ends: it holds the member's `#group`.
      queued: true,
      relayId: member.relayId,
      resourceId: member.instanceId,
      storageId: null,
      user,
    })
  }
  yield* deleteInstanceGroupEffect(group.id)
  return { deleting: doomed.length }
})
