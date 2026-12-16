import { runScheduledDockerCleanup } from "./relay-docker"
import type { ScheduleStep } from "./schedule-actions.server"

export async function scheduleDockerCleanup({
  target,
  user,
}: ScheduleStep): Promise<void> {
  if (target.kind !== "node")
    throw new Error("Choose a Relay for Docker cleanup")
  await runScheduledDockerCleanup(user, target.relayId)
}
