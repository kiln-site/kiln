import { randomUUID } from "node:crypto"
import { Effect } from "effect"
import type { RowDataPacket } from "mysql2/promise"
import { instanceKind, type ResourceKind } from "@workspace/contracts"
import { refuseResourcesBeingDeleted } from "@/effect/resource-deletions"
import { Database } from "@/effect/database"
import { databaseTable as t } from "@/lib/database-config"
import { backupKey } from "@/lib/backup-lanes"
import {
  grantsAllowPermission,
  isPlatformAdmin,
  listUserGrantsEffect,
} from "@/lib/access-control"
import type { AuthenticatedUser } from "@/lib/auth-session"
import type { TagChange } from "@/lib/tags"
import { exclusive, partKey, relayKey, resourceKey } from "@/operations/lanes"
import { operation, platformAdministrator } from "@/operations/operation"
import { memberAccessEffect } from "@/server/instance-group-access.server"
import { scheduleSettingsKey } from "@/lib/schedule-lanes"
import {
  deliverPendingSchedules,
  publishScheduleCollectionChange,
} from "@/server/schedule-deployment.server"
import {
  invalidTag,
  marks,
  syncTaggedSchedules,
  tagKey,
  tagTargetsSql,
  type TagTarget,
} from "./tag-targets.server"

type TagRow = RowDataPacket & {
  id: string
  name: string
  retention_days: number | null
}
type Use = RowDataPacket & { tag_id: string; name: string; id: string }

export const listTags = Effect.fn("Tags.list")(function* (
  user: AuthenticatedUser
) {
  const db = yield* Database
  const admin = isPlatformAdmin(user)
  const tags = yield* db.queryRows<TagRow>(
    "tags",
    `SELECT id,name,retention_days FROM ${t("tag")} ORDER BY name`
  )
  if (!tags.length) return { admin, tags: [] }
  const can = yield* memberAccessEffect(user)
  const members = yield* db.queryRows<TagTarget & { tag_id: string }>(
    "tag_members",
    `SELECT m.tag_id,r.* FROM ${t("tag_member")} m JOIN (${tagTargetsSql()}) r ON m.subject_id=r.id`
  )
  // A Relay is a tag subject in its own right. Keep it separate from
  // hosted members so a tag never expands to all of a Relay's workloads.
  const relays = yield* db.queryRows<
    RowDataPacket & { tag_id: string; id: string }
  >(
    "tag_relays",
    `SELECT m.tag_id,r.id FROM ${t("tag_member")} m JOIN ${t("relay")} r ON m.subject_id=r.id`
  )
  const grants =
    admin || !relays.length ? [] : yield* listUserGrantsEffect(user.id)
  const uses = admin
    ? yield* db.queryRows<Use>(
        "tag_schedules",
        `SELECT st.tag_id,s.name,s.id FROM ${t("schedule_tag")} st JOIN ${t("schedule")} s ON s.id=st.schedule_id WHERE s.deleted_at IS NULL`
      )
    : []
  const direct = new Map<string, string[]>()
  const steps = new Map<string, Set<string>>()
  if (uses.length) {
    const actions = yield* db.queryRows<
      RowDataPacket & { schedule_id: string; step: string }
    >(
      "tag_steps",
      `SELECT schedule_id,CASE WHEN action_type='power' THEN JSON_UNQUOTE(JSON_EXTRACT(action_config,'$.action')) ELSE action_type END step
       FROM ${t("schedule_action")} WHERE action_type<>'wait' AND schedule_id IN (SELECT schedule_id FROM ${t("schedule_tag")}) ORDER BY schedule_id,position`
    )
    for (const action of actions) {
      const labels = steps.get(action.schedule_id) ?? new Set<string>()
      labels.add(action.step)
      steps.set(action.schedule_id, labels)
    }
    const rows = yield* db.queryRows<
      RowDataPacket & { schedule_id: string; target_id: string }
    >(
      "tag_direct",
      `SELECT schedule_id,target_id FROM ${t("schedule_target")} WHERE via_tag=FALSE AND target_kind IN ('instance','app','database') AND schedule_id IN (SELECT schedule_id FROM ${t("schedule_tag")})`
    )
    for (const row of rows) {
      const targets = direct.get(row.schedule_id) ?? []
      targets.push(row.target_id)
      direct.set(row.schedule_id, targets)
    }
  }
  const variables = admin
    ? yield* db.queryRows<Use>(
        "tag_variables",
        `SELECT scope_id tag_id,id,name FROM ${t("shared_variable")} WHERE scope_kind='tag'`
      )
    : []
  const backups = admin
    ? yield* db.queryRows<
        RowDataPacket & { tag_id: string; subject_id: string }
      >(
        "tag_backups",
        `SELECT m.tag_id,m.subject_id FROM ${t("tag_member")} m JOIN ${t("backup")} b ON b.id=m.subject_id AND b.status='available'`
      )
    : []
  const byId = new Map(
    tags.map((row) => [
      row.id,
      {
        id: row.id,
        name: row.name,
        days: admin ? row.retention_days : null,
        relays: [] as string[],
        hidden: 0,
        members: [] as Array<{
          instanceId: string
          relayId: string
          name: string
          kind: ResourceKind
        }>,
        schedules: [] as {
          id: string
          name: string
          direct: string[]
          steps: string[]
        }[],
        variables: [] as string[],
        backups: [] as string[],
      },
    ])
  )
  for (const m of members) {
    const tag = byId.get(m.tag_id)
    if (!tag) continue
    const member = {
      instanceId: m.id,
      relayId: m.relayId,
      name: m.name,
      kind: instanceKind(m.kind),
    }
    if (can(member, "read")) tag.members.push(member)
    else tag.hidden++
  }
  for (const { tag_id, id } of relays)
    if (admin || grantsAllowPermission(grants, "relay.read", { relayId: id }))
      byId.get(tag_id)?.relays.push(id)
  for (const use of uses)
    byId.get(use.tag_id)?.schedules.push({
      name: use.name,
      id: use.id,
      direct: direct.get(use.id) ?? [],
      steps: [...(steps.get(use.id) ?? [])],
    })
  for (const variable of variables)
    byId.get(variable.tag_id)?.variables.push(variable.name)
  for (const backup of backups)
    byId.get(backup.tag_id)?.backups.push(backup.subject_id)
  return {
    admin,
    tags: [...byId.values()].filter(
      (tag) => admin || tag.members.length > 0 || tag.relays.length > 0
    ),
  }
})

const affected = Effect.fnUntraced(function* (input: TagChange) {
  const db = yield* Database
  if (input.action !== "assign")
    return {
      ids: [input.action === "create" ? randomUUID() : input.id],
      targets: [],
      relayIds: [],
      schedules: [],
    }
  const ids = [...new Set([...input.add, ...input.remove])]
  if (!ids.length || input.remove.some((id) => input.add.includes(id)))
    return yield* invalidTag("Choose the tags to add or remove.")
  const subjects = [...new Set(input.subjects)]
  const targets = yield* db.queryRows<TagTarget>(
    "tags_targets",
    `SELECT r.* FROM (${tagTargetsSql()}) r WHERE r.id IN (${marks(subjects)})`,
    subjects
  )
  const backups = subjects.filter((id) => id.length === 36)
  const found = backups.length
    ? yield* db.queryRows(
        "tags_backup_exists",
        `SELECT id FROM ${t("backup")} WHERE id IN (${marks(backups)}) AND status='available'`,
        backups
      )
    : []
  const relayIds = subjects.filter(
    (id) => id.length !== 36 && !targets.some((r) => r.id === id)
  )
  if (found.length + targets.length + relayIds.length !== subjects.length)
    return yield* invalidTag(
      "One of these instances or backups is no longer available."
    )
  const schedules = targets.length
    ? yield* db.queryRows<RowDataPacket & { schedule_id: string }>(
        "tags_schedules",
        `SELECT DISTINCT schedule_id FROM ${t("schedule_tag")} WHERE tag_id IN (${marks(ids)}) ORDER BY schedule_id`,
        ids
      )
    : []
  return {
    ids,
    targets,
    relayIds,
    schedules: schedules.map((s) => s.schedule_id),
  }
})

export const changeTags = operation<TagChange>()({
  name: "tag.change",
  doing: "Updating tags",
  authorize: ({ user, input }) =>
    platformAdministrator(user).pipe(Effect.flatMap(() => affected(input))),
  locks: ({ context: { ids, targets, relayIds, schedules }, input }) => [
    ...(input.action === "create"
      ? []
      : ids.map((id) => exclusive(tagKey(id)))),
    ...relayIds.map((id) => exclusive(partKey(relayKey(id), "tags"))),
    ...targets.map((r) =>
      exclusive(partKey(resourceKey(r.kind, r.relayId, r.id), "tags"))
    ),
    ...schedules.map((id) => exclusive(scheduleSettingsKey(id))),
    ...(input.action === "assign"
      ? input.subjects
          .filter((id) => id.length === 36)
          .map((id) => exclusive(backupKey(id)))
      : [exclusive("tag-names")]),
  ],
  run: ({ input, context: { ids, targets, relayIds, schedules } }) =>
    Effect.gen(function* () {
      const db = yield* Database
      const id = ids[0]!
      const relays = yield* db.transaction("tags.change", (tx) =>
        Effect.gen(function* () {
          if (input.action === "create" || input.action === "edit") {
            const taken = yield* tx.queryRows(
              `SELECT 1 FROM ${t("tag")} WHERE name=? AND id<>?`,
              [input.name, id]
            )
            if (taken.length)
              return yield* invalidTag("That tag already exists.")
            if (input.action === "create") {
              yield* tx.execute(
                `INSERT INTO ${t("tag")} (id,name) VALUES (?,?)`,
                [id, input.name]
              )
              return []
            }
          }
          const rows = yield* tx.queryRows(
            `SELECT id,retention_days FROM ${t("tag")} WHERE id IN (${marks(ids)}) FOR UPDATE`,
            ids
          )
          if (rows.length !== ids.length)
            return yield* invalidTag(
              "A tag has been removed. Refresh and try again."
            )
          if (input.action === "edit") {
            yield* tx.execute(`UPDATE ${t("tag")} SET name=? WHERE id=?`, [
              input.name,
              id,
            ])
            return []
          }
          if (input.action === "retention") {
            yield* tx.execute(
              `UPDATE ${t("tag")} SET retention_days=? WHERE id=?`,
              [input.days, id]
            )
            return []
          }
          if (input.action === "delete") {
            yield* tx.execute(
              `DELETE st FROM ${t("schedule_tag")} st JOIN ${t("schedule")} s ON s.id=st.schedule_id WHERE st.tag_id=? AND s.deleted_at IS NOT NULL`,
              [id]
            )
            if (rows[0]?.retention_days != null)
              return yield* invalidTag(
                "Clear this tag’s retention in Backups before deleting it."
              )
            const refs = yield* tx.queryRows(
              `SELECT 1 FROM ${t("schedule_tag")} WHERE tag_id=? UNION ALL SELECT 1 FROM ${t("shared_variable")} WHERE scope_kind='tag' AND scope_id=? LIMIT 1`,
              [id, id]
            )
            if (refs.length)
              return yield* invalidTag(
                "Remove this tag from schedules and variables first."
              )
            yield* tx.execute(`DELETE FROM ${t("tag")} WHERE id=?`, [id])
            return []
          }
          if (relayIds.length) {
            const available = yield* tx.queryRows(
              `SELECT id FROM ${t("relay")} WHERE id IN (${marks(relayIds)}) LOCK IN SHARE MODE`,
              relayIds
            )
            if (available.length !== relayIds.length)
              return yield* invalidTag(
                "One of these instances is no longer available."
              )
          }
          if (targets.length) {
            yield* refuseResourcesBeingDeleted(tx, targets)
            const bound = yield* tx.queryRows<
              RowDataPacket & { schedule_id: string }
            >(
              `SELECT DISTINCT schedule_id FROM ${t("schedule_tag")} WHERE tag_id IN (${marks(ids)})`,
              ids
            )
            if (bound.some((row) => !schedules.includes(row.schedule_id)))
              return yield* invalidTag(
                "The schedules using these tags changed. Try again."
              )
          }
          for (const tag of input.remove)
            yield* tx.execute(
              `DELETE FROM ${t("tag_member")} WHERE tag_id=? AND subject_id IN (${marks(input.subjects)})`,
              [tag, ...input.subjects]
            )
          for (const tag of input.add)
            yield* tx.execute(
              `INSERT INTO ${t("tag_member")} (tag_id,subject_id) VALUES ${input.subjects.map(() => "(?,?)").join(",")} ON DUPLICATE KEY UPDATE tag_id=VALUES(tag_id)`,
              input.subjects.flatMap((s) => [tag, s])
            )
          return targets.length
            ? yield* syncTaggedSchedules(tx, schedules, targets)
            : []
        })
      )
      if (relays.length) {
        publishScheduleCollectionChange(relays)
        deliverPendingSchedules()
      }
      return { id }
    }),
  audit: ({ context }) => ({ id: context.ids[0]!, kind: "tag" }),
})
