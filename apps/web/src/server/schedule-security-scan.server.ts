import { PermissionDeniedError } from "@/effect/errors"
import { isPlatformAdmin } from "@/lib/access-control"
import { securityScopeKey } from "@/lib/security"
import { runOperationPromise } from "@/operations/operation"
import type { ScheduleStep } from "./schedule-actions.server"
import { refreshSecurity, scanNow } from "./security.server"

export async function scheduleSecurityScan({
  action,
  target,
  caller,
}: ScheduleStep): Promise<void> {
  if (action.type !== "security_scan")
    throw new Error("Expected a security scan")
  if (target.kind === "volume") {
    throw new Error("Volumes cannot be scanned")
  }
  if (target.kind === "all") {
    throw new Error("Select Kiln to scan every Relay and instance")
  }
  // Scan now with no scope scans everything the caller may scan. A Kiln
  // schedule promises the whole installation, so it needs an administrator.
  // Kiln's own automations refresh as Hearth.
  if (target.kind === "relay" && caller.user && !isPlatformAdmin(caller.user)) {
    throw PermissionDeniedError.make({
      message: "Only an administrator can schedule a scan of all of Kiln",
    })
  }
  if (action.mode === "database") {
    if (target.kind !== "relay")
      throw new Error("Select Kiln to refresh the vulnerability database")
    await runOperationPromise(refreshSecurity, { mode: "database" }, caller)
    return
  }
  if (action.mode === "inventory") {
    if (target.kind !== "relay" && target.kind !== "node")
      throw new Error("Select Kiln or a Relay to refresh software inventory")
    await runOperationPromise(
      refreshSecurity,
      {
        mode: "inventory",
        relayId: target.kind === "node" ? target.relayId : null,
      },
      caller
    )
    return
  }
  const { user } = caller
  if (!user)
    throw new Error("Kiln's own automations only refresh security data")
  const scope =
    target.kind === "relay"
      ? null
      : target.kind === "node"
        ? securityScopeKey("relay", target.relayId, target.relayId)
        : securityScopeKey(target.kind, target.relayId, target.id)
  await runOperationPromise(scanNow, { scope }, { ...caller, user })
}
