import { describe, expect, it } from "vite-plus/test"

import {
  scheduleExecutionIssue,
  type ScheduleAction,
  type ScheduleTarget,
} from "@workspace/contracts/schedules"

import type { AuthenticatedUser } from "./auth-session"
import type { AccessGrant } from "./access-control"
import { scheduleAuthorizationFailure } from "./schedule-permissions"

const user: AuthenticatedUser = {
  email: "operator@example.test",
  emailVerified: true,
  id: "operator",
  isDevelopmentBypass: false,
  name: "Operator",
  role: "user",
  twoFactorEnabled: false,
}

const consoleAction: ScheduleAction = {
  command: "say hello",
  id: "d3efe0a8-2dd5-4c21-bb10-c700e4807130",
  type: "console_command",
}

describe("schedule authorization", () => {
  it("keeps the installation update outside a Relay administrator's authority and last in the sequence", () => {
    const relayId = "a".repeat(12)
    const kiln: ScheduleTarget = {
      kind: "relay",
      id: relayId,
      name: "Kiln",
      relayId,
    }
    const node: ScheduleTarget = { ...kiln, kind: "node" }
    const update: ScheduleAction = {
      type: "update_kiln",
      id: crypto.randomUUID(),
    }
    const check: ScheduleAction = {
      type: "check_updates",
      id: crypto.randomUUID(),
    }
    const grants: AccessGrant[] = [
      {
        id: "grant",
        relayId,
        resourceId: relayId,
        resourceType: "relay",
        permissions: ["schedule.execute", "relay.update"],
      },
    ]
    expect(
      scheduleAuthorizationFailure({
        actions: [update],
        grants,
        targets: [kiln],
        user,
        schedulePermission: "schedule.execute",
      })
    ).not.toBeNull()
    expect(scheduleExecutionIssue([update], [node])).not.toBeNull()
    expect(scheduleExecutionIssue([update, check], [kiln])).not.toBeNull()
    expect(scheduleExecutionIssue([check, update], [kiln])).toBeNull()
  })

  it("runs a database command only for those who may open its terminal", () => {
    const database: ScheduleTarget = {
      id: "database-a",
      kind: "database",
      name: "Main database",
      relayId: "relay-a",
    }
    const databaseGrant: AccessGrant = {
      id: "grant",
      relayId: "relay-a",
      resourceId: "database-a",
      resourceType: "database",
      permissions: ["schedule.create", "instance.power.restart"],
    }
    const terminalGrant: AccessGrant = {
      ...databaseGrant,
      permissions: ["schedule.create", "instance.terminal"],
    }
    const named: ScheduleAction = {
      ...consoleAction,
      authorizedTargets: 2,
      targetKeys: ["relay-a:database:database-a"],
    }
    const input = {
      actions: [named],
      schedulePermission: "schedule.create",
      targets: [database],
      user,
    } as const

    expect(
      scheduleAuthorizationFailure({ ...input, grants: [databaseGrant] })
    ).toContain("instance.terminal")
    expect(
      scheduleAuthorizationFailure({ ...input, grants: [terminalGrant] })
    ).toBeNull()
  })

  it("schedules an App's commands and power only with the authority its terminal and power take", () => {
    const app: ScheduleTarget = {
      id: "a".repeat(12),
      kind: "app",
      name: "Website",
      relayId: "relay-a",
    }
    const command: ScheduleAction = {
      ...consoleAction,
      authorizedTargets: 2,
      services: { [`relay-a:app:${app.id}`]: "web" },
      targetKeys: [`relay-a:app:${app.id}`],
    }
    const stop: ScheduleAction = {
      action: "stop",
      id: "6c04b8d6-873a-4206-a5d2-010bc0124a06",
      type: "power",
    }
    const relayGrant = (
      permissions: NonNullable<AccessGrant["permissions"]>
    ): AccessGrant => ({
      id: "relay-grant",
      relayId: "relay-a",
      resourceId: "relay-a",
      resourceType: "relay",
      permissions: ["schedule.create", ...permissions],
    })
    const failure = (
      actions: ReadonlyArray<ScheduleAction>,
      grants: ReadonlyArray<AccessGrant>
    ) =>
      scheduleAuthorizationFailure({
        actions,
        grants,
        schedulePermission: "schedule.create",
        targets: [app],
        user,
      })

    expect(failure([command], [relayGrant(["app.manage"])])).toContain(
      "instance.terminal"
    )
    // Configuring an App no longer stops it.
    expect(
      failure([stop], [relayGrant(["instance.terminal", "app.manage"])])
    ).toContain("instance.power.stop")
    expect(
      failure(
        [command, stop],
        [relayGrant(["instance.terminal", "instance.power.stop"])]
      )
    ).toBeNull()
    // Without Hearth's mark, a command step never reaches the App, so it
    // takes nothing of it.
    expect(
      failure([{ ...command, authorizedTargets: undefined }], [relayGrant([])])
    ).toBeNull()
    // Owning an App grants neither its shell nor its power.
    expect(
      failure(
        [stop],
        [
          relayGrant([]),
          {
            id: `owner:app:${app.id}`,
            relayId: "relay-a",
            resourceId: app.id,
            resourceType: "app",
            permissions: ["instance.logs.read", "app.read", "app.delete"],
          },
        ]
      )
    ).toContain("instance.power.stop")
  })

  it("keeps Kiln's backups to platform administrators, whatever a Relay grant allows", () => {
    const kiln: ScheduleTarget = {
      id: "relay-a",
      kind: "relay",
      name: "Kiln",
      relayId: "relay-a",
    }
    const relayGrant: AccessGrant = {
      id: "grant",
      relayId: "relay-a",
      resourceId: "relay-a",
      resourceType: "relay",
      permissions: ["schedule.create", "backup.create"],
    }
    const input = {
      actions: [],
      grants: [relayGrant],
      schedulePermission: "schedule.create",
      targets: [kiln],
    } as const

    expect(scheduleAuthorizationFailure({ ...input, user })).not.toBeNull()
    expect(
      scheduleAuthorizationFailure({
        ...input,
        user: { ...user, role: "admin" },
      })
    ).toBeNull()
  })
})
