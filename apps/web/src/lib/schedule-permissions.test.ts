import { describe, expect, it } from "vite-plus/test"

import type {
  ScheduleAction,
  ScheduleTarget,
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

describe("schedule authorization", () => {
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
    const command: ScheduleAction = {
      authorizedTargets: 2,
      command: "say hello",
      id: "d3efe0a8-2dd5-4c21-bb10-c700e4807130",
      targetKeys: ["relay-a:database:database-a"],
      type: "console_command",
    }
    const input = {
      actions: [command],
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
