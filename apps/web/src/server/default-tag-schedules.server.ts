import { randomUUID } from "node:crypto"

import {
  scheduleActionsForSave,
  type ScheduleAction,
} from "@workspace/contracts/schedules"
import { Clock, Effect, Exit } from "effect"
import type { RowDataPacket } from "mysql2/promise"
import { z } from "zod"

import { Database } from "@/effect/database"
import { isEligibleAccount, type AccountPolicy } from "@/lib/account-policy"
import { databaseTable as t } from "@/lib/database-config"
import { publishRealtimeChange } from "@/lib/realtime-source.server"
import { waitingSchedule } from "@/lib/schedule-tags"
import { publishPolicyChange } from "@/effect/security-policies"
import { defaultTagSchedulesSettingId } from "@/migrations/0130_default_tag_schedules"
import { dailyBackupPolicy } from "@/migrations/0136_policy_daily_backups"
import { exclusive, settingsKey } from "@/operations/lanes"
import { operation, runOperation } from "@/operations/operation"
import { insertSchedule, jsonValue } from "@/server/schedule-deployment.server"
import { saveTagSelection } from "@/server/schedule-tags.server"

/**
 * The tags Kiln starts with, each with an ordinary schedule that follows it,
 * so tagging an instance `backup:daily` is all it takes to back it up daily.
 * Nothing is tagged, so each waits for its first match. They're everyone's
 * to change or delete.
 */
const tagSchedules: ReadonlyArray<{
  readonly tag: string
  readonly name: string
  readonly cron: string
  readonly step: () => ScheduleAction
}> = [
  {
    tag: "backup:hourly",
    name: "Hourly backups",
    cron: "30 * * * *",
    step: () => localBackup("Hourly backup"),
  },
  {
    tag: "backup:daily",
    name: "Daily backups",
    cron: "0 2 * * *",
    step: () => localBackup("Daily backup"),
  },
  {
    tag: "backup:weekly",
    name: "Weekly backups",
    cron: "0 4 * * 0",
    step: () => localBackup("Weekly backup"),
  },
  {
    tag: "restart:weekly",
    name: "Weekly restart",
    cron: "0 5 * * 0",
    step: () => ({ action: "restart", id: randomUUID(), type: "power" }),
  },
]

// Live, on the instance's own Relay: the only backups a tag can follow.
const localBackup = (name: string): ScheduleAction => ({
  destination: { kind: "local" },
  id: randomUUID(),
  mode: "incremental",
  name,
  type: "backup",
})

interface SettingValueRow extends RowDataPacket {
  setting_value: unknown
}

const isPending = (value: unknown) => {
  const parsed = z
    .object({ state: z.string() })
    .safeParse(jsonValue(value ?? null))
  return parsed.success && parsed.data.state === "pending"
}

/**
 * Adds Kiln's tags and their schedules, once, owned by the first active
 * administrator, whom a schedule following a tag needs. A tag whose name is
 * already taken is left as it is, with no schedule added for it. With
 * backup:daily comes a policy, off, that gives it to new instances. Answers
 * the schedules added, or null while there's no administrator yet.
 */
export const addDefaultTagSchedules = operation<void>()({
  name: "schedule.addDefaultTags",
  doing: "Adding Kiln's tag schedules",
  locks: () => [
    exclusive("tag-names"),
    exclusive(settingsKey),
    exclusive("security-policies"),
  ],
  run: () =>
    Effect.gen(function* () {
      const db = yield* Database
      const now = yield* Clock.currentTimeMillis
      return yield* db.transaction("schedules.addDefaultTags", (tx) =>
        Effect.gen(function* () {
          const [marker] = yield* tx.queryRows<SettingValueRow>(
            `SELECT setting_value FROM ${t("setting")} WHERE id = ? FOR UPDATE`,
            [defaultTagSchedulesSettingId]
          )
          if (!isPending(marker?.setting_value)) return []
          const admins = yield* tx.queryRows<
            RowDataPacket & AccountPolicy & { id: string }
          >(
            `SELECT id,status,statusExpiresAt,emailVerifiedAt,manuallyVerifiedAt,legacyVerificationRecordedAt
               FROM ${t("user")} WHERE role = 'admin'
              ORDER BY createdAt ASC, id ASC LOCK IN SHARE MODE`
          )
          const owner = admins.find(isEligibleAccount)
          if (!owner) return null
          const added: Array<string> = []
          for (const preset of tagSchedules) {
            const [taken] = yield* tx.queryRows(
              `SELECT id FROM ${t("tag")} WHERE name = ? FOR UPDATE`,
              [preset.tag]
            )
            if (taken) continue
            const tagId = randomUUID()
            yield* tx.execute(
              `INSERT INTO ${t("tag")} (id,name) VALUES (?,?)`,
              [tagId, preset.tag]
            )
            const step = preset.step()
            if (step.type === "backup") {
              yield* tx.execute(
                `INSERT INTO ${t("backup_tag_retention")}
                  (tag_id,retention_days,quantity_limit,size_limit_bytes) VALUES (?,30,30,?)`,
                [tagId, 100 * 1024 ** 3]
              )
            }
            const schedule = waitingSchedule.parse({
              actions: scheduleActionsForSave([step]),
              cron: preset.cron,
              enabled: true,
              id: randomUUID(),
              name: preset.name,
              revision: 1,
              targets: [],
            })
            if (preset.tag === "backup:daily") {
              const { id, revision, target, subject, ...rules } =
                dailyBackupPolicy(tagId)
              yield* tx.execute(
                `INSERT INTO ${t("security_policy")} (id,revision,target,subject,definition)
                  VALUES (?,?,?,?,?) ON DUPLICATE KEY UPDATE id=id`,
                [id, revision, target, subject, JSON.stringify(rules)]
              )
            }
            yield* insertSchedule(tx, schedule, owner.id, now)
            yield* saveTagSelection(tx, schedule, [tagId], [], owner.id)
            added.push(schedule.id)
          }
          yield* tx.execute(
            `UPDATE ${t("setting")} SET setting_value = ?, updated_at = ?
              WHERE id = ?`,
            [
              JSON.stringify({ scheduleIds: added, state: "created" }),
              now,
              defaultTagSchedulesSettingId,
            ]
          )
          return added
        })
      )
    }),
  changed: (added) => Boolean(added?.length),
  publish: ({ exit }) => {
    if (!Exit.isSuccess(exit) || !exit.value?.length) return
    publishRealtimeChange({
      audience: { kind: "authenticated" },
      topics: ["instance-tags"],
      type: "hearth.invalidate",
    })
    publishRealtimeChange({
      audience: { kind: "platform-admins" },
      topics: ["schedules", "backup-settings"],
      type: "hearth.invalidate",
    })
    publishPolicyChange()
  },
})

/** Adds Kiln's tag schedules while they're still to be added. */
export const seedDefaultTagSchedules = Effect.fn("schedules.seedDefaultTags")(
  function* () {
    const db = yield* Database
    const [marker] = yield* db.queryRows<SettingValueRow>(
      "schedules.defaultTagsPending",
      `SELECT setting_value FROM ${t("setting")} WHERE id = ?`,
      [defaultTagSchedulesSettingId]
    )
    if (!isPending(marker?.setting_value)) return
    yield* runOperation(addDefaultTagSchedules, undefined, { user: null })
  }
)
