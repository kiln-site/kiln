import { randomUUID } from "node:crypto"

import { createServerFn, createServerOnlyFn } from "@tanstack/react-start"
import { Clock, Data, Effect, Result } from "effect"
import type { ResultSetHeader, RowDataPacket } from "mysql2/promise"
import { z } from "zod"

import {
  normalizeScheduleCron,
  runsInHearth,
  scheduleActionTypeSchema,
  scheduleExecutionIssue,
  scheduleActionSchema,
  relayScheduleOverviewSchema,
  scheduleDefinitionSchema,
  scheduleActionsForSave,
  scheduleInputSchema,
  scheduleRunSchema,
  scheduleTargetSchema,
  type ScheduleAction,
  type ScheduleDefinition,
  type ScheduleRun,
  type ScheduleTarget,
} from "@workspace/contracts/schedules"

import { Database } from "@/effect/database"
import { isDeadlock } from "@/effect/database-deadlocks"
import { refuseResourcesBeingDeleted } from "@/effect/resource-deletions"
import { forkAppEffect, runAppEffect } from "@/effect/runtime"
import { databasePool } from "@/lib/database"
import { databaseTable } from "@/lib/database-config"
import {
  isPlatformAdmin,
  listUserGrants,
  type AccessGrant,
} from "@/lib/access-control"
import type { AuthenticatedUser } from "@/lib/auth-session"
import {
  hasScheduleTargetPermission,
  scheduleActionOptionPermissions,
  scheduleAuthorizationFailure,
} from "@/lib/schedule-permissions"
import { relayRpc } from "@/lib/relay-connection"
import { listPersistedRelays } from "@/lib/relay-registry"
import { requireScheduleBackupDestinations } from "@/lib/schedule-backup-destinations.server"
import { requireScheduleAppBackups } from "@/lib/schedule-app-backups.server"
import { requireScheduleAppServices } from "@/lib/schedule-app-services.server"
import {
  scheduleTargetsWithAvailability,
  type ScheduleTargetAvailability,
} from "@/lib/schedule-target-options"
import { readRelayVolumes } from "@/server/app-backups.server"
import { promiseEffect, recoverPromise } from "@/effect/promise"
import { startHearthSchedule } from "@/server/hearth-schedules.server"
import { requireEligibleResourceUser } from "@/server/auth"
import { scheduleKey, scheduleSettingsKey } from "@/lib/schedule-lanes"
import { exclusive, shared } from "@/operations/lanes"
import {
  operation,
  runOperationPromise,
  type PersonCaller,
  signedIn,
} from "@/operations/operation"
import {
  deploySchedule,
  deployScheduleToRelay,
  errorMessage,
  groupRows,
  insertSchedule,
  insertScheduleParts,
  jsonValue,
  loadSchedules,
  oweSchedule,
  publishScheduleCollectionChange,
  scheduleReconciliationConcurrency,
  removeRelayProjections,
  type ScheduleActionRow,
  type ScheduleRow,
  type ScheduleTargetRow,
} from "@/server/schedule-deployment.server"

import { tagIds } from "@/lib/tags"
import { waitingSchedule } from "@/lib/schedule-tags"
import {
  systemDeleteRefusal,
  systemEditIssue,
  systemOwner,
  systemSchedule,
} from "@/lib/system-schedules"
import { PermissionDeniedError } from "@/effect/errors"
import { tagKey } from "@/server/tag-membership.server"
import { saveTagSelection } from "@/server/schedule-tags.server"
const scheduleWriteSchema = scheduleInputSchema.safeExtend({
  tagIds: tagIds.optional(),
  directKeys: z.array(z.string().max(512)).max(2000).optional(),
  targets: z.array(scheduleTargetSchema).max(2000),
})
function tagSelection(input: ScheduleWrite, person: AuthenticatedUser) {
  const { tagIds = [], directKeys = [], ...data } = input
  if (tagIds.length && !isPlatformAdmin(person))
    throw new Error("Only platform administrators can target tags.")
  const schema = tagIds.length ? waitingSchedule : scheduleDefinitionSchema
  return { data, schema, directKeys, tagIds }
}

const scheduleUpdateSchema = scheduleWriteSchema.safeExtend({
  id: z.uuid(),
  revision: z.number().int().positive(),
})
const scheduleIdSchema = z.strictObject({ id: z.uuid() })
const scheduleReconciliationIntervalMs = 60_000
let scheduleReconciliationActive = false
let nextScheduleReconciliationAt = 0

class ScheduleRevisionConflictError extends Data.TaggedError(
  "ScheduleRevisionConflictError"
)<{ readonly message: string }> {}

interface StoredScheduleIdRow extends RowDataPacket {
  id: string
}

interface ScheduleTombstoneRow extends RowDataPacket {
  desired_revision: number
  relay_id: string
  schedule_id: string
}

interface TargetDirectoryRow extends RowDataPacket {
  id: string
  kind: ScheduleTarget["kind"]
  name: string
  relay_id: string
}

export const getScheduleOptions = createServerFn({ method: "GET" }).handler(
  async () => {
    const user = await requireEligibleResourceUser()
    const [grants, availableTargets, referencedTargets, relays] =
      await Promise.all([
        isPlatformAdmin(user) ? Promise.resolve([]) : listUserGrants(user.id),
        loadTargetDirectory(),
        loadReferencedScheduleTargets(),
        listPersistedRelays(),
      ])
    const targets = scheduleTargetsWithAvailability(
      // Only its Relay can say a volume is gone, which the editor asks
      // (`getScheduleVolumeOptions`); one a schedule names is kept until
      // it does.
      [
        ...availableTargets,
        ...referencedTargets.filter((target) => target.kind === "volume"),
      ],
      referencedTargets
    )
    return scheduleOptions(targets, { grants, relays, user })
  }
)

/**
 * The Kiln volumes a schedule can back up, as each Relay lists them now,
 * offered to whoever may schedule on that Relay, as a manual backup of a
 * volume takes `backup.*` on its Relay. Asked by the editor alone, since
 * every Relay is asked: the Relays that answered are `listed`, so a volume
 * a schedule names that isn't among theirs is gone.
 */
export const getScheduleVolumeOptions = createServerFn({
  method: "GET",
}).handler(async () => {
  const user = await requireEligibleResourceUser()
  const [grants, relays, apps] = await Promise.all([
    isPlatformAdmin(user) ? Promise.resolve([]) : listUserGrants(user.id),
    listPersistedRelays(),
    loadAppNames(),
  ])
  const asked = relays.filter(
    (relay) =>
      relay.enabled &&
      hasScheduleTargetPermission({
        grants,
        permission: "schedule.read",
        target: { id: "", kind: "volume", name: "", relayId: relay.id },
        user,
      })
  )
  const listings = await Promise.all(
    asked.map(async (relay) => ({
      listing: await recoverPromise(
        () => readRelayVolumes(relay, user.id, scheduleVolumeListTimeoutMs),
        () => null
      ),
      relay,
    }))
  )
  const targets: Array<ScheduleTargetAvailability> = []
  const usedBy = new Map<string, ReadonlyArray<ScheduleVolumeUser> | null>()
  for (const { listing, relay } of listings) {
    if (!listing) continue
    // Which Apps use a volume is said only to whoever may see its Apps.
    const seesApps = hasScheduleTargetPermission({
      grants,
      permission: "app.read",
      target: { id: "", kind: "volume", name: "", relayId: relay.id },
      user,
    })
    for (const volume of listing.volumes) {
      if (volume.id === null || volume.kind !== "kiln") continue
      const target = {
        available: true,
        id: volume.id,
        kind: "volume" as const,
        name: volume.name,
        relayId: relay.id,
      }
      targets.push(target)
      // Said only once it's settled: "not used" must never be a guess.
      usedBy.set(
        targetKey(target),
        seesApps && listing.protection.ready
          ? [...new Set(volume.users.map((use) => use.appId))].map((id) => ({
              id,
              name: apps.get(`${relay.id}/${id}`) ?? id,
            }))
          : null
      )
    }
  }
  return {
    listed: listings.flatMap(({ listing, relay }) =>
      listing ? [relay.id] : []
    ),
    options: scheduleOptions(targets, { grants, relays, user }).map(
      (option) => ({
        ...option,
        usedBy: usedBy.get(targetKey(option)) ?? null,
      })
    ),
  }
})

// A Relay that doesn't answer soon leaves its volumes out of the editor
// rather than hold up every other Relay's.
const scheduleVolumeListTimeoutMs = 10_000

interface ScheduleVolumeUser {
  id: string
  name: string
}

/** What a person may do with each target on the Schedules pages. */
function scheduleOptions(
  targets: ReadonlyArray<ScheduleTargetAvailability>,
  context: {
    grants: ReadonlyArray<AccessGrant>
    relays: ReadonlyArray<{ id: string; name: string }>
    user: AuthenticatedUser
  }
) {
  const { grants, user } = context
  const relayNames = new Map(
    context.relays.map((relay) => [relay.id, relay.name])
  )
  return targets.flatMap((target) => {
    // Kiln's backups are platform administrators' alone.
    if (target.kind === "relay" && !isPlatformAdmin(user)) return []
    if (
      !hasScheduleTargetPermission({
        grants,
        permission: "schedule.read",
        target,
        user,
      })
    ) {
      return []
    }
    const permittedActions = scheduleActionTypeSchema.options.filter((type) => {
      const permissions = scheduleActionOptionPermissions(type, target)
      return (
        permissions.length === 0 ||
        permissions.some((permission) =>
          hasScheduleTargetPermission({ grants, permission, target, user })
        )
      )
    })
    return [
      {
        ...target,
        relayName: relayNames.get(target.relayId) ?? target.relayId,
        canCreate:
          target.available &&
          hasScheduleTargetPermission({
            grants,
            permission: "schedule.create",
            target,
            user,
          }),
        canDelete: hasScheduleTargetPermission({
          grants,
          permission: "schedule.delete",
          target,
          user,
        }),
        canExecute: hasScheduleTargetPermission({
          grants,
          permission: "schedule.execute",
          target,
          user,
        }),
        canUpdate: hasScheduleTargetPermission({
          grants,
          permission: "schedule.update",
          target,
          user,
        }),
        permittedActions,
      },
    ]
  })
}

export const getSchedules = createServerFn({ method: "GET" }).handler(
  async () => {
    const user = await requireEligibleResourceUser()
    const grants = isPlatformAdmin(user) ? [] : await listUserGrants(user.id)
    const schedules = await loadSchedules()
    const visible = schedules.filter(
      (schedule) =>
        (!schedule.tagIds.length || isPlatformAdmin(user)) &&
        scheduleAuthorizationFailure({
          actions: [],
          grants,
          schedulePermission: "schedule.read",
          targets: schedule.targets,
          user,
        }) === null
    )
    requestScheduleReconciliation(schedules)
    return visible
  }
)

type ScheduleWrite = z.infer<typeof scheduleWriteSchema>
type ScheduleUpdate = z.infer<typeof scheduleUpdateSchema>
type ScheduleId = z.infer<typeof scheduleIdSchema>

const scheduleAudit = ({ input }: { input: { id: string } }) => ({
  id: input.id,
  kind: "schedule",
})

// The person, their grants, and the saved schedule, once admitted.
const scheduleFor = (user: AuthenticatedUser | null, id: string) =>
  signedIn(user).pipe(
    Effect.flatMap((person) =>
      promiseEffect(async () => {
        const [grants, schedules] = await Promise.all([
          isPlatformAdmin(person) ? [] : listUserGrants(person.id),
          loadSchedules(),
        ])
        const schedule = schedules.find((candidate) => candidate.id === id)
        if (!schedule || (schedule.tagIds.length && !isPlatformAdmin(person)))
          throw new Error("Schedule not found")
        return { grants, person, schedule }
      })
    )
  )

async function validateScheduleSyncs(
  definition: ScheduleDefinition,
  person: AuthenticatedUser
) {
  for (const action of definition.actions) {
    if (action.type === "sync") {
      const { manageableSync } = await import("./github-sync.server")
      await manageableSync(person, action.referenceId)
    }
  }
}

// Serialize changes to outgoing edges. Validate under the lane so two
// concurrent edits cannot each close a cycle the other has not seen.
const affectsReferences = (actions: readonly ScheduleAction[]) =>
  actions.some(({ type }) => type === "run_schedule" || type === "update_kiln")

const scheduleReferenceLocks = (actions: readonly ScheduleAction[]) =>
  affectsReferences(actions) ? [exclusive("schedule-references")] : []

async function validateReferencedSchedules(definition: ScheduleDefinition) {
  if (!affectsReferences(definition.actions)) return
  const { validateScheduleReferences } =
    await import("./schedule-references.server")
  validateScheduleReferences(definition, await loadSchedules())
}

const createNewSchedule = operation<ScheduleWrite & { readonly id: string }>()({
  name: "schedule.create",
  doing: "Creating this schedule",
  authorize: ({ input, user }) =>
    signedIn(user).pipe(
      Effect.flatMap((person) =>
        promiseEffect(async () => {
          const grants = isPlatformAdmin(person)
            ? []
            : await listUserGrants(person.id)
          const { schema, data } = tagSelection(input, person)
          const definition = schema.parse({
            ...data,
            // Checked below, for every target they reach.
            actions: scheduleActionsForSave(input.actions),
            cron: normalizeScheduleCron(input.cron),
            revision: 1,
            targets: await canonicalTargets(input.targets),
          })
          const issue = scheduleExecutionIssue(
            definition.actions,
            definition.targets
          )
          if (issue) throw new Error(issue)
          requireScheduleAuthorization({
            actions: definition.actions,
            grants,
            schedulePermission: "schedule.create",
            targets: definition.targets,
            user: person,
          })
          await requireScheduleBackupDestinations({
            actions: definition.actions,
            owner: person.id,
            targets: definition.targets,
            grants,
            user: person,
          })
          await validateScheduleSyncs(definition, person)
          await requireScheduleAppServices(definition)
          await requireScheduleAppBackups({ ...definition, user: person })
          return { definition, person }
        })
      )
    ),
  locks: ({ input }) => [
    exclusive(scheduleKey(input.id)),
    ...scheduleReferenceLocks(input.actions),
    ...(input.tagIds ?? []).map((id) => shared(tagKey(id))),
  ],
  run: ({ context: { definition, person }, subject, input }) =>
    promiseEffect(async () => {
      await validateReferencedSchedules(definition)
      await saveNewSchedule(definition, person.id, input)
      await deploySchedule(definition, subject)
      const created = (await loadSchedules()).find(
        (schedule) => schedule.id === definition.id
      )
      publishScheduleCollectionChange(
        definition.targets.map((target) => target.relayId)
      )
      return created
    }),
  audit: scheduleAudit,
})

export const createSchedule = createServerFn({ method: "POST" })
  .validator(scheduleWriteSchema)
  .handler(async ({ data }) =>
    runOperationPromise(
      createNewSchedule,
      { ...data, id: randomUUID() },
      { user: await requireEligibleResourceUser() }
    )
  )

export const saveSchedule = operation<ScheduleUpdate>()({
  name: "schedule.update",
  doing: "Saving this schedule",
  authorize: ({ input, user }) =>
    scheduleFor(user, input.id).pipe(
      Effect.flatMap(({ grants, person, schedule: existing }) =>
        promiseEffect(async () => {
          if (existing.revision !== input.revision) {
            throw new ScheduleRevisionConflictError({
              message:
                "This schedule changed after you opened it. Refresh and try again.",
            })
          }
          // Editing is all-or-nothing. The user must still be authorized for
          // every stored action, even when the proposed change removes it.
          requireScheduleAuthorization({
            actions: existing.actions,
            grants,
            schedulePermission: "schedule.update",
            targets: existing.targets,
            user: person,
          })
          await requireScheduleBackupDestinations({
            actions: existing.actions,
            targets: existing.targets,
            grants,
            user: person,
          })
          const { schema, data } = tagSelection(input, person)
          const definition = schema.parse({
            ...data,
            // Checked below, for every target they reach.
            actions: scheduleActionsForSave(input.actions),
            cron: normalizeScheduleCron(input.cron),
            revision: input.revision + 1,
            targets: await canonicalTargets(input.targets, existing.targets),
          })
          const issue = scheduleExecutionIssue(
            definition.actions,
            definition.targets
          )
          if (issue) throw new Error(issue)
          // Kiln's own automations: administrators may change only when
          // they run, within their bounds.
          if (existing.createdBy === systemOwner) {
            const job = systemSchedule(existing.id)
            if (!job || !isPlatformAdmin(person))
              throw PermissionDeniedError.make({
                message: "Only an administrator can change Kiln’s automations",
              })
            const refused = systemEditIssue(job, existing, {
              ...definition,
              tagIds: input.tagIds,
            })
            if (refused) throw new Error(refused)
          }
          requireScheduleAuthorization({
            actions: definition.actions,
            grants,
            schedulePermission: "schedule.update",
            targets: definition.targets,
            user: person,
          })
          await requireScheduleBackupDestinations({
            actions: definition.actions,
            owner: existing.createdBy,
            targets: definition.targets,
            grants,
            user: person,
          })
          await validateScheduleSyncs(definition, person)
          await requireScheduleAppServices({ ...definition, existing })
          await requireScheduleAppBackups({
            ...definition,
            existing,
            user: person,
          })
          return { definition, existing, person }
        })
      )
    ),
  locks: ({ input, context }) => [
    exclusive(scheduleSettingsKey(input.id)),
    ...scheduleReferenceLocks(input.actions),
    ...[...new Set([...context.existing.tagIds, ...(input.tagIds ?? [])])].map(
      (id) => shared(tagKey(id))
    ),
  ],
  run: ({ context: { definition, existing }, input, subject }) =>
    promiseEffect(async () => {
      await validateReferencedSchedules(definition)
      const previousRelayIds = new Set(
        runsInHearth(existing.actions)
          ? []
          : existing.targets.map((target) => target.relayId)
      )
      await replaceSchedule(
        definition,
        input.revision,
        input,
        existing.createdBy,
        previousRelayIds
      )
      await deploySchedule(definition, subject)
      const nextRelayIds = new Set(
        runsInHearth(definition.actions)
          ? []
          : definition.targets.map((target) => target.relayId)
      )
      await removeRelayProjections(
        definition.id,
        definition.revision,
        [...previousRelayIds].filter((relayId) => !nextRelayIds.has(relayId)),
        subject
      )
      const updated = (await loadSchedules()).find(
        (schedule) => schedule.id === definition.id
      )
      publishScheduleCollectionChange([...previousRelayIds, ...nextRelayIds])
      return updated
    }),
  audit: scheduleAudit,
})

export const updateSchedule = createServerFn({ method: "POST" })
  .validator(scheduleUpdateSchema)
  .handler(async ({ data }) =>
    runOperationPromise(saveSchedule, data, {
      user: await requireEligibleResourceUser(),
    })
  )

export const removeSchedule = operation<ScheduleId>()({
  name: "schedule.delete",
  doing: "Deleting this schedule",
  authorize: ({ input, user }) =>
    scheduleFor(user, input.id).pipe(
      Effect.tap(({ grants, person, schedule }) =>
        schedule.createdBy === systemOwner
          ? Effect.fail(new Error(systemDeleteRefusal))
          : Effect.sync(() =>
              requireScheduleAuthorization({
                actions: [],
                grants,
                schedulePermission: "schedule.delete",
                targets: schedule.targets,
                user: person,
              })
            )
      )
    ),
  locks: ({ input }) => [exclusive(scheduleKey(input.id))],
  run: ({ context: { schedule }, subject }) =>
    promiseEffect(async () => {
      const deleted = await markScheduleDeleted(schedule.id)
      // Deleting a resource deleted the schedule it was all that was left of.
      if (deleted === null) return { deleted: true, id: schedule.id }
      publishScheduleCollectionChange(deleted.relayIds)
      await removeRelayProjections(
        schedule.id,
        deleted.revision,
        deleted.relayIds,
        subject
      )
      return { deleted: true, id: schedule.id }
    }),
  audit: scheduleAudit,
})

// Deleting or moving a resource rewrites the schedules that target it outside
// this lane, so the deletion's revision, and the Relays it's removed from,
// come from what's there as it's deleted, and its removal outranks what that
// sent them.
function markScheduleDeleted(
  id: string
): Promise<{ relayIds: Array<string>; revision: number } | null> {
  return runAppEffect(
    "schedules.delete",
    Effect.gen(function* () {
      const database = yield* Database
      const now = yield* Clock.currentTimeMillis
      return yield* database.transaction("schedules.delete", (transaction) =>
        Effect.gen(function* () {
          const [row] = yield* transaction.queryRows<
            RowDataPacket & { revision: number }
          >(
            `SELECT revision FROM ${databaseTable("schedule")}
              WHERE id = ? AND deleted_at IS NULL
              FOR UPDATE`,
            [id]
          )
          if (!row) return null
          const revision = row.revision + 1
          yield* transaction.execute(
            `UPDATE ${databaseTable("schedule")}
                SET enabled = FALSE, revision = ?, deleted_at = ?,
                    updated_at = ?
              WHERE id = ?`,
            [revision, now, now, id]
          )
          const relayIds = new Set<string>()
          for (const table of [
            "schedule_target",
            "schedule_deployment",
          ] as const) {
            const on = yield* transaction.queryRows<
              RowDataPacket & { relay_id: string }
            >(
              `SELECT relay_id FROM ${databaseTable(table)}
                WHERE schedule_id = ? FOR UPDATE`,
              [id]
            )
            for (const { relay_id: relayId } of on) relayIds.add(relayId)
          }
          yield* oweSchedule(transaction, {
            now,
            relayIds,
            revision,
            scheduleId: id,
          })
          return { relayIds: [...relayIds], revision }
        })
      )
    })
  )
}

export const deleteSchedule = createServerFn({ method: "POST" })
  .validator(scheduleIdSchema)
  .handler(async ({ data }) =>
    runOperationPromise(removeSchedule, data, {
      user: await requireEligibleResourceUser(),
    })
  )

/**
 * Takes a deleted resource out of every schedule that targets it, as system
 * work whoever asked for the deletion. Each schedule is read and rewritten
 * holding its row, so an edit saved at the same time waits or is waited on;
 * actions that named it stop naming it. A schedule left with no targets is
 * deleted, since it can't run anything. Once committed, the changes are sent
 * to the Relays; one that doesn't take it is sent again by
 * `redeployUnacknowledgedSchedules`.
 */
export const removeDeletedResourceFromSchedules = createServerOnlyFn(
  async (
    resource: Pick<ScheduleTarget, "id" | "kind" | "relayId">,
    subject: string
  ) => {
    const deletedKey = targetKey({ ...resource, name: "" })
    const changed = await runAppEffect(
      "schedules.removeDeletedTarget",
      Effect.gen(function* () {
        const database = yield* Database
        const now = yield* Clock.currentTimeMillis
        return yield* database.transaction(
          "schedules.removeDeletedTarget",
          (transaction) =>
            Effect.gen(function* () {
              if (resource.kind !== "volume" && resource.kind !== "relay")
                yield* transaction.execute(
                  `DELETE FROM ${databaseTable("tag_member")} WHERE subject_id=?`,
                  [resource.id]
                )
              const affected = yield* transaction.queryRows<
                { schedule_id: string } & RowDataPacket
              >(
                `SELECT DISTINCT target.schedule_id
                 FROM ${databaseTable("schedule_target")} target
                WHERE target.relay_id = ? AND target.target_kind = ?
                  AND target.target_id = ?
                ORDER BY target.schedule_id`,
                [resource.relayId, resource.kind, resource.id]
              )
              const changes: Array<{
                relayIds: ReadonlyArray<string>
                schedule: ScheduleDefinition | null
                scheduleId: string
                revision: number
              }> = []
              for (const { schedule_id: scheduleId } of affected) {
                const [row] = yield* transaction.queryRows<ScheduleRow>(
                  `SELECT id, name, cron_expression, enabled,
                        continue_on_failure, revision, created_by, created_at,
                        updated_at
                   FROM ${databaseTable("schedule")}
                  WHERE id = ? AND deleted_at IS NULL
                  FOR UPDATE`,
                  [scheduleId]
                )
                if (!row) continue
                // Locking reads, like the row above: they see what's committed
                // now, not the snapshot the first read of this transaction took.
                const actions = yield* transaction.queryRows<ScheduleActionRow>(
                  `SELECT id, schedule_id, position, action_type, action_config
                   FROM ${databaseTable("schedule_action")}
                  WHERE schedule_id = ?
                  ORDER BY position
                  FOR UPDATE`,
                  [scheduleId]
                )
                const targets =
                  (yield* transaction.queryRows<ScheduleTargetRow>(
                    `SELECT schedule_id, relay_id, target_kind, target_id,
                          target_name
                     FROM ${databaseTable("schedule_target")}
                    WHERE schedule_id = ?
                    ORDER BY relay_id, target_kind, target_name
                    FOR UPDATE`,
                    [scheduleId]
                  )).map((target): ScheduleTarget => ({
                    id: target.target_id,
                    kind: target.target_kind,
                    name: target.target_name,
                    relayId: target.relay_id,
                  }))
                const relayIds = [
                  ...new Set(targets.map((target) => target.relayId)),
                ]
                const remaining = targets.filter(
                  (target) => targetKey(target) !== deletedKey
                )
                const revision = row.revision + 1
                // A live selector survives even when the last match goes.
                const tagged = yield* transaction.queryRows(
                  `SELECT 1 FROM ${databaseTable("schedule_tag")} WHERE schedule_id=? LIMIT 1 LOCK IN SHARE MODE`,
                  [scheduleId]
                )
                if (tagged.length) {
                  yield* oweSchedule(transaction, {
                    scheduleId,
                    revision,
                    now,
                    relayIds: new Set(relayIds),
                  })
                  yield* transaction.execute(
                    `DELETE FROM ${databaseTable("schedule_target")} WHERE schedule_id=? AND target_kind=? AND target_id=? AND relay_id=?`,
                    [scheduleId, resource.kind, resource.id, resource.relayId]
                  )
                  yield* transaction.execute(
                    `UPDATE ${databaseTable("schedule")} SET revision=?,updated_at=? WHERE id=?`,
                    [revision, now, scheduleId]
                  )
                  const schedule = waitingSchedule.parse({
                    id: scheduleId,
                    name: row.name,
                    enabled: Boolean(row.enabled),
                    cron: row.cron_expression,
                    continueOnFailure: Boolean(row.continue_on_failure),
                    revision,
                    targets: remaining,
                    actions: actions.map((action) =>
                      jsonValue(action.action_config)
                    ),
                  })
                  changes.push({ relayIds, revision, schedule, scheduleId })
                  continue
                }
                if (remaining.length === 0) {
                  yield* transaction.execute(
                    `UPDATE ${databaseTable("schedule")}
                      SET enabled = FALSE, revision = ?, deleted_at = ?,
                          updated_at = ?
                    WHERE id = ?`,
                    [revision, now, now, scheduleId]
                  )
                  changes.push({
                    relayIds,
                    revision,
                    schedule: null,
                    scheduleId,
                  })
                  continue
                }
                const schedule = scheduleDefinitionSchema.parse({
                  // An action that named it names the rest; one that named
                  // only it keeps an empty list rather than running on all. A
                  // command forgets the service it ran in on a deleted App.
                  actions: actions.map((action) => {
                    const parsed = scheduleActionSchema.parse(
                      jsonValue(action.action_config)
                    )
                    const scoped =
                      parsed.type === "wait" || parsed.targetKeys === undefined
                        ? parsed
                        : {
                            ...parsed,
                            targetKeys: parsed.targetKeys.filter(
                              (key) => key !== deletedKey
                            ),
                          }
                    if (scoped.type !== "console_command" || !scoped.services)
                      return scoped
                    const { [deletedKey]: _deleted, ...services } =
                      scoped.services
                    const { services: _all, ...rest } = scoped
                    return Object.keys(services).length > 0
                      ? { ...rest, services }
                      : rest
                  }),
                  continueOnFailure: Boolean(row.continue_on_failure),
                  cron: row.cron_expression,
                  enabled: Boolean(row.enabled),
                  id: row.id,
                  name: row.name,
                  revision,
                  targets: remaining,
                })
                yield* transaction.execute(
                  `UPDATE ${databaseTable("schedule")}
                    SET revision = ?, updated_at = ?
                  WHERE id = ?`,
                  [revision, now, scheduleId]
                )
                yield* transaction.execute(
                  `DELETE FROM ${databaseTable("schedule_action")} WHERE schedule_id = ?`,
                  [scheduleId]
                )
                yield* transaction.execute(
                  `DELETE FROM ${databaseTable("schedule_target")} WHERE schedule_id = ?`,
                  [scheduleId]
                )
                yield* insertScheduleParts(transaction, schedule, now, {
                  keepTargetsBeingDeleted: true,
                })
                changes.push({ relayIds, revision, schedule, scheduleId })
              }
              // Owed to every Relay it was on, so a Hearth that stops before
              // sending leaves the sweep something to resend.
              for (const change of changes) {
                yield* oweSchedule(transaction, { ...change, now })
              }
              return changes
            })
        )
      })
    )
    // Delivery only: what each Relay should run is already saved.
    for (const change of changed) {
      const remaining = new Set(
        change.schedule?.targets.map((target) => target.relayId) ?? []
      )
      await recoverPromise(
        async () => {
          if (change.schedule) await deploySchedule(change.schedule, subject)
          await removeRelayProjections(
            change.scheduleId,
            change.revision,
            change.relayIds.filter((relayId) => !remaining.has(relayId)),
            subject
          )
        },
        (cause) => {
          console.warn(
            `[Kiln Schedules] Couldn't send schedule ${change.scheduleId} after a deletion:`,
            cause
          )
        }
      )
      publishScheduleCollectionChange(change.relayIds)
    }
  }
)

const runSchedule = operation<ScheduleId>()({
  name: "schedule.run",
  doing: "Running this schedule",
  authorize: ({ input, user }) =>
    scheduleFor(user, input.id).pipe(
      Effect.tap(({ grants, person, schedule }) =>
        promiseEffect(async () => {
          requireScheduleAuthorization({
            actions: schedule.actions,
            grants,
            schedulePermission: "schedule.execute",
            targets: schedule.targets,
            user: person,
          })
          await requireScheduleBackupDestinations({
            actions: schedule.actions,
            checkStorageOwnership: false,
            grants,
            targets: schedule.targets,
            user: person,
          })
        })
      )
    ),
  locks: ({ input }) => [shared(scheduleSettingsKey(input.id))],
  run: ({ context: { schedule }, subject }) =>
    promiseEffect(async () => {
      if (runsInHearth(schedule.actions)) {
        const runId = await startHearthSchedule(schedule)
        return { relays: [], started: 1, total: 1, runId }
      }
      const relays = new Map(
        (await listPersistedRelays()).map((relay) => [relay.id, relay])
      )
      const relayIds = [
        ...new Set(schedule.targets.map((target) => target.relayId)),
      ]
      const results = await Promise.all(
        relayIds.map(async (relayId) => {
          const relay = relays.get(relayId)
          if (!relay?.enabled) {
            return { error: "Relay is unavailable", relayId, started: false }
          }
          const started = await Effect.runPromise(
            Effect.result(
              promiseEffect(() =>
                Promise.resolve(
                  relayRpc(
                    relay,
                    "schedule.run",
                    { revision: schedule.revision, scheduleId: schedule.id },
                    15_000,
                    subject
                  )
                ).then((value) => scheduleRunSchema.parse(value))
              )
            )
          )
          if (Result.isFailure(started)) {
            return {
              error: errorMessage(started.failure),
              relayId,
              started: false,
            }
          }
          const imported = await Effect.runPromise(
            Effect.result(
              promiseEffect(() =>
                importScheduleRun(relayId, started.success, Date.now())
              )
            )
          )
          if (Result.isFailure(imported)) {
            console.warn(
              "[Kiln schedules] A started run could not be imported immediately",
              imported.failure
            )
          }
          return {
            error: null,
            relayId,
            started: true,
            runId: started.success.id,
          }
        })
      )
      publishScheduleCollectionChange(
        results.flatMap((result) => (result.started ? [result.relayId] : []))
      )
      return {
        relays: results,
        started: results.filter((result) => result.started).length,
        total: results.length,
      }
    }),
  audit: scheduleAudit,
})

export const runReferencedSchedule = createServerOnlyFn(
  (caller: PersonCaller, id: string) =>
    runOperationPromise(runSchedule, { id }, caller)
)
export const recordReferencedRun = createServerOnlyFn(
  (relayId: string, run: ScheduleRun) =>
    importScheduleRun(relayId, run, Date.now())
)

export const runScheduleNow = createServerFn({ method: "POST" })
  .validator(scheduleIdSchema)
  .handler(async ({ data }) =>
    runOperationPromise(runSchedule, data, {
      user: await requireEligibleResourceUser(),
    })
  )

function requireScheduleAuthorization(input: {
  actions: ReadonlyArray<ScheduleAction>
  grants: ReadonlyArray<AccessGrant>
  schedulePermission:
    | "schedule.create"
    | "schedule.delete"
    | "schedule.execute"
    | "schedule.update"
  targets: ReadonlyArray<ScheduleTarget>
  user: AuthenticatedUser
}) {
  const failure = scheduleAuthorizationFailure(input)
  if (failure) throw new Error(failure)
}

async function loadTargetDirectory(): Promise<Array<ScheduleTarget>> {
  const [rows] = await databasePool.query<TargetDirectoryRow[]>(
    // A Relay target is Kiln itself, backed up on that Relay.
    `SELECT relay.id AS id, 'relay' AS kind, 'Kiln' AS name,
            relay.id AS relay_id
       FROM ${databaseTable("relay")} relay
      WHERE relay.enabled = TRUE
      UNION ALL
     SELECT relay.id, 'node', relay.name, relay.id
       FROM ${databaseTable("relay")} relay
      WHERE relay.enabled = TRUE
      UNION ALL
     SELECT instance.instance_id AS id, 'instance' AS kind,
            COALESCE(instance.display_name, instance.instance_id) AS name,
            instance.relay_id
       FROM ${databaseTable("instance")} instance
       JOIN ${databaseTable("relay")} relay ON relay.id = instance.relay_id
      WHERE relay.enabled = TRUE
      UNION ALL
     SELECT managed.database_id AS id, 'database' AS kind, managed.name,
            managed.relay_id
       FROM ${databaseTable("database")} managed
       JOIN ${databaseTable("relay")} relay ON relay.id = managed.relay_id
      WHERE relay.enabled = TRUE
      UNION ALL
     SELECT app.app_id AS id, 'app' AS kind, app.name, app.relay_id
       FROM ${databaseTable("app")} app
       JOIN ${databaseTable("relay")} relay ON relay.id = app.relay_id
      WHERE relay.enabled = TRUE
      ORDER BY relay_id, kind, name`
  )
  return rows.map((row) =>
    scheduleTargetSchema.parse({
      id: row.id,
      kind: row.kind,
      name: row.name,
      relayId: row.relay_id,
    })
  )
}

async function loadReferencedScheduleTargets(): Promise<Array<ScheduleTarget>> {
  const [rows] = await databasePool.query<TargetDirectoryRow[]>(
    `SELECT DISTINCT target.target_id AS id, target.target_kind AS kind,
            target.target_name AS name, target.relay_id
       FROM ${databaseTable("schedule_target")} target
       JOIN ${databaseTable("schedule")} schedule
         ON schedule.id = target.schedule_id
      WHERE schedule.deleted_at IS NULL
      ORDER BY target.relay_id, target.target_kind, target.target_name`
  )
  return rows.map((row) =>
    scheduleTargetSchema.parse({
      id: row.id,
      kind: row.kind,
      name: row.name,
      relayId: row.relay_id,
    })
  )
}

/**
 * The targets asked for, as Hearth knows them now. A volume is its Relay's
 * to name, so adding one takes its Relay online; one the schedule already
 * names keeps its saved name while its Relay can't be asked.
 */
async function canonicalTargets(
  requested: ReadonlyArray<ScheduleTarget>,
  saved: ReadonlyArray<ScheduleTarget> = []
): Promise<Array<ScheduleTarget>> {
  const volumeRelays = new Set(
    requested.flatMap((target) =>
      target.kind === "volume" ? [target.relayId] : []
    )
  )
  const [directory, volumes] = await Promise.all([
    loadTargetDirectory(),
    volumeRelays.size === 0
      ? Promise.resolve(new Map<string, ReadonlyArray<ScheduleTarget> | null>())
      : listVolumeTargets(volumeRelays),
  ])
  const targets = new Map(
    [
      ...directory,
      ...[...volumes.values()].flatMap((listed) => listed ?? []),
    ].map((target) => [targetKey(target), target])
  )
  const kept = new Map(saved.map((target) => [targetKey(target), target]))
  return requested.map((target) => {
    const key = targetKey(target)
    const canonical = targets.get(key)
    if (canonical) return canonical
    if (target.kind === "volume" && volumes.get(target.relayId) === null) {
      const stored = kept.get(key)
      if (stored) return stored
      throw new Error(
        `${target.name}'s Relay must be online to add it to a schedule`
      )
    }
    throw new Error(`${target.name} is no longer available`)
  })
}

// Each Relay's Kiln volumes as schedule targets, or null for one that
// can't be asked.
async function listVolumeTargets(
  relayIds: ReadonlySet<string>
): Promise<Map<string, ReadonlyArray<ScheduleTarget> | null>> {
  const relays = (await listPersistedRelays()).filter(
    (relay) => relay.enabled && relayIds.has(relay.id)
  )
  const listed = new Map<string, ReadonlyArray<ScheduleTarget> | null>(
    [...relayIds].map((relayId) => [relayId, null])
  )
  await Promise.all(
    relays.map(async (relay) => {
      const listing = await recoverPromise(
        () => readRelayVolumes(relay),
        () => null
      )
      listed.set(
        relay.id,
        listing?.volumes.flatMap((volume) =>
          volume.id !== null && volume.kind === "kiln"
            ? [
                {
                  id: volume.id,
                  kind: "volume" as const,
                  name: volume.name,
                  relayId: relay.id,
                },
              ]
            : []
        ) ?? null
      )
    })
  )
  return listed
}

// Every App's name, by its Relay and ID, to say which use a volume.
async function loadAppNames(): Promise<Map<string, string>> {
  const [rows] = await databasePool.query<
    Array<{ app_id: string; name: string; relay_id: string } & RowDataPacket>
  >(`SELECT app_id, name, relay_id FROM ${databaseTable("app")}`)
  return new Map(rows.map((row) => [`${row.relay_id}/${row.app_id}`, row.name]))
}

function targetKey(target: ScheduleTarget) {
  return `${target.relayId}:${target.kind}:${target.id}`
}

async function saveNewSchedule(
  schedule: ScheduleDefinition,
  createdBy: string,
  input: ScheduleWrite
) {
  await runAppEffect(
    "schedules.create",
    Effect.gen(function* () {
      const database = yield* Database
      const now = yield* Clock.currentTimeMillis
      const create = database.transaction("schedules.create", (transaction) =>
        Effect.gen(function* () {
          yield* insertSchedule(transaction, schedule, createdBy, now)
          if (input.tagIds?.length) {
            yield* saveTagSelection(
              transaction,
              schedule,
              input.tagIds,
              input.directKeys ?? [],
              createdBy
            )
            yield* oweSchedule(transaction, {
              now,
              revision: schedule.revision,
              scheduleId: schedule.id,
              relayIds: new Set(schedule.targets.map((t) => t.relayId)),
            })
          }
        })
      )
      yield* create.pipe(Effect.catchIf(isDeadlock, () => create))
    })
  )
}

async function replaceSchedule(
  schedule: ScheduleDefinition,
  expectedRevision: number,
  input: ScheduleWrite,
  owner: string | null,
  previousRelayIds: ReadonlySet<string>
) {
  await runAppEffect(
    "schedules.update",
    Effect.gen(function* () {
      const database = yield* Database
      const now = yield* Clock.currentTimeMillis
      const replace = database.transaction("schedules.update", (transaction) =>
        Effect.gen(function* () {
          // Deletion locks its fence before invalidating schedule targets.
          // Take that same order before replacing any rows of the schedule.
          yield* refuseResourcesBeingDeleted(transaction, schedule.targets)
          const result = yield* transaction.execute(
            `UPDATE ${databaseTable("schedule")}
                SET name = ?, cron_expression = ?, enabled = ?,
                    continue_on_failure = ?, revision = ?, updated_at = ?
              WHERE id = ? AND revision = ? AND deleted_at IS NULL`,
            [
              schedule.name,
              schedule.cron,
              schedule.enabled,
              schedule.continueOnFailure === true,
              schedule.revision,
              now,
              schedule.id,
              expectedRevision,
            ]
          )
          if (result.affectedRows !== 1) {
            return yield* new ScheduleRevisionConflictError({
              message:
                "This schedule changed after you opened it. Refresh and try again.",
            })
          }
          yield* transaction.execute(
            `DELETE FROM ${databaseTable("schedule_action")} WHERE schedule_id = ?`,
            [schedule.id]
          )
          yield* transaction.execute(
            `DELETE FROM ${databaseTable("schedule_target")} WHERE schedule_id = ?`,
            [schedule.id]
          )
          yield* insertScheduleParts(transaction, schedule, now)
          yield* saveTagSelection(
            transaction,
            schedule,
            input.tagIds ?? [],
            input.directKeys ?? [],
            owner
          )
          yield* oweSchedule(transaction, {
            now,
            revision: schedule.revision,
            scheduleId: schedule.id,
            relayIds: new Set([
              ...previousRelayIds,
              ...(runsInHearth(schedule.actions)
                ? []
                : schedule.targets.map((t) => t.relayId)),
            ]),
          })
        })
      )
      yield* replace.pipe(Effect.catchIf(isDeadlock, () => replace))
    })
  )
}

function requestScheduleReconciliation(
  schedules: ReadonlyArray<ScheduleDefinition>
) {
  const now = Date.now()
  if (scheduleReconciliationActive || now < nextScheduleReconciliationAt) {
    return
  }
  scheduleReconciliationActive = true
  nextScheduleReconciliationAt = now + scheduleReconciliationIntervalMs
  forkAppEffect(
    "schedules.reconcileInBackground",
    promiseEffect(() => reconcileSchedules(schedules)).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Schedule reconciliation failed", { cause })
      ),
      Effect.ensuring(
        Effect.sync(() => {
          scheduleReconciliationActive = false
        })
      )
    )
  )
}

async function reconcileSchedules(
  schedules: ReadonlyArray<ScheduleDefinition>,
  relayIds?: ReadonlySet<string>
) {
  await reconcileScheduleState(schedules, undefined, relayIds)
  await reconcileScheduleTombstones(undefined, relayIds)
}

async function reconcileScheduleState(
  schedules: ReadonlyArray<ScheduleDefinition>,
  subject?: string,
  relayIds?: ReadonlySet<string>
) {
  const projectionsByRelay = new Map<
    string,
    Array<{ schedule: ScheduleDefinition; targets: Array<ScheduleTarget> }>
  >()
  for (const schedule of schedules) {
    if (runsInHearth(schedule.actions)) continue
    for (const [relayId, targets] of groupRows(
      schedule.targets,
      (target) => target.relayId
    )) {
      if (relayIds && !relayIds.has(relayId)) continue
      const projections = projectionsByRelay.get(relayId) ?? []
      projections.push({ schedule, targets })
      projectionsByRelay.set(relayId, projections)
    }
  }
  const relays = new Map(
    (await listPersistedRelays()).map((relay) => [relay.id, relay])
  )
  await Effect.runPromise(
    Effect.forEach(
      [...projectionsByRelay],
      ([relayId, projections]) =>
        promiseEffect(async () => {
          const relay = relays.get(relayId)
          if (!relay?.enabled) return
          const reconciled = await Effect.runPromise(
            Effect.result(
              promiseEffect(async () => {
                const overview = relayScheduleOverviewSchema.parse(
                  await relayRpc(
                    relay,
                    "schedule.overview",
                    {
                      scheduleIds: projections.map(
                        ({ schedule }) => schedule.id
                      ),
                    },
                    15_000
                  )
                )
                await importRelayScheduleOverview(relayId, overview)
                const revisions = new Map(
                  overview.deployments.map((deployment) => [
                    deployment.scheduleId,
                    deployment.acknowledgedRevision,
                  ])
                )
                // Those the Relay has the revision of, but an older
                // generation, are owed their admission too.
                const behind = await schedulesBehindOnRelay(relayId)
                await Effect.runPromise(
                  Effect.forEach(
                    projections,
                    ({ schedule, targets }) =>
                      revisions.get(schedule.id) === schedule.revision &&
                      !behind.has(schedule.id)
                        ? Effect.void
                        : promiseEffect(() =>
                            deployScheduleToRelay(
                              schedule,
                              targets,
                              relay,
                              subject
                            )
                          ),
                    {
                      concurrency: scheduleReconciliationConcurrency,
                      discard: true,
                    }
                  )
                )
              })
            )
          )
          if (Result.isFailure(reconciled)) {
            // The last acknowledged next-run and history remain available while a
            // Relay is disconnected. Disconnection is not recorded as a run fail.
            return
          }
        }),
      { concurrency: scheduleReconciliationConcurrency, discard: true }
    )
  )
}

async function reconcileScheduleTombstones(
  subject?: string,
  relayIds?: ReadonlySet<string>
) {
  const [rows] = await databasePool.query<ScheduleTombstoneRow[]>(
    `SELECT deployment.schedule_id, deployment.relay_id,
            deployment.desired_revision
       FROM ${databaseTable("schedule_deployment")} deployment
       JOIN ${databaseTable("schedule")} schedule
         ON schedule.id = deployment.schedule_id
      WHERE schedule.deleted_at IS NOT NULL
         OR NOT EXISTS (
           SELECT 1
             FROM ${databaseTable("schedule_target")} target
            WHERE target.schedule_id = deployment.schedule_id
              AND target.relay_id = deployment.relay_id
         )`
  )
  await Effect.runPromise(
    Effect.forEach(
      rows,
      (row) =>
        relayIds && !relayIds.has(row.relay_id)
          ? Effect.void
          : promiseEffect(() =>
              removeRelayProjections(
                row.schedule_id,
                row.desired_revision,
                [row.relay_id],
                subject
              )
            ),
      { concurrency: scheduleReconciliationConcurrency, discard: true }
    )
  )
}

async function importRelayScheduleOverview(
  relayId: string,
  overview: z.infer<typeof relayScheduleOverviewSchema>
) {
  const [storedDeploymentIds, storedRunIds] = await Promise.all([
    loadStoredScheduleIds(
      "schedule_deployment",
      "schedule_id",
      relayId,
      overview.deployments.map((deployment) => deployment.scheduleId)
    ),
    loadStoredScheduleIds(
      "schedule_run",
      "id",
      relayId,
      overview.runs.map((run) => run.id)
    ),
  ])
  const now = Date.now()
  let changed = false
  for (const deployment of overview.deployments) {
    // updated_at is assigned first so it compares against the stored row and
    // only moves when something changes, keeping affectedRows meaningful.
    // Counted applied by the same rule as a reply to sending it: only
    // once the Relay has the newest revision and generation Hearth issued.
    // A Relay that names no generation has none.
    const [result] = await databasePool.execute<ResultSetHeader>(
      `INSERT INTO ${databaseTable("schedule_deployment")}
         (schedule_id, relay_id, desired_revision, acknowledged_revision,
          acknowledged_generation, status, next_run_at, last_error,
          created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'applied', ?, NULL, ?, ?)
       ON DUPLICATE KEY UPDATE
         updated_at = IF(
           VALUES(acknowledged_revision) > COALESCE(acknowledged_revision, 0)
             OR VALUES(acknowledged_generation)
               > COALESCE(acknowledged_generation, 0)
             OR (VALUES(acknowledged_revision) >= desired_revision
               AND VALUES(acknowledged_generation) >= desired_generation
               AND NOT (status <=> 'applied'
                 AND next_run_at <=> VALUES(next_run_at)
                 AND last_error IS NULL)),
           VALUES(updated_at), updated_at),
         status = IF(VALUES(acknowledged_revision) >= desired_revision
             AND VALUES(acknowledged_generation) >= desired_generation,
           'applied', status),
         next_run_at = IF(VALUES(acknowledged_revision) >= desired_revision
             AND VALUES(acknowledged_generation) >= desired_generation,
           VALUES(next_run_at), next_run_at),
         last_error = IF(VALUES(acknowledged_revision) >= desired_revision
             AND VALUES(acknowledged_generation) >= desired_generation,
           NULL, last_error),
         acknowledged_generation = GREATEST(
           COALESCE(acknowledged_generation, 0),
           VALUES(acknowledged_generation)),
         acknowledged_revision = GREATEST(
           COALESCE(acknowledged_revision, 0),
           VALUES(acknowledged_revision))`,
      [
        deployment.scheduleId,
        relayId,
        deployment.acknowledgedRevision,
        deployment.acknowledgedRevision,
        deployment.acknowledgedGeneration ?? 0,
        deployment.nextRunAt,
        now,
        now,
      ]
    )
    changed ||=
      !storedDeploymentIds.has(deployment.scheduleId) || result.affectedRows > 1
  }
  for (const run of overview.runs) {
    const result = await importScheduleRun(relayId, run, now)
    changed ||= !storedRunIds.has(run.id) || result.affectedRows > 1
  }
  if (changed) publishScheduleCollectionChange([relayId])
}

async function loadStoredScheduleIds(
  table: "schedule_deployment" | "schedule_run",
  idColumn: "id" | "schedule_id",
  relayId: string,
  ids: ReadonlyArray<string>
): Promise<Set<string>> {
  if (ids.length === 0) return new Set()
  const placeholders = ids.map(() => "?").join(", ")
  const [rows] = await databasePool.query<StoredScheduleIdRow[]>(
    `SELECT ${idColumn} AS id
       FROM ${databaseTable(table)}
      WHERE relay_id = ?
        AND ${idColumn} IN (${placeholders})`,
    [relayId, ...ids]
  )
  return new Set(rows.map((row) => row.id))
}

async function importScheduleRun(
  relayId: string,
  run: ScheduleRun,
  now: number
) {
  // updated_at is assigned first so an unchanged run is not reported as changed.
  const [result] = await databasePool.execute<ResultSetHeader>(
    `INSERT INTO ${databaseTable("schedule_run")}
       (id, schedule_id, relay_id, scheduled_at, status, run_json,
        created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE
       updated_at = IF(status <=> VALUES(status)
           AND run_json <=> VALUES(run_json),
         updated_at, VALUES(updated_at)),
       status = IF(relay_id = VALUES(relay_id), VALUES(status), status),
       run_json = IF(relay_id = VALUES(relay_id), VALUES(run_json), run_json)`,
    [
      run.id,
      run.scheduleId,
      relayId,
      run.scheduledAt,
      run.status,
      JSON.stringify(run),
      now,
      now,
    ]
  )
  return result
}

// The schedules a Relay hasn't acknowledged the newest generation of.
async function schedulesBehindOnRelay(relayId: string): Promise<Set<string>> {
  const [rows] = await databasePool.query<
    Array<{ schedule_id: string } & RowDataPacket>
  >(
    `SELECT schedule_id
       FROM ${databaseTable("schedule_deployment")}
      WHERE relay_id = ?
        AND COALESCE(acknowledged_generation, 0) < desired_generation`,
    [relayId]
  )
  return new Set(rows.map((row) => row.schedule_id))
}
