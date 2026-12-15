import { randomUUID } from "node:crypto"

import { assert, layer } from "@effect/vitest"
import { Effect } from "effect"
import { afterAll, vi } from "vite-plus/test"

import { Database } from "@/effect/database"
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
afterAll(() => disposeAppRuntime())

// A group's Brick is kept by the address it was installed from, which can
// carry a token; the CLI is told it without one. A group is shown only to
// someone who may read a member of it.

const relayId = "1".repeat(12)
const group = "9".repeat(12)
const app = "a".repeat(12)

// Bob's App, in a group a Brick made; alice may do what she's granted, and
// linked a CLI.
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
    yield* directory.claim("app", app, relayId)
    yield* createAppRecordEffect({
      appId: app,
      createdBy: "bob",
      name: "Stats",
      relayId,
    })
    yield* createInstanceGroupEffect({
      createdBy: "bob",
      id: group,
      name: "Stats",
    })
    yield* addInstanceGroupMemberEffect(group, {
      instanceId: app,
      kind: "app",
      relayId,
    })
    const database = yield* Database
    yield* database.execute(
      "test.groupBrick",
      `UPDATE kiln_instance_group SET brick_source = ? WHERE id = ?`,
      ["https://kiln:secret@bricks.test/stats.yml?token=secret#top", group]
    )
    return (yield* insertCliCredential("alice")).token
  })

describeMysql("groups over the CLI API", () => {
  layer(TestDatabase)((it) => {
    it.effect(
      "names a group's Brick without the credentials its address carries",
      () =>
        Effect.gen(function* () {
          const token = yield* seed(["app.read"])
          const listed = yield* askCliApi("/groups", { token })
          assert.strictEqual(listed.status, 200, listed.text)
          const info = yield* askCliApi(`/groups/${group}`, { token })
          assert.strictEqual(info.status, 200, info.text)
          for (const answer of [listed.text, info.text]) {
            assert.notInclude(answer, "secret")
          }
          assert.deepInclude(listed.body, {
            groups: [
              {
                id: group,
                name: "Stats",
                brick: "https://bricks.test/stats.yml",
                hidden: 0,
                members: [{ id: app, kind: "app", name: "Stats", relayId }],
              },
            ],
          })
          assert.strictEqual(info.body?.brick, "https://bricks.test/stats.yml")
        }),
      60_000
    )

    it.effect(
      "tells someone who may read no member nothing of the group",
      () =>
        Effect.gen(function* () {
          const token = yield* seed([])
          const listed = yield* askCliApi("/groups", { token })
          assert.deepStrictEqual(listed.body, { groups: [] })
          const info = yield* askCliApi(`/groups/${group}`, { token })
          assert.strictEqual(info.status, 404, info.text)
          assert.notInclude(info.text, "Stats")
        }),
      60_000
    )
  })
})
