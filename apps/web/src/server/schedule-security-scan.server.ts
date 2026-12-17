import { PermissionDeniedError } from "@/effect/errors"
import { isPlatformAdmin } from "@/lib/access-control"
import { securityScopeKey } from "@/lib/security"
import { runOperationPromise } from "@/operations/operation"
import type { PersonScheduleStep } from "./schedule-actions.server"
import { scanNow } from "./security.server"

export async function scheduleSecurityScan({
  target,
  caller,
}: PersonScheduleStep): Promise<void> {
  if (target.kind === "volume") {
    throw new Error("Volumes cannot be scanned")
  }
  // Scan now with no scope scans everything the caller may scan. A Kiln
  // schedule promises the whole installation, so it needs an administrator.
  if (target.kind === "relay" && !isPlatformAdmin(caller.user)) {
    throw PermissionDeniedError.make({
      message: "Only an administrator can schedule a scan of all of Kiln",
    })
  }
  const scope =
    target.kind === "relay"
      ? null
      : target.kind === "node"
        ? securityScopeKey("relay", target.relayId, target.relayId)
        : securityScopeKey(target.kind, target.relayId, target.id)
  await runOperationPromise(scanNow, { scope }, caller)
}
