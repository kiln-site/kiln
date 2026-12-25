import { instanceNouns } from "@workspace/contracts"
import { Effect } from "effect"

import {
  createInstanceGroupEffect,
  existingInstancesEffect,
  instanceGroupIdsOfEffect,
  loadInstanceGroupEffect,
  moveInstanceGroupMembersEffect,
  publishGroupChange,
  removeInstanceGroupMemberEffect,
  renameInstanceGroupEffect,
  type InstanceGroup,
  type InstanceGroupMember,
} from "@/effect/instance-groups"
import { InvalidRequestError, PermissionDeniedError } from "@/effect/errors"
import { reserveInstanceIdEffect } from "@/effect/instance-ids"
import { relayWorkspacesEffect } from "@/effect/workspaces"
import type { AuthenticatedUser } from "@/lib/auth-session"
import { exclusive, instanceGroupKey } from "@/operations/lanes"
import { operation, signedIn } from "@/operations/operation"
import {
  memberAccessEffect,
  memberGroupLock,
  publicGroupBrick,
  visibleGroupEffect,
  workspacesOf,
  type MemberAccess,
} from "@/server/instance-group-access.server"
import { locateReadableInstance } from "@/server/instance-reads.server"

// The groups people make and change by hand: a group of instances they
// already have, more of them put in one, one taken out, some split off into
// a group of their own, and a group renamed. A group is still only its
// members, so each needs at least one, and the last one out ends it.
//
// Grouping an instance changes how it is kept, as its name does, so it
// takes the permission that renames it. Someone may rename a group when
// they may group every member.
//
// Each change holds the group it changes, each group its members leave,
// and each member's `#group`, so two changes that move one instance go in
// turn. Which groups those are is read before the change takes its turn,
// and read again once it has.

/** Most instances one change groups. */
export const MAXIMUM_GROUPED = 64

/**
 * The instances asked for by ID, each one this person may read and group,
 * that Hearth keeps now: a game server, an App or a database. A Relay or a
 * tunnel is never a member.
 */
const groupable = Effect.fn("instanceGroups.groupable")(function* (
  user: AuthenticatedUser,
  ids: ReadonlyArray<string>
) {
  const unique = [...new Set(ids)]
  if (unique.length === 0) {
    return yield* new InvalidRequestError({
      message: "Choose at least one instance",
    })
  }
  if (unique.length > MAXIMUM_GROUPED) {
    return yield* new InvalidRequestError({
      message: `A change groups at most ${MAXIMUM_GROUPED} instances`,
    })
  }
  yield* Effect.annotateCurrentSpan("instance.count", unique.length)
  const can = yield* memberAccessEffect(user)
  const members: Array<InstanceGroupMember> = []
  for (const id of unique) {
    const found = yield* locateReadableInstance(user, id)
    const kind = found.kind
    if (kind !== "app" && kind !== "database" && kind !== "server") {
      return yield* new InvalidRequestError({
        message: `${id} is a ${instanceNouns[kind === "gateway" ? "tunnel" : kind]}: only game servers, Apps and databases join a group`,
      })
    }
    const member = { instanceId: id, kind, relayId: found.relayId as string }
    if (!can(member, "group")) {
      return yield* new PermissionDeniedError({
        message: `You may not group ${instanceNouns[kind]} ${id}`,
      })
    }
    members.push(member)
  }
  const existing = yield* existingInstancesEffect(members)
  const gone = members.find((member) => !existing.has(member.instanceId))
  if (gone) {
    return yield* new InvalidRequestError({
      message: `${gone.instanceId} no longer exists`,
    })
  }
  return members
})

// A group this person can see: one with a member they may read.
const visibleGroup = (user: AuthenticatedUser, groupId: string) =>
  Effect.map(visibleGroupEffect(user, groupId), ({ group }) => group)

// The groups these members are in now, besides the one they go to, and
// who is in them, whose open pages hear they changed.
const groupsLeft = Effect.fn("instanceGroups.left")(function* (
  members: ReadonlyArray<InstanceGroupMember>,
  to: string | null
) {
  const found = yield* instanceGroupIdsOfEffect(
    members.map((member) => member.instanceId)
  )
  const ids = [...new Set(found.values())].filter((group) => group !== to)
  const groups = yield* Effect.forEach(ids, loadInstanceGroupEffect)
  return {
    ids,
    members: groups.flatMap((group) => group?.members ?? []),
  }
})

// What a change holds: the groups it changes, and each member's place.
const groupLocks = (
  groups: ReadonlyArray<string>,
  members: ReadonlyArray<InstanceGroupMember>
) => [
  ...groups.map((id) => exclusive(instanceGroupKey(id))),
  ...members.map(memberGroupLock),
]

const groupName = Effect.fnUntraced(function* (name: string) {
  const trimmed = name.trim()
  if (trimmed.length === 0 || trimmed.length > 120) {
    return yield* new InvalidRequestError({
      message: "A group's name is 1 to 120 characters",
    })
  }
  return trimmed
})

// A group with no Brick, which has nothing to encrypt.
const createGroup = (group: {
  id: string
  name: string
  person: AuthenticatedUser
}) =>
  createInstanceGroupEffect({
    createdBy: group.person.id,
    id: group.id,
    name: group.name,
  }).pipe(Effect.catchTag("CredentialError", (cause) => Effect.die(cause)))

// Every Relay a change reaches, so each open page of a member hears of it.
const publishMembers = (
  ...lists: ReadonlyArray<ReadonlyArray<Pick<InstanceGroupMember, "relayId">>>
) => publishGroupChange({ members: lists.flat() })

export interface CreateManualInstanceGroupInput {
  // The same for every try of one create, so a retry makes one group.
  idempotencyKey: string
  /** The instances it starts with, by ID; each leaves any group it was in. */
  members: ReadonlyArray<string>
  name: string
}

/** Makes a group of instances someone already has. */
export const createManualInstanceGroup =
  operation<CreateManualInstanceGroupInput>()({
    name: "instance-group.create-manual",
    doing: "Making this group",
    authorize: ({ input, user }) =>
      Effect.gen(function* () {
        const person = yield* signedIn(user)
        const name = yield* groupName(input.name)
        const members = yield* groupable(person, input.members)
        const id = yield* reserveInstanceIdEffect(
          "group",
          `instance-group.create-manual:${person.id}:${input.idempotencyKey}`
        )
        const left = yield* groupsLeft(members, id)
        return { id, left, members, name, person }
      }),
    locks: ({ context }) =>
      groupLocks([context.id, ...context.left.ids], context.members),
    run: ({ context }) =>
      Effect.gen(function* () {
        yield* createGroup(context)
        yield* moveInstanceGroupMembersEffect(context.id, context.members)
        return { id: context.id, members: context.members.length }
      }),
    audit: ({ context }) => ({ id: context.id, kind: "instance-group" }),
    publish: ({ context }) =>
      publishMembers(context.members, context.left.members),
  })

export interface AddInstanceGroupMembersInput {
  groupId: string
  /** Instances by ID; each leaves any group it was in. */
  members: ReadonlyArray<string>
}

/** Puts instances in a group someone can see. */
export const addInstanceGroupMembers =
  operation<AddInstanceGroupMembersInput>()({
    name: "instance-group.add",
    doing: "Changing this group",
    authorize: ({ input, user }) =>
      Effect.gen(function* () {
        const person = yield* signedIn(user)
        const group = yield* visibleGroup(person, input.groupId)
        const members = yield* groupable(person, input.members)
        const left = yield* groupsLeft(members, group.id)
        return { group, left, members }
      }),
    locks: ({ context }) =>
      groupLocks([context.group.id, ...context.left.ids], context.members),
    run: ({ context }) =>
      Effect.gen(function* () {
        const added = context.members.filter(
          (member) =>
            !context.group.members.some(
              (kept) => kept.instanceId === member.instanceId
            )
        )
        yield* moveInstanceGroupMembersEffect(context.group.id, added)
        return { added: added.length, id: context.group.id }
      }),
    changed: (result) => result.added > 0,
    audit: ({ context }) => ({ id: context.group.id, kind: "instance-group" }),
    publish: ({ context }) =>
      publishMembers(
        context.group.members,
        context.members,
        context.left.members
      ),
  })

export interface RemoveInstanceGroupMemberInput {
  groupId: string
  /** The member taken out, which then is in no group. */
  instanceId: string
}

/**
 * Takes one instance out of its group. Its own permission is enough: the
 * rest of the group isn't changed. The last one out ends the group.
 */
export const removeInstanceGroupMember =
  operation<RemoveInstanceGroupMemberInput>()({
    name: "instance-group.remove",
    doing: "Changing this group",
    authorize: ({ input, user }) =>
      Effect.gen(function* () {
        const person = yield* signedIn(user)
        const group = yield* visibleGroup(person, input.groupId)
        const member = group.members.find(
          (kept) => kept.instanceId === input.instanceId
        )
        if (!member) {
          return yield* new InvalidRequestError({
            message: `${input.instanceId} isn't in ${group.name}`,
          })
        }
        yield* groupable(person, [member.instanceId])
        return { group, member }
      }),
    locks: ({ context }) => groupLocks([context.group.id], [context.member]),
    run: ({ context }) =>
      Effect.gen(function* () {
        yield* removeInstanceGroupMemberEffect(context.member.instanceId)
        return {
          // Whether taking it out ended the group.
          ended: context.group.members.length === 1,
          id: context.group.id,
        }
      }),
    audit: ({ context }) => ({ id: context.group.id, kind: "instance-group" }),
    publish: ({ context }) => publishMembers(context.group.members),
  })

export interface SplitInstanceGroupInput {
  groupId: string
  idempotencyKey: string
  /** The members that leave for the new group, by ID. */
  members: ReadonlyArray<string>
  /** The new group's name. */
  name: string
}

/**
 * Moves some of a group's members into a new group of their own. What a
 * Brick that made the group keeps stays with it.
 */
export const splitInstanceGroup = operation<SplitInstanceGroupInput>()({
  name: "instance-group.split",
  doing: "Splitting this group",
  authorize: ({ input, user }) =>
    Effect.gen(function* () {
      const person = yield* signedIn(user)
      const name = yield* groupName(input.name)
      const group = yield* visibleGroup(person, input.groupId)
      const members = yield* groupable(person, input.members)
      const stray = members.find(
        (member) =>
          !group.members.some((kept) => kept.instanceId === member.instanceId)
      )
      if (stray) {
        return yield* new InvalidRequestError({
          message: `${stray.instanceId} isn't in ${group.name}`,
        })
      }
      const id = yield* reserveInstanceIdEffect(
        "group",
        `instance-group.split:${person.id}:${input.idempotencyKey}`
      )
      return { group, id, members, name, person }
    }),
  locks: ({ context }) =>
    groupLocks([context.group.id, context.id], context.members),
  run: ({ context }) =>
    Effect.gen(function* () {
      yield* createGroup(context)
      yield* moveInstanceGroupMembersEffect(context.id, context.members)
      return {
        id: context.id,
        // Whether every member left, which ends the group split.
        ended: context.members.length === context.group.members.length,
        from: context.group.id,
      }
    }),
  audit: ({ context }) => ({ id: context.group.id, kind: "instance-group" }),
  publish: ({ context }) => publishMembers(context.group.members),
})

export interface RenameInstanceGroupInput {
  groupId: string
  name: string
}

/** Renames a group, for someone who may group every member of it. */
export const renameInstanceGroup = operation<RenameInstanceGroupInput>()({
  name: "instance-group.rename",
  doing: "Renaming this group",
  authorize: ({ input, user }) =>
    Effect.gen(function* () {
      const person = yield* signedIn(user)
      const name = yield* groupName(input.name)
      const { can, group } = yield* visibleGroupEffect(person, input.groupId)
      if (!changesAll(can, group)) {
        return yield* new PermissionDeniedError({
          message: "Renaming a group takes changing every member of it",
        })
      }
      return { group, name }
    }),
  locks: ({ context }) => [exclusive(instanceGroupKey(context.group.id))],
  run: ({ context }) =>
    Effect.gen(function* () {
      yield* renameInstanceGroupEffect(context.group.id, context.name)
      return { id: context.group.id, name: context.name }
    }),
  changed: () => true,
  audit: ({ context }) => ({ id: context.group.id, kind: "instance-group" }),
  publish: ({ context }) => publishMembers(context.group.members),
})

// Renaming a group, or changing its icon, takes changing every member.
const changesAll = (can: MemberAccess, group: InstanceGroup) =>
  group.members.every((member) => can(member, "group"))

/**
 * One group as this person may see it, by its ID: its members they may
 * read, each with whether they may take it out, and what they may do with
 * the group itself.
 */
export const readInstanceGroupViewEffect = Effect.fn("instanceGroups.view")(
  function* (user: AuthenticatedUser, groupId: string) {
    const { can, group } = yield* visibleGroupEffect(user, groupId)
    return yield* viewOf(can, group)
  }
)

const viewOf = Effect.fnUntraced(function* (
  can: MemberAccess,
  group: InstanceGroup
) {
  const members = group.members
    .filter((member) => can(member, "read"))
    .map((member) => ({ ...member, canRemove: can(member, "group") }))
  const workspaces = yield* relayWorkspacesEffect()
  return {
    brick: publicGroupBrick(group.brick),
    canDelete: group.members.every((member) => can(member, "delete")),
    canRename: changesAll(can, group),
    /** Members this person may not see. */
    hidden: group.members.length - members.length,
    id: group.id,
    members,
    name: group.name,
    /** Those that own the members they see. */
    workspaces: workspacesOf(members, workspaces),
  }
})

/** What a group page and `kiln group info` show of a group. */
export type InstanceGroupView = Effect.Success<ReturnType<typeof viewOf>>
