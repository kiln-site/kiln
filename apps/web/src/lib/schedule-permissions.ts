import { securityNotifyPermissions } from "@/lib/security"
import { instancePowerPermission } from "@workspace/contracts"
import {
  scheduleActionAppliesToTarget,
  scheduleRequiresAdmin,
  type ScheduleAction,
  type ScheduleTarget,
} from "@workspace/contracts/schedules"

import type { AuthenticatedUser } from "@/lib/auth-session"
import type { AccessGrant } from "@/lib/access-control"
import { isPlatformAdmin } from "@/lib/access-control"
import type { AccessPermission } from "@/lib/permissions"
import { appBackupPermission } from "@/lib/backup-target-permissions"
import { grantHasPermission } from "@/lib/permissions"

type ScheduleViewer = Pick<
  AuthenticatedUser,
  "adminView" | "isDevelopmentBypass" | "role"
>

type SchedulePowerAction = Extract<ScheduleAction, { type: "power" }>

/** Power actions carry their own sub-permission, so enforcement never guesses one. */
type ScheduleActionPermissionInput =
  | Pick<Exclude<ScheduleAction, { type: "power" }>, "type">
  | Pick<SchedulePowerAction, "action" | "type">

const powerActions = ["start", "stop", "restart", "kill"] as const

// The kinds whose power a schedule can change.
function isPowerTarget(kind: ScheduleTarget["kind"]): boolean {
  return kind === "instance" || kind === "database" || kind === "app"
}

export function scheduleActionPermission(
  action: ScheduleActionPermissionInput,
  target: Pick<ScheduleTarget, "kind">
): AccessPermission | null {
  if (action.type === "deploy") return "instance.deploy"
  if (action.type === "check_updates") return "instance.deploy"
  if (action.type === "security_scan")
    return target.kind === "volume" || target.kind === "all"
      ? null
      : securityNotifyPermissions[
          target.kind === "node" ? "relay" : target.kind
        ]
  if (action.type === "docker_cleanup") return "relay.configure"
  if (action.type === "sync") return null
  if (action.type === "run_schedule") return null
  if (action.type === "update_kiln") return null
  if (action.type === "wait") return null
  if (action.type === "console_command") {
    if (target.kind === "instance") return "instance.console.write"
    // A database's or an App's command runs in a shell in its container,
    // as its terminal does.
    if (target.kind === "database" || target.kind === "app") {
      return "instance.terminal"
    }
    return null
  }
  if (action.type === "power") {
    // As starting or stopping it by hand does.
    return isPowerTarget(target.kind)
      ? instancePowerPermission(action.action)
      : null
  }
  // An App's backups follow its files' permissions, as manual ones do;
  // stopping it for one takes more, which the server checks.
  if (target.kind === "app") return appBackupPermission("backup.create")
  return "backup.create"
}

/**
 * Offering an action only asks whether the caller could schedule it at all.
 * A power option needs any instance power sub-permission; the enforcement path
 * still checks the exact action the schedule runs.
 */
export function scheduleActionOptionPermissions(
  type: ScheduleAction["type"],
  target: Pick<ScheduleTarget, "kind">
): ReadonlyArray<AccessPermission> {
  if (type === "power") {
    return isPowerTarget(target.kind)
      ? powerActions.map(instancePowerPermission)
      : []
  }
  const permission = scheduleActionPermission({ type }, target)
  return permission === null ? [] : [permission]
}

/**
 * Whether grants allow a permission on a target: a grant on its Relay, or
 * on the target itself. For an App that is what `hasAppPermission` checks.
 */
export function hasScheduleTargetPermission(input: {
  grants: ReadonlyArray<AccessGrant>
  permission: AccessPermission
  target: ScheduleTarget
  user: ScheduleViewer
}): boolean {
  if (isPlatformAdmin(input.user)) return true
  return input.grants.some((grant) => {
    if (
      grant.relayId !== input.target.relayId ||
      !grantHasPermission(grant, input.permission)
    ) {
      return false
    }
    if (grant.resourceType === "relay") return true
    return (
      grant.resourceType === input.target.kind &&
      grant.resourceId === input.target.id
    )
  })
}

/**
 * Whether someone sees a schedule and how it went: with `schedule.read` on
 * all it targets. What follows a tag is platform administrators' alone.
 */
export function canReadSchedule({
  grants,
  tagged,
  targets,
  user,
}: {
  grants: ReadonlyArray<AccessGrant>
  tagged: boolean
  targets: ReadonlyArray<ScheduleTarget>
  user: ScheduleViewer
}): boolean {
  if (isPlatformAdmin(user)) return true
  return (
    !tagged &&
    targets.length > 0 &&
    scheduleAuthorizationFailure({
      actions: [],
      grants,
      schedulePermission: "schedule.read",
      targets,
      user,
    }) === null
  )
}

export function scheduleAuthorizationFailure(input: {
  actions: ReadonlyArray<ScheduleAction>
  grants: ReadonlyArray<AccessGrant>
  schedulePermission: AccessPermission
  targets: ReadonlyArray<ScheduleTarget>
  user: ScheduleViewer
}): string | null {
  if (
    !isPlatformAdmin(input.user) &&
    input.actions.some((action) => scheduleRequiresAdmin(action.type))
  )
    return "Only platform administrators can schedule this action."
  for (const target of input.targets) {
    if (target.kind === "relay" && !isPlatformAdmin(input.user)) {
      return "Only a platform administrator can schedule actions for Kiln"
    }
    if (target.kind === "all" && !isPlatformAdmin(input.user)) {
      return "Only a platform administrator can schedule actions for All instances"
    }
    if (
      !hasScheduleTargetPermission({
        grants: input.grants,
        permission: input.schedulePermission,
        target,
        user: input.user,
      })
    ) {
      return `You do not have ${input.schedulePermission} permission for ${target.name}`
    }
    for (const action of input.actions) {
      if (!scheduleActionAppliesToTarget(action, target)) continue
      const permission = scheduleActionPermission(action, target)
      if (
        permission &&
        !hasScheduleTargetPermission({
          grants: input.grants,
          permission,
          target,
          user: input.user,
        })
      ) {
        return `You do not have ${permission} permission for ${target.name}`
      }
    }
  }
  return null
}
