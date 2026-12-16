import type {
  ScheduleAction,
  ScheduleTarget,
} from "@workspace/contracts/schedules"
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
export async function runHearthStep(_step: ScheduleStep): Promise<void> {
  throw new Error("This action cannot run in Hearth")
}
