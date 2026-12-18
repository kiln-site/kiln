import { applyInstallTags } from "@/server/tags.server"
import { initializeAlias } from "@/effect/instance-aliases"
import { randomBytes, randomUUID } from "node:crypto"

import {
  databaseEngineHasNamedDatabase,
  databaseNameIssue,
  databaseUsernameIssue,
  relayManagedDatabaseSchema,
  relaySubject,
} from "@workspace/contracts"
import type { BrickVariableValue } from "@workspace/contracts"
import { Effect } from "effect"
import { z } from "zod"

import { InvalidRequestError, StateConflictError } from "@/effect/errors"
import {
  createManagedDatabaseRecordEffect,
  deleteManagedDatabaseRecordEffect,
  managedDatabaseNameExistsEffect,
  setManagedDatabaseImageEffect,
} from "@/effect/managed-databases"
import { promiseEffect } from "@/effect/promise"
import { runAppEffect } from "@/effect/runtime"
import { requireRelayPermission } from "@/lib/access-control"
import { reserveInstanceId } from "@/lib/instance-ids.server"
import {
  abandonPreparedProvisioning,
  claimPreparedProvisioning,
} from "@/lib/provisioning.server"
import { exclusive, relayKey, resourceKey, shared } from "@/operations/lanes"
import { requiredDatabaseBrick } from "@/server/database-bricks.server"
import {
  asking,
  operation,
  runOperationPromise,
  type PersonCaller,
} from "@/operations/operation"
import {
  databaseRpc,
  publishDatabaseChange,
  requiredRelay,
} from "@/server/managed-database-access"

export interface CreateDatabaseInput {
  alias?: string | undefined
  /** The Brick it runs, of Kiln's own catalog, by its source or its ID. */
  brick: string
  /** Generated when left out. Ignored by an engine with no named databases. */
  databaseName?: string
  /**
   * Reserved before the operation runs (`reserveInstanceId`), so a retry and
   * every turn the operation takes name the same database.
   */
  id: string
  name: string
  relayId: string
  /** Generated when left out. */
  username?: string
  /** Its Brick's answers, such as its version. */
  variables?: Readonly<Record<string, BrickVariableValue>>
}

const cancelledSchema = z.object({ cancelled: z.boolean() })

// Holds the database it creates, by its reserved ID, and its Relay
// shared, so the Relay isn't removed meanwhile. The Relay is read once
// admitted, so one removed since can't gain the database.
export const createDatabase = operation<CreateDatabaseInput>()({
  name: "database.create",
  doing: "Creating this database",
  authorize: (args) =>
    asking(args).pipe(
      Effect.tap(({ person }) =>
        promiseEffect(() =>
          requireRelayPermission({
            permission: "database.create",
            relayId: args.input.relayId,
            user: person,
          })
        )
      )
    ),
  locks: ({ input }) => [
    exclusive(resourceKey("database", input.relayId, input.id)),
    shared(relayKey(input.relayId)),
  ],
  run: ({ actor, context: { person }, input }) =>
    promiseEffect(() =>
      createDatabaseHandler(
        { credentialId: actor.credentialId, user: person },
        input,
        "install"
      )
    ),
  audit: ({ input }) => ({
    id: input.id,
    kind: "database",
    relayId: input.relayId,
  }),
})

/**
 * Creates a database for whoever asked, from a page or the CLI. Its ID is
 * reserved once, outside the operation, for the person's request, so the
 * same request sent again names the same database, which then exists.
 */
export async function createDatabaseFor(
  caller: PersonCaller,
  {
    idempotencyKey,
    tagIds,
    ...data
  }: Omit<CreateDatabaseInput, "id"> & {
    idempotencyKey: string
    tagIds?: string[] | undefined
  }
) {
  const id = await reserveInstanceId(
    "database",
    `database.create:${caller.user.id}:${idempotencyKey}`,
    null,
    caller.credentialId
  )
  const { tags, ...created } = await runOperationPromise(
    createDatabase,
    { ...data, id },
    caller
  )
  return {
    ...created,
    ...(await applyInstallTags(caller, [{ id, tags, tagIds }])),
  }
}

/**
 * Creates a database under an ID reserved for it, for whoever already holds
 * it and its Relay: the operation above, or a copy being made of another.
 */
export async function createDatabaseHandler(
  caller: PersonCaller,
  data: CreateDatabaseInput,
  mode: "install" | "copy"
) {
  const { id } = data
  const subject = relaySubject(caller)
  const relay = await requiredRelay(data.relayId)
  const { definition, engine, source } = await requiredDatabaseBrick(data.brick)
  const tags = mode === "install" ? (definition.tags ?? []) : []
  await runAppEffect(
    "database.alias",
    initializeAlias(id, data.name, data.alias ?? definition.alias)
  )
  // A database listens on its Brick's first port.
  const internalPort = definition.deploy?.ports?.[0]?.port
  if (typeof internalPort !== "number") {
    throw new Error("This database Brick doesn't say which port it listens on")
  }
  const nameExists = await runAppEffect(
    "managedDatabases.name.preflight",
    managedDatabaseNameExistsEffect(relay.id, data.name)
  )
  if (nameExists) {
    throw new StateConflictError({
      message: `A database named "${data.name}" already exists on ${relay.name}`,
    })
  }
  const username = data.username ?? `kiln_${randomBytes(6).toString("hex")}`
  const password = randomBytes(36).toString("base64url")
  const databaseName =
    (databaseEngineHasNamedDatabase(engine) ? data.databaseName : null) ??
    `kiln_${id}`
  const issue =
    databaseNameIssue(engine, databaseName) ??
    databaseUsernameIssue(engine, username)
  if (issue) throw new InvalidRequestError({ message: issue })
  // The Relay creates it in the background; it opens on its provisioning
  // page at once.
  const cancel = () =>
    databaseRpc(
      relay,
      "database.provision.cancel",
      { databaseId: id },
      30_000,
      subject
    ).then((result) => cancelledSchema.parse(result).cancelled)
  const unregister = () =>
    runAppEffect(
      "managedDatabases.record.delete",
      deleteManagedDatabaseRecordEffect(relay.id, id)
    )
  // Recorded first, so a job the Relay holds always has a database in
  // Hearth to show it and delete it from.
  await runAppEffect(
    "managedDatabases.record.create",
    createManagedDatabaseRecordEffect({
      brickId: definition.metadata.id,
      brickSource: source,
      createdBy: caller.user.id,
      databaseId: id,
      databaseName,
      engine,
      internalPort,
      name: data.name,
      password,
      relayId: relay.id,
      username,
    })
  )
  const placeholder = await Effect.runPromise(
    promiseEffect(() =>
      databaseRpc(
        relay,
        "database.provision.prepare",
        {
          databaseName,
          id,
          idempotencyKey: randomUUID(),
          name: data.name,
          password,
          recipe: source,
          recipeDefinition: definition,
          username,
          variables: data.variables ?? {},
        },
        30_000,
        subject
      )
    ).pipe(
      Effect.map((value) => relayManagedDatabaseSchema.parse(value)),
      // The image its Brick resolved to with its answers, which its Relay
      // worked out. Part of preparing it: a job left unclaimed because
      // this failed would hold its name with nothing to finish it.
      Effect.tap((prepared) =>
        promiseEffect(() =>
          runAppEffect(
            "managedDatabases.record.image",
            setManagedDatabaseImageEffect(relay.id, id, prepared.image)
          )
        )
      ),
      Effect.tapError(() => abandonPreparedProvisioning(cancel, unregister))
    )
  )
  await claimPreparedProvisioning({
    cancel,
    claim: () =>
      databaseRpc(
        relay,
        "database.provision.claim",
        { databaseId: id },
        30_000,
        subject
      ),
    unconfirmed: "If it stays waiting, delete it and create it again.",
    unregister,
  })
  publishDatabaseChange(relay.id, true)
  return { ...placeholder, relayId: relay.id, relayName: relay.name, tags }
}
