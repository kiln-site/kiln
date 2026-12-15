import { randomUUID } from "node:crypto"

import { assert, layer } from "@effect/vitest"
import { Effect } from "effect"
import { afterAll, vi } from "vite-plus/test"

import {
  addInstanceGroupMemberEffect,
  createInstanceGroupEffect,
} from "@/effect/instance-groups"
import { InstanceDirectory } from "@/effect/instance-ids"
import { createAppRecordEffect } from "@/effect/managed-apps"
import { disposeAppRuntime } from "@/effect/runtime"
import type { AccessPermission } from "@/lib/permissions"
import { askCliApi, insertCliCredential } from "@/test/cli-api"
import { TestDatabase, describeMysql, resetDatabase } from "@/test/database"
import { insertGrant, insertRelay, insertRows, insertUser } from "@/test/seed"

vi.hoisted(() => vi.stubEnv("BETTER_AUTH_SECRETS", `1:${"x".repeat(32)}`))
vi.mock("@/lib/realtime-source.server", () => ({
  publishRealtimeChange: () => undefined,
}))
afterAll(() => disposeAppRuntime())

// Groups people make by hand: an instance is in one group at most, a group
// left with no members goes, and grouping an instance takes the permission
// renaming it does.

const relayId = "1".repeat(12)
const old = "9".repeat(12)
const [web, api, docs] = ["a".repeat(12), "b".repeat(12), "c".repeat(12)]

// Bob's three Apps, the first alone in a group of his; alice is granted
// `permissions` on the Relay, and linked a CLI.
const seed = (permissions: ReadonlyArray<AccessPermission>) =>
  Effect.gen(function* () {
    yield* resetDatabase
    yield* insertRelay(relayId, { enabled: 1 })
    yield* insertUser("alice", {
      emailVerifiedAt: new Date(Date.UTC(2026, 0, 1)),
    })
    yield* insertUser("bob")
    const grant = randomUUID()
    yield* insertGrant({
      id: grant,
      relayId,
      resourceId: relayId,
      resourceType: "relay",
      state: "active",
      userId: "alice",
    })
    yield* insertRows(
      "access_selection",
      permissions.map((permission) => ({
        access_id: grant,
        selection_kind: "permission",
        selection_key: permission,
      }))
    )
    const directory = yield* InstanceDirectory
    yield* directory.claim("relay", relayId, relayId)
    for (const [appId, name] of [
      [web, "Web"],
      [api, "API"],
      [docs, "Docs"],
    ] as const) {
      yield* directory.claim("app", appId, relayId)
      yield* createAppRecordEffect({ appId, createdBy: "bob", name, relayId })
    }
    yield* createInstanceGroupEffect({ createdBy: "bob", id: old, name: "Old" })
    yield* addInstanceGroupMemberEffect(old, {
      instanceId: web,
      kind: "app",
      relayId,
    })
    return (yield* insertCliCredential("alice")).token
  })

// Each group alice sees, by name, with its members' IDs.
const groupsOf = (token: string) =>
  Effect.map(askCliApi("/groups", { token }), (answer) =>
    Object.fromEntries(
      (
        answer.body as {
          groups: Array<{ name: string; members: Array<{ id: string }> }>
        }
      ).groups.map((group) => [
        group.name,
        group.members.map((member) => member.id).sort(),
      ])
    )
  )

const create = (token: string, members: Array<string>, key = randomUUID()) =>
  askCliApi("/groups", {
    token,
    method: "POST",
    body: { idempotencyKey: key, members, name: "Shop" },
  })

describeMysql("changing groups over the CLI API", () => {
  layer(TestDatabase)((it) => {
    it.effect(
      "moves an instance out of its group, which goes with its last member",
      () =>
        Effect.gen(function* () {
          const token = yield* seed(["app.read", "app.manage"])
          const made = yield* create(token, [web, api])
          assert.strictEqual(made.status, 200, made.text)
          assert.deepStrictEqual(yield* groupsOf(token), {
            Shop: [web, api].sort(),
          })
        }),
      60_000
    )

    it.effect(
      "makes one group of a request sent twice",
      () =>
        Effect.gen(function* () {
          const token = yield* seed(["app.read", "app.manage"])
          const key = randomUUID()
          const first = yield* create(token, [api, docs], key)
          const again = yield* create(token, [api, docs], key)
          assert.strictEqual(again.status, 200, again.text)
          assert.strictEqual(again.body?.id, first.body?.id)
          assert.deepStrictEqual(yield* groupsOf(token), {
            Old: [web],
            Shop: [api, docs].sort(),
          })
        }),
      60_000
    )

    it.effect(
      "adds, splits off, renames and removes members",
      () =>
        Effect.gen(function* () {
          const token = yield* seed(["app.read", "app.manage"])
          const added = yield* askCliApi(`/groups/${old}/members`, {
            token,
            method: "POST",
            body: { members: [api, docs] },
          })
          assert.strictEqual(added.status, 200, added.text)

          const split = yield* askCliApi(`/groups/${old}/split`, {
            token,
            method: "POST",
            body: {
              idempotencyKey: randomUUID(),
              members: [docs],
              name: "Side",
            },
          })
          assert.strictEqual(split.status, 200, split.text)
          assert.strictEqual(split.body?.ended, false)

          const renamed = yield* askCliApi(`/groups/${old}/rename`, {
            token,
            method: "POST",
            body: { name: "Shop" },
          })
          assert.strictEqual(renamed.status, 200, renamed.text)
          assert.deepStrictEqual(yield* groupsOf(token), {
            Shop: [web, api].sort(),
            Side: [docs],
          })

          for (const [member, ended] of [
            [api, false],
            [web, true],
          ] as const) {
            const removed = yield* askCliApi(
              `/groups/${old}/members/${member}`,
              { token, method: "DELETE" }
            )
            assert.strictEqual(removed.status, 200, removed.text)
            assert.strictEqual(removed.body?.ended, ended)
          }
          assert.deepStrictEqual(yield* groupsOf(token), { Side: [docs] })
        }),
      60_000
    )

    it.effect(
      "groups nothing for someone who may only read the instances",
      () =>
        Effect.gen(function* () {
          const token = yield* seed(["app.read"])
          const made = yield* create(token, [api, docs])
          assert.isAtLeast(made.status, 400, made.text)
          const added = yield* askCliApi(`/groups/${old}/members`, {
            token,
            method: "POST",
            body: { members: [api] },
          })
          assert.isAtLeast(added.status, 400, added.text)
          assert.deepStrictEqual(yield* groupsOf(token), { Old: [web] })
        }),
      60_000
    )
  })
})
