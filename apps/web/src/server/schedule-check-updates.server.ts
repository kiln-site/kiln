import { instanceKind } from "@workspace/contracts"

import { PermissionDeniedError } from "@/effect/errors"
import { isPlatformAdmin } from "@/lib/access-control"
import { runInstanceUpdateCheck } from "./instance-updates"
import type { ScheduleStep } from "./schedule-actions.server"
import { runReleaseCheck } from "./updates"

export async function scheduleCheckUpdates({
  target,
  caller,
}: ScheduleStep): Promise<void> {
  if (target.kind === "relay") {
    // Hearth and all Relays share one release feed. Kiln's own automation
    // checks it as Hearth.
    if (caller.user && !isPlatformAdmin(caller.user)) {
      throw PermissionDeniedError.make({
        message: "Only an administrator can schedule Kiln update checks",
      })
    }
    const checked = await runReleaseCheck(caller)
    if (checked.failed) throw new Error("Could not check for Kiln releases")
    return
  }
  if (target.kind === "node" || target.kind === "volume") {
    throw new Error("Choose an instance or the whole Kiln installation")
  }
  if (!caller.user) throw new Error("Kiln's own automations check all of Kiln")

  // Record failures in the instance's Updates view before reporting them
  // to the schedule, so the operator can review the failure there.
  const { answers, unchecked } = await runInstanceUpdateCheck(
    { ...caller, user: caller.user },
    {
      instanceId: target.id,
      kind: instanceKind(target.kind),
      relayId: target.relayId,
    }
  )
  if (unchecked) throw new Error("This instance does not check for updates")
  const result = answers.find(
    (answer) => answer.subject.id === target.id
  )?.result
  if (!result) throw new Error("The Relay did not return an update check")
  if (result.status === "error") {
    throw new Error(result.error || "Could not check for image updates")
  }
}
