import { randomBytes } from "node:crypto"

import { createServerFn } from "@tanstack/react-start"
import {
  databaseConnectionMemberSchema,
  databaseEngineSupportsBrowsing,
  databaseEngineSupportsLogicalBackups,
  brickSourceSchema,
  brickVariableValuesSchema,
  databaseMutateInputSchema,
  databaseMutateResultSchema,
  databaseOverviewSchema,
  databaseQueryInputSchema,
  databaseQueryResultSchema,
  databaseRowsInputSchema,
  databaseRowsSchema,
  databaseFlagsSchema,
  databaseIdSchema,
  newDatabaseNamesShape,
  relayDatabaseNameSchema,
  relayIdSchema,
  relayInstanceWebRouteInputSchema,
  relayDatabaseContainerSchema,
  relayDatabaseImportFileSchema,
  relayManagedDatabaseSchema,
} from "@workspace/contracts"
import type { RelayManagedDatabase } from "@workspace/contracts"
import { Effect, Result } from "effect"
import { z } from "zod"

import {
  loadManagedDatabaseCredentialEffect,
  rotateManagedDatabaseCredentialEffect,
} from "@/effect/managed-databases"
import { runAppEffect } from "@/effect/runtime"
import { requireRelayPermission } from "@/lib/access-control"
import type { AccessPermission } from "@/lib/permissions"
import { publishRealtimeChange } from "@/lib/realtime-source.server"
import { partKey, resourceKey, shared } from "@/operations/lanes"
import { runOperationPromise } from "@/operations/operation"
import { requireEligibleResourceUser } from "@/server/auth"
import { connectDatabase } from "@/server/database-connections.server"
import {
  addDatabaseName,
  updateDatabaseName,
} from "@/server/database-public.server"
import { createDatabaseFor } from "@/server/database-create.server"
import { redeployDatabase } from "@/server/instance-deploy.server"
import { resourceOperation } from "@/server/resource-operation.server"
import {
  authorizedDatabase,
  databaseForViewer,
  readManagedDatabaseDirectory,
  databaseRpc,
  publishDatabaseChange,
  requiredCredential,
  requiredRelay,
} from "@/server/managed-database-access"

export const createDatabaseInputSchema = z.strictObject({
  ...newDatabaseNamesShape,
  brick: brickSourceSchema,
  variables: brickVariableValuesSchema.optional(),
  flags: databaseFlagsSchema.optional(),
  // The same for every try of one create, so a retry gets the same ID.
  idempotencyKey: z.uuid(),
  name: relayDatabaseNameSchema,
  relayId: relayIdSchema,
})
const databaseInputSchema = z.strictObject({
  databaseId: databaseIdSchema,
  relayId: relayIdSchema,
})
const databaseNetworkInputSchema = databaseInputSchema.extend({
  connected: z.boolean(),
  member: databaseConnectionMemberSchema,
})
// One of a database's public names, written as a web route's hostname is.
const databaseHostnameSchema = relayInstanceWebRouteInputSchema.shape.hostname
const databasePortSchema = z.number().int().min(1).max(65_535)
const createDatabaseNameInputSchema = databaseInputSchema.extend({
  /** Left out, one is generated. */
  hostname: databaseHostnameSchema.optional(),
  /** Where it opens if it's closed; one that's open keeps its port. */
  opensAt: databasePortSchema.optional(),
  /** The port the person chose, which every name moves to. */
  port: databasePortSchema.optional(),
})
const saveDatabaseNameInputSchema = databaseInputSchema.extend({
  change: z.strictObject({
    hostname: databaseHostnameSchema.optional(),
    port: databasePortSchema.optional(),
  }),
  hostname: databaseHostnameSchema,
})
const databaseRowsRequestSchema = databaseInputSchema.extend({
  request: databaseRowsInputSchema,
})
const databaseQueryRequestSchema = databaseInputSchema.extend({
  readOnly: z.boolean(),
  request: databaseQueryInputSchema,
})
const databaseMutateRequestSchema = databaseInputSchema.extend({
  request: databaseMutateInputSchema,
})

type DatabaseInventoryStatus = "available" | "missing" | "unavailable"
export type ManagedDatabaseListItem = RelayManagedDatabase & {
  hasCredentials: boolean
  inventoryStatus: DatabaseInventoryStatus
  permissions: Array<AccessPermission>
  relayId: string
  relayName: string
}

export const getManagedDatabaseDirectory = createServerFn({
  method: "GET",
}).handler(async () =>
  readManagedDatabaseDirectory(await requireEligibleResourceUser())
)

export const getManagedDatabaseCredential = createServerFn({ method: "GET" })
  .validator(databaseInputSchema)
  .handler(async ({ data }) => {
    const user = await requireEligibleResourceUser()
    await requireRelayPermission({
      databaseId: data.databaseId,
      permission: "database.credentials.read",
      relayId: data.relayId,
      user,
    })
    const credential = await runAppEffect(
      "managedDatabases.credential",
      loadManagedDatabaseCredentialEffect(data.relayId, data.databaseId)
    )
    if (!credential) throw new Error("Database credentials are unavailable")
    return {
      databaseName: credential.databaseName,
      hostname: `database-${credential.databaseId}`,
      internalPort: credential.internalPort,
      password: credential.password,
      username: credential.username,
    }
  })

// The database's container: its name, data folder, and volume size. Docker
// measures the volume on request, so the Info page asks only while it's open.
export const getManagedDatabaseContainer = createServerFn({ method: "GET" })
  .validator(databaseInputSchema)
  .handler(async ({ data }) => {
    const { relay, user } = await authorizedDatabase(data, "database.read")
    return relayDatabaseContainerSchema.parse(
      await databaseRpc(
        relay,
        "database.inspect",
        { databaseId: data.databaseId },
        75_000,
        user.id
      )
    )
  })

// Deletes all of the database's data and keeps the database, so it takes
// the permission that deletes it.
const wipeDatabase = resourceOperation({
  kind: "database",
  id: (input: z.infer<typeof databaseInputSchema>) => input.databaseId,
  name: "database.wipe",
  lock: "whole",
  doing: "Wiping this database",
  permission: () => "database.delete",
  run: async (user, data, subject) => {
    const relay = await requiredRelay(data.relayId)
    const credential = await requiredCredential(data.relayId, data.databaseId)
    const database = relayManagedDatabaseSchema.parse(
      await databaseRpc(
        relay,
        "database.wipe",
        {
          databaseId: data.databaseId,
          password: credential.password,
          username: credential.username,
        },
        120_000,
        subject
      )
    )
    publishDatabaseChange(relay.id, false)
    return databaseForViewer(user, relay.id, database)
  },
})

export const wipeManagedDatabase = createServerFn({ method: "POST" })
  .validator(databaseInputSchema)
  .handler(async ({ data }) =>
    runOperationPromise(wipeDatabase, data, {
      user: await requireEligibleResourceUser(),
    })
  )

// The Bricks a database can be created from, for whoever is asked which.
export const getDatabaseBricks = createServerFn({ method: "GET" }).handler(
  async () => {
    await requireEligibleResourceUser()
    const { databaseBricks } = await import("@/server/database-bricks.server")
    return databaseBricks()
  }
)

export const createManagedDatabase = createServerFn({ method: "POST" })
  .validator(createDatabaseInputSchema)
  .handler(async ({ data }) =>
    createDatabaseFor({ user: await requireEligibleResourceUser() }, data)
  )

// Reads the credentials it rotates once admitted, so a rotation never
// starts from one another just replaced. It holds the database's
// credentials, so another rotation, or anything that sends the password,
// waits for it; a wipe holds the whole database.
const rotateDatabasePassword = resourceOperation({
  kind: "database",
  id: (input: z.infer<typeof databaseInputSchema>) => input.databaseId,
  name: "database.credentials.rotate",
  lock: { part: "credentials" },
  doing: "Changing this database's password",
  permission: () => "database.credentials.rotate",
  run: async (_user, data, subject) => {
    const relay = await requiredRelay(data.relayId)
    const credential = await requiredCredential(data.relayId, data.databaseId)
    const nextPassword = randomBytes(36).toString("base64url")
    await databaseRpc(
      relay,
      "database.credentials.rotate",
      {
        currentPassword: credential.password,
        databaseId: data.databaseId,
        nextPassword,
        username: credential.username,
      },
      180_000,
      subject
    )
    const persisted = await promiseResult(() =>
      runAppEffect(
        "managedDatabases.credential.persistRotation",
        rotateManagedDatabaseCredentialEffect(
          data.relayId,
          data.databaseId,
          nextPassword
        )
      )
    )
    if (Result.isFailure(persisted)) {
      await ignorePromise(() =>
        databaseRpc(
          relay,
          "database.credentials.rotate",
          {
            currentPassword: nextPassword,
            databaseId: data.databaseId,
            nextPassword: credential.password,
            username: credential.username,
          },
          180_000,
          subject
        )
      )
      throw persisted.failure
    }
    publishDatabaseCredentialChange(relay.id, data.databaseId)
    return { rotated: true }
  },
})

export const rotateManagedDatabasePassword = createServerFn({ method: "POST" })
  .validator(databaseInputSchema)
  .handler(async ({ data }) =>
    runOperationPromise(rotateDatabasePassword, data, {
      user: await requireEligibleResourceUser(),
    })
  )

const databaseFlagsInputSchema = databaseInputSchema.extend({
  flags: databaseFlagsSchema,
})

/**
 * Starts the database's server with other flags: a deploy with them, which
 * replaces its container over the same data, as deploying it again does.
 * One whose server won't get ready with them is put back as it was, with
 * the flags it had. It holds the whole database, as a deploy does.
 */
export const changeDatabaseFlags = resourceOperation({
  kind: "database",
  id: (input: z.infer<typeof databaseFlagsInputSchema>) => input.databaseId,
  name: "database.flags.update",
  lock: "whole",
  doing: "Changing this database's flags",
  permission: () => "instance.deploy",
  run: async (user, data, subject) => {
    const relay = await requiredRelay(data.relayId)
    const database = await redeployDatabase(
      relay,
      data.databaseId,
      { subject, trigger: "redeploy", userId: user.id },
      undefined,
      data.flags
    )
    return databaseForViewer(user, relay.id, database)
  },
})

export const updateManagedDatabaseFlags = createServerFn({ method: "POST" })
  .validator(databaseFlagsInputSchema)
  .handler(async ({ data }) =>
    runOperationPromise(changeDatabaseFlags, data, {
      user: await requireEligibleResourceUser(),
    })
  )

export const updateManagedDatabaseNetwork = createServerFn({ method: "POST" })
  .validator(databaseNetworkInputSchema)
  .handler(async ({ data }) =>
    runOperationPromise(connectDatabase, data, {
      user: await requireEligibleResourceUser(),
    })
  )

/**
 * Gives a database one more public name, generated when none is given,
 * beside the names it has once its lanes are held. Its first opens it.
 */
export const createDatabaseName = createServerFn({ method: "POST" })
  .validator(createDatabaseNameInputSchema)
  .handler(async ({ data }) =>
    runOperationPromise(addDatabaseName, data, {
      user: await requireEligibleResourceUser(),
    })
  )

/**
 * Renames one of a database's public names, or moves the port they're all
 * reached at. Deleting one is `releaseWebHostname`.
 */
export const saveDatabaseName = createServerFn({ method: "POST" })
  .validator(saveDatabaseNameInputSchema)
  .handler(async ({ data }) =>
    runOperationPromise(updateDatabaseName, data, {
      user: await requireEligibleResourceUser(),
    })
  )

// Dumps travel as files in the database's dump folder on its Relay, which
// the browser downloads and uploads as it does other files: an export
// writes one there, and an import runs the one the browser uploaded.
const DUMP_TIMEOUT_MS = 60 * 60_000

// An export, an import or a data request sends the database's password,
// which it reads once admitted. It holds the database's credentials shared,
// so a rotation waits for it and it never sends one a rotation replaced.
const sendsCredentials = (input: { databaseId: string; relayId: string }) => [
  shared(
    partKey(
      resourceKey("database", input.relayId, input.databaseId),
      "credentials"
    )
  ),
]

const exportDatabase = resourceOperation({
  kind: "database",
  id: (input: z.infer<typeof databaseInputSchema>) => input.databaseId,
  name: "database.dump.export",
  lock: "shared",
  alsoLocks: sendsCredentials,
  doing: "Exporting this database",
  permission: () => "database.dump.export",
  run: async (_user, data, subject) => {
    const relay = await requiredRelay(data.relayId)
    const credential = await dumpCredential(data)
    return z
      .object({
        fileName: z.string().min(1).max(180),
        path: z.string().min(1).max(255),
        size: z.number().int().nonnegative(),
      })
      .parse(
        await databaseRpc(
          relay,
          "database.dump.export",
          {
            databaseId: data.databaseId,
            password: credential.password,
            username: credential.username,
          },
          DUMP_TIMEOUT_MS,
          subject
        )
      )
  },
})

export const exportManagedDatabase = createServerFn({ method: "POST" })
  .validator(databaseInputSchema)
  .handler(async ({ data }) =>
    runOperationPromise(exportDatabase, data, {
      user: await requireEligibleResourceUser(),
    })
  )

const importDatabaseInputSchema = databaseInputSchema.extend({
  fileName: relayDatabaseImportFileSchema,
})

// An import replaces the database's data, so it holds the whole database.
// One turned away leaves the uploaded dump in place to try again.
const importDatabase = resourceOperation({
  kind: "database",
  id: (input: z.infer<typeof importDatabaseInputSchema>) => input.databaseId,
  name: "database.dump.import",
  lock: "whole",
  doing: "Importing into this database",
  permission: () => "database.dump.import",
  run: async (_user, data, subject) => {
    const relay = await requiredRelay(data.relayId)
    const credential = await dumpCredential(data)
    await databaseRpc(
      relay,
      "database.dump.import",
      {
        databaseId: data.databaseId,
        fileName: data.fileName,
        password: credential.password,
        username: credential.username,
      },
      DUMP_TIMEOUT_MS,
      subject
    )
    return { imported: true }
  },
})

export const importManagedDatabase = createServerFn({ method: "POST" })
  .validator(importDatabaseInputSchema)
  .handler(async ({ data }) =>
    runOperationPromise(importDatabase, data, {
      user: await requireEligibleResourceUser(),
    })
  )

async function dumpCredential(data: z.infer<typeof databaseInputSchema>) {
  const credential = await requiredCredential(data.relayId, data.databaseId)
  if (!databaseEngineSupportsLogicalBackups(credential.engine)) {
    throw new Error(
      "This database engine does not support data import or export"
    )
  }
  return credential
}

export const getManagedDatabaseOverview = createServerFn({ method: "GET" })
  .validator(databaseInputSchema)
  .handler(async ({ data }) =>
    databaseOverviewSchema.parse(
      await readDatabaseData(data, { request: { action: "overview" } })
    )
  )

export const getManagedDatabaseRows = createServerFn({ method: "POST" })
  .validator(databaseRowsRequestSchema)
  .handler(async ({ data }) =>
    databaseRowsSchema.parse(
      await readDatabaseData(data, { request: data.request })
    )
  )

const changeDatabaseData = resourceOperation({
  kind: "database",
  id: (input: {
    databaseId: string
    readOnly?: boolean
    relayId: string
    request: unknown
  }) => input.databaseId,
  name: "database.data.write",
  lock: "shared",
  alsoLocks: sendsCredentials,
  doing: "Changing this database's data",
  permission: () => "database.data.write",
  run: (_user, data, subject) =>
    managedDatabaseDataRequest(subject, data, "database.data.write", {
      ...(data.readOnly !== undefined && { readOnly: data.readOnly }),
      request: data.request,
    }),
})

// Running SQL needs write access even with `readOnly`: arbitrary SQL can
// leave a read-only transaction, so that flag only guards against mistakes.
export const runManagedDatabaseQuery = createServerFn({ method: "POST" })
  .validator(databaseQueryRequestSchema)
  .handler(async ({ data }) =>
    databaseQueryResultSchema.parse(
      await runOperationPromise(changeDatabaseData, data, {
        user: await requireEligibleResourceUser(),
      })
    )
  )

export const mutateManagedDatabase = createServerFn({ method: "POST" })
  .validator(databaseMutateRequestSchema)
  .handler(async ({ data }) =>
    databaseMutateResultSchema.parse(
      await runOperationPromise(changeDatabaseData, data, {
        user: await requireEligibleResourceUser(),
      })
    )
  )

async function readDatabaseData(
  data: { databaseId: string; relayId: string },
  payload: { request: unknown }
): Promise<unknown> {
  const { user } = await authorizedDatabase(data, "database.data.read")
  return managedDatabaseDataRequest(
    user.id,
    data,
    "database.data.read",
    payload
  )
}

async function managedDatabaseDataRequest(
  subject: string,
  data: { databaseId: string; relayId: string },
  permission: "database.data.read" | "database.data.write",
  payload: { readOnly?: boolean; request: unknown }
): Promise<unknown> {
  const relay = await requiredRelay(data.relayId)
  const credential = await requiredCredential(data.relayId, data.databaseId)
  if (!databaseEngineSupportsBrowsing(credential.engine)) {
    throw new Error("This database engine can't be browsed as tables")
  }
  return databaseRpc(
    relay,
    permission,
    {
      ...payload,
      databaseId: data.databaseId,
      password: credential.password,
      username: credential.username,
    },
    // The Relay stops database work after 25s; leave room for its reply.
    30_000,
    subject
  )
}

function publishDatabaseCredentialChange(
  relayId: string,
  databaseId: string
): void {
  publishRealtimeChange({
    audience: { kind: "relays", relayIds: [relayId] },
    scope: { databaseId, relayId },
    topics: ["database-credentials"],
    type: "hearth.invalidate",
  })
}

function promiseResult<TResult>(run: () => Promise<TResult>) {
  return Effect.runPromise(
    Effect.result(Effect.tryPromise({ try: run, catch: (cause) => cause }))
  )
}

async function ignorePromise(run: () => Promise<unknown>): Promise<void> {
  await Effect.runPromise(
    Effect.tryPromise({ try: run, catch: (cause) => cause }).pipe(Effect.ignore)
  )
}
