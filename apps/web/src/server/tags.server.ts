import { publishRealtimeChange } from "@/lib/realtime-source.server"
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
import { syncTaggedSchedules, type TagTarget } from "./schedule-tags.server"
import { invalidTag, marks, tagKey } from "./tag-membership.server"
import { instanceDirectorySql } from "@/lib/instance-directory"
import { tunnelKey } from "@/lib/tunnel-lanes"
import { listGatewayRecordsEffect } from "@/server/tunnel-access.server"

type InstanceRow =
  | TagTarget
  | (RowDataPacket & {
      id: string
      name: string
      kind: "tunnel"
      relayId: null
      ownerId: string | null
    })
  | (RowDataPacket & {
      id: string
      name: string
      kind: "relay"
      relayId: string
    })

export const listTags = Effect.fn("Tags.list")(function* (
  user: AuthenticatedUser
) {
  const db = yield* Database
  const admin = isPlatformAdmin(user)
  const tags = yield* db.queryRows<
    RowDataPacket & { id: string; name: string }
  >("tags", `SELECT id,name FROM ${t("tag")} ORDER BY name`)
  type Member = { instanceId: string; name: string } & (
    | { kind: ResourceKind; relayId: string }
    | { kind: "relay"; relayId: string }
    | { kind: "tunnel"; relayId: null }
  )
  const byId = new Map(
    tags.map(({ id, name }) => [
      id,
      {
        id,
        name,
        hidden: 0,
        members: [] as Member[],
      },
    ])
  )
  if (tags.length) {
    const members = yield* db.queryRows<InstanceRow & { tag_id: string }>(
      "tag_members",
      `SELECT m.tag_id,r.* FROM ${t("tag_member")} m JOIN (${instanceDirectorySql()}) r ON m.subject_id=r.id`
    )
    const grants = admin ? [] : yield* listUserGrantsEffect(user.id)
    const can = yield* memberAccessEffect(user, grants)
    const visibleTunnels = new Set<string>()
    if (!admin && members.some((m) => m.kind === "tunnel")) {
      for (const gateway of yield* listGatewayRecordsEffect()) {
        if (
          grantsAllowPermission(grants, "instance.read", {
            relayId: gateway.relayId,
          })
        )
          visibleTunnels.add(gateway.tunnelId)
      }
    }
    for (const m of members) {
      const tag = byId.get(m.tag_id)
      if (!tag) continue
      const base = { instanceId: m.id, name: m.name }
      if (m.kind === "tunnel") {
        if (admin || m.ownerId === user.id || visibleTunnels.has(m.id))
          tag.members.push({ ...base, kind: "tunnel", relayId: null })
      } else if (m.kind === "relay") {
        if (
          admin ||
          grantsAllowPermission(grants, "relay.read", { relayId: m.id })
        )
          tag.members.push({ ...base, kind: "relay", relayId: m.id })
      } else {
        const member = {
          ...base,
          kind: instanceKind(m.kind),
          relayId: m.relayId,
        }
        if (can(member, "read")) tag.members.push(member)
        else tag.hidden++
      }
    }
  }
  return {
    admin,
    tags: [...byId.values()].filter((tag) => admin || tag.members.length > 0),
  }
})

const affected = Effect.fnUntraced(function* (input: TagChange) {
  const db = yield* Database
  if (input.action !== "assign")
    return {
      ids: [input.action === "create" ? randomUUID() : input.id],
      targets: [],
      relayIds: [],
      tunnelIds: [],
      schedules: [],
    }
  const ids = [...new Set([...input.add, ...input.remove])]
  if (!ids.length || input.remove.some((id) => input.add.includes(id)))
    return yield* invalidTag("Choose the tags to add or remove.")
  const subjects = [...new Set(input.subjects)]
  const instances = yield* db.queryRows<InstanceRow>(
    "tags_targets",
    `SELECT * FROM (${instanceDirectorySql()}) r WHERE r.id IN (${marks(subjects)})`,
    subjects
  )
  const targets = instances.filter(
    (r): r is TagTarget => r.kind !== "relay" && r.kind !== "tunnel"
  )
  const relayIds = instances.filter((r) => r.kind === "relay").map((r) => r.id)
  const tunnelIds = instances
    .filter((r) => r.kind === "tunnel")
    .map((r) => r.id)
  const backups = subjects.filter((id) => id.length === 36)
  if (instances.length + backups.length !== subjects.length)
    return yield* invalidTag("One of these instances is no longer available.")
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
    tunnelIds,
    schedules: schedules.map((s) => s.schedule_id),
  }
})

export const changeTags = operation<TagChange>()({
  name: "tag.change",
  doing: "Updating tags",
  authorize: ({ user, input }) =>
    platformAdministrator(user).pipe(Effect.flatMap(() => affected(input))),
  locks: ({
    context: { ids, targets, relayIds, tunnelIds, schedules },
    input,
  }) => [
    ...(input.action === "create"
      ? []
      : ids.map((id) => exclusive(tagKey(id)))),
    ...tunnelIds.map((id) => exclusive(partKey(tunnelKey(id), "tags"))),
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
  run: ({ input, context: { ids, targets, relayIds, tunnelIds, schedules } }) =>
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
            `SELECT id FROM ${t("tag")} WHERE id IN (${marks(ids)}) FOR UPDATE`,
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
          if (input.action === "delete") {
            yield* tx.execute(
              `DELETE st FROM ${t("schedule_tag")} st JOIN ${t("schedule")} s ON s.id=st.schedule_id WHERE st.tag_id=? AND s.deleted_at IS NOT NULL`,
              [id]
            )
            const refs = yield* tx.queryRows(
              `SELECT 1 FROM ${t("schedule_tag")} WHERE tag_id=? UNION ALL SELECT 1 FROM ${t("shared_variable")} WHERE scope_kind='tag' AND scope_id=? UNION ALL SELECT 1 FROM ${t("backup_tag_retention")} WHERE tag_id=? LIMIT 1`,
              [id, id, id]
            )
            if (refs.length)
              return yield* invalidTag(
                "This tag is still a target. Remove it from schedules, variables or backup retention first."
              )
            yield* tx.execute(`DELETE FROM ${t("tag")} WHERE id=?`, [id])
            return []
          }
          const backups = input.subjects.filter((id) => id.length === 36)
          for (const [table, keys] of [
            ["relay", relayIds],
            ["tunnel", tunnelIds],
            ["backup", backups],
          ] as const) {
            if (!keys.length) continue
            const available = yield* tx.queryRows(
              `SELECT id FROM ${t(table)} WHERE id IN (${marks(keys)}) ${table === "backup" ? "AND status='available'" : ""} LOCK IN SHARE MODE`,
              keys
            )
            if (available.length !== new Set(keys).size)
              return yield* invalidTag(
                "One of these instances or backups is no longer available."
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
  publish: () =>
    publishRealtimeChange({
      audience: { kind: "authenticated" },
      topics: ["instance-tags"],
      type: "hearth.invalidate",
    }),
  audit: ({ context }) => ({ id: context.ids[0]!, kind: "tag" }),
})
