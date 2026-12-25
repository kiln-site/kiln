import type { AccessPermission } from "@workspace/contracts/access-permissions"
import { instanceIdSchema } from "@workspace/contracts/instance-id"
import { z } from "zod"

// Workspaces, as Hearth's pages and server both see them (docs/workspaces.md).

export const workspaceRoles = [
  "owner",
  "administrator",
  "operator",
  "observer",
] as const
export const workspaceRoleSchema = z.enum(workspaceRoles)
export type WorkspaceRole = z.infer<typeof workspaceRoleSchema>

export const workspaceRoleLabels: Record<WorkspaceRole, string> = {
  administrator: "Administrator",
  observer: "Observer",
  operator: "Operator",
  owner: "Owner",
}

/** Whether a role may manage a workspace's people and add Relays to it. */
export const managesWorkspace = (role: WorkspaceRole | null | undefined) =>
  role === "owner" || role === "administrator"

/** The platform roles someone's own workspace has no limits for. */
export type RoleWithoutLimits = "admin" | "relay_creator"
export const roleWithoutLimits = (
  role: string | null | undefined
): RoleWithoutLimits | null =>
  role === "admin" || role === "relay_creator" ? role : null

export type WorkspaceStatus = "active" | "read_only" | "locked"

/** What a workspace may use. Null is no limit. */
export interface WorkspaceLimits {
  /** On destinations the platform provides; people's own never count. */
  readonly backupStorageBytes: number | null
  readonly relays: number | null
}

/** What a workspace uses of `WorkspaceLimits`. */
export interface WorkspaceUsage {
  readonly backupStorageBytes: number
  readonly relays: number
}

export interface AllowanceLimits extends WorkspaceLimits {
  readonly quantity: number
}

const total = (amounts: ReadonlyArray<number | null>) =>
  amounts.reduce<number | null>(
    (sum, amount) => (sum === null || amount === null ? null : sum + amount),
    0
  )

/**
 * What allowances add up to. Any without a limit leaves the whole without
 * one, and no allowance at all allows nothing.
 */
export function totalLimits(
  allowances: ReadonlyArray<AllowanceLimits>
): WorkspaceLimits {
  const of = (key: keyof WorkspaceLimits) =>
    total(
      allowances.map((allowance) => {
        const limit = allowance[key]
        return limit === null ? null : limit * allowance.quantity
      })
    )
  return { backupStorageBytes: of("backupStorageBytes"), relays: of("relays") }
}

/**
 * What's left of someone's permissions in a read-only workspace: reading,
 * taking their data out, and removing a Relay, which is how a workspace over
 * its limit gets back under it.
 */
const keptWhenReadOnly = new Set<AccessPermission>([
  "backup.create",
  "backup.download",
  "database.dump.export",
  "relay.delete",
])

/** Someone's permissions on a Relay, as its workspace's status leaves them. */
export function permissionsUnderStatus(
  permissions: Array<AccessPermission>,
  status: WorkspaceStatus
): Array<AccessPermission> {
  if (status === "locked") return []
  if (status !== "read_only") return permissions
  return permissions.filter(
    (permission) =>
      permission.endsWith(".read") || keptWhenReadOnly.has(permission)
  )
}

export const nameSchema = z.string().trim().min(1).max(80)
export const emailSchema = z
  .email()
  .transform((value) => value.trim().toLowerCase())
export const quantitySchema = z.number().int().min(1).max(1_000)
const limitShape = {
  backupStorageBytes: z
    .number()
    .int()
    .min(0)
    .max(2 ** 50)
    .nullable(),
  relays: z.number().int().min(0).max(100_000).nullable(),
}

export const workspaceIdSchema = z.strictObject({
  workspaceId: instanceIdSchema,
})
export const createWorkspaceSchema = z.strictObject({
  // Null to call it after its owner.
  name: nameSchema.nullable(),
  // Someone else's, on a plan or on none, which has no limits: only for
  // administrators. Without it, the caller's own, on the plan everyone's
  // starts on.
  provision: z
    .strictObject({ ownerEmail: emailSchema, planId: z.uuid().nullable() })
    .optional(),
})
export const renameWorkspaceSchema = workspaceIdSchema.extend({
  /** Null to call it after its owner again. */
  name: nameSchema.nullable(),
})
export const inviteMemberSchema = workspaceIdSchema.extend({
  email: emailSchema,
  role: workspaceRoleSchema,
})
export const memberSchema = workspaceIdSchema.extend({
  /** Their ID there (`WorkspaceMemberView`). */
  member: z.string().min(1).max(320),
})
export const changeMemberSchema = memberSchema.extend({
  role: workspaceRoleSchema,
})
export const answerWorkspaceInvitationSchema = workspaceIdSchema.extend({
  accept: z.boolean(),
})
export const lockWorkspaceSchema = workspaceIdSchema.extend({
  locked: z.boolean(),
})
export const addAllowanceSchema = workspaceIdSchema.extend({
  /** A plan's limits, or limits of its own. */
  grant: z.discriminatedUnion("kind", [
    z.strictObject({
      kind: z.literal("plan"),
      planId: z.uuid(),
      quantity: quantitySchema,
    }),
    z.strictObject({ kind: z.literal("custom"), ...limitShape }),
  ]),
})
export const removeAllowanceSchema = workspaceIdSchema.extend({
  allowanceId: z.uuid(),
})
export const savePlanSchema = z.strictObject({
  ...limitShape,
  id: z.uuid().nullable(),
  // What a connector calls it, which never changes once it has one.
  key: z
    .string()
    .trim()
    .regex(/^[a-z\d][a-z\d-]{0,62}$/u, "Use lowercase letters, numbers and -"),
  name: nameSchema,
  selfServe: z.boolean(),
})
export const planIdSchema = z.strictObject({ id: z.uuid() })
export const createProvisioningTokenSchema = z.strictObject({
  name: nameSchema,
})

export type CreateWorkspace = z.infer<typeof createWorkspaceSchema>
export type AddAllowance = z.infer<typeof addAllowanceSchema>
export type SavePlan = z.infer<typeof savePlanSchema>

export interface WorkspaceMemberView {
  /** Only for those who manage the workspace. */
  readonly email: string | null
  /** Their account's, or their address until they accept. */
  readonly id: string
  readonly name: string
  readonly role: WorkspaceRole
  readonly state: "active" | "invited"
}

export interface WorkspaceAllowanceView extends WorkspaceLimits {
  readonly id: string
  /**
   * What keeps it, and so is where it changes: the connector that provides
   * it, or the platform role of whoever's own workspace it is.
   */
  readonly keptBy: "connector" | "role" | null
  /** Where whoever pays for it changes it. */
  readonly manageUrl: string | null
  /** Its plan's name, or null for limits of its own. */
  readonly plan: string | null
  readonly quantity: number
}

export interface WorkspaceView extends OwningWorkspace {
  readonly allowances: ReadonlyArray<WorkspaceAllowanceView>
  /** Whether the viewer may change its people, its name and its icon. */
  readonly canManage: boolean
  /** Whether they may also change who owns it, and delete it. */
  readonly canOwn: boolean
  /** The name it was given, or null while it's called after its owner. */
  readonly givenName: string | null
  readonly limits: WorkspaceLimits
  readonly members: ReadonlyArray<WorkspaceMemberView>
  /** Whose own it is, if it's anyone's, and their role if it lifts limits. */
  readonly own: {
    readonly role: RoleWithoutLimits | null
    readonly userId: string
  } | null
  /** The viewer's role, or null for an administrator who isn't in it. */
  readonly role: WorkspaceRole | null
  readonly status: WorkspaceStatus
  readonly statusChangedAt: number
  readonly usage: WorkspaceUsage
}

/**
 * Whether the viewer may delete a workspace. Not someone's own with only them
 * in it, as a new one would be made for them.
 */
export const canDeleteWorkspace = ({
  canOwn,
  members,
  own,
}: Pick<WorkspaceView, "canOwn" | "members" | "own">) =>
  canOwn && !(own && members.length === 1)

/** An invitation the viewer hasn't answered, before they see any more. */
export interface WorkspaceInvitationView {
  readonly inviter: string | null
  readonly role: WorkspaceRole
  readonly workspace: OwningWorkspace
}

export interface MyWorkspaces {
  /** Whether they may start one of their own, having none. */
  readonly canCreate: boolean
  readonly invitations: ReadonlyArray<WorkspaceInvitationView>
  readonly workspaces: ReadonlyArray<WorkspaceView>
}

export interface WorkspacePlanView extends WorkspaceLimits {
  /** Of those on it, how many were given it, rather than starting on it. */
  readonly given: number
  readonly id: string
  readonly inUse: number
  readonly key: string
  readonly name: string
  readonly selfServe: boolean
}

export interface ProvisioningTokenView {
  readonly createdAt: number
  readonly id: string
  readonly lastUsedAt: number | null
  readonly name: string
}

export interface WorkspaceDirectory {
  readonly plans: ReadonlyArray<WorkspacePlanView>
  readonly tokens: ReadonlyArray<ProvisioningTokenView>
  readonly workspaces: ReadonlyArray<WorkspaceView>
}

/** One workspace, with the plans to choose from for those who run Kiln. */
export interface WorkspaceDetail {
  readonly plans: Array<WorkspacePlanView>
  readonly workspace: WorkspaceView
}

/**
 * A workspace as it's shown wherever it owns something, for whoever may see
 * that thing.
 */
export interface OwningWorkspace {
  readonly id: string
  readonly name: string
  /**
   * Whose picture it shows without an icon of its own, and whose name without
   * one of those. Null for Kiln's own, while it waits for an administrator.
   */
  readonly owner: { readonly id: string; readonly name: string } | null
}

/** A workspace someone may add a Relay to. */
export interface RelayWorkspaceOption extends OwningWorkspace {
  /** Null when it has room for another. */
  readonly refusal: string | null
  readonly status: WorkspaceStatus
}
