import { expect, layer } from "@effect/vitest"
import { Effect } from "effect"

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
  })
})
