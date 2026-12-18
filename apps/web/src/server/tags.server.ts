import { invalidateScheduleDeploymentsEffect } from "@/effect/schedule-invalidation"
import { listTagRetention } from "./backup-tag-retention.server"
import { matchingPolicies, readPolicies } from "@/effect/security-policies"
import { requireRelayPermissionEffect } from "@/lib/access-control"
import type { PolicyScope } from "@/lib/security-policies"
import { verifyAction } from "./policy-verification.server"
import { publishRealtimeChange } from "@/lib/realtime-source.server"
import { promiseEffect, recoverPromise } from "@/effect/promise"
import { randomUUID } from "node:crypto"
import { Effect } from "effect"
import type { RowDataPacket } from "mysql2/promise"
import {
  instanceKind,
  scopeType,
  type AccessPermission,
  type ResourceKind,
} from "@workspace/contracts"
import { refuseResourcesBeingDeleted } from "@/effect/resource-deletions"
import { Database, type DatabaseTransaction } from "@/effect/database"
import { isDeadlock } from "@/effect/database-deadlocks"
import { databaseTable as t } from "@/lib/database-config"
import { backupKey } from "@/lib/backup-lanes"
import {
  grantsAllowPermission,
  isPlatformAdmin,
  listUserGrantsEffect,
} from "@/lib/access-control"
import type { AuthenticatedUser } from "@/lib/auth-session"
import type { TagChange } from "@/lib/tags"
import type { TagEffect, TagEffectStep } from "@/lib/tag-effects"
import {
  shared,
  exclusive,
  partKey,
  relayKey,
  resourceKey,
} from "@/operations/lanes"
import { PermissionDeniedError, StateConflictError } from "@/effect/errors"
import {
  operation,
  platformAdministrator,
  runOperationPromise,
  signedIn,
  type PersonCaller,
} from "@/operations/operation"
import { memberAccessEffect } from "@/server/instance-group-access.server"
import { scheduleSettingsKey } from "@/lib/schedule-lanes"
import {
  deliverPendingSchedules,
  publishScheduleCollectionChange,
} from "@/server/schedule-deployment.server"
import {
  requireTagOwner,
  syncTaggedSchedules,
  type TagTarget,
} from "./schedule-tags.server"
import { invalidTag, marks, tagKey } from "./tag-membership.server"
import {
  resourceDirectorySql,
  instanceDirectorySql,
} from "@/lib/instance-directory"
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

// Tag effects expose administrator-only schedule and policy names.
const tagPolicies = readPolicies("tag").pipe(
  Effect.map((policies) => policies.filter((p) => p.enabled))
)

/** What tagging an instance sets off, by tag. */
export const listTagEffects = Effect.fn("Tags.effects")(function* (
  user: AuthenticatedUser
) {
  const effects: Record<string, Array<TagEffect>> = {}
  if (!isPlatformAdmin(user)) return effects
  const db = yield* Database
  const [schedules, steps, retention, variables, policies] = yield* Effect.all(
    [
      db.queryRows<
        RowDataPacket & {
          tag_id: string
          id: string
          name: string
          cron_expression: string
          enabled: number
        }
      >(
        "tag_schedules",
        `SELECT st.tag_id,s.id,s.name,s.cron_expression,s.enabled
           FROM ${t("schedule_tag")} st
           JOIN ${t("schedule")} s ON s.id=st.schedule_id
          WHERE s.deleted_at IS NULL
          ORDER BY s.name,s.id`
      ),
      db.queryRows<
        RowDataPacket & {
          schedule_id: string
          action_type: string
          power_action: string | null
        }
      >(
        "tag_schedule_steps",
        `SELECT schedule_id,action_type,
                JSON_UNQUOTE(JSON_EXTRACT(action_config,'$.action')) AS power_action
           FROM ${t("schedule_action")}
          WHERE schedule_id IN (SELECT schedule_id FROM ${t("schedule_tag")})
          ORDER BY schedule_id,position`
      ),
      listTagRetention(),
      // Names only: a value is never opened here.
      db.queryRows<RowDataPacket & { tag_id: string; name: string }>(
        "tag_variables",
        `SELECT scope_id AS tag_id,name FROM ${t("shared_variable")}
          WHERE scope_kind='tag'
          ORDER BY name`
      ),
      tagPolicies,
    ],
    { concurrency: "unbounded" }
  )
  const stepsBySchedule = new Map<string, Array<TagEffectStep>>()
  for (const step of steps) {
    const kind =
      step.action_type === "backup"
        ? "backup"
        : step.action_type === "power" &&
            (step.power_action === "restart" ||
              step.power_action === "start" ||
              step.power_action === "stop")
          ? step.power_action
          : null
    if (!kind) continue
    const list = stepsBySchedule.get(step.schedule_id) ?? []
    list.push(kind)
    stepsBySchedule.set(step.schedule_id, list)
  }
  const add = (tagId: string, effect: TagEffect) =>
    (effects[tagId] ??= []).push(effect)
  for (const policy of policies) {
    if (policy.target === "tag")
      add(policy.subject, {
        kind: "policy",
        name: policy.name,
        excluded: false,
      })
    for (const ref of policy.exclude)
      if (ref.target === "tag")
        add(ref.subject, { kind: "policy", name: policy.name, excluded: true })
  }
  for (const schedule of schedules)
    add(schedule.tag_id, {
      kind: "schedule",
      cron: schedule.cron_expression,
      enabled: Boolean(schedule.enabled),
      name: schedule.name,
      steps: stepsBySchedule.get(schedule.id) ?? [],
    })
  for (const [id, policy] of Object.entries(retention))
    add(id, { kind: "retention", policy })
  const names = new Map<string, Array<string>>()
  for (const row of variables)
    names.set(row.tag_id, [...(names.get(row.tag_id) ?? []), row.name])
  for (const [tagId, list] of names)
    add(tagId, { kind: "variables", names: list })
  return effects
})

// Only the creation flow can apply initial tags by name or ID. Manual
// edits go through the public TagChange schema and require verification
// when they weaken a policy on an existing instance.
type Change =
  | TagChange
  | { action: "install"; add: string[]; subjects: string[] }
  | { action: "apply"; names: string[]; subjects: string[] }
  // What policies give a new instance; nothing here names a tag of its own.
  | { action: "defaults"; subjects: [string] }

// The tags policies give a new instance there, made by this person.
const creationDefaults = Effect.fnUntraced(function* (
  userId: string,
  scope: PolicyScope
) {
  const policies = yield* matchingPolicies(userId, [scope])
  return [...new Set(policies.flatMap((p) => p.defaultTags))]
})

const createPermission = {
  server: "instance.create",
  app: "app.create",
  database: "database.create",
} as const satisfies Record<ResourceKind, AccessPermission>

/** The tags a new instance there would start with, for its create form. */
export const listCreationTags = Effect.fn("Tags.creation")(function* (
  user: AuthenticatedUser,
  where: { kind: ResourceKind; relayId: string }
) {
  // Only someone who may create one there learns what it would get.
  yield* requireRelayPermissionEffect({
    user,
    relayId: where.relayId,
    permission: createPermission[where.kind],
  })
  const ids = yield* creationDefaults(user.id, {
    resourceId: "",
    relayId: where.relayId,
    resourceType: scopeType(where.kind),
  })
  if (!ids.length) return []
  const db = yield* Database
  return yield* db.queryRows<RowDataPacket & { id: string; name: string }>(
    "tags.creation",
    `SELECT id,name FROM ${t("tag")} WHERE id IN (${marks(ids)}) ORDER BY name`,
    ids
  )
})

const affected = Effect.fnUntraced(function* (input: Change, userId: string) {
  const db = yield* Database
  if (!("subjects" in input))
    return {
      ids: [input.action === "create" ? randomUUID() : input.id],
      targets: [],
      relayIds: [],
      tunnelIds: [],
      schedules: [],
    }
  let ids =
    input.action === "defaults"
      ? []
      : input.action === "apply"
        ? (yield* db.queryRows<RowDataPacket & { id: string }>(
            "tags.byName",
            `SELECT id FROM ${t("tag")} WHERE name IN (${marks(input.names)})`,
            input.names
          )).map(({ id }) => id)
        : [
            ...new Set(
              input.action === "install"
                ? input.add
                : [...input.add, ...input.remove]
            ),
          ]
  if (
    input.action === "assign" &&
    (!ids.length || input.remove.some((id) => input.add.includes(id)))
  )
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
  // Tunnels and Relays aren't made on one Relay, so no policy reaches them.
  if (input.action === "defaults" && targets[0])
    ids = yield* creationDefaults(userId, {
      resourceId: targets[0].id,
      relayId: targets[0].relayId,
      resourceType: targets[0].kind,
    })
  const schedules =
    targets.length && ids.length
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

// Resolve under the name lane and the unique key's collation. A new name
// and its first membership commit together. An existing tag must be one
// whose lane we took before entering the transaction.
const lockTags = Effect.fnUntraced(function* (
  tx: DatabaseTransaction,
  ids: string[],
  input: Change
) {
  if (input.action !== "apply") {
    const rows = yield* tx.queryRows(
      `SELECT id FROM ${t("tag")} WHERE id IN (${marks(ids)}) FOR UPDATE`,
      ids
    )
    if (rows.length !== ids.length)
      return yield* invalidTag("A tag has been removed. Refresh and try again.")
    return ids
  }
  const proposed: string[] = input.names.map(() => randomUUID())
  yield* tx.execute(
    `INSERT INTO ${t("tag")} (id,name) VALUES ${input.names.map(() => "(?,?)").join(",")} ON DUPLICATE KEY UPDATE id=id`,
    input.names.flatMap((name, i) => [proposed[i]!, name])
  )
  const rows = yield* tx.queryRows<RowDataPacket & { id: string }>(
    `SELECT id FROM ${t("tag")} WHERE name IN (${marks(input.names)}) FOR UPDATE`,
    input.names
  )
  const resolved = rows.map((row) => row.id)
  if (
    resolved.some((key) => !ids.includes(key) && !proposed.includes(key)) ||
    ids.some((key) => !resolved.includes(key))
  )
    return yield* new StateConflictError({
      message: "Tag names changed. Try again.",
    })
  return resolved
})

export const changeTags = operation<Change>()({
  name: "tag.change",
  doing: "Updating tags",
  authorize: ({ user, input }) =>
    // Policies an administrator set choose a new instance's first tags,
    // whoever creates it.
    (input.action === "defaults"
      ? signedIn(user)
      : platformAdministrator(user)
    ).pipe(Effect.flatMap((person) => affected(input, person.id))),
  locks: ({
    context: { ids, targets, relayIds, tunnelIds, schedules },
    input,
  }) => [
    shared("security-policies"),
    ...(input.action === "create"
      ? []
      : ids.map((id) => exclusive(tagKey(id)))),
    ...tunnelIds.map((id) => exclusive(partKey(tunnelKey(id), "tags"))),
    ...relayIds.map((id) => exclusive(partKey(relayKey(id), "tags"))),
    ...targets.map((r) =>
      exclusive(partKey(resourceKey(r.kind, r.relayId, r.id), "tags"))
    ),
    ...schedules.map((id) => exclusive(scheduleSettingsKey(id))),
    ...(input.action === "assign" ||
    input.action === "install" ||
    input.action === "defaults"
      ? input.subjects
          .filter((id) => id.length === 36)
          .map((id) => exclusive(backupKey(id)))
      : [exclusive("tag-names")]),
  ],
  run: ({
    user,
    actor,
    input,
    context: { ids, targets, relayIds, tunnelIds, schedules },
  }) =>
    Effect.gen(function* () {
      const db = yield* Database
      if (input.action === "defaults" && !ids.length)
        return { id: input.subjects[0] }
      // A write link must not silently lower protection by retagging
      // an existing instance. A creator exemption still verifies provenance.
      if (input.action === "assign" && targets.length) {
        const weakened = (yield* tagPolicies).filter(
          (p) =>
            (p.target === "tag" &&
              (input.remove.includes(p.subject) ||
                (input.add.includes(p.subject) && p.deletion === "none"))) ||
            p.exclude.some(
              (e) => e.target === "tag" && input.add.includes(e.subject)
            )
        )
        // A creating CLI can mark its own disposable instances. Never
        // extend that exception to other links, tag removals or stronger rules.
        const own =
          actor.credentialId &&
          !input.remove.length &&
          weakened.length &&
          weakened.every(
            (p) =>
              p.deletion === "password" &&
              !p.finalBackup &&
              !p.preventDelete &&
              !p.move &&
              !p.access
          )
            ? yield* db.queryRows(
                "policies.tagCreator",
                `SELECT id FROM ${t("instance_id")} WHERE creator_credential_id=? AND id IN (${marks(targets)})`,
                [actor.credentialId, ...targets.map((t) => t.id)]
              )
            : []
        if (weakened.length && own.length !== targets.length) {
          const admin = yield* platformAdministrator(user)
          yield* promiseEffect(() =>
            verifyAction(
              admin,
              admin.twoFactorEnabled ? "twoFactor" : "password",
              !!actor.credentialId
            )
          )
        }
      }
      let id = ids[0]!
      const change = db.transaction("tags.change", (tx) =>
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
          const locked = yield* lockTags(tx, ids, input)
          if (input.action === "apply") id = locked[0]!
          if (input.action === "edit") {
            yield* tx.execute(`UPDATE ${t("tag")} SET name=? WHERE id=?`, [
              input.name,
              id,
            ])
            return []
          }
          if (input.action === "delete") {
            const given = (yield* readPolicies()).find((p) =>
              p.defaultTags.includes(id)
            )
            if (given)
              return yield* invalidTag(
                `The “${given.name}” policy gives new instances this tag. Remove it there first.`
              )
            const [excluded] = yield* tx.queryRows(
              `SELECT 1 FROM ${t("security_policy_exclusion")} WHERE target='tag' AND subject=? LIMIT 1`,
              [id]
            )
            if (excluded)
              return yield* invalidTag(
                "Remove this tag from policy exclusions first."
              )
            yield* tx.execute(
              `DELETE st FROM ${t("schedule_tag")} st JOIN ${t("schedule")} s ON s.id=st.schedule_id WHERE st.tag_id=? AND s.deleted_at IS NOT NULL`,
              [id]
            )
            const refs = yield* tx.queryRows(
              `SELECT 1 FROM ${t("schedule_tag")} WHERE tag_id=? UNION ALL SELECT 1 FROM ${t("shared_variable")} WHERE scope_kind='tag' AND scope_id=? UNION ALL SELECT 1 FROM ${t("backup_tag_retention")} WHERE tag_id=? UNION ALL SELECT 1 FROM ${t("security_policy")} WHERE target='tag' AND subject=? LIMIT 1`,
              [id, id, id, id]
            )
            if (refs.length)
              return yield* invalidTag(
                "This tag is still a target. Remove it from policies, schedules, variables or backup retention first."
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
              `SELECT DISTINCT schedule_id FROM ${t("schedule_tag")} WHERE tag_id IN (${marks(locked)})`,
              locked
            )
            if (bound.some((row) => !schedules.includes(row.schedule_id)))
              return yield* invalidTag(
                "The schedules using these tags changed. Try again."
              )
          }
          for (const tag of input.action === "assign" ? input.remove : [])
            yield* tx.execute(
              `DELETE FROM ${t("tag_member")} WHERE tag_id=? AND subject_id IN (${marks(input.subjects)})`,
              [tag, ...input.subjects]
            )
          for (const tag of input.action === "assign" ? input.add : locked)
            yield* tx.execute(
              `INSERT INTO ${t("tag_member")} (tag_id,subject_id) VALUES ${input.subjects.map(() => "(?,?)").join(",")} ON DUPLICATE KEY UPDATE tag_id=VALUES(tag_id)`,
              input.subjects.flatMap((s) => [tag, s])
            )
          if (
            targets.length &&
            (yield* tx.queryRows(
              `SELECT 1 FROM ${t("backup_tag_retention")} WHERE tag_id IN (${marks(locked)}) LIMIT 1`,
              locked
            )).length
          ) {
            yield* invalidateScheduleDeploymentsEffect(tx, {
              subjectIds: targets.map((target) => target.id),
            })
          }
          return targets.length
            ? yield* syncTaggedSchedules(tx, schedules, targets)
            : []
        })
      )
      // A Relay acknowledgement can change a deployment after MariaDB
      // took our snapshot. Retry the whole change with a fresh snapshot.
      const relays = yield* change.pipe(
        Effect.retry({ times: 3, while: isDeadlock })
      )
      yield* publishTagChanges(relays)
      return { id }
    }),
  audit: ({ context, input }) =>
    input.action === "defaults" && !context.ids.length
      ? null
      : input.action === "apply" || input.action === "defaults"
        ? {
            id: input.subjects[0]!,
            kind:
              context.targets[0]?.kind ??
              (context.tunnelIds.length ? "tunnel" : "relay"),
          }
        : { id: context.ids[0]!, kind: "tag" },
})

const publishTagChanges = (relays: string[]) =>
  Effect.try(() => {
    if (relays.length) {
      publishScheduleCollectionChange(relays)
    }
    deliverPendingSchedules()
    publishRealtimeChange({
      audience: { kind: "authenticated" },
      topics: ["instance-tags"],
      type: "hearth.invalidate",
    })
  }).pipe(
    Effect.catch((error) =>
      Effect.logWarning("Publishing tag changes failed", error)
    )
  )

// Fail early when a move would enroll the copy in a schedule whose owner
// may no longer add targets. Membership and owners can change during a copy.
export const checkMoveTags = Effect.fnUntraced(function* (
  id: string,
  user: AuthenticatedUser
) {
  const db = yield* Database
  yield* db.transaction("tags.checkMove", (tx) =>
    Effect.gen(function* () {
      const rows = yield* tx.queryRows<
        RowDataPacket & { name: string | null; created_by: string | null }
      >(
        `SELECT DISTINCT s.name, s.created_by FROM ${t("tag_member")} m
         LEFT JOIN ${t("schedule_tag")} st ON st.tag_id=m.tag_id
         LEFT JOIN ${t("schedule")} s ON s.id=st.schedule_id AND s.deleted_at IS NULL
        WHERE m.subject_id=?`,
        [id]
      )
      if (rows.length && !isPlatformAdmin(user))
        return yield* invalidTag(
          "Only a platform administrator can move a tagged instance."
        )
      const checked = new Set<string | null>()
      for (const { name, created_by } of rows) {
        if (name === null || checked.has(created_by)) continue
        yield* requireTagOwner(tx, created_by, name)
        checked.add(created_by)
      }
    })
  )
})

// The parent already holds both resources. Only the handover needs the
// additional lanes. Admission repeats this lookup if it has to wait.
export const prepareTagTransfer = Effect.fnUntraced(function* (
  source: string,
  destination: string,
  actor: AuthenticatedUser
) {
  const db = yield* Database
  const rows = yield* db.queryRows<
    RowDataPacket & { tag_id: string; schedule_id: string | null }
  >(
    "tags.transfer",
    `SELECT m.tag_id, st.schedule_id FROM ${t("tag_member")} m
       LEFT JOIN ${t("schedule_tag")} st ON st.tag_id=m.tag_id WHERE m.subject_id=?`,
    [source]
  )
  const ids = new Set(rows.map((row) => row.tag_id))
  const schedules = new Set(
    rows.flatMap((row) => (row.schedule_id ? [row.schedule_id] : []))
  )
  return {
    locks: [
      ...Array.from(ids, (id) => exclusive(tagKey(id))),
      ...Array.from(schedules, (id) => exclusive(scheduleSettingsKey(id))),
    ],
    transfer: (tx: DatabaseTransaction) =>
      transferTags(tx, source, destination, actor, ids, schedules),
    publish: publishTagChanges,
  }
})

// Replaying a committed transfer finds nothing on the original.
const transferTags = Effect.fnUntraced(function* (
  tx: DatabaseTransaction,
  source: string,
  destination: string,
  actor: AuthenticatedUser,
  heldTags: ReadonlySet<string>,
  heldSchedules: ReadonlySet<string>
) {
  const tags = yield* tx.queryRows<RowDataPacket & { id: string }>(
    `SELECT tag.id FROM ${t("tag")} tag JOIN ${t("tag_member")} m ON m.tag_id=tag.id
      WHERE m.subject_id=? ORDER BY tag.id FOR UPDATE`,
    [source]
  )
  if (!tags.length) return null
  if (!isPlatformAdmin(actor))
    return yield* invalidTag(
      "Only a platform administrator can move a tagged instance."
    )
  const schedules = yield* tx.queryRows<
    RowDataPacket & { schedule_id: string }
  >(
    `SELECT DISTINCT schedule_id FROM ${t("schedule_tag")}
      WHERE tag_id IN (${marks(tags)}) ORDER BY schedule_id LOCK IN SHARE MODE`,
    tags.map((tag) => tag.id)
  )
  if (
    tags.some((tag) => !heldTags.has(tag.id)) ||
    schedules.some((row) => !heldSchedules.has(row.schedule_id))
  )
    return yield* new StateConflictError({
      message: "The tags or schedules changed during the move. Try again.",
    })
  yield* tx.execute(
    `UPDATE ${t("tag_member")} SET subject_id=? WHERE subject_id=?`,
    [destination, source]
  )
  yield* invalidateScheduleDeploymentsEffect(tx, {
    subjectIds: [source, destination],
  })
  if (!schedules.length) return []
  const targets = yield* tx.queryRows<TagTarget>(
    `SELECT * FROM (${resourceDirectorySql()}) r WHERE r.id IN (?,?)`,
    [source, destination]
  )
  if (targets.length !== 2)
    return yield* invalidTag("The moved instance is unavailable.")
  return yield* syncTaggedSchedules(
    tx,
    schedules.map((row) => row.schedule_id),
    targets
  )
})

// Explicit instructions in a Kiln file require authority before provisioning.
// A Brick's optional defaults can be skipped without blocking the install.
export function installTags(
  user: AuthenticatedUser,
  names: readonly string[] | undefined,
  defaults?: readonly string[]
) {
  if (names?.length && !isPlatformAdmin(user)) {
    throw new PermissionDeniedError({
      message: "Only platform administrators can install instances with tags.",
    })
  }
  return [...new Set([...(names ?? []), ...(defaults ?? [])])]
}

// The resources already exist. Finish their setup even if membership fails,
// and report which ones need attention without exposing database errors.
export async function applyInstallTags(
  caller: PersonCaller,
  instances: readonly {
    id: string
    tags: string[]
    tagIds?: string[] | undefined
  }[]
): Promise<{ tagWarning?: string }> {
  const admin = isPlatformAdmin(caller.user)
  const failed: string[] = []
  let skipped = false
  const retried = (run: () => Promise<unknown>) =>
    recoverPromise(run, (cause) =>
      cause instanceof StateConflictError
        ? recoverPromise(run, () => null)
        : null
    )
  for (const { id, tags, tagIds } of instances) {
    // What policies give, unless an administrator chose its tags on the
    // form, policy tags among them. It waits its turn behind other work on
    // the same tags rather than being refused.
    if (!(admin && tagIds)) {
      const given = await retried(() =>
        runOperationPromise(
          changeTags,
          { action: "defaults", subjects: [id] },
          { ...caller, initiator: "system" }
        )
      )
      if (!given) failed.push(id)
    }
    if (!tags.length && !tagIds?.length) continue
    if (!admin) {
      skipped = true
      continue
    }
    if (tagIds?.length) {
      const selected = await recoverPromise(
        () =>
          runOperationPromise(
            changeTags,
            { action: "install", add: tagIds, subjects: [id] },
            caller
          ),
        () => null
      )
      if (!selected && !failed.includes(id)) failed.push(id)
    }
    if (!tags.length) continue
    const result = await retried(() =>
      runOperationPromise(
        changeTags,
        { action: "apply", names: tags, subjects: [id] },
        caller
      )
    )
    if (!result && !failed.includes(id)) failed.push(id)
  }
  return failed.length
    ? {
        tagWarning: `Check Tags on Info for ${failed.join(", ")}. Some tags couldn't be applied.`,
      }
    : skipped
      ? {
          tagWarning:
            "Only platform administrators can apply tags. These were skipped.",
        }
      : {}
}
