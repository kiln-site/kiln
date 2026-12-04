import { randomUUID } from "node:crypto"

import { assert, layer } from "@effect/vitest"
import { Effect } from "effect"
import { vi } from "vite-plus/test"

import type { AuthenticatedUser } from "@/lib/auth-session"
import { getActivityForUser } from "@/server/activity-data.server"
import { TestDatabase, describeMysql, resetDatabase } from "@/test/database"
import {
  insertGrant,
  insertInstance,
  insertRelay,
  insertRows,
  insertUser,
} from "@/test/seed"

// The Relay is the external system: every Relay returns the same audit log
// and has no live snapshot, so names come from Hearth's instance rows.
const relayRpc = vi.hoisted(() => vi.fn())
vi.mock("@/lib/relay-connection", () => ({ relayRpc }))

const user = {
  id: "viewer",
  email: "viewer@example.test",
  emailVerified: true,
  emailVerifiedAt: "2026-01-01T00:00:00.000Z",
  isDevelopmentBypass: false,
  name: "Viewer",
  role: "user",
  twoFactorEnabled: false,
} satisfies AuthenticatedUser

const records = [
  {
    id: "relay-event",
    details: { operation: "relay.rename", subject: "relay-actor" },
  },
  {
    id: "server-a-event",
    details: {
      instanceId: "server-a",
      operation: "instance.rename",
      subject: "actor-a",
    },
  },
  {
    id: "server-b-event",
    details: {
      instanceId: "server-b",
      operation: "instance.rename",
      subject: "actor-b",
    },
  },
].map((record) => ({
  ...record,
  event: "control.mutation",
  clientId: null,
  requestId: null,
  occurredAt: 1,
}))

interface TestGrant {
  permissions: ReadonlyArray<string>
  resourceType?: "relay" | "instance" | "database"
  resourceId?: string
  relayId?: string
}

const seed = (grants: ReadonlyArray<TestGrant>) =>
  Effect.gen(function* () {
    yield* resetDatabase
    relayRpc.mockReset()
    relayRpc.mockImplementation(async (_relay, operation) => {
      if (operation === "relay.audit.list") return records
      throw new Error("Snapshot unavailable")
    })
    yield* insertRelay("relay-a", { name: "Relay A" })
    yield* insertRelay("relay-b", { name: "Relay B" })
    for (const id of ["server-a", "server-b"]) {
      yield* insertInstance("relay-a", id, { display_name: id })
    }
    for (const id of ["relay-actor", "actor-a", "actor-b"]) {
      yield* insertUser(id)
    }
    for (const grant of grants) {
      const id = randomUUID()
      const relayId = grant.relayId ?? "relay-a"
      yield* insertGrant({
        id,
        userId: user.id,
        relayId,
        resourceType: grant.resourceType ?? "relay",
        resourceId: grant.resourceId ?? relayId,
      })
      yield* insertRows(
        "access_selection",
        grant.permissions.map((key) => ({
          access_id: id,
          selection_kind: "permission",
          selection_key: key,
        }))
      )
    }
  })

const activityFor = (
  viewer: AuthenticatedUser,
  query: { limit?: number } = {}
) => Effect.promise(() => getActivityForUser(viewer, query))

// Hearth's own record of a change it owns, as an operation that Activity
// names writes it once it succeeds.
const hearthRecord = (row: {
  readonly id: string
  readonly action?: string
  readonly activity?: boolean
  readonly occurredAt?: number
  readonly operationId?: string
  readonly relayId?: string
  readonly targetId: string
  readonly targetKind: "instance" | "app" | "database"
}) =>
  insertRows("audit_event", {
    id: row.id,
    occurred_at: row.occurredAt ?? 2,
    finished_at: row.occurredAt ?? 2,
    actor_kind: "user",
    actor_user_id: "actor-a",
    action: row.action ?? "instance.port.add",
    target_kind: row.targetKind,
    target_id: row.targetId,
    relay_id: row.relayId ?? "relay-a",
    operation_id: row.operationId ?? row.id,
    outcome: "succeeded",
    activity: row.activity ?? true,
  })

const hearthIds = (entries: ReadonlyArray<{ id: string }>) =>
  entries.flatMap(({ id }) => {
    const [, source, record] = id.split(":")
    return source === "hearth" ? [record] : []
  })

describeMysql("Activity permission boundary", () => {
  layer(TestDatabase)((it) => {
    it.effect("limits records and actors for a child instance reader", () =>
      Effect.gen(function* () {
        yield* seed([
          {
            permissions: ["instance.read"],
            resourceType: "instance",
            resourceId: "server-a",
          },
        ])

        const result = yield* activityFor(user)

        assert.deepEqual(
          result.entries.map((entry) => entry.id),
          ["relay-a:server-a-event"]
        )
        assert.deepEqual(
          result.entries.map((entry) => entry.actor.email),
          ["actor-a@example.test"]
        )
        assert.deepEqual(
          result.relays.map((relay) => relay.id),
          ["relay-a"]
        )
      })
    )

    it.effect(
      "does not carry Relay audit authority into another Relay with a child grant",
      () =>
        Effect.gen(function* () {
          yield* seed([
            { permissions: ["relay.audit.read"] },
            {
              permissions: ["instance.read"],
              resourceType: "instance",
              resourceId: "server-a",
              relayId: "relay-b",
            },
          ])

          const result = yield* activityFor(user)

          assert.deepEqual(
            result.entries.map((entry) => entry.id),
            [
              "relay-a:relay-event",
              "relay-a:server-a-event",
              "relay-a:server-b-event",
              "relay-b:server-a-event",
            ]
          )
        })
    )

    it.effect(
      "shows Hearth's records of a change only to whoever its Relay's records of it would show",
      () =>
        Effect.gen(function* () {
          const seedHearth = (grants: ReadonlyArray<TestGrant>) =>
            Effect.gen(function* () {
              yield* seed(grants)
              yield* hearthRecord({
                id: "server-a-port",
                targetKind: "instance",
                targetId: "server-a",
              })
              yield* hearthRecord({
                id: "server-b-port",
                targetKind: "instance",
                targetId: "server-b",
              })
              yield* hearthRecord({
                id: "app-port",
                targetKind: "app",
                targetId: "app-a",
              })
              yield* hearthRecord({
                action: "instance.limits.update",
                id: "database-limits",
                targetKind: "database",
                targetId: "database-a",
              })
              yield* hearthRecord({
                id: "other-relay-port",
                relayId: "relay-b",
                targetKind: "instance",
                targetId: "server-a",
              })
            })

          // One game server: its records alone, on its Relay alone.
          yield* seedHearth([
            {
              permissions: ["instance.read"],
              resourceType: "instance",
              resourceId: "server-a",
            },
          ])
          assert.deepEqual(hearthIds((yield* activityFor(user)).entries), [
            "server-a-port",
          ])

          // Every game server on a Relay: theirs, not an App's or a
          // database's, which only its Relay's audit shows.
          yield* seedHearth([{ permissions: ["instance.read"] }])
          assert.deepEqual(
            hearthIds((yield* activityFor(user)).entries).sort(),
            ["server-a-port", "server-b-port"]
          )

          // Its Relay's audit: everything on that Relay, and nothing on
          // another it holds only a game server's grant on.
          yield* seedHearth([
            { permissions: ["relay.audit.read"] },
            {
              permissions: ["instance.read"],
              resourceType: "instance",
              resourceId: "server-b",
              relayId: "relay-b",
            },
          ])
          assert.deepEqual(
            hearthIds((yield* activityFor(user)).entries).sort(),
            ["app-port", "database-limits", "server-a-port", "server-b-port"]
          )

          // A database's grant alone shows none of them.
          yield* seedHearth([
            {
              permissions: ["database.read"],
              resourceType: "database",
              resourceId: "database-a",
            },
          ])
          assert.deepEqual(hearthIds((yield* activityFor(user)).entries), [])
        })
    )

    it.effect(
      "shows a change Hearth recorded once, in place of the Relay records of the requests it sent",
      () =>
        Effect.gen(function* () {
          yield* seed([{ permissions: ["relay.audit.read"] }])
          // An App's port saved in Hearth and told to its Relay; another
          // saved while its Relay couldn't be told; and one recorded before
          // Hearth's records stood for changes, shown by its Relay's.
          yield* hearthRecord({
            id: "told-port",
            operationId: "told-run",
            targetKind: "app",
            targetId: "app-a",
          })
          yield* hearthRecord({
            id: "untold-port",
            targetKind: "app",
            targetId: "app-a",
          })
          yield* hearthRecord({
            activity: false,
            id: "earlier-port",
            occurredAt: 1,
            targetKind: "app",
            targetId: "app-a",
          })
          relayRpc.mockImplementation(async (relay, operation) => {
            if (operation !== "relay.audit.list") {
              throw new Error("Snapshot unavailable")
            }
            if (relay.id !== "relay-a") return []
            return [
              {
                id: "volumes-for-told-port",
                details: {
                  appId: "app-a",
                  hearthOperation: "instance.port.add",
                  hearthOperationId: "told-run",
                  operation: "app.volumes.write",
                  subject: "actor-a",
                },
              },
              {
                id: "volumes-for-earlier-port",
                details: {
                  appId: "app-a",
                  operation: "app.volumes.write",
                  subject: "actor-a",
                },
              },
            ].map((record) => ({
              ...record,
              clientId: null,
              event: "control.mutation",
              occurredAt: 1,
              requestId: null,
            }))
          })

          const { entries } = yield* activityFor(user)

          assert.deepEqual(
            entries.map((entry) => [entry.id, entry.target?.id]),
            [
              ["relay-a:hearth:untold-port", "app-a"],
              ["relay-a:hearth:told-port", "app-a"],
              ["relay-a:volumes-for-earlier-port", "app-a"],
            ]
          )
        })
    )

    it.effect(
      "leaves out of each source what's older than where the other was cut short",
      () =>
        Effect.gen(function* () {
          yield* seed([{ permissions: ["relay.audit.read"] }])
          for (const occurredAt of [30, 20, 10]) {
            yield* hearthRecord({
              id: `hearth-${occurredAt}`,
              occurredAt,
              targetKind: "instance",
              targetId: "server-a",
            })
          }
          relayRpc.mockImplementation(async (relay, operation, query) => {
            if (operation !== "relay.audit.list") {
              throw new Error("Snapshot unavailable")
            }
            if (relay.id !== "relay-a") return []
            return [25, 15, 5]
              .map((occurredAt) => ({
                id: `relay-${occurredAt}`,
                clientId: null,
                details: {
                  instanceId: "server-b",
                  operation: "instance.rename",
                },
                event: "control.mutation",
                occurredAt,
                requestId: null,
              }))
              .slice(0, (query as { limit: number }).limit)
          })

          // Two of each, newest first: Hearth's stop at 20 and the Relay's
          // at 15, so nothing older than 20 can be told complete.
          const { entries, truncatedRelayIds } = yield* activityFor(user, {
            limit: 2,
          })

          assert.deepEqual(
            entries.map((entry) => entry.id),
            [
              "relay-a:hearth:hearth-30",
              "relay-a:relay-25",
              "relay-a:hearth:hearth-20",
            ]
          )
          assert.deepEqual(truncatedRelayIds, ["relay-a"])
        })
    )
  })
})
