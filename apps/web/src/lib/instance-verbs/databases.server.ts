import {
  MAXIMUM_RESOURCE_NAME_LENGTH,
  databaseFinalBackupProblem,
  instanceNouns,
  instancePowerPermission,
  relayDatabaseNameSchema,
  relayManagedDatabaseSchema,
  resolveResourceLimits,
  resourceLimitsInputSchema,
} from "@workspace/contracts"
import {
  stageRevision,
  recordRename,
} from "@/lib/configuration-revisions.server"
import { Effect } from "effect"
import { z } from "zod"

import { InvalidRequestError, ResourceNotFoundError } from "@/effect/errors"
import {
  loadManagedDatabaseRecordEffect,
  listManagedDatabaseRecordsEffect,
  renameManagedDatabaseRecordEffect,
} from "@/effect/managed-databases"
import { promiseEffect } from "@/effect/promise"
import { requireRelayPermissionEffect } from "@/lib/access-control"
import { requireDeleteConfirmationEffect } from "@/lib/delete-confirmation.server"
import type { PersistedRelay } from "@/lib/relay-registry"
import { redeployDatabase } from "@/server/instance-deploy.server"
import {
  databaseForViewer,
  databaseRpc,
  publishDatabaseChange,
} from "@/server/managed-database-access"

import {
  askRelay,
  asked,
  relayOf,
  resourceVerb,
  withoutVolumes,
  type InstanceVerbs,
} from "./kind.server"

// A database's Relay runs it and Hearth keeps its name. Whoever changed it
// is answered with the database as they may see it: only the members they
// may read.

const limitsSchema = z.object({ limits: resourceLimitsInputSchema })
const nameSchema = z.object({ name: relayDatabaseNameSchema })

export const databases = {
  kind: "database",
  noun: instanceNouns.database,

  // Its Relay orders power by the database's process.
  power: resourceVerb({
    doing: "Changing this database's power",
    permission: ({ action }) => instancePowerPermission(action),
    lock: { part: "power" },
    run: Effect.fnUntraced(function* (asker, target, { action }) {
      const relay = yield* relayOf(target)
      const database = yield* askRelay(
        relay,
        "instance.action",
        { action, id: target.id, kind: "database" },
        relayManagedDatabaseSchema.parse,
        asker
      )
      publishDatabaseChange(relay.id, false)
      return {
        database: yield* promiseEffect(() =>
          databaseForViewer(asker.person, relay.id, database)
        ),
        kind: "database" as const,
      }
    }),
  }),

  // Its image pulled anew and its container replaced over the same data.
  // It replaces the database, so everything else on it waits; it is away
  // while one container stops and the other gets ready.
  deploy: resourceVerb({
    doing: "Deploying this database again",
    permission: () => "instance.deploy",
    lock: "whole",
    run: Effect.fnUntraced(function* (asker, target) {
      const relay = yield* relayOf(target)
      const database = yield* promiseEffect(() =>
        redeployDatabase(relay, target.id, {
          subject: asker.subject,
          trigger: "redeploy",
          userId: asker.person.id,
        })
      )
      return {
        database: yield* promiseEffect(() =>
          databaseForViewer(asker.person, relay.id, database)
        ),
        kind: "database" as const,
      }
    }),
  }),

  // Its Relay holds the database and the node's allocations to apply them.
  limits: resourceVerb({
    doing: "Changing this database's limits",
    permission: () => "instance.limits.write",
    lock: { part: "config" },
    run: Effect.fnUntraced(function* (asker, target, input) {
      const { limits } = yield* asked(
        limitsSchema,
        input,
        "A database takes the limits that change"
      )
      const relay = yield* relayOf(target)
      const current = yield* databaseDetail(relay, target.id, asker.subject)
      if (
        current?.database?.provisioning ||
        current?.observedState === "provisioning"
      )
        return yield* new InvalidRequestError({
          message:
            "Wait until the database is ready before changing its limits",
        })
      if (!current?.database || current.database.id !== target.id)
        return yield* ResourceNotFoundError.make({
          message: "Database not found",
          resource: "database",
        })
      const before = current.database.limits
      const revision = yield* stageRevision(
        asker,
        target,
        "limits",
        before,
        resolveResourceLimits(before, limits),
        input.restore
      )
      const database = yield* askRelay(
        relay,
        "instance.limits.write",
        { id: target.id, kind: "database", limits },
        relayManagedDatabaseSchema.parse,
        asker
      )
      yield* revision.confirm
      publishDatabaseChange(relay.id, false)
      return {
        changed: revision.changed,
        database: yield* promiseEffect(() =>
          databaseForViewer(asker.person, relay.id, database)
        ),
        kind: "database" as const,
      }
    }),
  }),

  // Renaming is managing the database as a whole, so it takes the
  // permission that deletes it. Only its record changes.
  rename: resourceVerb({
    doing: "Renaming this database",
    permission: () => "database.delete",
    lock: { part: "name" },
    run: Effect.fnUntraced(function* (asker, target, input) {
      const { name } = yield* asked(
        nameSchema,
        input,
        `A database's name is 1 to ${MAXIMUM_RESOURCE_NAME_LENGTH} characters`
      )
      const relay = yield* relayOf(target)
      const saved = yield* loadManagedDatabaseRecordEffect(relay.id, target.id)
      if (!saved)
        return yield* ResourceNotFoundError.make({
          message: "Database not found",
          resource: "database",
        })
      const changed = yield* recordRename(
        asker,
        target,
        saved.name,
        name,
        input.restore,
        renameManagedDatabaseRecordEffect(relay.id, target.id, name)
      )
      publishDatabaseChange(relay.id, true)
      return { changed, kind: "database" as const, name }
    }),
  }),

  // Backed up first when that's asked, which takes data a dump can reach:
  // not one that never finished provisioning, nor one its Relay lists
  // nothing of, as when an earlier delete stopped partway, whose leftover
  // data volume the Relay keeps. A backup asked of one that has none is
  // refused, rather than the deletion going on without it.
  delete: Effect.fnUntraced(function* (asker, target, input) {
    yield* withoutVolumes(input, instanceNouns.database)
    const relay = yield* relayOf(target)
    const scope = {
      databaseId: target.id,
      relayId: target.relayId,
      user: asker.person,
    }
    yield* requireRelayPermissionEffect({
      ...scope,
      permission: "database.delete",
    })
    const database = (yield* listManagedDatabaseRecordsEffect()).find(
      (record) => record.relayId === relay.id && record.databaseId === target.id
    )
    if (!database) {
      return yield* ResourceNotFoundError.make({
        message: "Database not found on this Relay",
        resource: "database",
      })
    }
    // Asked whether a backup is wanted or not, so a Relay that is away
    // refuses the deletion now rather than leave it to run on reconnect.
    const state = yield* onRelay(relay, target.id, asker.subject)
    if (input.createBackup) {
      const nothing = databaseFinalBackupProblem(database.engine, state)
      if (nothing) {
        return yield* new InvalidRequestError({
          message: `${nothing}. Delete it without a final backup.`,
        })
      }
    }
    yield* requireDeleteConfirmationEffect({
      instance: target,
      credentialId: input.credentialId,
      finalBackup: input.createBackup,
      headers: input.headers,
      confirmation: input.confirmation,
      name: database.name,
      password: input.password,
      user: asker.person,
    })
    if (input.createBackup) {
      yield* requireRelayPermissionEffect({
        ...scope,
        permission: "backup.create",
      })
    }
    return { finalBackup: input.createBackup, storageId: input.storageId }
  }),
} satisfies InstanceVerbs<"database">

// What its Relay has of the database (`databaseFinalBackupProblem`):
// nothing, a provisioning job, or the database in its observed state. Only
// this database: its detail tells a failed provisioning job from a database
// that exists but failed, which share an observed state.
const databaseDetail = (
  relay: PersistedRelay,
  databaseId: string,
  subject: string
) =>
  promiseEffect(() =>
    databaseRpc(
      relay,
      "database.list",
      { requests: [{ id: databaseId, view: "detail" }] },
      30_000,
      subject
    )
  ).pipe(
    Effect.map((answer) => {
      const [item] = z
        .array(
          z
            .object({
              database: relayManagedDatabaseSchema.optional(),
              observedState: z.string(),
            })
            .loose()
        )
        .parse(answer)
      return item
    })
  )
const onRelay = (relay: PersistedRelay, databaseId: string, subject: string) =>
  databaseDetail(relay, databaseId, subject).pipe(
    Effect.map((item) => {
      if (!item) return "missing"
      return item.database?.provisioning ? "provisioning" : item.observedState
    })
  )
