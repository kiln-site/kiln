import { assert, layer } from "@effect/vitest"
import { Effect } from "effect"

import {
  changeMemberEffect,
  deleteWorkspaceEffect,
  provisionWorkspaceEffect,
  removeMemberEffect,
} from "@/effect/workspace-changes"
import type { AuthenticatedUser } from "@/lib/auth-session"
import { loadResourceGrantsEffect } from "@/lib/resource-permissions"
import { TestDatabase, describeMysql, resetDatabase } from "@/test/database"
import {
  insertGrant,
  insertInstance,
  insertRelay,
  insertRows,
  insertUser,
  insertWorkspace,
  selectRows,
} from "@/test/seed"

const person = (id: string) =>
  ({
    email: `${id}@example.test`,
    id,
    isDevelopmentBypass: false,
    name: id,
    role: "user",
    status: "enabled",
  }) as AuthenticatedUser

describeMysql("workspace IDs", () => {
  layer(TestDatabase)((it) => {
    it.effect("never gives a deleted workspace's to anything else", () =>
      Effect.gen(function* () {
        yield* resetDatabase
        yield* insertUser("owner")
        const make = (id: string, ref: string) =>
          provisionWorkspaceEffect(id, { email: "owner@example.test", ref })
        yield* make("a7c39f204bd1", "cus_1")
        yield* deleteWorkspaceEffect("a7c39f204bd1", person("owner"))

        assert.strictEqual(
          (yield* Effect.exit(make("a7c39f204bd1", "cus_2")))._tag,
          "Failure"
        )
        assert.deepStrictEqual(yield* selectRows("workspace"), [])
        const reserved = yield* selectRows<{ id: string; kind: string }>(
          "instance_id"
        )
        assert.deepStrictEqual(
          reserved.map(({ id, kind }) => ({ id, kind })),
          [{ id: "a7c39f204bd1", kind: "workspace" }]
        )
      })
    )
  })
})

describeMysql("workspace people", () => {
  layer(TestDatabase)((it) => {
    it.effect("leaves someone removed with nothing on its Relays", () =>
      Effect.gen(function* () {
        yield* resetDatabase
        yield* insertUser("owner")
        yield* insertUser("leaver")
        const workspaceId = yield* insertWorkspace([
          { role: "owner", userId: "owner" },
          { role: "administrator", userId: "leaver" },
        ])
        // Every way of holding something there: a Relay they added, a game
        // server they own, and access of their own.
        yield* insertRelay("added", {
          created_by: "leaver",
          workspace_id: workspaceId,
        })
        yield* insertRelay("shared", { workspace_id: workspaceId })
        yield* insertInstance("shared", "server", { owner_id: "leaver" })
        yield* insertGrant({
          id: "own-access",
          userId: "leaver",
          relayId: "shared",
          resourceType: "relay",
          resourceId: "shared",
        })
        yield* insertRows("access_selection", {
          access_id: "own-access",
          selection_kind: "collection",
          selection_key: "all",
        })
        // Another workspace's Relay stays theirs.
        yield* insertRelay("elsewhere", { created_by: "leaver" })

        yield* removeMemberEffect(workspaceId, person("owner"), "leaver")

        const left = yield* loadResourceGrantsEffect("leaver")
        assert.deepStrictEqual(
          left.map(({ relayId }) => relayId),
          ["elsewhere"]
        )
        const taken = yield* loadResourceGrantsEffect("owner")
        assert.includeMembers(
          taken.map(({ id }) => id),
          ["owner:relay:added", "owner:instance:server"]
        )
      })
    )

    it.effect("keeps administrators from taking a workspace over", () =>
      Effect.gen(function* () {
        yield* resetDatabase
        for (const id of ["owner", "administrator", "outsider"])
          yield* insertUser(id)
        const workspaceId = yield* insertWorkspace([
          { role: "owner", userId: "owner" },
          { role: "administrator", userId: "administrator" },
        ])
        const change = (
          actor: string,
          userId: string,
          role: "observer" | "owner"
        ) =>
          Effect.exit(
            changeMemberEffect(workspaceId, person(actor), { role, userId })
          )
        for (const [actor, userId, role] of [
          ["administrator", "administrator", "owner"],
          ["administrator", "owner", "observer"],
          ["outsider", "administrator", "observer"],
          // The only owner can't leave it without one.
          ["owner", "owner", "observer"],
        ] as const)
          assert.strictEqual(
            (yield* change(actor, userId, role))._tag,
            "Failure",
            `${actor} making ${userId} ${role}`
          )
      })
    )
  })
})
