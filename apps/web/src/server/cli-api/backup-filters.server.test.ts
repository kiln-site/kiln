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
} from "@/test/resource-deletion"
import { insertBackup, insertRows } from "@/test/seed"

import { encryptWithKeyring } from "../../../keyring.mjs"

// Before the imports above load Better Auth, which reads it.
vi.hoisted(() => vi.stubEnv("BETTER_AUTH_SECRETS", `1:${"x".repeat(32)}`))

// The Relay (test/resource-deletion.ts) is the fake.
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

// The App uses bbbbbbbb; another App uses cccccccc; eeeeeeee is named for
// an ID none has, ffffffff; 99999999 was deleted, and its backup stays.
const mine = "b".repeat(40)
const theirs = "c".repeat(40)
const hexNamed = "e".repeat(40)
const gone = "9".repeat(40)

// The owner, who may read the Relay, the App and their backups, and the
// CLI they linked, with one backup of each volume.
const seed = Effect.gen(function* () {
  yield* seedDeletion
  yield* seedApp([
    { id: mine, users: [{ appId, configured: true }] },
    { id: theirs, users: [{ appId: "9".repeat(12), configured: true }] },
    { id: hexNamed, name: "f".repeat(40) },
  ])
  const database = yield* Database
  yield* database.execute(
    "test.appConfig",
    `UPDATE kiln_app SET config_ciphertext = ? WHERE app_id = ?`,
    [
      encryptWithKeyring(
        JSON.stringify({ ...defaultAppConfig, image: "nginx" }),
        betterAuthSecrets(),
        "kiln-app-config"
      ),
      appId,
    ]
  )
  for (const permission of ["app.read", "relay.read", "backup.read"]) {
    yield* database.execute(
      "test.read",
      `INSERT INTO kiln_access_selection (access_id, selection_key, selection_kind)
       SELECT access_id, ?, 'permission'
         FROM kiln_access_selection WHERE selection_key = 'relay.configure'`,
      [permission]
    )
  }
  const directory = yield* InstanceDirectory
  yield* directory.claim("relay", relayId, relayId)
  yield* directory.claim("app", appId, relayId)
  for (const volume of [mine, theirs, hexNamed, gone]) {
    // Each backup is named for its volume's first 8 characters.
    const id = volume.slice(0, 8)
    yield* insertBackup(id, {
      relay_id: relayId,
      target_id: volume,
      target_kind: "volume",
    })
    yield* insertRows("backup_task", {
      id: `${id}-task`,
      backup_id: id,
      task_kind: "create",
      status: "succeeded",
      created_at: Date.UTC(2026, 0, 1),
      updated_at: Date.UTC(2026, 0, 1),
    })
  }
  return (yield* insertCliCredential(owner.id)).token
})

const listed = (token: string, instance: string, volume: string) =>
  askCliApi(`/backups?instance=${instance}&volume=${volume}`, { token }).pipe(
    Effect.map(({ body, status, text }) => {
      assert.strictEqual(status, 200, text)
      return ((body?.backups ?? []) as Array<{ id: string }>).map(({ id }) =>
        id.slice(0, 8)
      )
    })
  )

describeMysql("listing a volume's backups from the CLI", () => {
  layer(TestDatabase)((it) => {
    it.effect(
      "lists one volume's among those an App uses, or a Relay has or had",
      () =>
        Effect.gen(function* () {
          const token = yield* seed
          // Among an App's, only a volume it uses.
          assert.deepStrictEqual(yield* listed(token, appId, mine), [
            "bbbbbbbb",
          ])
          assert.deepStrictEqual(yield* listed(token, appId, theirs), [])
          // A name that looks like an ID is still a name.
          assert.deepStrictEqual(
            yield* listed(token, relayId, "f".repeat(40)),
            ["eeeeeeee"]
          )
          // An ID none has now: one deleted since.
          assert.deepStrictEqual(yield* listed(token, relayId, gone), [
            "99999999",
          ])
          // Among an App's while its Relay doesn't know them all, a volume
          // not found isn't taken for one deleted.
          relay.volumesReady = false
          const unsure = yield* askCliApi(
            `/backups?instance=${appId}&volume=${gone}`,
            { token }
          )
          assert.strictEqual(unsure.status, 409, unsure.text)
        }),
      60_000
    )
  })
})
