import { Database } from "@/effect/database"
import { policyExamples } from "@/migrations/0135_policy_examples"
import {
  changePolicy,
  policyDirectory,
  instancePolicies,
} from "./security-policies.server"
import type { SecurityPolicy } from "@/lib/security-policies"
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
  owner,
  relayId,
  seedDeletion,
  serverId,
  serverRecords,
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

// The owner may delete the game server (test/resource-deletion.ts) and, once
// `seed` adds them, the App through its Relay and the database.
// seedDeletion waits for earlier operations to settle. These integration tests
// use the live clock so that wait can expire after an interrupted run.
const seed = Effect.gen(function* () {
  yield* seedDeletion
  relay.apps.add(appId)
  yield* createAppRecordEffect({
    appId,
    createdBy: owner.id,
    name: "Website",
    relayId,
  })
  yield* createManagedDatabaseRecordEffect({
    brickId: "postgres",
    brickSource: "https://bricks.example/postgres.yml",
    // Someone else's, so only what the owner is granted counts.
    createdBy: "someone-else",
    databaseId,
    databaseName: "site",
    engine: "postgres",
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
  yield* insertRows("account", {
    accountId: owner.id,
    createdAt: new Date(0),
    id: "owner-credential",
    password: `hashed:${password}`,
    providerId: "credential",
    updatedAt: new Date(0),
    userId: owner.id,
  })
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

// One more permission on the owner's grant on a resource.
const alsoOn = (resourceId: string, permission: string) =>
  Effect.gen(function* () {
    const grants = yield* selectRows<{ id: string; resource_id: string }>(
      "access_grant"
    )
    const onResource = grants.find((row) => row.resource_id === resourceId)
    yield* insertRows("access_selection", {
      access_id: onResource?.id ?? "",
      selection_key: permission,
      selection_kind: "permission",
    })
  })

const shown = {
  app: { id: appId, name: "Website" },
  database: { id: databaseId, name: "Site data" },
  server: { id: serverId, name: "Survival" },
} as const

// Deletes what a page shows, as it asks: its name typed and the password.
const remove = (
  kind: keyof typeof shown,
  options: {
    readonly confirmation?: string
    readonly password?: string
  } = {}
) =>
  runOperation(
    instanceDelete,
    {
      confirmation: options.confirmation ?? shown[kind].name,
      createBackup: false,
      id: shown[kind].id,
      kind,
      password: options.password ?? password,
      relayId,
      storageId: null,
      volumeIds: [],
    },
    { user: owner }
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

// The owner's wrong passwords, as the attempt limit counts them.
const failedPasswords = selectRows<{ event: string; user_id: string }>(
  "auth_audit"
).pipe(
  Effect.map(
    (rows) =>
      rows.filter(
        (row) =>
          row.user_id === owner.id && row.event === "account.password.failed"
      ).length
  )
)

describeMysql("Deleting an instance", () => {
  layer(Lanes)((it) => {
    it.effect(
      "only changes the stored policy state and verifies the original rules before weakening them",
      () =>
        Effect.gen(function* () {
          yield* seed
          yield* policyExamples.run
          const admin: AuthenticatedUser = { ...owner, role: "admin" }
          const change = (
            policy: SecurityPolicy,
            action: "enable" | "disable" | "remove" | "save",
            proof = "",
            user = admin
          ) =>
            runOperation(
              changePolicy,
              { policy, action, proof, headers: new Headers() },
              { user }
            )
          const directory = yield* policyDirectory(admin)
          const backup = directory.policies.find((p) => p.finalBackup)!
          const secondFactor = directory.policies.find(
            (p) => p.access === "twoFactor"
          )!
          const rules = instancePolicies(admin, serverId).pipe(
            Effect.map((p) => p.rules)
          )
          assert.isFalse((yield* rules).finalBackup)
          yield* refusal(change(backup, "enable", "", owner))
          yield* change(
            { ...backup, finalBackup: false, preventDelete: true },
            "enable"
          )
          assert.isTrue((yield* rules).finalBackup)
          assert.isFalse((yield* rules).preventDelete)
          const active = {
            ...backup,
            enabled: true,
            revision: backup.revision + 1,
          }
          yield* refusal(change(active, "disable", "wrong"))
          yield* refusal(change(active, "remove"))
          assert.isTrue((yield* rules).finalBackup)
          yield* change(active, "disable", password)
          assert.isFalse((yield* rules).finalBackup)
          yield* change(secondFactor, "enable", "", {
            ...admin,
            twoFactorEnabled: true,
          })
          const altered = {
            ...secondFactor,
            enabled: true,
            revision: secondFactor.revision + 1,
            access: "password" as const,
          }
          for (const action of ["disable", "remove", "save"] as const) {
            assert.strictEqual(
              yield* refusal(change(altered, action, password)),
              "TwoFactorRequiredError"
            )
          }
          assert.strictEqual((yield* rules).access, "twoFactor")
        }).pipe(TestClock.withLive)
    )

    it.effect(
      "keeps Adjust policies scoped and checks the previous target on edits",
      () =>
        Effect.gen(function* () {
          yield* seed
          const policy: SecurityPolicy = {
            enabled: true,
            exclude: [],
            id: randomUUID(),
            revision: 0,
            target: "resource",
            subject: serverId,
            name: "Guard",
            deletion: null,
            move: null,
            access: null,
            preventDelete: true,
            finalBackup: false,
            cliHours: null,
            defaultTags: [],
          }
          const save = (p: SecurityPolicy, proof = password) =>
            runOperation(
              changePolicy,
              { policy: p, action: "save", proof, headers: new Headers() },
              { user: owner }
            )
          yield* refusal(save(policy))
          yield* alsoOn(serverId, "access.policies")
          yield* refusal(save(policy, "wrong"))
          yield* save(policy)
          yield* refusal(save({ ...policy, revision: 1, subject: databaseId }))
          yield* refusal(
            save({ ...policy, revision: 1, target: "all", subject: "" })
          )
          yield* alsoOn(databaseId, "access.policies")
          const other = { ...policy, id: randomUUID(), subject: databaseId }
          yield* save(other)
          const db = yield* Database
          yield* db.execute(
            "test.revokePolicy",
            "DELETE s FROM kiln_access_selection s JOIN kiln_access_grant g ON s.access_id=g.id WHERE g.resource_id=? AND s.selection_key='access.policies'",
            [serverId]
          )
          yield* refusal(save({ ...other, id: policy.id, revision: 1 }))
          assert.strictEqual(
            yield* refusal(remove("server")),
            "PermissionDeniedError"
          )
          assert.strictEqual(
            yield* refusal(remove("database")),
            "PermissionDeniedError"
          )
        }).pipe(TestClock.withLive),
      60_000
    )

    it.effect(
      "deletes nothing, and records nothing, without the instance's name and the password",
      () =>
        Effect.gen(function* () {
          yield* seed

          // Each kind checks both: a name that isn't the instance's costs
          // no password attempt, and a wrong password costs exactly one.
          for (const [index, kind] of (
            ["server", "app", "database"] as const
          ).entries()) {
            assert.strictEqual(
              yield* refusal(remove(kind, { confirmation: "something else" })),
              "AuthenticationError",
              kind
            )
            assert.strictEqual(yield* failedPasswords, index, kind)
            assert.strictEqual(
              yield* refusal(remove(kind, { password: "wrong" })),
              "AuthenticationError",
              kind
            )
            assert.strictEqual(yield* failedPasswords, index + 1, kind)
          }

          assert.lengthOf(yield* deletions, 0)
          assert.deepStrictEqual(relay.changes, [])
          assert.deepStrictEqual(yield* serverRecords, [serverId])
          assert.deepStrictEqual(yield* appRecords, [appId])
        }).pipe(TestClock.withLive),
      60_000
    )
  })
})
