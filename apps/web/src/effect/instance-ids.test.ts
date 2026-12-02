import { assert, layer } from "@effect/vitest"
import { Effect, Option } from "effect"
import { SqlClient } from "effect/sql"
import { vi } from "vite-plus/test"

import { InstanceDirectory } from "@/effect/instance-ids"
import { createAppRecordEffect } from "@/effect/managed-apps"
import { createManagedDatabaseRecordEffect } from "@/effect/managed-databases"
import { databaseTableName } from "@/lib/database-config"
import { instanceLocations } from "@/migrations/0106_instance_locations"
import { TestDatabase, describeMysql, resetDatabase } from "@/test/database"
import { insertInstance, insertRelay, insertRows } from "@/test/seed"

vi.stubEnv("BETTER_AUTH_SECRETS", `1:${"x".repeat(32)}`)

const here = "1".repeat(12)
const there = "2".repeat(12)
const app = "a".repeat(12)
const database = "d".repeat(12)
const server = "5".repeat(12)

const createApp = (relayId: string) =>
  createAppRecordEffect({
    appId: app,
    createdBy: "user",
    name: "Site",
    relayId,
  })

const createDatabase = (relayId: string) =>
  createManagedDatabaseRecordEffect({
    brickId: "postgres",
    brickSource: "https://bricks.example/postgres.yml",
    createdBy: "user",
    databaseId: database,
    databaseName: "site",
    engine: "postgres",
    internalPort: 5432,
    name: "Site data",
    password: "secret",
    relayId,
    username: "site",
  })

const seed = Effect.gen(function* () {
  yield* resetDatabase
  yield* insertRelay(here)
  yield* insertRelay(there)
})

// What the directory holds for an ID, as it is stored.
const stored = Effect.fnUntraced(function* (id: string) {
  const sql = yield* SqlClient.SqlClient
  const rows = yield* sql<{ kind: string; relay_id: string | null }>`
    SELECT kind, relay_id FROM ${sql(databaseTableName("instance_id"))}
     WHERE id = ${id}
  `
  return rows[0] ?? null
})

describeMysql("The instance directory", () => {
  layer(TestDatabase)((it) => {
    it.effect("finds what an ID names and the Relay it is on", () =>
      Effect.gen(function* () {
        yield* seed
        const directory = yield* InstanceDirectory
        yield* createApp(here)
        yield* createDatabase(there)
        yield* directory.claim("server", server, here)
        yield* directory.claim("relay", here, here)
        const gateway = yield* directory.reserve("gateway", null, there)
        const tunnel = yield* directory.reserve("tunnel")

        assert.deepStrictEqual(yield* directory.locate(app), {
          id: app,
          kind: "app",
          relayId: here,
        })
        assert.deepStrictEqual(yield* directory.locate(database), {
          id: database,
          kind: "database",
          relayId: there,
        })
        assert.deepStrictEqual(yield* directory.locate(server), {
          id: server,
          kind: "server",
          relayId: here,
        })
        assert.deepStrictEqual(yield* directory.locate(here), {
          id: here,
          kind: "relay",
          relayId: here,
        })
        assert.deepStrictEqual(yield* directory.locate(gateway), {
          id: gateway,
          kind: "gateway",
          relayId: there,
        })
        assert.deepStrictEqual(yield* directory.locate(tunnel), {
          id: tunnel,
          kind: "tunnel",
          relayId: null,
        })
      })
    )

    it.effect("finds no instance in an ID nothing was made under", () =>
      Effect.gen(function* () {
        yield* seed
        const directory = yield* InstanceDirectory
        // Reserved for a create that never made its App, a group, and a
        // backup destination, none of which is an instance on a Relay.
        const reserved = yield* directory.reserve("app", "app.create:retry")
        const group = yield* directory.reserve("group")
        const destination = yield* directory.reserve("destination")

        for (const id of [reserved, group, destination, "f".repeat(12)]) {
          assert.isTrue(Option.isNone(yield* directory.find(id)))
          const error = yield* Effect.flip(directory.locate(id))
          assert.strictEqual(error._tag, "InstanceNotFoundError")
        }
      })
    )

    // A Relay must not be able to pass something off as an instance another
    // Relay runs, whatever its kind.
    it.effect("keeps an ID with the first Relay to hold it", () =>
      Effect.gen(function* () {
        yield* seed
        const directory = yield* InstanceDirectory
        yield* createApp(here)

        const elsewhere = yield* Effect.flip(createApp(there))
        assert.strictEqual(
          (elsewhere as { _tag?: string })._tag,
          "InstanceIdTakenError"
        )
        const asDatabase = yield* Effect.flip(
          directory.claim("database", app, here)
        )
        assert.strictEqual(asDatabase._tag, "InstanceIdTakenError")
        assert.deepStrictEqual(yield* directory.locate(app), {
          id: app,
          kind: "app",
          relayId: here,
        })
        // Everything a Relay reports at once: what another instance holds
        // is refused, and the rest is its own from then on.
        const refused = yield* directory.claimEach("server", [
          { id: app, relayId: there },
          { id: server, relayId: there },
        ])
        assert.deepStrictEqual(refused, [{ id: app, relayId: there }])
        assert.strictEqual((yield* directory.locate(server)).relayId, there)
        assert.deepStrictEqual(
          yield* directory.claimEach("server", [{ id: server, relayId: here }]),
          [{ id: server, relayId: here }]
        )
        // No second App was recorded under it.
        const sql = yield* SqlClient.SqlClient
        const apps = yield* sql<{ relay_id: string }>`
          SELECT relay_id FROM ${sql(databaseTableName("app"))}
           WHERE app_id = ${app}
        `
        assert.deepStrictEqual(
          apps.map((row) => row.relay_id),
          [here]
        )
      })
    )

    it.effect("says where a create's reserved ID went once it is made", () =>
      Effect.gen(function* () {
        yield* seed
        const directory = yield* InstanceDirectory
        const reserved = yield* directory.reserve("app", "app.create:one")
        assert.strictEqual(
          yield* directory.reserve("app", "app.create:one"),
          reserved
        )
        yield* createAppRecordEffect({
          appId: reserved,
          createdBy: "user",
          name: "Site",
          relayId: there,
        })
        assert.strictEqual((yield* directory.locate(reserved)).relayId, there)
      })
    )

    it.effect(
      "takes each existing instance's Relay from its record when updating",
      () =>
        Effect.gen(function* () {
          yield* seed
          const gateway = "9".repeat(12)
          const tunnel = "8".repeat(12)
          const contested = "c".repeat(12)
          const twice = "7".repeat(12)
          const unrecorded = "6".repeat(12)
          const earlier = "4".repeat(12)
          // An App and a database as they were kept before the directory
          // said where anything but a game server is.
          yield* createApp(here)
          yield* createDatabase(there)
          const sql = yield* SqlClient.SqlClient
          yield* sql`
            UPDATE ${sql(databaseTableName("instance_id"))}
               SET relay_id = NULL
          `
          const reserved = (id: string, kind: string, relayId?: string) => ({
            created_at: 1,
            id,
            kind,
            relay_id: relayId ?? null,
          })
          yield* insertRows("instance_id", [
            reserved(here, "relay"),
            reserved(gateway, "gateway"),
            reserved(server, "server", here),
            // A database's ID that a game server's record also carries.
            reserved(contested, "database"),
            // Deleted since: nothing records where it was.
            reserved(unrecorded, "app"),
            reserved(tunnel, "tunnel"),
            // A gateway's ID from when one was reserved as a tunnel, which
            // Hearth recorded only after those were made gateways.
            reserved(earlier, "tunnel"),
          ])
          yield* insertRows("tunnel", {
            created_at: 1,
            id: tunnel,
            name: "Home",
            updated_at: 1,
          })
          const recorded = (id: string, relayId: string) => ({
            cleanup_next_attempt_at: 0,
            id,
            observed_at: 0,
            relay_id: relayId,
            state: "{}",
            tunnel_id: tunnel,
            updated_at: 0,
          })
          yield* insertRows("tunnel_gateway", [
            recorded(gateway, there),
            recorded(earlier, here),
          ])
          yield* insertInstance(there, server)
          yield* insertInstance(here, contested)
          // Two Relays each record a game server by an ID no one claimed.
          yield* insertInstance(here, twice)
          yield* insertInstance(there, twice)

          yield* instanceLocations.run
          // Running it again changes nothing.
          yield* instanceLocations.run

          assert.deepStrictEqual(yield* stored(here), {
            kind: "relay",
            relay_id: here,
          })
          assert.deepStrictEqual(yield* stored(app), {
            kind: "app",
            relay_id: here,
          })
          assert.deepStrictEqual(yield* stored(database), {
            kind: "database",
            relay_id: there,
          })
          assert.deepStrictEqual(yield* stored(gateway), {
            kind: "gateway",
            relay_id: there,
          })
          assert.deepStrictEqual(yield* stored(earlier), {
            kind: "gateway",
            relay_id: here,
          })
          assert.deepStrictEqual(yield* stored(tunnel), {
            kind: "tunnel",
            relay_id: null,
          })
          // What the directory already said stays, whatever a record says.
          assert.deepStrictEqual(yield* stored(server), {
            kind: "server",
            relay_id: here,
          })
          assert.deepStrictEqual(yield* stored(contested), {
            kind: "database",
            relay_id: null,
          })
          assert.deepStrictEqual(yield* stored(unrecorded), {
            kind: "app",
            relay_id: null,
          })
          // Recorded on two Relays, so on neither as far as an ID can say.
          assert.isNull(yield* stored(twice))
        })
    )
  })
})
