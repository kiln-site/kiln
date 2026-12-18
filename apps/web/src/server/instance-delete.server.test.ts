import { matchingPolicies } from "@/effect/security-policies"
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
// seedDeletion waits for earlier operations to settle. These integration tests
// use the live clock so that wait can expire after an interrupted run.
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

// One more permission on the owner's grant on the database, or the Relay.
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

// A CLI credential's ID, as Hearth issues them.
const cliCredential = "3f6c1b8e-2a4d-4c7f-9b1e-5d8a0c2e4f61"

describeMysql("Deleting an instance", () => {
  layer(Lanes)((it) => {
    it.effect(
      "preserves older links on a rename and only shortens applicable write links on a limit change",
      () =>
        Effect.gen(function* () {
          yield* seed()
          const user: AuthenticatedUser = { ...owner, role: "admin" }
          const policy = (yield* policyDirectory(user)).policies.find(
            (p) => p.cliHours !== null
          )!
          const issued = Date.UTC(2026, 0, 1)
          const hour = 3600000
          const long = issued + 2160 * hour
          const short = issued + hour
          for (const [name, expires_at] of [
            ["agent", long],
            ["short", short],
            ["viewer", null],
            ["excluded", long],
          ] as const) {
            yield* insertRows("cli_credential", {
              id: randomUUID(),
              user_id: name === "excluded" ? stranger.id : owner.id,
              name,
              token_hash: name,
              access_mode: name === "viewer" ? "read_only" : "full_access",
              created_at: issued,
              expires_at,
            })
          }
          const expirations = selectRows<{
            name: string
            expires_at: number | null
          }>("cli_credential").pipe(
            Effect.map((rows) =>
              Object.fromEntries(
                rows.map((r) => [
                  r.name,
                  r.expires_at === null ? null : Number(r.expires_at),
                ])
              )
            )
          )
          const save = (policy: SecurityPolicy) =>
            runOperation(
              changePolicy,
              {
                policy,
                action: "save",
                proof: password,
                headers: new Headers(),
              },
              { user }
            )
          const existing = { agent: long, short, viewer: null, excluded: long }
          yield* save({ ...policy, name: "Office" })
          assert.deepStrictEqual(yield* expirations, existing)
          const scoped = {
            ...policy,
            revision: policy.revision + 1,
            exclude: [{ target: "user" as const, subject: stranger.id }],
          }
          yield* save(scoped)
          assert.deepStrictEqual(yield* expirations, existing)
          yield* save({ ...scoped, revision: scoped.revision + 1, cliHours: 2 })
          assert.deepStrictEqual(yield* expirations, {
            ...existing,
            agent: issued + 2 * hour,
          })
          yield* save({ ...policy, revision: scoped.revision + 2, cliHours: 2 })
          assert.deepStrictEqual(yield* expirations, {
            ...existing,
            agent: issued + 2 * hour,
            excluded: issued + 2 * hour,
          })
        }).pipe(TestClock.withLive)
    )
    it.effect(
      "only changes the stored policy state and verifies the original rules before weakening them",
      () =>
        Effect.gen(function* () {
          yield* seed()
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
          yield* refusal(change(active, "enable"))
          yield* change(
            { ...backup, revision: active.revision + 1 },
            "remove",
            password
          )
          assert.isFalse(
            (yield* policyDirectory(admin)).policies.some(
              (p) => p.id === backup.id
            )
          )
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
          const platform = yield* matchingPolicies(admin.id)
          assert.isTrue(platform.some((p) => p.id === secondFactor.id))
        }).pipe(TestClock.withLive)
    )

    it.effect(
      "keeps Adjust policies scoped and checks the previous target on edits",
      () =>
        Effect.gen(function* () {
          yield* seed()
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
          yield* runOperation(
            changePolicy,
            {
              policy: { ...policy, revision: 1 },
              action: "disable",
              proof: password,
              headers: new Headers(),
            },
            { user: owner }
          )
          const disabled = yield* instancePolicies(owner, serverId)
          assert.isFalse(disabled.rules.preventDelete)
          const editable = disabled.editable.find((p) => p.id === policy.id)!
          assert.isFalse(editable.enabled)
          yield* runOperation(
            changePolicy,
            {
              policy: editable,
              action: "enable",
              proof: "",
              headers: new Headers(),
            },
            { user: owner }
          )
          assert.isTrue(
            (yield* instancePolicies(owner, serverId)).rules.preventDelete
          )
          yield* refusal(
            save({ ...policy, preventDelete: false, deletion: "none" })
          )
          yield* refusal(save({ ...policy, revision: 3, subject: databaseId }))
          yield* refusal(
            save({ ...policy, revision: 3, target: "all", subject: "" })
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
          yield* refusal(save({ ...other, id: policy.id, revision: 3 }))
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
      "removes deleted instance policies and only their own exclusions",
      () =>
        Effect.gen(function* () {
          yield* seed()
          const user: AuthenticatedUser = { ...owner, role: "admin" }
          const base = (yield* policyDirectory(user)).policies.find(
            (p) => p.target === "all"
          )!
          const save = (policy: SecurityPolicy) =>
            runOperation(
              changePolicy,
              {
                policy,
                action: "save",
                proof: password,
                headers: new Headers(),
              },
              { user }
            )
          const local = {
            ...base,
            id: randomUUID(),
            revision: 0,
            target: "resource" as const,
            subject: serverId,
            exclude: [],
          }
          yield* save(local)
          const scoped = {
            ...base,
            exclude: [
              ...base.exclude,
              { target: "resource" as const, subject: serverId },
            ],
          }
          yield* save(scoped)
          yield* remove("server")
          assert.strictEqual(
            (yield* until(serverId, ["completed", "failed"]))?.status,
            "completed"
          )
          const { policies } = yield* policyDirectory(user)
          assert.isFalse(policies.some((p) => p.id === local.id))
          const kept = policies.find((p) => p.id === base.id)!
          assert.deepStrictEqual(kept.exclude, base.exclude)
          assert.isAbove(kept.revision, base.revision + 1)
          yield* save({ ...kept, name: "After cleanup" })
        }).pipe(TestClock.withLive),
      90_000
    )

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
              ...(kind === "server" && { credentialId: cliCredential }),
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
              [serverId, cliCredential],
            ]
          )
          // Each is gone from its Relay and from Hearth.
          assert.deepStrictEqual(yield* serverRecords, [])
          assert.deepStrictEqual(yield* appRecords, [])
          assert.isFalse(relay.servers.has(serverId))
          assert.isFalse(relay.apps.has(appId))
          assert.isFalse(relay.databases.has(databaseId))
        }).pipe(TestClock.withLive),
      90_000
    )

    it.effect(
      "deletes nothing, and records nothing, without the instance's name and the password",
      () =>
        Effect.gen(function* () {
          yield* seed()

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

    // A database is backed up first when that's asked, which takes backing
    // it up and a live dump: an engine that has one, of a database that
    // runs. One asked of anything else is refused, recording nothing,
    // rather than skipped.
    it.effect(
      "backs a database up first when asked, and refuses a backup it can't take",
      () =>
        Effect.gen(function* () {
          // An engine whose data no dump reaches.
          yield* seed("redis")
          relay.databases.add(databaseId)
          assert.strictEqual(
            yield* refusal(remove("database", { createBackup: true })),
            "InvalidRequestError"
          )
          assert.lengthOf(yield* deletions, 0)
          yield* remove("database", { createBackup: false })
          const redis = yield* until(databaseId, ["completed", "failed"])
          assert.strictEqual(redis?.status, "completed")

          // One its Relay lists nothing of, as after a delete that stopped
          // partway.
          yield* seed()
          assert.strictEqual(
            yield* refusal(remove("database", { createBackup: true })),
            "InvalidRequestError"
          )
          assert.lengthOf(yield* deletions, 0)
          yield* remove("database", { createBackup: false })
          const missing = yield* until(databaseId, ["completed", "failed"])
          assert.strictEqual(missing?.status, "completed")
          assert.lengthOf(yield* selectRows("backup"), 0)

          // One it has stopped: no live dump to take.
          yield* seed()
          relay.databases.add(databaseId)
          relay.stoppedDatabases.add(databaseId)
          yield* alsoOn(databaseId, "backup.create")
          assert.strictEqual(
            yield* refusal(remove("database", { createBackup: true })),
            "InvalidRequestError"
          )
          assert.lengthOf(yield* deletions, 0)
          relay.stoppedDatabases.delete(databaseId)

          // One it runs: refused without backing up, then backed up first.
          yield* seed()
          relay.databases.add(databaseId)
          assert.isNotNull(
            yield* refusal(remove("database", { createBackup: true }))
          )
          assert.lengthOf(yield* deletions, 0)
          yield* alsoOn(databaseId, "backup.create")
          yield* remove("database", { createBackup: true })
          yield* failBackup(yield* nextBackup(databaseId, null))
          const failed = yield* until(databaseId, ["completed", "failed"])
          // Its final backup failed, so nothing of it was deleted.
          assert.strictEqual(failed?.status, "failed")
          assert.isTrue(relay.databases.has(databaseId))
        }).pipe(TestClock.withLive),
      120_000
    )

    // Volumes go with an App only as deleting each from Volumes would: by
    // someone who may configure the Relay, only those no other App uses,
    // and only once the Relay knows which Apps use them.
    it.effect(
      "deletes no App, and records nothing, with volumes it can't delete with it",
      () =>
        Effect.gen(function* () {
          const own = "1".repeat(40)
          const shared = "2".repeat(40)
          const volumes = [
            { id: own, users: [{ appId, configured: true }] },
            {
              id: shared,
              users: [
                { appId, configured: true },
                { appId: "9".repeat(12), configured: true },
              ],
            },
          ]
          const withVolumes = (volumeIds: ReadonlyArray<string>) =>
            runOperation(
              instanceDelete,
              {
                confirmation: shown.app.name,
                createBackup: false,
                id: appId,
                kind: "app",
                password,
                relayId,
                storageId: null,
                volumeIds: [...volumeIds],
              },
              { user: owner }
            )

          // Without configuring the Relay.
          yield* seed()
          relay.volumes.push(...volumes)
          assert.strictEqual(
            yield* refusal(withVolumes([own])),
            "PermissionDeniedError"
          )

          // With it: a volume another App uses, then one the Relay can't
          // yet say who uses.
          yield* alsoOn(relayId, "relay.configure")
          assert.include(
            yield* refusal(withVolumes([own, shared])),
            "isn't this App's alone"
          )
          relay.volumesReady = false
          assert.include(
            yield* refusal(withVolumes([own])),
            "doesn't know yet which Apps use these volumes"
          )

          assert.lengthOf(yield* deletions, 0)
          assert.deepStrictEqual(relay.changes, [])
          assert.deepStrictEqual(yield* appRecords, [appId])
          assert.lengthOf(relay.volumes, 2)
        }).pipe(TestClock.withLive),
      60_000
    )
  })
})
