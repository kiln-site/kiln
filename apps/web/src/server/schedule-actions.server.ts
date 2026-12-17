import type {
  ScheduleAction,
  ScheduleTarget,
} from "@workspace/contracts/schedules"
import { scheduleDeploy } from "./schedule-deploy.server"
import { scheduleCheckUpdates } from "./schedule-check-updates.server"
import { scheduleSecurityScan } from "./schedule-security-scan.server"
import { scheduleDockerCleanup } from "./schedule-docker-cleanup.server"
import { scheduleSync } from "./schedule-sync.server"
import { scheduleRunSchedule } from "./schedule-run-schedule.server"
import { scheduleKilnUpdate } from "./schedule-kiln-update.server"
import type { AuthenticatedUser } from "@/lib/auth-session"

export interface ScheduleStep {
  readonly action: ScheduleAction
  /**
   * Admit as scheduled work while authorizing and auditing the owner, or,
   * for Kiln's own automations, as Hearth's own work with no person.
   */
  readonly caller: {
    readonly user: AuthenticatedUser | null
    readonly initiator: "system"
  }
  readonly target: ScheduleTarget
  readonly scheduleId: string
  readonly runId: string
}

/** A step of a person's schedule, acting for them. */
export interface PersonScheduleStep extends ScheduleStep {
  readonly caller: {
    readonly user: AuthenticatedUser
    readonly initiator: "system"
  }
}

// Keep dispatch on the trusted side of the control connection. Each action
// enters the same operation as its interactive counterpart.
export async function runHearthStep(step: ScheduleStep): Promise<void> {
  if (step.action.type === "check_updates") return scheduleCheckUpdates(step)
  const { user } = step.caller
  // Only the actions above can act for Kiln itself.
  if (!user) throw new Error("Kiln's own automations can't run this action")
  const person = { ...step, caller: { ...step.caller, user } }
  if (step.action.type === "deploy") return scheduleDeploy(person)
  if (step.action.type === "security_scan") return scheduleSecurityScan(person)
  if (step.action.type === "docker_cleanup")
    return scheduleDockerCleanup(person)
  if (step.action.type === "sync")
    return scheduleSync(person, step.action.referenceId)
  if (step.action.type === "run_schedule")
    return scheduleRunSchedule(person, step.action.referenceId)
  if (step.action.type === "update_kiln") return scheduleKilnUpdate(person)
  throw new Error("This action cannot run in Hearth")
}
