import {
  instanceNouns,
  instancePowerPermission,
  relayDatabaseNameSchema,
  relayManagedDatabaseSchema,
  resourceLimitsInputSchema,
} from "@workspace/contracts"
import { Effect } from "effect"
import { z } from "zod"

import { renameManagedDatabaseRecordEffect } from "@/effect/managed-databases"
import { promiseEffect } from "@/effect/promise"
import { redeployDatabase } from "@/server/instance-deploy.server"
import {
  databaseForViewer,
  publishDatabaseChange,
} from "@/server/managed-database-access"

import {
  askRelay,
  asked,
  relayOf,
  resourceVerb,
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
      const database = yield* askRelay(
        relay,
        "instance.limits.write",
        { id: target.id, kind: "database", limits },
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

  // Renaming is managing the database as a whole, so it takes the
  // permission that deletes it. Only its record changes.
  rename: resourceVerb({
    doing: "Renaming this database",
    permission: () => "database.delete",
    lock: { part: "name" },
    run: Effect.fnUntraced(function* (_asker, target, input) {
      const { name } = yield* asked(
        nameSchema,
        input,
        "A database's name can't be that"
      )
      const relay = yield* relayOf(target)
      yield* renameManagedDatabaseRecordEffect(relay.id, target.id, name)
      publishDatabaseChange(relay.id, true)
      return { kind: "database" as const, name }
    }),
  }),
} satisfies InstanceVerbs<"database">
