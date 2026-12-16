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
  /** Admit as scheduled work while authorizing and auditing the owner. */
  readonly caller: {
    readonly user: AuthenticatedUser
    readonly initiator: "system"
  }
  readonly target: ScheduleTarget
  readonly scheduleId: string
  readonly runId: string
}

// Keep dispatch on the trusted side of the control connection. Each action
// enters the same operation as its interactive counterpart.
export async function runHearthStep(step: ScheduleStep): Promise<void> {
  if (step.action.type === "deploy") return scheduleDeploy(step)
  if (step.action.type === "check_updates") return scheduleCheckUpdates(step)
  if (step.action.type === "security_scan") return scheduleSecurityScan(step)
  if (step.action.type === "docker_cleanup") return scheduleDockerCleanup(step)
  if (step.action.type === "sync")
    return scheduleSync(step, step.action.referenceId)
  if (step.action.type === "run_schedule")
    return scheduleRunSchedule(step, step.action.referenceId)
  if (step.action.type === "update_kiln") return scheduleKilnUpdate(step)
  throw new Error("This action cannot run in Hearth")
}
