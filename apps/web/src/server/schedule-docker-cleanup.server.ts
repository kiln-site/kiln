import { runScheduledDockerCleanup } from "./relay-docker"
import type { PersonScheduleStep } from "./schedule-actions.server"

export async function scheduleDockerCleanup({
  action,
  target,
  caller,
}: PersonScheduleStep): Promise<void> {
  if (target.kind !== "node" || action.type !== "docker_cleanup")
    throw new Error("Choose a Relay for Docker cleanup")
  await runScheduledDockerCleanup(caller, target.relayId, action.selection)
}
