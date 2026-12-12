import { describe, expect, it } from "vite-plus/test"
import { databaseFileRootId, type RelayAuditRecord } from "@workspace/contracts"

import {
  activitySourceForAudit,
  auditDatabaseId,
  auditInstanceId,
  auditUserId,
  scopeAllowsAudit,
} from "@/lib/activity"

function audit(
  details: RelayAuditRecord["details"],
  event = "control.mutation"
): RelayAuditRecord {
  return {
    clientId: "hearth",
    details,
    event,
    id: "audit",
    occurredAt: 1,
    requestId: "request",
  }
}

describe("activity", () => {
  it("keeps dump transfers out of game server history, including a Relay-wide game server grant", () => {
    const databaseId = "d".repeat(12)
    const instanceId = databaseFileRootId(databaseId)
    const scope = {
      relayAudit: false,
      allInstances: true,
      instanceIds: new Set<string>(),
    }
    for (const event of ["browser.file.upload", "browser.file.download"]) {
      const transfer = audit({ instanceId }, event)
      expect(scopeAllowsAudit(scope, transfer)).toBe(false)
      expect(scopeAllowsAudit({ ...scope, relayAudit: true }, transfer)).toBe(
        true
      )
      expect(auditDatabaseId(transfer)).toBe(databaseId)
      expect(auditInstanceId(transfer)).toBeNull()
    }
    const connection = audit({ instanceId: "server-a", databaseId })
    expect(scopeAllowsAudit(scope, connection)).toBe(true)
    expect(auditInstanceId(connection)).toBe("server-a")
    expect(auditDatabaseId(connection)).toBe(databaseId)
  })

  it("never exposes unknown or other-server scope to an instance-only user", () => {
    const scope = {
      relayAudit: false,
      allInstances: false,
      instanceIds: new Set(["server-a"]),
    }

    expect(scopeAllowsAudit(scope, audit({ operation: "relay.rename" }))).toBe(
      false
    )
    expect(
      scopeAllowsAudit(
        scope,
        audit({ instanceId: "server-b", operation: "instance.rename" })
      )
    ).toBe(false)
    expect(
      scopeAllowsAudit(
        scope,
        audit({ instanceId: "server-a", operation: "instance.rename" })
      )
    ).toBe(true)
  })

  it("reads a record that kept a CLI's whole subject as its person's, from the CLI", () => {
    const credentialId = "6f1e2a4c-7b39-4d2e-9a51-3c8b0f7d2e10"
    const older = audit(
      { subject: `cli/${credentialId}/user-1` },
      "browser.backup.download"
    )
    const browser = audit({ subject: "user-1" }, "browser.backup.download")

    expect(auditUserId(older)).toBe("user-1")
    expect(activitySourceForAudit(older)).toBe("cli")
    expect(auditUserId(browser)).toBe("user-1")
    expect(activitySourceForAudit(browser)).toBe("web")
  })
})
