import { PermissionDeniedError } from "@/effect/errors"
import { isPlatformAdmin } from "@/lib/access-control"
import { runOperationPromise } from "@/operations/operation"
import { runSync } from "./github-sync.server"
import type { PersonScheduleStep } from "./schedule-actions.server"

export async function scheduleSync(
  { target, caller }: PersonScheduleStep,
  referenceId: string
): Promise<void> {
  if (target.kind !== "relay" || !isPlatformAdmin(caller.user)) {
    throw PermissionDeniedError.make({
      message: "Only an administrator can schedule a GitHub sync",
    })
  }
  // The sync owns its destination. Resolve it and check write access again
  // through the same operation that queues a run from the Sync page.
  await runOperationPromise(runSync, { id: referenceId }, caller)
}
