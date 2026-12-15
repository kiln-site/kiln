import { assert, layer } from "@effect/vitest"
import { defaultAppConfig } from "@workspace/contracts"
import { Effect } from "effect"
import { afterAll, vi } from "vite-plus/test"

import { Database } from "@/effect/database"
import { InstanceDirectory } from "@/effect/instance-ids"
import { disposeAppRuntime } from "@/effect/runtime"
import { betterAuthSecrets } from "@/lib/environment"
import { askCliApi, insertCliCredential } from "@/test/cli-api"
import { TestDatabase, describeMysql } from "@/test/database"
import {
  appId,
  deletionRelay as relay,
  operationsEnded,
  owner,
  relayId,
  seedApp,
  seedDeletion,
  volumeId,
} from "@/test/resource-deletion"
import { selectRows } from "@/test/seed"

import { encryptWithKeyring } from "../../../keyring.mjs"

// Before the imports above load Better Auth, which reads it.
vi.hoisted(() => vi.stubEnv("BETTER_AUTH_SECRETS", `1:${"x".repeat(32)}`))

// The Relay (test/resource-deletion.ts) is the fake. Its backup queue is
// busy, so Hearth keeps each backup it reserves for the Relay to resume.
vi.mock("@/lib/relay-connection", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/relay-connection")>()),
  ...(await import("@/test/resource-deletion")).deletionRelayConnection,
}))
vi.mock("@/lib/authorization-delivery", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/authorization-delivery")>()),
  wakeAuthorizationDelivery: () => undefined,
}))

afterAll(async () => {
  await Effect.runPromise(
    operationsEnded.pipe(Effect.provide(TestDatabase), Effect.ignore)
  )
  await disposeAppRuntime()
})

// The App uses ffffffff, in its settings, and bbbbbbbb, which one of its
// containers mounts; cccccccc is another App's.
const mountedId = "b".repeat(40)
const otherId = "c".repeat(40)

// The owner, who may read the App and back up the Relay's Kiln volumes,
// and the CLI they linked. Its settings mount ffffffff, which its Relay
// lists only when it isn't missing.
const seed = (options: { missing?: boolean } = {}) =>
  Effect.gen(function* () {
    yield* seedDeletion
    yield* seedApp([
      ...(options.missing
        ? []
        : [{ id: volumeId, users: [{ appId, configured: true }] }]),
      { id: mountedId, users: [{ appId, configured: false }] },
      { id: otherId, users: [{ appId: "9".repeat(12), configured: true }] },
    ])
    const database = yield* Database
    yield* database.execute(
      "test.appConfig",
      `UPDATE kiln_app SET config_ciphertext = ? WHERE app_id = ?`,
      [
        encryptWithKeyring(
          JSON.stringify({
            ...defaultAppConfig,
            image: "nginx",
            mounts: [
              {
                id: "uploads1",
                readOnly: false,
                service: null,
                source: { type: "volume", volumeId },
                target: "/data",
              },
            ],
          }),
          betterAuthSecrets(),
          "kiln-app-config"
        ),
        appId,
      ]
    )
    yield* database.execute(
      "test.appRead",
      `INSERT INTO kiln_access_selection (access_id, selection_key, selection_kind)
     SELECT access_id, 'app.read', 'permission'
       FROM kiln_access_selection WHERE selection_key = 'relay.configure'`,
      []
    )
    const directory = yield* InstanceDirectory
    yield* directory.claim("app", appId, relayId)
    return (yield* insertCliCredential(owner.id)).token
  })

const backUpApp = (token: string) =>
  askCliApi("/backups", {
    body: { kind: "app", name: "CLI backup", storageId: null, targetId: appId },
    method: "POST",
    token,
  })

const backedUp = selectRows<{ target_id: string; target_kind: string }>(
  "backup"
).pipe(
  Effect.map((rows) =>
    rows.map((row) => `${row.target_kind}:${row.target_id}`).sort()
  )
)

describeMysql("backing up an App from the CLI", () => {
  layer(TestDatabase)((it) => {
    it.effect(
      "backs up each volume it uses, and no other",
      () =>
        Effect.gen(function* () {
          const token = yield* seed()
          const started = yield* backUpApp(token)
          assert.strictEqual(started.status, 200, started.text)
          const { backupId, backupIds } = started.body as {
            backupId: string
            backupIds: Array<string>
          }
          // Each is a backup it reserved; the first stands for them.
          const reserved = yield* selectRows<{ id: string }>("backup")
          assert.deepStrictEqual(
            [...backupIds].sort(),
            reserved.map((row) => row.id).sort()
          )
          assert.strictEqual(backupId, backupIds[0])
          assert.deepStrictEqual(yield* backedUp, [
            `volume:${mountedId}`,
            `volume:${volumeId}`,
          ])
        }),
      60_000
    )

    it.effect(
      "backs up one volume stopped only for whoever may stop each App that uses it",
      () =>
        Effect.gen(function* () {
          const token = yield* seed()
          const stopped = () =>
            askCliApi("/backups", {
              body: {
                consistency: "stopped",
                kind: "volume",
                name: "CLI backup",
                storageId: null,
                // Named among the volumes the App uses.
                targetId: appId,
                volume: mountedId,
              },
              method: "POST",
              token,
            })
          const refused = yield* stopped()
          assert.strictEqual(refused.status, 403, refused.text)
          assert.lengthOf(yield* backedUp, 0)

          const database = yield* Database
          yield* database.execute(
            "test.powerStop",
            `INSERT INTO kiln_access_selection (access_id, selection_key, selection_kind)
             SELECT access_id, 'instance.power.stop', 'permission'
               FROM kiln_access_selection WHERE selection_key = 'relay.configure'`,
            []
          )
          const started = yield* stopped()
          assert.strictEqual(started.status, 200, started.text)
          const rows = yield* selectRows<{
            consistency: string
            target_id: string
          }>("backup")
          assert.deepStrictEqual(
            rows.map((row) => [row.target_id, row.consistency]),
            [[mountedId, "stopped"]]
          )
        }),
      60_000
    )

    it.effect(
      "backs up nothing of another kind than the one named",
      () =>
        Effect.gen(function* () {
          const token = yield* seed()
          for (const kind of ["server", "database", "platform"]) {
            const refused = yield* askCliApi("/backups", {
              body: {
                kind,
                name: "CLI backup",
                storageId: null,
                targetId: appId,
              },
              method: "POST",
              token,
            })
            assert.strictEqual(refused.status, 400, refused.text)
          }
          assert.lengthOf(yield* backedUp, 0)
        }),
      60_000
    )

    it.effect(
      "backs up nothing while its Relay can't say which volumes it uses",
      () =>
        Effect.gen(function* () {
          const token = yield* seed()
          relay.volumesReady = false
          const refused = yield* backUpApp(token)
          assert.strictEqual(refused.status, 409, refused.text)
          assert.lengthOf(yield* backedUp, 0)
        }),
      60_000
    )

    it.effect(
      "backs up nothing while a volume its settings mount is missing",
      () =>
        Effect.gen(function* () {
          const token = yield* seed({ missing: true })
          const refused = yield* backUpApp(token)
          assert.strictEqual(refused.status, 409, refused.text)
          assert.lengthOf(yield* backedUp, 0)
        }),
      60_000
    )
  })
})
