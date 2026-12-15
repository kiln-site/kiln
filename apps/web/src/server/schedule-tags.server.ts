import { isEligibleAccount, type AccountPolicy } from "@/lib/account-policy"
import { resourceDirectorySql } from "@/lib/instance-directory"
import { invalidTag, marks, taggedIdsSql } from "@/server/tag-membership.server"
import { Clock, Effect } from "effect"
import type { RowDataPacket } from "mysql2/promise"

import type { ResourceType } from "@workspace/contracts"
import {
  scheduleTargetKey,
  type ScheduleDefinition,
} from "@workspace/contracts/schedules"
import type { DatabaseTransaction } from "@/effect/database"
import { databaseTable as t } from "@/lib/database-config"
import { developmentBypassUserId } from "@/lib/development-bypass"
import { developmentBypassEnabled } from "@/lib/environment"
import { supportsTagTargets } from "@/lib/schedule-tags"
import { oweSchedule } from "@/server/schedule-deployment.server"

export interface TagTarget extends RowDataPacket {
  id: string
  name: string
  kind: ResourceType
  relayId: string
}

export const requireTagOwner = Effect.fnUntraced(function* (
  tx: DatabaseTransaction,
  id: string | null,
  name: string
) {
  if (id === developmentBypassUserId && developmentBypassEnabled()) return
  const [owner] = yield* tx.queryRows<RowDataPacket & AccountPolicy>(
    `SELECT status,statusExpiresAt,emailVerifiedAt,manuallyVerifiedAt,legacyVerificationRecordedAt
       FROM ${t("user")} WHERE id=? AND role='admin' LOCK IN SHARE MODE`,
    [id]
  )
  if (!owner || !isEligibleAccount(owner))
    return yield* invalidTag(
      `The owner of schedule “${name}” must be an active platform administrator.`
    )
})

export const saveTagSelection = Effect.fnUntraced(function* (
  tx: DatabaseTransaction,
  schedule: ScheduleDefinition,
  tagIds: readonly string[],
  directKeys: readonly string[],
  owner: string | null
) {
  yield* tx.execute(`DELETE FROM ${t("schedule_tag")} WHERE schedule_id=?`, [
    schedule.id,
  ])
  if (!tagIds.length) return
  if (!supportsTagTargets(schedule.actions))
    return yield* invalidTag(
      "Choose a live local backup, start, stop or restart step for all targets."
    )
  yield* requireTagOwner(tx, owner, schedule.name)
  const found = yield* tx.queryRows(
    `SELECT id FROM ${t("tag")} WHERE id IN (${marks(tagIds)}) LOCK IN SHARE MODE`,
    [...tagIds]
  )
  if (found.length !== tagIds.length)
    return yield* invalidTag("Refresh the list of tags and try again.")
  const matches = yield* tx.queryRows<TagTarget>(
    `SELECT r.* FROM (${resourceDirectorySql()}) r WHERE r.id IN (${taggedIdsSql(tagIds)})`,
    [...tagIds]
  )
  const expected = new Set([...directKeys, ...matches.map(scheduleTargetKey)])
  const direct = new Set(directKeys)
  if (
    expected.size !== schedule.targets.length ||
    schedule.targets.some((target) => !expected.has(scheduleTargetKey(target)))
  )
    return yield* invalidTag(
      "The matching instances changed. Refresh the schedule and try again."
    )
  for (const tagId of tagIds)
    yield* tx.execute(
      `INSERT INTO ${t("schedule_tag")} (schedule_id,tag_id) VALUES (?,?)`,
      [schedule.id, tagId]
    )
  const derived = schedule.targets.filter(
    (target) => !direct.has(scheduleTargetKey(target))
  )
  if (derived.length)
    yield* tx.execute(
      `UPDATE ${t("schedule_target")} SET via_tag=TRUE WHERE schedule_id=? AND target_kind IN ('instance','app','database') AND target_id IN (${marks(derived)})`,
      [schedule.id, ...derived.map((target) => target.id)]
    )
})

// Reconsider only changed instances. The same transaction commits the
// membership, concrete targets and owed Relay revisions, including removals.
export const syncTaggedSchedules = Effect.fnUntraced(function* (
  tx: DatabaseTransaction,
  scheduleIds: readonly string[],
  targets: readonly TagTarget[]
) {
  const now = yield* Clock.currentTimeMillis
  const relays = new Set<string>()
  for (const id of scheduleIds) {
    const [schedule] = yield* tx.queryRows<
      RowDataPacket & {
        revision: number
        created_by: string | null
        name: string
      }
    >(
      `SELECT revision,created_by,name FROM ${t("schedule")} WHERE id=? AND deleted_at IS NULL FOR UPDATE`,
      [id]
    )
    if (!schedule) continue
    const rows = yield* tx.queryRows<
      RowDataPacket & {
        target_id: string
        target_kind: string
        relay_id: string
        via_tag: number
      }
    >(
      `SELECT target_id,target_kind,relay_id,via_tag FROM ${t("schedule_target")} WHERE schedule_id=? FOR UPDATE`,
      [id]
    )
    const selected = yield* tx.queryRows<
      RowDataPacket & { subject_id: string }
    >(
      `SELECT DISTINCT m.subject_id FROM ${t("schedule_tag")} s JOIN ${t("tag_member")} m ON s.tag_id=m.tag_id WHERE s.schedule_id=? AND m.subject_id IN (${marks(targets)})`,
      [id, ...targets.map((r) => r.id)]
    )
    const wanted = new Set(selected.map((r) => r.subject_id))
    const existing = new Map(
      rows.map((r) => [r.target_kind + ":" + r.target_id, r])
    )
    const add = targets.filter(
      (r) => wanted.has(r.id) && !existing.has(r.kind + ":" + r.id)
    )
    const remove = targets.filter(
      (r) => !wanted.has(r.id) && existing.get(r.kind + ":" + r.id)?.via_tag
    )
    if (!add.length && !remove.length) continue
    if (rows.length + add.length - remove.length > 2000)
      return yield* invalidTag(
        "A schedule cannot have more than 2,000 targets."
      )
    if (add.length) {
      yield* requireTagOwner(tx, schedule.created_by, schedule.name)
      for (const r of add)
        yield* tx.execute(
          `INSERT INTO ${t("schedule_target")} (schedule_id,relay_id,target_id,target_kind,target_name,via_tag,created_at) VALUES (?,?,?,?,?,TRUE,?)`,
          [id, r.relayId, r.id, r.kind, r.name, now]
        )
    }
    if (remove.length)
      yield* tx.execute(
        `DELETE FROM ${t("schedule_target")} WHERE schedule_id=? AND via_tag=TRUE AND target_id IN (${marks(remove)})`,
        [id, ...remove.map((r) => r.id)]
      )
    const revision = schedule.revision + 1
    yield* tx.execute(
      `UPDATE ${t("schedule")} SET revision=?,updated_at=? WHERE id=?`,
      [revision, now, id]
    )
    const relayIds = new Set([
      ...rows.map((r) => r.relay_id),
      ...add.map((r) => r.relayId),
    ])
    yield* oweSchedule(tx, { scheduleId: id, now, revision, relayIds })
    for (const relayId of relayIds) relays.add(relayId)
  }
  return [...relays]
})
