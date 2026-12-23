import { randomUUID } from "node:crypto"

import { assert, layer } from "@effect/vitest"
import { Effect } from "effect"
import { afterAll, vi } from "vite-plus/test"

import { InstanceDirectory } from "@/effect/instance-ids"
import { createAppRecordEffect } from "@/effect/managed-apps"
import {
  openAppRegistryLoginsEffect,
  saveAppRegistryLoginsEffect,
} from "@/effect/registry-logins"
import { disposeAppRuntime } from "@/effect/runtime"
import { askCliApi, insertCliCredential } from "@/test/cli-api"
import { TestDatabase, describeMysql, resetDatabase } from "@/test/database"
import { insertGrant, insertRelay, insertRows, insertUser } from "@/test/seed"

vi.hoisted(() => vi.stubEnv("BETTER_AUTH_SECRETS", `1:${"x".repeat(32)}`))
afterAll(() => disposeAppRuntime())

// A registry's password is sent once to be saved. No answer carries it, a
// refusal of it least of all, and changing the rest of a login keeps it.

const relayId = "1".repeat(12)
const app = "a".repeat(12)
const password = "kiln-marker-7f3a"

// Alice manages the Apps on a Relay, and linked a CLI.
const seed = Effect.gen(function* () {
  yield* resetDatabase
  yield* insertRelay(relayId, { enabled: 1 })
  yield* insertUser("alice", {
    emailVerifiedAt: new Date(Date.UTC(2026, 0, 1)),
  })
  const grant = randomUUID()
  yield* insertGrant({
    id: grant,
    relayId,
    resourceId: relayId,
    resourceType: "relay",
    state: "active",
    userId: "alice",
  })
  yield* insertRows("access_selection", [
    {
      access_id: grant,
      selection_kind: "permission",
      selection_key: "app.manage",
    },
  ])
  const directory = yield* InstanceDirectory
  yield* directory.claim("relay", relayId, relayId)
  yield* directory.claim("app", app, relayId)
  yield* createAppRecordEffect({
    appId: app,
    createdBy: "alice",
    name: "Site",
    relayId,
  })
  return (yield* insertCliCredential("alice")).token
})

describeMysql("registry logins over the CLI API", () => {
  layer(TestDatabase)((it) => {
    it.effect(
      "never answers a password, and keeps it when the rest changes",
      () =>
        Effect.gen(function* () {
          const token = yield* seed
          const login = {
            registry: "ghcr.io",
            relays: [relayId],
            username: "octocat",
          }
          const refused = yield* askCliApi("/registry-logins", {
            body: { ...login, password: `${password}\0` },
            method: "POST",
            token,
          })
          assert.strictEqual(refused.status, 400, refused.text)
          const mistyped = yield* askCliApi("/registry-logins", {
            body: { ...login, password: [password] },
            method: "POST",
            token,
          })
          assert.strictEqual(mistyped.status, 400, mistyped.text)
          const saved = yield* askCliApi("/registry-logins", {
            body: { ...login, password },
            method: "POST",
            token,
          })
          assert.strictEqual(saved.status, 200, saved.text)
          const id = String(saved.body?.id)
          yield* saveAppRegistryLoginsEffect(relayId, app, [id])
          const renamed = yield* askCliApi(`/registry-logins/${id}`, {
            body: { name: "Packages" },
            method: "PATCH",
            token,
          })
          assert.strictEqual(renamed.status, 200, renamed.text)
          const listed = yield* askCliApi("/registry-logins", { token })
          assert.deepStrictEqual(listed.body, {
            logins: [
              {
                apps: 1,
                canManage: true,
                id,
                name: "Packages",
                ...login,
              },
            ],
          })
          for (const answer of [refused, mistyped, saved, renamed, listed]) {
            assert.notInclude(answer.text, password)
          }
          const opened = yield* openAppRegistryLoginsEffect(relayId, [app])
          const [kept] = opened.get(app) ?? []
          assert.isDefined(kept)
          assert.strictEqual((yield* kept.login).password, password)
        }),
      60_000
    )
  })
})
