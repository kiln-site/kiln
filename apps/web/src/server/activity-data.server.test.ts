import { randomUUID } from "node:crypto"

import { assert, layer } from "@effect/vitest"
import { relayAuditQuerySchema } from "@workspace/contracts"
import { Effect } from "effect"
import { vi } from "vite-plus/test"

import type { AuthenticatedUser } from "@/lib/auth-session"
import type { ActivityPageQuery } from "@/lib/activity-query"
import {
  getActivityPage,
  getActivityPeople,
  listLatestActivity,
  type ActivityEntry,
} from "@/server/activity-data.server"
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
const relayConnected = vi.hoisted(() => vi.fn())
vi.mock("@/lib/relay-connection", () => ({ relayConnected, relayRpc }))
vi.stubEnv("BETTER_AUTH_SECRETS", `1:${"x".repeat(32)}`)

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
    relayConnected.mockReset().mockReturnValue(true)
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
  query: Partial<ActivityPageQuery> & { readonly limit?: number } = {}
) =>
  Effect.promise(() =>
    getActivityPage(viewer, { cursor: null, ...query })
  ).pipe(Effect.map(({ items, ...page }) => ({ ...page, entries: items })))

// Every page in turn, as someone scrolling to the end reads them.
const allActivityFor = (
  viewer: AuthenticatedUser,
  query: Partial<ActivityPageQuery> & { readonly limit: number }
) =>
  Effect.promise(async () => {
    const pages: Array<ReadonlyArray<ActivityEntry>> = []
    let cursor: string | null = null
    do {
      const page = await getActivityPage(viewer, { ...query, cursor })
      pages.push(page.items)
      cursor = page.nextCursor
    } while (cursor !== null && pages.length < 100)
    return pages
  })

interface AuditRecord {
  readonly id: string
  readonly details: Record<string, unknown>
  readonly occurredAt: number
}

// Answers from a Relay's audit as the Relay does: newest first, on from where
// it's told to.
const auditPage = (
  audit: ReadonlyArray<AuditRecord>,
  query: {
    readonly before?: {
      readonly id: string | null
      readonly occurredAt: number
    }
    readonly instanceIds?: ReadonlyArray<string>
    readonly limit: number
  }
) =>
  [...audit]
    .sort(
      (left, right) =>
        right.occurredAt - left.occurredAt || (left.id < right.id ? 1 : -1)
    )
    .filter(({ details, id, occurredAt }) => {
      const { before, instanceIds } = query
      return (
        (!before ||
          occurredAt < before.occurredAt ||
          (occurredAt === before.occurredAt &&
            before.id !== null &&
            id < before.id)) &&
        (!instanceIds || instanceIds.includes(String(details.instanceId)))
      )
    })
    .slice(0, query.limit)
    .map((record) => ({
      clientId: null,
      event: "control.mutation",
      requestId: null,
      ...record,
    }))

// Hearth's own record of a change it owns, as an operation that Activity
// names writes it once it succeeds: shown at when it ended (`occurredAt`),
// however long before that it was admitted.
const hearthRecord = (row: {
  readonly id: string
  readonly action?: string
  readonly activity?: boolean
  readonly admittedAt?: number
  readonly occurredAt?: number
  readonly operationId?: string
  readonly relayId?: string
  readonly targetId: string
  readonly targetKind: "instance" | "app" | "database"
}) =>
  insertRows("audit_event", {
    id: row.id,
    occurred_at: row.admittedAt ?? row.occurredAt ?? 2,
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

// All that a cursor says to whoever holds it.
const readable = (cursor: string | null) =>
  [cursor ?? "", ...(cursor ?? "").split(".")]
    .map((part) => part + Buffer.from(part, "base64url").toString())
    .join()

const hearthIds = (entries: ReadonlyArray<{ id: string }>) =>
  entries.flatMap(({ id }) => {
    const [, source, record] = id.split(":")
    return source === "hearth" ? [record] : []
  })

describeMysql("Activity permission boundary", () => {
  layer(TestDatabase)((it) => {
    it.effect("personal view excludes unrelated platform activity", () =>
      Effect.gen(function* () {
        yield* seed([
          {
            permissions: ["instance.read"],
            resourceType: "instance",
            resourceId: "server-a",
          },
        ])
        const result = yield* activityFor({
          ...user,
          role: "admin",
          adminView: "personal",
        })
        assert.deepEqual(
          result.entries.map((entry) => entry.id),
          ["relay-a:server-a-event"]
        )
      })
    )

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
          // saved while its Relay couldn't be told; one recorded before
          // Hearth's records stood for changes, shown by its Relay's; and
          // one begun before the range whose Relay record falls in it.
          yield* hearthRecord({
            id: "told-port",
            occurredAt: 20,
            operationId: "told-run",
            targetKind: "app",
            targetId: "app-a",
          })
          yield* hearthRecord({
            id: "untold-port",
            occurredAt: 22,
            targetKind: "app",
            targetId: "app-a",
          })
          yield* hearthRecord({
            activity: false,
            id: "earlier-port",
            occurredAt: 10,
            targetKind: "app",
            targetId: "app-a",
          })
          // An operation Activity no longer names, whose record still is.
          yield* hearthRecord({
            action: "app.ports.retired",
            id: "retired-port",
            occurredAt: 15,
            operationId: "retired-run",
            targetKind: "app",
            targetId: "app-a",
          })
          yield* hearthRecord({
            id: "night-port",
            occurredAt: 5,
            operationId: "night-run",
            targetKind: "app",
            targetId: "app-a",
          })
          const sentFor = (run: string) => ({
            hearthOperation: "instance.port.add",
            hearthOperationId: run,
          })
          relayRpc.mockImplementation(async (relay, operation) => {
            if (operation !== "relay.audit.list") {
              throw new Error("Snapshot unavailable")
            }
            if (relay.id !== "relay-a") return []
            return [
              {
                id: "volumes-for-told-port",
                occurredAt: 21,
                details: { appId: "app-a", ...sentFor("told-run") },
              },
              // The same run, about another App: a change of its own.
              {
                id: "volumes-for-other-app",
                occurredAt: 21,
                details: { appId: "app-b", ...sentFor("told-run") },
              },
              {
                id: "volumes-for-retired-port",
                occurredAt: 14,
                details: {
                  appId: "app-a",
                  hearthOperation: "app.ports.retired",
                  hearthOperationId: "retired-run",
                },
              },
              {
                id: "volumes-for-night-port",
                occurredAt: 12,
                details: { appId: "app-a", ...sentFor("night-run") },
              },
              {
                id: "volumes-for-earlier-port",
                occurredAt: 10,
                details: { appId: "app-a" },
              },
            ].map((record) => ({
              ...record,
              clientId: null,
              details: {
                ...record.details,
                operation: "app.volumes.write",
                subject: "actor-a",
              },
              event: "control.mutation",
              requestId: null,
            }))
          })

          const { entries } = yield* activityFor(user, {
            from: new Date(8).toISOString(),
          })

          assert.deepEqual(
            entries.map((entry) => [entry.id, entry.target?.id]),
            [
              ["relay-a:hearth:untold-port", "app-a"],
              ["relay-a:volumes-for-other-app", "app-b"],
              ["relay-a:hearth:told-port", "app-a"],
              ["relay-a:hearth:retired-port", "app-a"],
              ["relay-a:volumes-for-earlier-port", "app-a"],
            ]
          )
        })
    )

    it.effect(
      "reads every event once, newest first, however its histories are paged",
      () =>
        Effect.gen(function* () {
          yield* seed([
            { permissions: ["relay.audit.read"] },
            { permissions: ["relay.audit.read"], relayId: "relay-b" },
          ])
          // One Relay far busier than the other, Hearth's records between
          // theirs, and moments that several of them share.
          const rename = (id: string, occurredAt: number) => ({
            details: { instanceId: "server-b", operation: "instance.rename" },
            id,
            occurredAt,
          })
          const audits: Record<string, Array<AuditRecord>> = {
            "relay-a": Array.from({ length: 40 }, (_, index) =>
              rename(`busy-${index}`, 100 - Math.floor(index / 3))
            ),
            "relay-b": [100, 99, 90, 88, 40].map((at) =>
              rename(`quiet-${at}`, at)
            ),
          }
          for (const occurredAt of [100, 95, 88, 30]) {
            yield* hearthRecord({
              id: `hearth-${occurredAt}`,
              occurredAt,
              targetKind: "instance",
              targetId: "server-a",
            })
          }
          relayRpc.mockImplementation(async (relay, _operation, query) =>
            auditPage(audits[relay.id] ?? [], query)
          )

          const whole = (yield* allActivityFor(user, { limit: 500 })).flat()
          assert.strictEqual(whole.length, 49)
          assert.deepEqual(
            whole.map((entry) => entry.occurredAt),
            whole.map((entry) => entry.occurredAt).sort((a, b) => b - a)
          )
          for (const limit of [1, 2, 7]) {
            const pages = yield* allActivityFor(user, { limit })
            assert.deepEqual(
              pages.flat().map((entry) => entry.id),
              whole.map((entry) => entry.id)
            )
          }
        })
    )

    it.effect("finds a match far behind what matches nothing", () =>
      Effect.gen(function* () {
        yield* seed([{ permissions: ["relay.audit.read"] }])
        const audit = Array.from({ length: 4_500 }, (_, index) => ({
          details: {
            instanceId: index === 4_400 ? "server-a" : "server-b",
            operation: "instance.rename",
          },
          id: `event-${String(index).padStart(5, "0")}`,
          occurredAt: 10_000 - index,
        }))
        relayRpc.mockImplementation(async (relay, _operation, query) =>
          auditPage(relay.id === "relay-a" ? audit : [], query)
        )

        // By the name Hearth keeps for it, which its Relay never sees.
        const pages = yield* allActivityFor(user, { limit: 50, q: "SERVER-A" })

        assert.deepEqual(
          pages.flat().map((entry) => entry.id),
          ["relay-a:event-04400"]
        )
      })
    )

    it.effect(
      "shows the other Relays' activity when one can't be reached",
      () =>
        Effect.gen(function* () {
          yield* seed([
            { permissions: ["relay.audit.read"] },
            { permissions: ["relay.audit.read"], relayId: "relay-b" },
          ])
          const audit = [30, 20, 10].map((occurredAt) => ({
            details: { instanceId: "server-a", operation: "instance.rename" },
            id: `event-${occurredAt}`,
            occurredAt,
          }))
          relayRpc.mockImplementation(async (relay, _operation, query) => {
            if (relay.id === "relay-b") throw new Error("Relay is unreachable")
            return auditPage(audit, query)
          })

          const pages = yield* allActivityFor(user, { limit: 2 })
          const { relays } = yield* activityFor(user)

          assert.deepEqual(
            pages.flat().map((entry) => entry.occurredAt),
            [30, 20, 10]
          )
          assert.deepEqual(
            relays.map(({ id, unavailable }) => [id, unavailable]),
            [
              ["relay-a", false],
              ["relay-b", true],
            ]
          )
        })
    )

    it.effect(
      "shows a copy's viewer Hearth's records of the server it came from up to when it was copied",
      () =>
        Effect.gen(function* () {
          // They may read only the copy, on another Relay.
          yield* seed([
            {
              permissions: ["instance.read"],
              resourceType: "instance",
              resourceId: "server-c",
              relayId: "relay-b",
            },
          ])
          const { version } = yield* activityFor(user)
          yield* insertRows("resource_migration", {
            id: randomUUID(),
            requested_by: "actor-a",
            actor: JSON.stringify({ userId: "actor-a" }),
            mode: "duplicate",
            kind: "instance",
            state: "completed",
            source_relay_id: "relay-a",
            source_id: "server-a",
            source_name: "server-a",
            destination_relay_id: "relay-b",
            destination_id: "server-c",
            destination_name: "server-c",
            create_key: randomUUID(),
            options: JSON.stringify({ keepActivity: true }),
            step: "finish",
            created_at: 1,
            updated_at: 50,
            finished_at: 50,
          })
          for (const occurredAt of [30, 40, 60]) {
            yield* hearthRecord({
              id: `source-${occurredAt}`,
              occurredAt,
              targetKind: "instance",
              targetId: "server-a",
            })
          }
          // Asked for before the copy finished, done after: not its history.
          yield* hearthRecord({
            admittedAt: 45,
            id: "source-straddling",
            occurredAt: 55,
            targetKind: "instance",
            targetId: "server-a",
          })
          yield* hearthRecord({
            id: "source-neighbour",
            occurredAt: 40,
            targetKind: "instance",
            targetId: "server-b",
          })
          relayRpc.mockImplementation(async (_relay, operation) => {
            if (operation === "relay.audit.list") return []
            throw new Error("Snapshot unavailable")
          })

          const { entries, ...page } = yield* activityFor(user)

          // What was read before the copy finished lacks its history.
          assert.notStrictEqual(page.version, version)
          assert.deepEqual(
            entries.map((entry) => [entry.id, entry.target?.id]),
            [
              ["relay-a:hearth:source-40:relay-b:server-c", "server-c"],
              ["relay-a:hearth:source-30:relay-b:server-c", "server-c"],
            ]
          )

          // A page's cursor says where it ended, not which server that was.
          const first = yield* activityFor(user, { limit: 1 })
          const rest = yield* activityFor(user, {
            cursor: first.nextCursor,
            limit: 1,
          })
          assert.deepEqual(
            [...first.entries, ...rest.entries].map((entry) => entry.id),
            entries.map((entry) => entry.id)
          )
          assert.notInclude(readable(first.nextCursor), "server-a")

          // Since the copy was made, it has a history of its own alone.
          relayRpc.mockImplementation(async (_relay, _operation, query) => {
            relayAuditQuerySchema.parse(query)
            return []
          })
          const since = activityFor(user, { from: new Date(56).toISOString() })
          const isAway = (list: ReadonlyArray<{ unavailable: boolean }>) =>
            list.map(({ unavailable }) => unavailable)
          const whole = yield* since
          assert.deepEqual(
            [whole.entries, isAway(whole.relays), whole.version],
            [[], [false], page.version]
          )
          // It's named as missing all the same while it can't be read, so a
          // list that went without it isn't taken for whole.
          relayConnected.mockImplementation((id) => id !== "relay-a")
          const without = yield* since
          assert.deepEqual(
            [isAway(without.relays), without.readFrom],
            [
              [true],
              [
                { id: "relay-b", unavailable: false },
                { id: "relay-a", unavailable: true },
              ],
            ]
          )
        })
    )

    it.effect(
      "shows the newest change by Hearth's record when its Relay's record of it fills the limit",
      () =>
        Effect.gen(function* () {
          yield* seed([{ permissions: ["relay.audit.read"] }])
          // Ended after the request it sent ran, by a clock behind its
          // Relay's.
          yield* hearthRecord({
            admittedAt: 100,
            id: "newest-port",
            occurredAt: 105,
            operationId: "newest-run",
            targetKind: "app",
            targetId: "app-a",
          })
          const audit = [
            {
              id: "volumes-for-newest-port",
              details: {
                appId: "app-a",
                hearthOperation: "instance.port.add",
                hearthOperationId: "newest-run",
                operation: "app.volumes.write",
                subject: "actor-a",
              },
              occurredAt: 110,
            },
          ].map((record) => ({
            ...record,
            clientId: null,
            event: "control.mutation",
            requestId: null,
          }))
          relayRpc.mockImplementation(async (relay, operation, query) => {
            if (operation !== "relay.audit.list") {
              throw new Error("Snapshot unavailable")
            }
            if (relay.id !== "relay-a") return []
            return auditPage(audit, query)
          })

          const { entries } = yield* activityFor(user, { limit: 1 })

          // At when Hearth's operation ended, whatever its Relay's clock.
          assert.deepEqual(
            entries.map((entry) => [entry.id, entry.occurredAt]),
            [["relay-a:hearth:newest-port", 105]]
          )
        })
    )

    it.effect(
      "reads further into a Relay's audit for the records Hearth's replace",
      () =>
        Effect.gen(function* () {
          yield* seed([{ permissions: ["relay.audit.read"] }])
          yield* hearthRecord({
            action: "instance.limits.update",
            id: "limits",
            occurredAt: 115,
            operationId: "limits-run",
            targetKind: "app",
            targetId: "app-a",
          })
          const record = (
            id: string,
            occurredAt: number,
            details: Record<string, unknown>
          ) => ({
            id,
            clientId: null,
            details: { subject: "actor-a", ...details },
            event: "control.mutation",
            occurredAt,
            requestId: null,
          })
          // An App's limits saved and set: two requests of one run, then
          // two changes of its Relay's own.
          const audit = [
            record("limits-volumes", 110, {
              appId: "app-a",
              hearthOperation: "instance.limits.update",
              hearthOperationId: "limits-run",
              operation: "app.volumes.write",
            }),
            record("limits-write", 108, {
              appId: "app-a",
              hearthOperation: "instance.limits.update",
              hearthOperationId: "limits-run",
              operation: "instance.limits.write",
            }),
            record("rename-b", 100, {
              instanceId: "server-b",
              operation: "instance.rename",
            }),
            record("rename-a", 95, {
              instanceId: "server-a",
              operation: "instance.rename",
            }),
          ]
          relayRpc.mockImplementation(async (relay, operation, query) => {
            if (operation !== "relay.audit.list") {
              throw new Error("Snapshot unavailable")
            }
            if (relay.id !== "relay-a") return []
            return auditPage(audit, query)
          })

          const { entries } = yield* activityFor(user, { limit: 2 })

          assert.deepEqual(
            entries.map((entry) => entry.id),
            ["relay-a:hearth:limits", "relay-a:rename-b"]
          )
        })
    )

    it.effect(
      "keeps a copy's inherited change when its Relay's record of it fills the limit",
      () =>
        Effect.gen(function* () {
          yield* seed([
            {
              permissions: ["instance.read"],
              resourceType: "instance",
              resourceId: "server-c",
              relayId: "relay-b",
            },
          ])
          yield* insertRows("resource_migration", {
            id: randomUUID(),
            requested_by: "actor-a",
            actor: JSON.stringify({ userId: "actor-a" }),
            mode: "duplicate",
            kind: "instance",
            state: "completed",
            source_relay_id: "relay-a",
            source_id: "server-a",
            source_name: "server-a",
            destination_relay_id: "relay-b",
            destination_id: "server-c",
            destination_name: "server-c",
            create_key: randomUUID(),
            options: JSON.stringify({ keepActivity: true }),
            step: "finish",
            created_at: 1,
            updated_at: 150,
            finished_at: 150,
          })
          // Ended by a clock behind its Relay's.
          yield* hearthRecord({
            id: "source-skewed",
            occurredAt: 105,
            operationId: "skewed-run",
            targetKind: "instance",
            targetId: "server-a",
          })
          relayRpc.mockImplementation(async (relay, operation, query) => {
            if (operation !== "relay.audit.list") {
              throw new Error("Snapshot unavailable")
            }
            if (relay.id !== "relay-a") return []
            const audit = [
              {
                id: "ports-for-skewed-run",
                details: {
                  hearthOperation: "instance.port.add",
                  hearthOperationId: "skewed-run",
                  instanceId: "server-a",
                  operation: "instance.network.ports.write",
                  subject: "actor-a",
                },
                occurredAt: 110,
              },
            ]
            return auditPage(audit, query)
          })

          const { entries } = yield* activityFor(user, { limit: 1 })

          assert.deepEqual(
            entries.map((entry) => entry.id),
            ["relay-a:hearth:source-skewed:relay-b:server-c"]
          )
        })
    )

    it.effect(
      "goes on from where a Relay stopped answering partway through a page",
      () =>
        Effect.gen(function* () {
          yield* seed([{ permissions: ["relay.audit.read"] }])
          yield* hearthRecord({
            id: "config",
            action: "app.config.update",
            occurredAt: 205,
            operationId: "config-run",
            targetKind: "app",
            targetId: "app-a",
          })
          const rename = (id: string, occurredAt: number) => ({
            details: { instanceId: "server-a", operation: "instance.rename" },
            id,
            occurredAt,
          })
          // Hearth's record stands for these, so a page has to read past them.
          const requests = Array.from({ length: 30 }, (_, index) => ({
            details: {
              appId: "app-a",
              hearthOperation: "app.config.update",
              hearthOperationId: "config-run",
              operation: "app.volumes.write",
            },
            id: `request-${index}`,
            occurredAt: 150 - index,
          }))
          const audit = [rename("newer", 200), ...requests, rename("older", 10)]
          let isConnected = true
          relayRpc.mockImplementation(async (relay, _operation, query) => {
            if (relay.id !== "relay-a") return []
            if (query.before && !isConnected) {
              throw new Error("Relay control socket is not connected")
            }
            isConnected = false
            return auditPage(audit, query)
          })

          const first = yield* activityFor(user, { limit: 5 })
          isConnected = true
          const rest = yield* activityFor(user, {
            cursor: first.nextCursor,
            limit: 50,
          })

          assert.deepEqual(
            first.entries.map((entry) => entry.id),
            ["relay-a:hearth:config", "relay-a:newer"]
          )
          assert.isFalse(
            first.relays.find((relay) => relay.id === "relay-a")?.unavailable
          )
          assert.deepEqual(
            rest.entries.map((entry) => entry.id),
            ["relay-a:older"]
          )
          assert.isNull(rest.nextCursor)
        })
    )

    it.effect(
      "keeps what else happened on a Relay from who may see its game servers",
      () =>
        Effect.gen(function* () {
          yield* seed([{ permissions: ["instance.read"] }])
          const audit = Array.from({ length: 400 }, (_, index) => ({
            details:
              index === 399
                ? { instanceId: "server-a", operation: "instance.rename" }
                : { appId: "app-a", operation: "app.delete" },
            id: `event-${index}`,
            occurredAt: 1_000 - index,
          }))
          relayRpc.mockImplementation(async (_relay, _operation, query) =>
            auditPage(audit, query)
          )

          const first = yield* activityFor(user, { limit: 1 })
          const pages = yield* allActivityFor(user, { limit: 1 })

          assert.isNotNull(first.nextCursor)
          assert.notInclude(readable(first.nextCursor), "event-")
          assert.deepEqual(
            pages.flat().map((entry) => entry.id),
            ["relay-a:event-399"]
          )
        })
    )

    it.effect(
      "finds what someone may see behind what they may not, and who did it",
      () =>
        Effect.gen(function* () {
          yield* seed([
            { permissions: ["instance.read"] },
            { permissions: ["instance.read"], relayId: "relay-b" },
          ])
          const rename = (subject: string, occurredAt: number) => ({
            details: {
              instanceId: "server-a",
              operation: "instance.rename",
              subject,
            },
            id: `event-${occurredAt}`,
            occurredAt,
          })
          const audits: Record<string, ReadonlyArray<AuditRecord>> = {
            "relay-a": Array.from({ length: 450 }, (_, index) => ({
              details: { appId: "app-a", operation: "app.delete" },
              id: `app-${index}`,
              occurredAt: 5_000 - index,
            })),
            "relay-b": [rename("actor-b", 1)],
          }
          relayRpc.mockImplementation(async (relay, _operation, query) =>
            auditPage(audits[relay.id] ?? [], query)
          )
          const latest = yield* Effect.promise(() =>
            listLatestActivity(user, { limit: 50 })
          )
          assert.deepEqual(
            latest.map((entry) => entry.id),
            ["relay-b:event-1"]
          )

          // One Relay's many events don't keep who acted on another out.
          audits["relay-a"] = Array.from({ length: 1_001 }, (_, index) =>
            rename("actor-a", 5_000 - index)
          )
          const people = yield* Effect.promise(() =>
            getActivityPeople(user, {})
          )
          assert.deepEqual(people.map(({ id }) => id).sort(), [
            "actor-a",
            "actor-b",
          ])
        })
    )

    it.effect("tells a search that names have changed", () =>
      Effect.gen(function* () {
        yield* seed([{ permissions: ["relay.audit.read"] }])
        const version = (query: Partial<ActivityPageQuery>) =>
          activityFor(user, query).pipe(Effect.map((page) => page.version))
        const search = version({ q: "orchid" })
        const [before, unsearched] = [yield* search, yield* version({})]
        assert.strictEqual(yield* search, before)
        yield* insertInstance("relay-a", "server-c", { display_name: "Orchid" })
        assert.notStrictEqual(yield* search, before)
        assert.strictEqual(yield* version({}), unsearched)
      })
    )

    it.effect("names only the people whose activity someone may see", () =>
      Effect.gen(function* () {
        yield* seed([
          {
            permissions: ["instance.read"],
            resourceType: "instance",
            resourceId: "server-a",
          },
        ])
        const people = (viewer: AuthenticatedUser) =>
          Effect.promise(() => getActivityPeople(viewer, {})).pipe(
            Effect.map((listed) => listed.map(({ id }) => id).sort())
          )

        assert.deepEqual(yield* people(user), ["actor-a"])
        assert.deepEqual(yield* people({ ...user, role: "admin" }), [
          "actor-a",
          "actor-b",
          "relay-actor",
          "system",
        ])
      })
    )

    it.effect("narrows to what's asked for without widening what's seen", () =>
      Effect.gen(function* () {
        yield* seed([
          {
            permissions: ["instance.read"],
            resourceType: "instance",
            resourceId: "server-a",
          },
        ])
        const audit = [
          {
            instanceId: "server-a",
            operation: "instance.rename",
            subject: "actor-a",
          },
          {
            instanceId: "server-b",
            operation: "instance.rename",
            subject: "actor-a",
          },
          { instanceId: "server-a", operation: "instance.stop" },
        ].map((details, index) => ({
          details,
          id: `event-${index}`,
          occurredAt: 100 - index,
        }))
        // Whatever a Relay answers, only what the person may see is kept.
        relayRpc.mockImplementation(async (relay, _operation, query) =>
          auditPage(relay.id === "relay-a" ? audit : [], {
            before: query.before,
            limit: query.limit,
          })
        )
        const ids = (query: Partial<ActivityPageQuery>) =>
          Effect.map(allActivityFor(user, { limit: 50, ...query }), (pages) =>
            pages.flat().map((entry) => entry.id)
          )

        assert.deepEqual(yield* ids({}), ["relay-a:event-0", "relay-a:event-2"])
        assert.deepEqual(yield* ids({ server: "server-b" }), [])
        assert.deepEqual(yield* ids({ q: "server-b" }), [])
        assert.deepEqual(yield* ids({ user: "actor-a" }), ["relay-a:event-0"])
        assert.deepEqual(yield* ids({ user: "system" }), ["relay-a:event-2"])
        assert.deepEqual(yield* ids({ server: "server-a", user: "actor-a" }), [
          "relay-a:event-0",
        ])
        assert.deepEqual(yield* ids({ relay: "relay-b" }), [])
      })
    )
  })
})
