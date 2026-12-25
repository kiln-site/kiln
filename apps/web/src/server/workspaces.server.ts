import { randomUUID } from "node:crypto"

import { newInstanceId } from "@workspace/contracts"
import { Effect } from "effect"

import { WorkspaceInvitationEmail } from "@/emails/workspace-invitation-email"
import { sendEmail } from "@/effect/email"
import { forkAppEffect } from "@/effect/runtime"
import {
  addAllowanceEffect,
  answerInvitationEffect,
  changeMemberEffect,
  createProvisioningTokenEffect,
  createWorkspaceEffect,
  deletePlanEffect,
  deleteProvisioningTokenEffect,
  deleteWorkspaceEffect,
  inviteMemberEffect,
  lockWorkspaceEffect,
  provisionAllowanceEffect,
  provisionWorkspaceEffect,
  removeAllowanceEffect,
  removeMemberEffect,
  renameWorkspaceEffect,
  savePlanEffect,
  type ProvisionedAllowance,
} from "@/effect/workspace-changes"
import {
  workspaceIdByRefEffect,
  type WorkspaceChange,
} from "@/effect/workspaces"
import { publishResourceAccessChange } from "@/lib/access-policy-mutations"
import { setupUrl } from "@/lib/account-setup-links"
import type { AuthenticatedUser } from "@/lib/auth-session"
import { emailDeliveryConfig, kilnPublicUrl } from "@/lib/environment"
import { publishRealtimeChange } from "@/lib/realtime-source.server"
import type {
  AddAllowance,
  CreateWorkspace,
  SavePlan,
  WorkspaceRole,
} from "@/lib/workspaces"
import { emailKey, exclusive, userKey, workspaceKey } from "@/operations/lanes"
import {
  operation,
  platformAdministrator,
  signedIn,
} from "@/operations/operation"

// Changes to workspaces (docs/workspaces.md). Whether someone may make one
// is decided where it's made, while it holds the workspace: their part in it
// may have changed since they opened the page.

interface InWorkspace {
  readonly workspaceId: string
}

const locks = ({ input }: { input: InWorkspace }) => [
  exclusive(workspaceKey(input.workspaceId)),
]
const audited = (id: string) => ({ id, kind: "workspace" })
const audit = ({ input }: { input: InWorkspace }) => audited(input.workspaceId)

/** Tells open pages, and Relays, whose access and workspaces changed. */
export const publishWorkspaceChange = (change: WorkspaceChange) => {
  const { members, people, relayIds } = change
  if (members.length)
    publishRealtimeChange({
      audience: { kind: "users", userIds: [...members] },
      topics: ["workspaces"],
      type: "hearth.invalidate",
    })
  publishWorkspaceDirectory()
  if (people.length) void publishResourceAccessChange(people, relayIds)
}
const announce = (change: WorkspaceChange) =>
  Effect.sync(() => publishWorkspaceChange(change))

// A plan anyone may start a workspace on is offered to everyone.
const publishPlans = () =>
  publishRealtimeChange({
    audience: { kind: "authenticated" },
    topics: ["workspaces"],
    type: "hearth.invalidate",
  })

/** Tells whoever runs Kiln that its workspaces changed. */
const publishWorkspaceDirectory = () =>
  publishRealtimeChange({
    audience: { kind: "platform-admins" },
    topics: ["workspaces"],
    type: "hearth.invalidate",
  })

/** How whoever holds a link to set up an account comes to be trusted. */
const setupProof = () => (emailDeliveryConfig() ? "email" : "manual")

/**
 * Tells someone about their place in a workspace. Without email, whoever put
 * them there passes the link on, which also sets up a new person's account.
 */
const welcome = (input: {
  readonly by: AuthenticatedUser
  readonly email: string
  readonly operationId: string
  /** Null for a workspace set up for them, which is theirs already. */
  readonly role: WorkspaceRole | null
  readonly setupToken: string | null
  readonly workspaceId: string
  readonly workspaceName: string
}) =>
  Effect.sync(() => {
    // Names what it's for, so the page can say when it's for someone else.
    // Quoted, as the router reads an ID like 1234567890e1 as a number.
    const path = `/settings/workspaces?invitation=%22${input.workspaceId}%22`
    const url = input.setupToken
      ? setupUrl(input.setupToken, path)
      : new URL(path, kilnPublicUrl()).toString()
    if (!emailDeliveryConfig()) return { url }
    // Not waited on: it's theirs whether or not it arrives.
    forkAppEffect(
      "Workspaces.emailInvitation",
      sendEmail({
        idempotencyKey: `workspace-invitation/${input.operationId}`,
        react: WorkspaceInvitationEmail({
          hearthUrl: kilnPublicUrl().toString(),
          inviterName: input.by.name,
          newAccount: input.setupToken !== null,
          role: input.role,
          url,
          workspaceName: input.workspaceName,
        }),
        subject: input.role
          ? `You've been invited to ${input.workspaceName}`
          : `${input.workspaceName} is ready on Kiln`,
        to: input.email,
      }).pipe(
        Effect.catch((error) =>
          Effect.logWarning("A workspace invitation wasn't sent", error)
        )
      )
    )
    return { url: null }
  })

export const createWorkspace = operation<CreateWorkspace>()({
  name: "workspace.create",
  doing: "Creating a workspace",
  authorize: ({ input, user }) =>
    (input.provision ? platformAdministrator(user) : signedIn(user)).pipe(
      Effect.map((person) => ({ id: newInstanceId(), person }))
    ),
  locks: ({ context, input }) => [
    exclusive(
      input.provision
        ? emailKey(input.provision.ownerEmail)
        : userKey(context.person.id)
    ),
  ],
  run: ({ context: { id, person }, input, operationId }) =>
    createWorkspaceEffect(id, person, input, setupProof()).pipe(
      Effect.tap(announce),
      Effect.flatMap(({ setupToken }) =>
        input.provision
          ? welcome({
              by: person,
              email: input.provision.ownerEmail,
              operationId,
              role: null,
              setupToken,
              workspaceId: id,
              workspaceName: input.name,
            })
          : Effect.succeed({ url: null })
      ),
      Effect.map(({ url }) => ({ id, url }))
    ),
  audit: ({ context }) => audited(context.id),
})

export const renameWorkspace = operation<InWorkspace & { name: string }>()({
  name: "workspace.rename",
  doing: "Changing this workspace",
  authorize: ({ user }) => signedIn(user),
  locks,
  run: ({ context: person, input }) =>
    renameWorkspaceEffect(input.workspaceId, person, input.name).pipe(
      Effect.tap(announce),
      Effect.asVoid
    ),
  audit,
})

export const deleteWorkspace = operation<InWorkspace>()({
  name: "workspace.delete",
  doing: "Deleting this workspace",
  authorize: ({ user }) => signedIn(user),
  locks,
  run: ({ context: person, input }) =>
    deleteWorkspaceEffect(input.workspaceId, person).pipe(
      Effect.tap(announce),
      Effect.asVoid
    ),
  audit,
})

export const inviteMember = operation<
  InWorkspace & { email: string; role: WorkspaceRole }
>()({
  name: "workspace.member.invite",
  doing: "Changing who is in this workspace",
  authorize: ({ user }) => signedIn(user),
  locks: ({ input }) => [
    exclusive(workspaceKey(input.workspaceId)),
    exclusive(emailKey(input.email)),
  ],
  run: ({ context: person, input, operationId }) =>
    inviteMemberEffect(input.workspaceId, person, input, setupProof()).pipe(
      Effect.tap(announce),
      Effect.flatMap(({ setupToken, workspaceName }) =>
        welcome({
          by: person,
          email: input.email,
          operationId,
          role: input.role,
          setupToken,
          workspaceId: input.workspaceId,
          workspaceName,
        })
      )
    ),
  audit,
})

export const answerWorkspaceInvitation = operation<
  InWorkspace & { accept: boolean }
>()({
  name: "workspace.invitation.answer",
  doing: "Changing who is in this workspace",
  authorize: ({ user }) => signedIn(user),
  locks,
  run: ({ context: person, input }) =>
    answerInvitationEffect(input.workspaceId, person, input.accept).pipe(
      Effect.tap(announce),
      Effect.asVoid
    ),
  audit,
})

export const changeMember = operation<
  InWorkspace & { member: string; role: WorkspaceRole }
>()({
  name: "workspace.member.change",
  doing: "Changing who is in this workspace",
  authorize: ({ user }) => signedIn(user),
  locks,
  run: ({ context: person, input }) =>
    changeMemberEffect(input.workspaceId, person, input).pipe(
      Effect.tap(announce),
      Effect.asVoid
    ),
  audit,
})

export const removeMember = operation<InWorkspace & { member: string }>()({
  name: "workspace.member.remove",
  doing: "Changing who is in this workspace",
  authorize: ({ user }) => signedIn(user),
  locks,
  run: ({ context: person, input }) =>
    removeMemberEffect(input.workspaceId, person, input.member).pipe(
      Effect.tap(announce),
      Effect.asVoid
    ),
  audit,
})

export const lockWorkspace = operation<InWorkspace & { locked: boolean }>()({
  name: "workspace.lock",
  doing: "Changing this workspace",
  authorize: ({ user }) => platformAdministrator(user),
  locks,
  run: ({ input }) =>
    lockWorkspaceEffect(input.workspaceId, input.locked).pipe(
      Effect.tap(announce),
      Effect.asVoid
    ),
  audit,
})

export const addAllowance = operation<AddAllowance>()({
  name: "workspace.allowance.add",
  doing: "Changing what this workspace may use",
  authorize: ({ user }) => platformAdministrator(user),
  locks,
  run: ({ input }) =>
    addAllowanceEffect(input).pipe(Effect.tap(announce), Effect.asVoid),
  audit,
})

export const removeAllowance = operation<
  InWorkspace & { allowanceId: string }
>()({
  name: "workspace.allowance.remove",
  doing: "Changing what this workspace may use",
  authorize: ({ user }) => platformAdministrator(user),
  locks,
  run: ({ input }) =>
    removeAllowanceEffect(input).pipe(Effect.tap(announce), Effect.asVoid),
  audit,
})

// All plans together: which one people may start alone is a choice among
// them.
const plansKey = "workspace-plans"

export const savePlan = operation<SavePlan>()({
  name: "workspacePlan.save",
  doing: "Changing this Kiln's plans",
  authorize: ({ input, user }) =>
    platformAdministrator(user).pipe(
      Effect.as({ id: input.id ?? randomUUID() })
    ),
  locks: () => [exclusive(plansKey)],
  run: ({ context: { id }, input }) =>
    savePlanEffect(id, input).pipe(Effect.tap(announce), Effect.as({ id })),
  audit: ({ context }) => ({ id: context.id, kind: "workspace-plan" }),
  publish: publishPlans,
})

export const deletePlan = operation<{ id: string }>()({
  name: "workspacePlan.delete",
  doing: "Changing this Kiln's plans",
  authorize: ({ user }) => platformAdministrator(user),
  locks: () => [exclusive(plansKey)],
  run: ({ input }) => deletePlanEffect(input.id),
  audit: ({ input }) => ({ id: input.id, kind: "workspace-plan" }),
  publish: publishPlans,
})

const tokensKey = "provisioning-tokens"

export const createProvisioningToken = operation<{ name: string }>()({
  name: "provisioningToken.create",
  doing: "Creating a provisioning token",
  authorize: ({ user }) =>
    platformAdministrator(user).pipe(
      Effect.map((person) => ({ id: randomUUID(), person }))
    ),
  locks: () => [exclusive(tokensKey)],
  run: ({ context: { id, person }, input }) =>
    createProvisioningTokenEffect(id, person.id, input.name),
  audit: ({ context }) => ({ id: context.id, kind: "provisioning-token" }),
  publish: publishWorkspaceDirectory,
})

export const deleteProvisioningToken = operation<{ id: string }>()({
  name: "provisioningToken.delete",
  doing: "Deleting a provisioning token",
  authorize: ({ user }) => platformAdministrator(user),
  locks: () => [exclusive(tokensKey)],
  run: ({ input }) => deleteProvisioningTokenEffect(input.id),
  audit: ({ input }) => ({ id: input.id, kind: "provisioning-token" }),
  publish: publishWorkspaceDirectory,
})

// What connectors ask for, already authenticated by their token
// (`provisioning-api.server.ts`). A reference names one thing whatever its
// workspace, so it's what these hold.
export const provisionWorkspace = operation<{
  email: string
  name?: string
  ref: string
}>()({
  name: "workspace.provision",
  doing: "Setting up a workspace",
  // The one it made before, or a new one's.
  authorize: ({ input }) =>
    workspaceIdByRefEffect(input.ref).pipe(
      Effect.map((known) => ({ id: known ?? newInstanceId() }))
    ),
  locks: ({ input }) => [
    exclusive(`workspace-ref:${input.ref}`),
    exclusive(emailKey(input.email)),
  ],
  run: ({ context, input }) =>
    provisionWorkspaceEffect(context.id, input).pipe(
      Effect.tap((change) => (change.created ? announce(change) : Effect.void)),
      Effect.map(({ created, id }) => ({ created, id }))
    ),
  audit: ({ context }) => audited(context.id),
})

export const provisionAllowance = operation<ProvisionedAllowance>()({
  name: "workspace.allowance.provision",
  doing: "Changing what this workspace may use",
  locks: ({ input }) => [
    exclusive(`workspace-allowance-ref:${input.ref}`),
    exclusive(workspaceKey(input.workspaceId)),
  ],
  run: ({ input }) =>
    provisionAllowanceEffect(input).pipe(Effect.tap(announce), Effect.asVoid),
  audit,
})
