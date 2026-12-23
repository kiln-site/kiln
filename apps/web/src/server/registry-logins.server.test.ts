import { randomUUID } from "node:crypto"

import { assert, layer } from "@effect/vitest"
import { Effect } from "effect"
import { afterAll, vi } from "vite-plus/test"

import {
  createAppRecordEffect,
  deleteAppRecordEffect,
} from "@/effect/managed-apps"
import {
  openAppRegistryLoginsEffect,
  registryLoginsForCopyEffect,
  updateRegistryLoginEffect,
} from "@/effect/registry-logins"
import { Database } from "@/effect/database"
import { disposeAppRuntime } from "@/effect/runtime"
import type { AuthenticatedUser } from "@/lib/auth-session"
import { databaseTable } from "@/lib/database-config"
import { deletePersistedRelayEffect } from "@/lib/relay-registry"
import type {
  CreateRegistryLogin,
  UpdateRegistryLogin,
} from "@/lib/registry-logins"
import { runOperation } from "@/operations/operation"
import { TestDatabase, describeMysql, resetDatabase } from "@/test/database"
import {
  insertGrant,
  insertRelay,
  insertRows,
  insertUser,
  selectRows,
} from "@/test/seed"
import { changeAppConfig } from "./app-access"
import {
  appRegistryLoginsFor,
  createRegistryLogin,
  deleteRegistryLogin,
  listRegistryLoginsFor,
  updateRegistryLogin,
} from "./registry-logins.server"

vi.stubEnv("BETTER_AUTH_SECRETS", `1:${"x".repeat(32)}`)
vi.mock("@/lib/realtime-source.server", () => ({
  publishRealtimeChange: () => undefined,
}))
afterAll(() => disposeAppRuntime())

const relayOne = "1".repeat(12)
const relayTwo = "2".repeat(12)
const app = "a".repeat(12)
const otherApp = "b".repeat(12)
const secret = "ghp_the-secret-token"

const person = (
  id: string,
  role: AuthenticatedUser["role"] = "user"
): AuthenticatedUser => ({
  email: `${id}@example.test`,
  emailVerified: true,
  emailVerifiedAt: "2026-01-01T00:00:00.000Z",
  id,
  isDevelopmentBypass: false,
  name: id,
  role,
  status: "enabled",
  twoFactorEnabled: false,
})
const admin = person("root", "admin")

// Managing every App on a Relay, as a grant on the Relay gives.
const managesApps = (userId: string, relayId: string) =>
  Effect.gen(function* () {
    const id = randomUUID()
    yield* insertGrant({
      id,
      relayId,
      resourceId: relayId,
      resourceType: "relay",
      userId,
    })
    yield* insertRows("access_selection", {
      access_id: id,
      selection_key: "app.manage",
      selection_kind: "permission",
    })
  })

// Alice and bob manage the Apps on the first Relay, alice those on the
// second too, and carol only owns an App on the first.
const seed = Effect.gen(function* () {
  yield* resetDatabase
  yield* insertRelay(relayOne, { enabled: 1 })
  yield* insertRelay(relayTwo, { enabled: 1 })
  for (const id of ["root", "alice", "bob", "carol"]) yield* insertUser(id)
  yield* managesApps("alice", relayOne)
  yield* managesApps("alice", relayTwo)
  yield* managesApps("bob", relayOne)
  yield* createAppRecordEffect({
    appId: app,
    createdBy: "carol",
    name: "Site",
    relayId: relayOne,
  })
})

const add = (
  input: Partial<CreateRegistryLogin> = {},
  user = person("alice")
) =>
  runOperation(
    createRegistryLogin,
    {
      name: "GitHub",
      password: secret,
      registry: "ghcr.io",
      relays: [relayOne],
      username: "acme",
      ...input,
    },
    { user }
  ).pipe(Effect.map(({ id }) => id))

const change = (input: UpdateRegistryLogin, user = person("alice")) =>
  runOperation(updateRegistryLogin, input, { user })

const pick = (
  registryLogins: ReadonlyArray<string>,
  user = person("alice"),
  appId = app
) =>
  runOperation(
    changeAppConfig,
    { appId, config: {}, registryLogins, relayId: relayOne },
    { user }
  )

// What the App's next deployment is sent.
const sent = Effect.gen(function* () {
  const opened = yield* openAppRegistryLoginsEffect(relayOne, [app])
  return yield* Effect.all((opened.get(app) ?? []).map(({ login }) => login))
})

describeMysql("Registry logins", () => {
  layer(TestDatabase)((it) => {
    it.effect("are offered only where whoever adds them manages Apps", () =>
      Effect.gen(function* () {
        yield* seed
        const elsewhere = yield* Effect.exit(
          add({ relays: [relayOne, relayTwo] }, person("bob"))
        )
        const everywhere = yield* Effect.exit(add({ relays: "all" }))
        const owner = yield* Effect.exit(add({}, person("carol")))
        assert.isTrue(elsewhere._tag === "Failure")
        assert.isTrue(everywhere._tag === "Failure")
        assert.isTrue(owner._tag === "Failure")
        assert.lengthOf(yield* selectRows("registry_login"), 0)
        yield* add({ relays: "all" }, admin)
        assert.lengthOf(yield* selectRows("registry_login"), 1)
      })
    )

    it.effect("never give back a password, or change for just anyone", () =>
      Effect.gen(function* () {
        yield* seed
        const id = yield* add({ relays: [relayOne, relayTwo] })
        yield* pick([id])

        const mine = yield* listRegistryLoginsFor(person("alice"))
        const theirs = yield* listRegistryLoginsFor(person("bob"))
        assert.notInclude(JSON.stringify([mine, theirs]), secret)
        assert.notInclude(
          JSON.stringify(yield* selectRows("registry_login")),
          secret
        )
        assert.deepInclude(mine[0], {
          appCount: 1,
          canManage: true,
          relayIds: [relayOne, relayTwo],
        })
        // Bob may use it, and hears of no Relay but his own.
        assert.deepInclude(theirs[0], {
          canManage: false,
          relayIds: [relayOne],
        })
        assert.lengthOf(yield* listRegistryLoginsFor(person("carol")), 0)

        const changed = yield* Effect.exit(
          change(
            { id, name: "Mine", relays: [relayOne], username: "acme" },
            person("bob")
          )
        )
        const deleted = yield* Effect.exit(
          runOperation(deleteRegistryLogin, { id }, { user: person("bob") })
        )
        assert.isTrue(changed._tag === "Failure")
        assert.isTrue(deleted._tag === "Failure")
        assert.lengthOf(yield* sent, 1)
      })
    )

    it.effect("are out of reach once whoever added them loses a Relay", () =>
      Effect.gen(function* () {
        yield* seed
        const id = yield* add({ relays: [relayOne, relayTwo] })
        yield* pick([id])
        const database = yield* Database
        yield* database.execute(
          "revoke",
          `UPDATE ${databaseTable("access_grant")} SET state = 'revoked'
            WHERE user_id = ? AND relay_id = ?`,
          ["alice", relayOne]
        )
        const rotated = { id, name: "GitHub", username: "acme" }
        yield* change(
          { ...rotated, password: "new", relays: [relayOne, relayTwo] },
          admin
        )

        // Keeping it for only her own Relay would hand her the new password.
        const taken = yield* Effect.exit(
          change({ ...rotated, relays: [relayTwo] })
        )
        const deleted = yield* Effect.exit(
          runOperation(deleteRegistryLogin, { id }, { user: person("alice") })
        )
        assert.isTrue(taken._tag === "Failure")
        assert.isTrue(deleted._tag === "Failure")
        assert.deepInclude((yield* listRegistryLoginsFor(person("alice")))[0], {
          canManage: false,
          relayIds: [relayTwo],
        })
        assert.strictEqual((yield* sent)[0]?.password, "new")

        // Nor once no Relay is left that she'd have to manage.
        yield* deletePersistedRelayEffect(relayOne)
        yield* insertRelay(relayOne, { enabled: 1 })
        yield* deletePersistedRelayEffect(relayTwo)
        yield* managesApps("alice", relayOne)
        const orphan = yield* Effect.exit(change({ id, relays: [relayOne] }))
        assert.isTrue(orphan._tag === "Failure")
      })
    )

    it.effect("change only as named, from what is saved by then", () =>
      Effect.gen(function* () {
        yield* seed
        const id = yield* add({ relays: [relayOne, relayTwo] })
        yield* change({ id, relays: [relayOne] }, admin)
        yield* change({ id, password: "new" })
        const [login] = yield* listRegistryLoginsFor(admin)
        assert.deepInclude(login, {
          name: "GitHub",
          relayIds: [relayOne],
          username: "acme",
        })
        yield* pick([id])
        assert.strictEqual((yield* sent)[0]?.password, "new")
      })
    )

    it.effect("take no password meant for the Relays they had before", () =>
      Effect.gen(function* () {
        yield* seed
        const id = yield* add()
        const [seen] = yield* listRegistryLoginsFor(admin)
        yield* change({ id, relays: "all" }, admin)
        const stale = yield* Effect.exit(
          change({ id, password: "new", revision: seen!.revision }, admin)
        )
        assert.isTrue(stale._tag === "Failure")
        const [now] = yield* listRegistryLoginsFor(admin)
        yield* change({ id, password: "new", revision: now!.revision }, admin)
      })
    )

    it.effect("aren't changed on what whoever added them could do before", () =>
      Effect.gen(function* () {
        yield* seed
        const id = yield* add({ relays: [relayOne] })
        // An administrator moves it out of her reach as her change, checked
        // already, is about to run.
        const mine = yield* runOperation(
          {
            ...updateRegistryLogin,
            authorize: (args) =>
              updateRegistryLogin.authorize!(args).pipe(
                Effect.tap(() =>
                  updateRegistryLoginEffect({
                    id,
                    password: "new",
                    relays: "all",
                  })
                )
              ),
          },
          { id, relays: [relayTwo] },
          { user: person("alice") }
        ).pipe(Effect.exit)
        assert.isTrue(mine._tag === "Failure")
        assert.isTrue((yield* listRegistryLoginsFor(admin))[0]?.allRelays)
      })
    )

    it.effect("are picked for an App, one for each registry", () =>
      Effect.gen(function* () {
        yield* seed
        const github = yield* add()
        const second = yield* add({ name: "Other" })
        const hub = yield* add({ registry: "docker.io" })
        const elsewhere = yield* add({
          registry: "quay.io",
          relays: [relayTwo],
        })

        yield* pick([github, hub])
        assert.deepStrictEqual(yield* sent, [
          { password: secret, registry: "docker.io", username: "acme" },
          { password: secret, registry: "ghcr.io", username: "acme" },
        ])
        // Another for the same registry, or one its Relay isn't offered,
        // leaves what was picked.
        const twice = yield* Effect.exit(pick([github, second]))
        const unoffered = yield* Effect.exit(pick([github, elsewhere]))
        assert.isTrue(twice._tag === "Failure")
        assert.isTrue(unoffered._tag === "Failure")
        assert.lengthOf(yield* sent, 2)
      })
    )

    it.effect("aren't an App's owner's to pick or read", () =>
      Effect.gen(function* () {
        yield* seed
        const github = yield* add()
        yield* pick([github])
        const carol = person("carol")
        const read = yield* Effect.exit(
          Effect.tryPromise(() =>
            appRegistryLoginsFor(carol, { appId: app, relayId: relayOne })
          )
        )
        const dropped = yield* Effect.exit(pick([], carol))
        assert.isTrue(read._tag === "Failure")
        assert.isTrue(dropped._tag === "Failure")
        assert.lengthOf(yield* sent, 1)
      })
    )

    it.effect("stop being used where they're no longer offered", () =>
      Effect.gen(function* () {
        yield* seed
        const github = yield* add({ relays: [relayOne, relayTwo] })
        const hub = yield* add({ registry: "docker.io" })
        yield* pick([github, hub])
        yield* createAppRecordEffect({
          appId: otherApp,
          createdBy: "alice",
          name: "There",
          registryLogins: [github],
          relayId: relayTwo,
        })
        assert.deepStrictEqual(
          yield* change({
            id: github,
            name: "GitHub",
            relays: [relayTwo],
            username: "acme",
          }),
          { detached: 1 }
        )
        assert.deepStrictEqual(
          (yield* sent).map(({ registry }) => registry),
          ["docker.io"]
        )
        yield* runOperation(
          deleteRegistryLogin,
          { id: hub },
          { user: person("alice") }
        )
        assert.lengthOf(yield* sent, 0)
        // The App on the Relay it's still offered to keeps it.
        assert.deepStrictEqual(
          (yield* selectRows<{ app_id: string }>("app_registry_login")).map(
            ({ app_id }) => app_id
          ),
          [otherApp]
        )
      })
    )

    it.effect("ask for the password again with another username", () =>
      Effect.gen(function* () {
        yield* seed
        const id = yield* add()
        yield* pick([id])
        const kept = { id, name: "Renamed", relays: [relayOne] }
        const unasked = yield* Effect.exit(
          change({ ...kept, username: "someone" })
        )
        assert.isTrue(unasked._tag === "Failure")
        yield* change({ ...kept, username: "acme" })
        assert.strictEqual((yield* sent)[0]?.password, secret)
        yield* change({ ...kept, password: "new", username: "someone" })
        assert.deepStrictEqual(yield* sent, [
          { password: "new", registry: "ghcr.io", username: "someone" },
        ])
      })
    )

    it.effect("go with a copy only where its Relay's Apps may use them", () =>
      Effect.gen(function* () {
        yield* seed
        const both = yield* add({ relays: [relayOne, relayTwo] })
        const here = yield* add({ registry: "quay.io" })
        yield* pick([both, here])
        assert.deepStrictEqual(
          yield* registryLoginsForCopyEffect(app, relayTwo),
          [both]
        )
      })
    )

    it.effect("are forgotten with their App and their Relay", () =>
      Effect.gen(function* () {
        yield* seed
        const id = yield* add({ relays: [relayOne, relayTwo] })
        yield* pick([id])
        yield* createAppRecordEffect({
          appId: otherApp,
          createdBy: "alice",
          name: "There",
          registryLogins: [id],
          relayId: relayTwo,
        })
        yield* deleteAppRecordEffect(relayOne, app)
        yield* deletePersistedRelayEffect(relayTwo)
        assert.lengthOf(yield* selectRows("app_registry_login"), 0)
        assert.deepStrictEqual(
          (yield* selectRows<{ relay_id: string }>("registry_login_relay")).map(
            ({ relay_id }) => relay_id
          ),
          [relayOne]
        )
      })
    )

    it.effect("make no App when one named isn't offered to its Relay", () =>
      Effect.gen(function* () {
        yield* seed
        const id = yield* add({ relays: [relayTwo] })
        const made = yield* Effect.exit(
          createAppRecordEffect({
            appId: otherApp,
            createdBy: "alice",
            name: "Here",
            registryLogins: [id],
            relayId: relayOne,
          })
        )
        assert.isTrue(made._tag === "Failure")
        assert.lengthOf(yield* selectRows("app"), 1)
      })
    )
  })
})
