import type { RowDataPacket } from "mysql2/promise"
import { Clock, Effect } from "effect"

import { brickInputValuesSchema, type ResourceKind } from "@workspace/contracts"
import { z } from "zod"

import { decryptWithKeyring, encryptWithKeyring } from "../../keyring.mjs"
import { Database, type DatabaseTransaction } from "@/effect/database"
import { CredentialError } from "@/effect/errors"
import { databaseTable } from "@/lib/database-config"
import { betterAuthSecrets } from "@/lib/environment"
import { publishRealtimeChange } from "@/lib/realtime-source.server"

// An instance group keeps instances together: a name, and members of any
// kind on any Relay. It is its own record, not a feature of one kind. An
// instance is in one group at most. A group with no members or variables
// left is gone.

/** The kinds of instance a group keeps, as the rest of Hearth names them. */
export type InstanceGroupMemberKind = ResourceKind

export interface InstanceGroupMember {
  instanceId: string
  kind: InstanceGroupMemberKind
  /** What its group's Brick calls it, for a group a Brick made. */
  member?: string | null
  relayId: string
}

/** A member as a group lists it, by the name Hearth keeps for it. */
export interface NamedInstanceGroupMember extends InstanceGroupMember {
  /** Null for one whose name Hearth doesn't know yet. */
  name: string | null
}

export interface InstanceGroup {
  /** The Brick that made it, by its source; null for one a person made. */
  brick: string | null
  /** Who made it, by user ID. */
  createdBy: string
  id: string
  /** Game servers, then Apps, then databases. */
  members: ReadonlyArray<NamedInstanceGroupMember>
  name: string
}

interface GroupRow extends RowDataPacket {
  brick_source: string | null
  created_by: string
  id: string
  name: string
}

const groupColumns = "id, name, brick_source, created_by"

const groupOf = (
  group: GroupRow,
  members: ReadonlyArray<NamedInstanceGroupMember>
): InstanceGroup => ({
  brick: group.brick_source,
  createdBy: group.created_by,
  id: group.id,
  members,
  name: group.name,
})

interface MemberRow extends RowDataPacket {
  group_id: string
  instance_id: string
  instance_kind: InstanceGroupMemberKind
  member: string | null
  name: string | null
  relay_id: string
}

const GROUP_BRICK_PURPOSE = "kiln-instance-group-brick"

/**
 * What a group keeps of the Brick that made it, kept encrypted since an
 * answer can be a secret: its answers as they stood at install, a secret
 * Kiln made among them, and what each of its databases was made from. Its
 * Apps are made again from these when the Brick is revised; a revision
 * that would make a database from something else isn't one of an App's.
 */
const groupBrickSchema = z.strictObject({
  answers: brickInputValuesSchema,
  databases: z.record(
    z.string(),
    z.strictObject({
      /** Its database Brick, by its ID in the group Brick's catalog. */
      brick: z.string(),
      variables: brickInputValuesSchema,
    })
  ),
})
export type InstanceGroupBrick = z.infer<typeof groupBrickSchema>

const encryptGroupBrick = (brick: InstanceGroupBrick) =>
  Effect.try({
    try: () =>
      encryptWithKeyring(
        JSON.stringify(groupBrickSchema.parse(brick)),
        betterAuthSecrets(),
        GROUP_BRICK_PURPOSE
      ),
    catch: (cause) =>
      CredentialError.make({
        operation: "encrypt_instance_group_brick",
        cause,
      }),
  })

const decryptGroupBrick = (ciphertext: string) =>
  Effect.try({
    try: () =>
      groupBrickSchema.parse(
        JSON.parse(
          decryptWithKeyring(
            ciphertext,
            betterAuthSecrets(),
            GROUP_BRICK_PURPOSE
          ).plaintext
        )
      ),
    catch: (cause) =>
      CredentialError.make({
        operation: "decrypt_instance_group_brick",
        cause,
      }),
  })

/** What a group keeps of the Brick that made it; null when none did. */
export const loadInstanceGroupBrickEffect = Effect.fn(
  "instanceGroups.loadBrick"
)(function* (groupId: string) {
  const database = yield* Database
  const [row] = yield* database.queryRows<
    RowDataPacket & { brick_ciphertext: string | null }
  >(
    "instance_group_brick",
    `SELECT brick_ciphertext FROM ${databaseTable("instance_group")}
      WHERE id = ?`,
    [groupId]
  )
  return row?.brick_ciphertext
    ? yield* decryptGroupBrick(row.brick_ciphertext)
    : null
})

/**
 * Changes what a group keeps of the Brick that made it, against what is
 * kept now, as a newer revision leaves it: the group is held from reading
 * what it keeps until what `change` keeps is saved, so each of its Apps
 * taking a revision starts from what the one before it left, such as a
 * secret made for it. Gives what `change` made, or null for a group no
 * Brick made.
 */
export const changeInstanceGroupBrickEffect = Effect.fn(
  "instanceGroups.changeBrick"
)(function* <A, E, R>(
  groupId: string,
  change: (
    kept: InstanceGroupBrick
  ) => Effect.Effect<{ keep: InstanceGroupBrick; made: A }, E, R>
) {
  const database = yield* Database
  const now = yield* Clock.currentTimeMillis
  return yield* database.transaction(
    "instance_group_brick_change",
    (transaction) =>
      Effect.gen(function* () {
        const [row] = yield* transaction.queryRows<
          RowDataPacket & {
            brick_ciphertext: string | null
            brick_source: string | null
          }
        >(
          `SELECT brick_source, brick_ciphertext
             FROM ${databaseTable("instance_group")}
            WHERE id = ?
              FOR UPDATE`,
          [groupId]
        )
        const ciphertext = row?.brick_ciphertext
        if (!row?.brick_source || !ciphertext) return null
        const { keep, made } = yield* change(
          yield* decryptGroupBrick(ciphertext)
        )
        yield* transaction.execute(
          `UPDATE ${databaseTable("instance_group")}
              SET brick_ciphertext = ?, updated_at = ?
            WHERE id = ?`,
          [yield* encryptGroupBrick(keep), now, groupId]
        )
        return made
      })
  )
})

export const createInstanceGroupEffect = Effect.fn("instanceGroups.create")(
  function* (group: {
    /** The Brick that makes it, and what the group keeps of it. */
    brick?: InstanceGroupBrick & { source: string }
    createdBy: string
    id: string
    name: string
  }) {
    const database = yield* Database
    const now = yield* Clock.currentTimeMillis
    const kept = group.brick
      ? yield* encryptGroupBrick({
          answers: group.brick.answers,
          databases: group.brick.databases,
        })
      : null
    // Trying the same create again makes the same group, once.
    yield* database.execute(
      "instance_group_create",
      `INSERT IGNORE INTO ${databaseTable("instance_group")}
         (id, name, brick_source, brick_ciphertext, created_by, created_at,
          updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        group.id,
        group.name,
        group.brick?.source ?? null,
        kept,
        group.createdBy,
        now,
        now,
      ]
    )
  }
)

/** Puts an instance in a group, which takes it out of any other. */
export const addInstanceGroupMemberEffect = Effect.fn(
  "instanceGroups.addMember"
)(function* (groupId: string, member: InstanceGroupMember) {
  const database = yield* Database
  const now = yield* Clock.currentTimeMillis
  yield* database.execute(
    "instance_group_member_add",
    `INSERT INTO ${databaseTable("instance_group_member")}
       (instance_id, group_id, instance_kind, relay_id, member, created_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE
       created_at = IF(group_id = VALUES(group_id), created_at, VALUES(created_at)),
       group_id = VALUES(group_id),
       instance_kind = VALUES(instance_kind),
       relay_id = VALUES(relay_id),
       member = VALUES(member)`,
    [
      member.instanceId,
      groupId,
      member.kind,
      member.relayId,
      member.member ?? null,
      now,
    ]
  )
})

// Members with the names Hearth keeps for them, of one group or of all.
const memberRows = (where: string) =>
  `SELECT member.instance_id, member.group_id, member.instance_kind,
          member.relay_id, member.member,
          COALESCE(app.name, managed.name, server.display_name,
                   server.source_name) AS name
     FROM ${databaseTable("instance_group_member")} member
     LEFT JOIN ${databaseTable("app")} app
       ON member.instance_kind = 'app' AND app.app_id = member.instance_id
     LEFT JOIN ${databaseTable("database")} managed
       ON member.instance_kind = 'database'
      AND managed.database_id = member.instance_id
     LEFT JOIN ${databaseTable("instance")} server
       ON member.instance_kind = 'server'
      AND server.relay_id = member.relay_id
      AND server.instance_id = member.instance_id
    ${where}
    ORDER BY member.instance_kind ASC, member.instance_id ASC`

const named = (row: MemberRow): NamedInstanceGroupMember => ({
  instanceId: row.instance_id,
  kind: row.instance_kind,
  member: row.member,
  name: row.name,
  relayId: row.relay_id,
})

const membersOf = Effect.fn("instanceGroups.members")(function* (
  groupId: string
) {
  const database = yield* Database
  const rows = yield* database.queryRows<MemberRow>(
    "instance_group_members",
    memberRows("WHERE member.group_id = ?"),
    [groupId]
  )
  return rows.map(named)
})

/** Groups with their members, by name. An empty selection reads nothing. */
export const listInstanceGroupsEffect = Effect.fn("instanceGroups.list")(
  function* (ids?: string[]) {
    if (ids?.length === 0) return []
    const database = yield* Database
    const where = (column: "id" | "member.group_id") =>
      ids ? `WHERE ${column} IN (${ids.map(() => "?").join(",")})` : ""
    const [groups, members] = yield* Effect.all(
      [
        database.queryRows<GroupRow>(
          "instance_group_list",
          `SELECT ${groupColumns} FROM ${databaseTable("instance_group")}
          ${where("id")} ORDER BY name ASC, id ASC`,
          ids
        ),
        database.queryRows<MemberRow>(
          "instance_group_list_members",
          memberRows(where("member.group_id")),
          ids
        ),
      ],
      { concurrency: 2 }
    )
    const byGroup = new Map<string, NamedInstanceGroupMember[]>()
    for (const member of members) {
      const group = byGroup.get(member.group_id)
      if (group) group.push(named(member))
      else byGroup.set(member.group_id, [named(member)])
    }
    return groups.map((group) => groupOf(group, byGroup.get(group.id) ?? []))
  }
)

export const loadInstanceGroupEffect = Effect.fn("instanceGroups.load")(
  function* (groupId: string) {
    const database = yield* Database
    const rows = yield* database.queryRows<GroupRow>(
      "instance_group",
      `SELECT ${groupColumns} FROM ${databaseTable("instance_group")}
        WHERE id = ?`,
      [groupId]
    )
    const group = rows.at(0)
    if (!group) return null
    return groupOf(group, yield* membersOf(group.id))
  }
)

/** The group an instance is in, with everything else in it, or null. */
export const instanceGroupOfEffect = Effect.fn("instanceGroups.of")(function* (
  instanceId: string
) {
  const database = yield* Database
  const rows = yield* database.queryRows<MemberRow>(
    "instance_group_of",
    `SELECT group_id FROM ${databaseTable("instance_group_member")}
      WHERE instance_id = ?`,
    [instanceId]
  )
  const membership = rows.at(0)
  return membership ? yield* loadInstanceGroupEffect(membership.group_id) : null
})

// A group may outlive its last member while it owns variables. Only
// check groups losing a member or variable, never one being installed.
export const dropEmptyGroup = (
  transaction: DatabaseTransaction,
  groupId: string
) =>
  transaction
    .execute(
      `DELETE FROM ${databaseTable("instance_group")}
        WHERE id = ?
          AND NOT EXISTS (
            SELECT 1 FROM ${databaseTable("instance_group_member")}
             WHERE group_id = ?
          )
          AND NOT EXISTS (
            SELECT 1 FROM ${databaseTable("shared_variable")}
             WHERE scope_kind = 'group' AND scope_id = ?
          )`,
      [groupId, groupId, groupId]
    )
    .pipe(Effect.andThen(forgetDetachedGroupIcon(transaction, groupId)))

// A group's own image goes with it. Following a member ends when it leaves,
// even if it joins the group again later.
const forgetDetachedGroupIcon = (
  transaction: DatabaseTransaction,
  groupId: string
) =>
  transaction.execute(
    `DELETE FROM ${databaseTable("icon")}
      WHERE subject_kind = 'group' AND relay_id = '' AND subject_id = ?
        AND (
          NOT EXISTS (
            SELECT 1 FROM ${databaseTable("instance_group")} WHERE id = ?
          ) OR (
            JSON_UNQUOTE(JSON_EXTRACT(origin, '$.type')) = 'member'
            AND NOT EXISTS (
              SELECT 1 FROM ${databaseTable("instance_group_member")}
               WHERE group_id = ?
                 AND instance_id = JSON_UNQUOTE(JSON_EXTRACT(origin, '$.instanceId'))
            )
          )
        )`,
    [groupId, groupId, groupId]
  )

/** Gives a group another name. */
export const renameInstanceGroupEffect = Effect.fn("instanceGroups.rename")(
  function* (groupId: string, name: string) {
    const database = yield* Database
    const now = yield* Clock.currentTimeMillis
    yield* database.execute(
      "instance_group_rename",
      `UPDATE ${databaseTable("instance_group")}
          SET name = ?, updated_at = ?
        WHERE id = ?`,
      [name, now, groupId]
    )
  }
)

/**
 * Puts instances in a group, taking each out of the group it was in, as
 * one change: empty groups without variables are removed. One already
 * in the group stays as it is, keeping what its Brick calls it. What a
 * Brick called one that moves is its old group's, so it leaves that behind.
 */
export const moveInstanceGroupMembersEffect = Effect.fn(
  "instanceGroups.moveMembers"
)(function* (groupId: string, members: ReadonlyArray<InstanceGroupMember>) {
  const database = yield* Database
  const now = yield* Clock.currentTimeMillis
  yield* database.transaction("instanceGroups.moveMembers", (transaction) =>
    Effect.gen(function* () {
      const left = new Set<string>()
      for (const member of members) {
        const [membership] = yield* transaction.queryRows<MemberRow>(
          `SELECT group_id FROM ${databaseTable("instance_group_member")}
            WHERE instance_id = ?
              FOR UPDATE`,
          [member.instanceId]
        )
        if (membership?.group_id === groupId) continue
        if (membership) left.add(membership.group_id)
        yield* transaction.execute(
          `INSERT INTO ${databaseTable("instance_group_member")}
             (instance_id, group_id, instance_kind, relay_id, member,
              created_at)
           VALUES (?, ?, ?, ?, NULL, ?)
           ON DUPLICATE KEY UPDATE
             group_id = VALUES(group_id),
             instance_kind = VALUES(instance_kind),
             relay_id = VALUES(relay_id),
             member = NULL,
             created_at = VALUES(created_at)`,
          [member.instanceId, groupId, member.kind, member.relayId, now]
        )
      }
      yield* transaction.execute(
        `UPDATE ${databaseTable("instance_group")}
            SET updated_at = ?
          WHERE id = ?`,
        [now, groupId]
      )
      for (const old of left) yield* dropEmptyGroup(transaction, old)
    })
  )
})

/**
 * Which of these instances Hearth keeps a record of now: an ID outlives
 * its instance, so finding it in the directory doesn't say it is there.
 */
export const existingInstancesEffect = Effect.fn("instanceGroups.existing")(
  function* (members: ReadonlyArray<InstanceGroupMember>) {
    const database = yield* Database
    const ids = (kind: InstanceGroupMemberKind) =>
      members.filter((member) => member.kind === kind)
    const found = new Set<string>()
    const look = (kind: InstanceGroupMemberKind, statement: string) =>
      Effect.gen(function* () {
        const wanted = ids(kind)
        if (wanted.length === 0) return
        const rows = yield* database.queryRows<RowDataPacket & { id: string }>(
          `instance_group_existing_${kind}`,
          `${statement} IN (${wanted.map(() => "?").join(", ")})`,
          wanted.map((member) => member.instanceId)
        )
        for (const row of rows) found.add(row.id)
      })
    yield* look(
      "app",
      `SELECT app_id AS id FROM ${databaseTable("app")} WHERE app_id`
    )
    yield* look(
      "database",
      `SELECT database_id AS id FROM ${databaseTable("database")}
        WHERE database_id`
    )
    yield* look(
      "server",
      `SELECT instance_id AS id FROM ${databaseTable("instance")}
        WHERE directory_metadata IS NOT NULL AND instance_id`
    )
    return found
  }
)

/** The group each of these instances is in, by instance ID. */
export const instanceGroupIdsOfEffect = Effect.fn("instanceGroups.idsOf")(
  function* (instanceIds: ReadonlyArray<string>) {
    if (instanceIds.length === 0) return new Map<string, string>()
    const database = yield* Database
    const rows = yield* database.queryRows<MemberRow>(
      "instance_group_ids_of",
      `SELECT instance_id, group_id
         FROM ${databaseTable("instance_group_member")}
        WHERE instance_id IN (${instanceIds.map(() => "?").join(", ")})`,
      [...instanceIds]
    )
    return new Map(rows.map((row) => [row.instance_id, row.group_id]))
  }
)

/** Tells open pages of a group's members that their group changed. */
export function publishGroupChange(group: {
  members: ReadonlyArray<Pick<InstanceGroupMember, "relayId">>
}) {
  const relayIds = [...new Set(group.members.map((member) => member.relayId))]
  if (relayIds.length === 0) return
  publishRealtimeChange({
    audience: { kind: "relays", relayIds },
    topics: ["instance-groups"],
    type: "hearth.invalidate",
  })
}

/**
 * Takes an instance out of its group, as when it is deleted. Safe to run
 * again, and for an instance in no group.
 */
export const removeInstanceGroupMemberEffect = Effect.fn(
  "instanceGroups.removeMember"
)(function* (instanceId: string) {
  const database = yield* Database
  yield* database.transaction("instanceGroups.removeMember", (transaction) =>
    Effect.gen(function* () {
      const [membership] = yield* transaction.queryRows<MemberRow>(
        `SELECT group_id FROM ${databaseTable("instance_group_member")}
          WHERE instance_id = ?`,
        [instanceId]
      )
      if (!membership) return
      yield* transaction.execute(
        `DELETE FROM ${databaseTable("instance_group_member")}
          WHERE instance_id = ?`,
        [instanceId]
      )
      yield* dropEmptyGroup(transaction, membership.group_id)
    })
  )
})

/** Forgets a group. Its members stay as they are, in no group. */
export const deleteInstanceGroupEffect = Effect.fn("instanceGroups.delete")(
  function* (groupId: string) {
    const database = yield* Database
    yield* database.transaction("instanceGroups.delete", (transaction) =>
      Effect.gen(function* () {
        yield* transaction.execute(
          `DELETE FROM ${databaseTable("instance_group_member")}
            WHERE group_id = ?`,
          [groupId]
        )
        yield* transaction.execute(
          `DELETE FROM ${databaseTable("instance_group")} WHERE id = ?`,
          [groupId]
        )
        yield* forgetDetachedGroupIcon(transaction, groupId)
      })
    )
  }
)

/**
 * The statements that take a removed Relay's instances out of their groups,
 * for the transaction that removes the Relay.
 */
export const removeRelayFromInstanceGroups = (
  transaction: DatabaseTransaction,
  relayId: string
) =>
  Effect.gen(function* () {
    const left = yield* transaction.queryRows<MemberRow>(
      `SELECT DISTINCT group_id
         FROM ${databaseTable("instance_group_member")}
        WHERE relay_id = ?`,
      [relayId]
    )
    if (left.length === 0) return
    yield* transaction.execute(
      `DELETE FROM ${databaseTable("instance_group_member")}
        WHERE relay_id = ?`,
      [relayId]
    )
    for (const { group_id: groupId } of left) {
      yield* dropEmptyGroup(transaction, groupId)
    }
  })
