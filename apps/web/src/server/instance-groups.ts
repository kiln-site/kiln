import { createServerFn } from "@tanstack/react-start"
import {
  appNameSchema,
  brickSourceSchema,
  brickVariableValuesSchema,
  instanceIdSchema,
  relayIdSchema,
  resourceKindSchema,
} from "@workspace/contracts"
import { z } from "zod"

import { deleteConfirmationSchema } from "@/lib/delete-confirmation"
import { runOperationPromise } from "@/operations/operation"
import { requireEligibleResourceUser } from "@/server/auth"
import {
  deleteInstanceGroup as deleteInstanceGroupOperation,
  getInstanceGroupEffect,
  listInstanceGroupsForEffect,
} from "@/server/instance-group-access.server"
import { createInstanceGroupFor } from "@/server/instance-group-create.server"
import {
  addInstanceGroupMembers as addInstanceGroupMembersOperation,
  createManualInstanceGroup,
  MAXIMUM_GROUPED,
  readInstanceGroupViewEffect,
  removeInstanceGroupMember as removeInstanceGroupMemberOperation,
  renameInstanceGroup as renameInstanceGroupOperation,
  splitInstanceGroup as splitInstanceGroupOperation,
} from "@/server/instance-group-change.server"
import { runAppEffect } from "@/effect/runtime"

const memberInputSchema = z.strictObject({
  instanceId: instanceIdSchema,
  kind: resourceKindSchema,
  relayId: relayIdSchema,
})
const deleteInstanceGroupInputSchema = z.strictObject({
  ...deleteConfirmationSchema.shape,
  // The members to delete with it. The rest stay, in no group.
  delete: z.array(instanceIdSchema).max(64),
  groupId: instanceIdSchema,
})

const groupIdSchema = z.strictObject({ groupId: instanceIdSchema })
const groupNameSchema = z.string().trim().min(1).max(120)
const groupedSchema = z.array(instanceIdSchema).min(1).max(MAXIMUM_GROUPED)

const createInstanceGroupInputSchema = z.strictObject({
  // The group Brick it is installed from, and its answers.
  brick: brickSourceSchema,
  idempotencyKey: z.uuid(),
  name: appNameSchema,
  relayId: relayIdSchema,
  variables: brickVariableValuesSchema.optional(),
})

// Installs a group Brick: what it makes, kept together as a group.
export const createInstanceGroup = createServerFn({ method: "POST" })
  .validator(createInstanceGroupInputSchema)
  .handler(async ({ data }) =>
    createInstanceGroupFor({ user: await requireEligibleResourceUser() }, data)
  )

// The group an instance is in, with the members this person may see.
export const getInstanceGroup = createServerFn({ method: "GET" })
  .validator(memberInputSchema)
  .handler(async ({ data }) =>
    runAppEffect(
      "instanceGroups.get",
      getInstanceGroupEffect(await requireEligibleResourceUser(), data)
    )
  )

// Every group, each with the members this person may see.
export const getInstanceGroups = createServerFn({ method: "GET" }).handler(
  async () =>
    runAppEffect(
      "instanceGroups.listFor",
      listInstanceGroupsForEffect(await requireEligibleResourceUser())
    )
)

// Forgets a group, deleting the members chosen. Asks the group's name and
// the account password, as deleting any one of them does.
export const deleteInstanceGroup = createServerFn({ method: "POST" })
  .validator(deleteInstanceGroupInputSchema)
  .handler(async ({ data }) =>
    runOperationPromise(deleteInstanceGroupOperation, data, {
      user: await requireEligibleResourceUser(),
    })
  )

// One group by its ID, as this person may see it, for its page.
export const getInstanceGroupById = createServerFn({ method: "GET" })
  .validator(groupIdSchema)
  .handler(async ({ data }) =>
    runAppEffect(
      "instanceGroups.view",
      readInstanceGroupViewEffect(
        await requireEligibleResourceUser(),
        data.groupId
      )
    )
  )

// Makes a group of instances someone already has, each leaving any group
// it was in.
export const createGroupOfInstances = createServerFn({ method: "POST" })
  .validator(
    z.strictObject({
      idempotencyKey: z.uuid(),
      members: groupedSchema,
      name: groupNameSchema,
    })
  )
  .handler(async ({ data }) =>
    runOperationPromise(createManualInstanceGroup, data, {
      user: await requireEligibleResourceUser(),
    })
  )

// Puts instances in a group, each leaving any group it was in.
export const addInstanceGroupMembers = createServerFn({ method: "POST" })
  .validator(groupIdSchema.extend({ members: groupedSchema }))
  .handler(async ({ data }) =>
    runOperationPromise(addInstanceGroupMembersOperation, data, {
      user: await requireEligibleResourceUser(),
    })
  )

// Takes one instance out of its group.
export const removeInstanceGroupMember = createServerFn({ method: "POST" })
  .validator(groupIdSchema.extend({ instanceId: instanceIdSchema }))
  .handler(async ({ data }) =>
    runOperationPromise(removeInstanceGroupMemberOperation, data, {
      user: await requireEligibleResourceUser(),
    })
  )

// Moves some of a group's members into a new group of their own.
export const splitInstanceGroup = createServerFn({ method: "POST" })
  .validator(
    groupIdSchema.extend({
      idempotencyKey: z.uuid(),
      members: groupedSchema,
      name: groupNameSchema,
    })
  )
  .handler(async ({ data }) =>
    runOperationPromise(splitInstanceGroupOperation, data, {
      user: await requireEligibleResourceUser(),
    })
  )

export const renameInstanceGroup = createServerFn({ method: "POST" })
  .validator(groupIdSchema.extend({ name: groupNameSchema }))
  .handler(async ({ data }) =>
    runOperationPromise(renameInstanceGroupOperation, data, {
      user: await requireEligibleResourceUser(),
    })
  )
