import { expect, layer } from "@effect/vitest"
import { Effect } from "effect"
import { SqlClient } from "effect/sql"

import { databaseTableName } from "@/lib/database-config"
import {
  effectiveScopePermissions,
  loadResourceGrantsEffect,
  type ResourceScope,
} from "@/lib/resource-permissions"
import { TestDatabase, describeMysql, resetDatabase } from "@/test/database"
import {
  insertGrant,
  insertInstance,
  insertRelay,
  insertRows,
  insertWorkspace,
} from "@/test/seed"

const scope: ResourceScope = {
  relayId: "relay",
  resourceType: "instance",
  resourceId: "server",
}

describeMysql("effective resource authority", () => {
  layer(TestDatabase)((it) => {
    it.effect(
      "ignores a preset that belongs to a different scope than its grant",
      () =>
        Effect.gen(function* () {
          yield* resetDatabase
          yield* insertRelay("relay")
          yield* insertGrant({
            id: "server-access",
            userId: "user",
            relayId: "relay",
            resourceType: "instance",
            resourceId: "server",
          })
          yield* insertRows("permission_preset", {
            id: "other-preset",
            relay_id: "relay",
            resource_type: "instance",
            resource_id: "other",
            name: "Other",
            created_at: 0,
            updated_at: 0,
          })
          yield* insertRows("preset_selection", {
            preset_id: "other-preset",
            selection_kind: "permission",
            selection_key: "instance.delete",
          })
          yield* insertRows("access_preset", {
            id: "assignment",
            access_id: "server-access",
            preset_id: "other-preset",
            created_at: 0,
          })

          const grants = yield* loadResourceGrantsEffect("user", "relay")
          expect(effectiveScopePermissions(grants, scope).size).toBe(0)
        })
    )

    it.effect(
      "preserves owner authority without an access assignment and loads only active assignments",
      () =>
        Effect.gen(function* () {
          yield* resetDatabase
          yield* insertRelay("relay")
          yield* insertInstance("relay", "server", { owner_id: "owner" })
          yield* insertInstance("relay", "other")
          // Inactive assignments, one of them Relay-wide, grant nothing.
          for (const [state, resourceType, resourceId] of [
            ["pending", "instance", "other"],
            ["revoked", "relay", "relay"],
          ] as const) {
            yield* insertGrant({
              id: `${state}-access`,
              userId: "owner",
              relayId: "relay",
              resourceType,
              resourceId,
              state,
            })
            yield* insertRows("access_selection", {
              access_id: `${state}-access`,
              selection_kind: "collection",
              selection_key: "all",
            })
          }

          const grants = yield* loadResourceGrantsEffect("owner", "relay")

          expect(grants.map((grant) => grant.source)).toEqual(["owner"])
          expect(
            effectiveScopePermissions(grants, scope).has("instance.delete")
          ).toBe(true)
          expect(
            effectiveScopePermissions(grants, { ...scope, resourceId: "other" })
              .size
          ).toBe(0)
        })
    )

    it.effect(
      "limits everyone on a workspace's Relays by its role and its status",
      () =>
        Effect.gen(function* () {
          yield* resetDatabase
          const workspaceId = yield* insertWorkspace([
            { role: "operator", userId: "operator" },
            { role: "owner", state: "invited", userId: "invited" },
          ])
          yield* insertRelay("relay", {
            created_by: "creator",
            workspace_id: workspaceId,
          })
          yield* insertRelay("elsewhere")
          yield* insertInstance("relay", "server")
          yield* insertGrant({
            id: "guest-access",
            userId: "guest",
            relayId: "relay",
            resourceType: "instance",
            resourceId: "server",
          })
          yield* insertRows("access_selection", {
            access_id: "guest-access",
            selection_kind: "collection",
            selection_key: "all",
          })
          const sql = yield* SqlClient.SqlClient
          const workspace = sql(databaseTableName("workspace"))
          const held = Effect.fnUntraced(function* (userId: string) {
            const grants = yield* loadResourceGrantsEffect(userId)
            return {
              relays: [...new Set(grants.map(({ relayId }) => relayId))],
              may: effectiveScopePermissions(grants, scope),
            }
          })

          const operator = yield* held("operator")
          expect(operator.relays).toEqual(["relay"])
          expect(operator.may.has("instance.files.write")).toBe(true)
          expect(operator.may.has("instance.delete")).toBe(false)
          expect(operator.may.has("access.manage")).toBe(false)
          // An invitation gives nothing until it's accepted.
          expect((yield* held("invited")).relays).toEqual([])

          yield* sql`UPDATE ${workspace} SET status = 'read_only'`
          for (const person of ["operator", "creator", "guest"]) {
            const { may } = yield* held(person)
            expect(may.has("instance.read"), person).toBe(true)
            expect(may.has("instance.files.write"), person).toBe(false)
            expect(may.has("instance.create"), person).toBe(false)
          }

          yield* sql`UPDATE ${workspace} SET status = 'locked'`
          for (const person of ["operator", "creator", "guest"])
            expect((yield* held(person)).relays, person).toEqual([])
        })
    )
  })
})
