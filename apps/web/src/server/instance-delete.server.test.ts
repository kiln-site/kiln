import { randomUUID } from "node:crypto"

import { assert, layer } from "@effect/vitest"
import { Effect, Layer } from "effect"
import { TestClock } from "effect/testing"
import { afterAll, vi } from "vite-plus/test"

import { AppCache } from "@/effect/cache"
import { InstanceDirectory } from "@/effect/instance-ids"
import { createAppRecordEffect } from "@/effect/managed-apps"
import { createManagedDatabaseRecordEffect } from "@/effect/managed-databases"
import { disposeAppRuntime } from "@/effect/runtime"
import type { AuthenticatedUser } from "@/lib/auth-session"
import { deleteResource, keepResource } from "@/lib/resource-deletion.server"
import { rewriteTailscaleDns } from "@/lib/tunnel-dns.server"
import { runOperation } from "@/operations/operation"
import { testOperationsEngine } from "@/operations/test/engine"
import { stopScheduleDeliveries } from "@/server/schedule-deployment.server"
import { TestDatabase, describeMysql } from "@/test/database"
import {
  appId,
  appRecords,
  deletionRelay as relay,
  deletionUntil as until,
  failBackup,
  nextBackup,
  owner,
  relayId,
  seedDeletion,
  serverId,
  serverRecords,
  stranger,
} from "@/test/resource-deletion"
import { insertRows, selectRows } from "@/test/seed"

import { instanceDelete } from "./instance-verbs.server"

// The Relay (test/resource-deletion.ts) and Better Auth's password verifier
// are the fakes.
vi.mock("@/lib/relay-connection", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/relay-connection")>()),
  ...(await import("@/test/resource-deletion")).deletionRelayConnection,
}))
vi.mock("@/lib/authorization-delivery", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/authorization-delivery")>()),
  wakeAuthorizationDelivery: () => undefined,
}))
vi.mock("@/lib/auth", () => ({
  auth: {
    $context: Promise.resolve({
      password: {
        verify: async (input: { hash: string; password: string }) =>
          input.hash === `hashed:${input.password}`,
      },
    }),
  },
}))
// A database's password is kept encrypted.
vi.stubEnv("BETTER_AUTH_SECRETS", `1:${"x".repeat(32)}`)

afterAll(async () => {
  await stopScheduleDeliveries()
  await disposeAppRuntime()
})

// Nothing is cached here.
const disabledCache = Layer.succeed(AppCache)({
  backend: "disabled",
  enabled: false,
  get: () => Effect.succeed(undefined),
  remove: () => Effect.void,
  set: () => Effect.void,
})

const Lanes = testOperationsEngine(
  Layer.mergeAll(
    deleteResource.layer,
    keepResource.layer,
    rewriteTailscaleDns.layer
  )
).pipe(Layer.provideMerge(TestDatabase), Layer.provideMerge(disabledCache))

const databaseId = "b".repeat(12)
const password = "correct horse battery"

// Who may delete what: the owner the game server (test/resource-deletion.ts)
// and, once `seed` adds them, the App through its Relay and the database;
// the stranger nothing. Each has a password.
const seed = (engine: "postgres" | "redis" = "postgres") =>
  Effect.gen(function* () {
    yield* seedDeletion
    relay.apps.add(appId)
    yield* createAppRecordEffect({
      appId,
      createdBy: owner.id,
      name: "Website",
      relayId,
    })
    yield* createManagedDatabaseRecordEffect({
      brickId: engine,
      brickSource: `https://bricks.example/${engine}.yml`,
      // Someone else's, so only what the owner is granted counts.
      createdBy: "someone-else",
      databaseId,
      databaseName: "site",
      engine,
      internalPort: 5432,
      name: "Site data",
      password: "secret",
      relayId,
      username: "site",
    })
    const directory = yield* InstanceDirectory
    yield* directory.claim("server", serverId, relayId)
    yield* directory.claim("app", appId, relayId)
    yield* directory.claim("database", databaseId, relayId)
    // Apps aren't shared one by one: the Relay's grant covers them.
    yield* grant("relay", relayId, ["app.delete"])
    yield* grant("database", databaseId, ["database.delete"])
    for (const person of [owner, stranger]) {
      yield* insertRows("account", {
        accountId: person.id,
        createdAt: new Date(0),
        id: `${person.id}-credential`,
        password: `hashed:${password}`,
        providerId: "credential",
        updatedAt: new Date(0),
        userId: person.id,
      })
    }
  })

const grant = (
  type: "database" | "relay",
  resourceId: string,
  permissions: ReadonlyArray<string>
) =>
  Effect.gen(function* () {
    const id = randomUUID()
    yield* insertRows("access_grant", {
      created_at: 0,
      id,
      relay_id: relayId,
      resource_id: resourceId,
      resource_type: type,
      role: null,
      state: "active",
      updated_at: 0,
      user_id: owner.id,
    })
    yield* insertRows(
      "access_selection",
      permissions.map((permission) => ({
        access_id: id,
        selection_key: permission,
        selection_kind: "permission",
      }))
    )
  })

// One more permission on the owner's grant on the database.
const alsoOnDatabase = (permission: string) =>
  Effect.gen(function* () {
    const grants = yield* selectRows<{ id: string; resource_id: string }>(
      "access_grant"
    )
    const onDatabase = grants.find((row) => row.resource_id === databaseId)
    yield* insertRows("access_selection", {
      access_id: onDatabase?.id ?? "",
      selection_key: permission,
      selection_kind: "permission",
    })
  })

type Kind = "app" | "database" | "server"

const shown = {
  app: { id: appId, kind: "app", name: "Website" },
  database: { id: databaseId, kind: "database", name: "Site data" },
  server: { id: serverId, kind: "server", name: "Survival" },
} as const

// Deletes what a page shows, as it asks: its name typed and the password.
const remove = (
  kind: Kind,
  options: {
    readonly as?: AuthenticatedUser
    readonly confirmation?: string
    readonly credentialId?: string
    readonly createBackup?: boolean
    readonly id?: string
    readonly kind?: Kind
    readonly password?: string
    readonly relayId?: string
  } = {}
) =>
  runOperation(
    instanceDelete,
    {
      confirmation: options.confirmation ?? shown[kind].name,
      createBackup: options.createBackup ?? false,
      id: options.id ?? shown[kind].id,
      kind: options.kind ?? kind,
      password: options.password ?? password,
      relayId: options.relayId ?? relayId,
      storageId: null,
      volumeIds: [],
    },
    { credentialId: options.credentialId ?? null, user: options.as ?? owner }
  )

// How a refused deletion ended: its error's tag, or message.
const refusal = <R>(deletion: Effect.Effect<unknown, unknown, R>) =>
  deletion.pipe(
    Effect.flip,
    Effect.map((cause) =>
      cause && typeof cause === "object" && "_tag" in cause
        ? String(cause._tag)
        : cause instanceof Error
          ? cause.message
          : String(cause)
    )
  )

const deletions = selectRows<{ resource_id: string }>("resource_deletion")

describeMysql("Deleting an instance", () => {
  layer(Lanes)((it) => {
    it.effect(
      "deletes a game server, an App and a database, each as its own permission says",
      () =>
        Effect.gen(function* () {
          yield* seed()
          relay.databases.add(databaseId)

          // The stranger may delete none of them, and is asked nothing.
          for (const kind of ["server", "app", "database"] as const) {
            assert.isNotNull(yield* refusal(remove(kind, { as: stranger })))
          }
          assert.lengthOf(yield* deletions, 0)
          assert.deepStrictEqual(relay.changes, [])

          // The game server through the owner's CLI, which its deletion
          // records as who asked.
          for (const kind of ["server", "app", "database"] as const) {
            yield* remove(kind, {
              ...(kind === "server" && { credentialId: "cli-credential" }),
            })
            const done = yield* until(shown[kind].id, ["completed", "failed"])
            assert.strictEqual(done?.status, "completed", kind)
          }
          const recorded = yield* selectRows<{
            actor: unknown
            resource_id: string
          }>("resource_deletion")
          assert.sameDeepMembers(
            recorded.map(({ actor, resource_id }) => [
              resource_id,
              (typeof actor === "string" ? JSON.parse(actor) : actor)
                .credentialId,
            ]),
            [
              [appId, null],
              [databaseId, null],
              [serverId, "cli-credential"],
            ]
          )
          assert.deepStrictEqual(yield* serverRecords, [])
          assert.deepStrictEqual(yield* appRecords, [])
          assert.deepStrictEqual(
            relay.changes.filter((change) => change.endsWith(".delete")),
            ["instance.delete", "app.delete", "database.delete"]
          )
        }).pipe(TestClock.withLive),
      90_000
    )

    it.effect(
      "deletes nothing, and records nothing, without the instance's name and the password",
      () =>
        Effect.gen(function* () {
          yield* seed()

          for (const kind of ["server", "app", "database"] as const) {
            assert.strictEqual(
              yield* refusal(remove(kind, { confirmation: "something else" })),
              "AuthenticationError"
            )
            assert.isNotNull(
              yield* refusal(remove(kind, { password: "wrong" }))
            )
          }

          assert.lengthOf(yield* deletions, 0)
          assert.deepStrictEqual(relay.changes, [])
          assert.deepStrictEqual(yield* serverRecords, [serverId])
          assert.deepStrictEqual(yield* appRecords, [appId])
        }).pipe(TestClock.withLive),
      60_000
    )

    // A page says what it shows: an ID Hearth holds as another kind, or on
    // another Relay, is not that instance.
    it.effect(
      "deletes nothing when the ID isn't the instance the page shows",
      () =>
        Effect.gen(function* () {
          yield* seed()

          assert.strictEqual(
            yield* refusal(remove("server", { kind: "app" })),
            "InstanceNotFoundError"
          )
          assert.strictEqual(
            yield* refusal(remove("app", { kind: "database" })),
            "InstanceNotFoundError"
          )
          assert.strictEqual(
            yield* refusal(remove("server", { relayId: "9".repeat(12) })),
            "InstanceNotFoundError"
          )

          assert.lengthOf(yield* deletions, 0)
          assert.deepStrictEqual(relay.changes, [])
          assert.deepStrictEqual(yield* serverRecords, [serverId])
        }).pipe(TestClock.withLive),
      60_000
    )

    // A database is backed up first only when that's asked, its Relay runs
    // it, and a dump can reach its data; only then does it take backing up.
    it.effect(
      "backs a database up first only when it can, taking backing up only then",
      () =>
        Effect.gen(function* () {
          // An engine whose data no dump reaches.
          yield* seed("redis")
          relay.databases.add(databaseId)
          yield* remove("database", { createBackup: true })
          const redis = yield* until(databaseId, ["completed", "failed"])
          assert.strictEqual(redis?.status, "completed")

          // One its Relay lists nothing of, as after a delete that stopped
          // partway.
          yield* seed()
          yield* remove("database", { createBackup: true })
          const missing = yield* until(databaseId, ["completed", "failed"])
          assert.strictEqual(missing?.status, "completed")
          assert.lengthOf(yield* selectRows("backup"), 0)

          // One it runs: refused without backing up, then backed up first.
          yield* seed()
          relay.databases.add(databaseId)
          assert.isNotNull(
            yield* refusal(remove("database", { createBackup: true }))
          )
          assert.lengthOf(yield* deletions, 0)
          yield* alsoOnDatabase("backup.create")
          yield* remove("database", { createBackup: true })
          yield* failBackup(yield* nextBackup(databaseId, null))
          const failed = yield* until(databaseId, ["completed", "failed"])
          // Its final backup failed, so nothing of it was deleted.
          assert.strictEqual(failed?.status, "failed")
          assert.isTrue(relay.databases.has(databaseId))
        }).pipe(TestClock.withLive),
      120_000
    )

    it.effect("refuses a tunnel by name", () =>
      Effect.gen(function* () {
        yield* seed()
        const tunnelId = "7".repeat(12)
        const directory = yield* InstanceDirectory
        yield* directory.claim("tunnel", tunnelId, null)

        assert.strictEqual(
          yield* refusal(
            runOperation(
              instanceDelete,
              {
                confirmation: "Tunnel",
                createBackup: false,
                id: tunnelId,
                kind: "tunnel",
                password,
                relayId: null,
                storageId: null,
                volumeIds: [],
              },
              { user: owner }
            )
          ),
          "A tunnel isn't deleted this way"
        )
      })
    )
  })
})
