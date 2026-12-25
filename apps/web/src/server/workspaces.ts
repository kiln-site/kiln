import { createServerFn } from "@tanstack/react-start"
import type { RowDataPacket } from "mysql2/promise"
import { Effect } from "effect"

import { Database } from "@/effect/database"
import { runAppEffect } from "@/effect/runtime"
import {
  listMyWorkspacesEffect,
  listWorkspaceDirectoryEffect,
  relayWorkspaceOptionsEffect,
  workspaceDetailEffect,
} from "@/effect/workspaces"
import { isPlatformAdmin } from "@/lib/access-control"
import { databaseTable } from "@/lib/database-config"
import { assertRequestRateLimit } from "@/lib/request-rate-limit"
import {
  addAllowanceSchema,
  answerWorkspaceInvitationSchema,
  changeMemberSchema,
  createProvisioningTokenSchema,
  createWorkspaceSchema,
  inviteMemberSchema,
  lockWorkspaceSchema,
  memberSchema,
  planIdSchema,
  removeAllowanceSchema,
  renameWorkspaceSchema,
  savePlanSchema,
  workspaceIdSchema,
} from "@/lib/workspaces"
import { runOperationPromise } from "@/operations/operation"
import { requireEligibleResourceUser } from "@/server/auth"
import { requirePlatformAdministrator } from "@/server/platform-access.server"
import { accessActor } from "@/server/policy-verification.server"
import {
  addAllowance,
  answerWorkspaceInvitation,
  changeMember,
  createProvisioningToken,
  createWorkspace,
  deletePlan,
  deleteProvisioningToken,
  deleteWorkspace,
  inviteMember,
  lockWorkspace,
  removeAllowance,
  removeMember,
  renameWorkspace,
  savePlan,
} from "@/server/workspaces.server"

/** The viewer's workspaces, and those they're invited to. */
export const getMyWorkspaces = createServerFn({ method: "GET" }).handler(
  async () =>
    runAppEffect(
      "workspaces.mine",
      listMyWorkspacesEffect(await requireEligibleResourceUser())
    )
)

/** Every workspace, plan and provisioning token, for those who run Kiln. */
export const getWorkspaceDirectory = createServerFn({ method: "GET" }).handler(
  async () => {
    await requirePlatformAdministrator()
    return runAppEffect(
      "workspaces.directory",
      listWorkspaceDirectoryEffect(await requireEligibleResourceUser())
    )
  }
)

/** One workspace, for whoever is in it or runs Kiln, or null. */
export const getWorkspace = createServerFn({ method: "GET" })
  .validator(workspaceIdSchema)
  .handler(async ({ data }) =>
    runAppEffect(
      "workspaces.detail",
      workspaceDetailEffect(
        await requireEligibleResourceUser(),
        data.workspaceId
      )
    )
  )

/** The workspaces the viewer may add a Relay to. */
export const getRelayWorkspaces = createServerFn({ method: "GET" }).handler(
  async () =>
    runAppEffect(
      "workspaces.relayOptions",
      relayWorkspaceOptionsEffect(await requireEligibleResourceUser())
    )
)

export const startWorkspace = createServerFn({ method: "POST" })
  .validator(createWorkspaceSchema)
  .handler(async ({ data }) =>
    runOperationPromise(createWorkspace, data, {
      user: await requireEligibleResourceUser(),
    })
  )

export const saveWorkspaceName = createServerFn({ method: "POST" })
  .validator(renameWorkspaceSchema)
  .handler(async ({ data }) =>
    runOperationPromise(renameWorkspace, data, {
      user: await requireEligibleResourceUser(),
    })
  )

export const removeWorkspace = createServerFn({ method: "POST" })
  .validator(workspaceIdSchema)
  .handler(async ({ data }) =>
    runOperationPromise(deleteWorkspace, data, {
      user: await requireEligibleResourceUser(),
    })
  )

// Who is in a workspace is who may use its Relays, so what a policy asks
// before access to any of them changes is asked before this does.
async function memberActor(workspaceId: string) {
  const relays = await runAppEffect(
    "workspaces.relayScopes",
    Effect.flatMap(Effect.service(Database), (database) =>
      database.queryRows<RowDataPacket & { id: string }>(
        "workspaces.relayScopes",
        `SELECT id FROM ${databaseTable("relay")} WHERE workspace_id = ?`,
        [workspaceId]
      )
    )
  )
  return accessActor(
    relays.map(({ id }) => ({
      relayId: id,
      resourceId: id,
      resourceType: "relay" as const,
    }))
  )
}

export const inviteWorkspaceMember = createServerFn({ method: "POST" })
  .validator(inviteMemberSchema)
  .handler(async ({ data }) => {
    const user = await memberActor(data.workspaceId)
    // Each sends an email with a name they chose, and anyone may have a
    // workspace where a plan lets them start one.
    if (!isPlatformAdmin(user)) {
      const window = 10 * 60_000
      assertRequestRateLimit(`workspace.invite:${user.id}`, 20, window)
      assertRequestRateLimit(`workspace.invite:${data.email}`, 5, window)
    }
    return runOperationPromise(inviteMember, data, { user })
  })

export const answerInvitation = createServerFn({ method: "POST" })
  .validator(answerWorkspaceInvitationSchema)
  .handler(async ({ data }) =>
    runOperationPromise(answerWorkspaceInvitation, data, {
      user: await requireEligibleResourceUser(),
    })
  )

export const changeWorkspaceMember = createServerFn({ method: "POST" })
  .validator(changeMemberSchema)
  .handler(async ({ data }) =>
    runOperationPromise(changeMember, data, {
      user: await memberActor(data.workspaceId),
    })
  )

/** Takes someone out of a workspace, the viewer included. */
export const removeWorkspaceMember = createServerFn({ method: "POST" })
  .validator(memberSchema)
  .handler(async ({ data }) =>
    runOperationPromise(removeMember, data, {
      user: await memberActor(data.workspaceId),
    })
  )

export const setWorkspaceLocked = createServerFn({ method: "POST" })
  .validator(lockWorkspaceSchema)
  .handler(async ({ data }) =>
    runOperationPromise(lockWorkspace, data, {
      user: await requireEligibleResourceUser(),
    })
  )

export const giveWorkspaceAllowance = createServerFn({ method: "POST" })
  .validator(addAllowanceSchema)
  .handler(async ({ data }) =>
    runOperationPromise(addAllowance, data, {
      user: await requireEligibleResourceUser(),
    })
  )

export const takeWorkspaceAllowance = createServerFn({ method: "POST" })
  .validator(removeAllowanceSchema)
  .handler(async ({ data }) =>
    runOperationPromise(removeAllowance, data, {
      user: await requireEligibleResourceUser(),
    })
  )

export const saveWorkspacePlan = createServerFn({ method: "POST" })
  .validator(savePlanSchema)
  .handler(async ({ data }) =>
    runOperationPromise(savePlan, data, {
      user: await requireEligibleResourceUser(),
    })
  )

export const removeWorkspacePlan = createServerFn({ method: "POST" })
  .validator(planIdSchema)
  .handler(async ({ data }) =>
    runOperationPromise(deletePlan, data, {
      user: await requireEligibleResourceUser(),
    })
  )

export const addProvisioningToken = createServerFn({ method: "POST" })
  .validator(createProvisioningTokenSchema)
  .handler(async ({ data }) =>
    runOperationPromise(createProvisioningToken, data, {
      user: await requireEligibleResourceUser(),
    })
  )

export const removeProvisioningToken = createServerFn({ method: "POST" })
  .validator(planIdSchema)
  .handler(async ({ data }) =>
    runOperationPromise(deleteProvisioningToken, data, {
      user: await requireEligibleResourceUser(),
    })
  )
