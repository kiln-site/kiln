import { instanceKind, resourceTypeSchema } from "@workspace/contracts"

import { runOperationPromise } from "@/operations/operation"
import { instanceDeploy } from "@/server/instance-verbs.server"
import type { PersonScheduleStep } from "./schedule-actions.server"

export async function scheduleDeploy({
  target,
  caller,
}: PersonScheduleStep): Promise<void> {
  const resource = resourceTypeSchema.safeParse(target.kind)
  if (!resource.success) {
    throw new Error("Only Apps, databases and game servers can be deployed")
  }
  // As on the instance page, check the saved kind and Relay against the
  // directory and the owner's current deploy permission before deploying.
  await runOperationPromise(
    instanceDeploy,
    {
      id: target.id,
      kind: instanceKind(resource.data),
      relayId: target.relayId,
    },
    caller
  )
}
