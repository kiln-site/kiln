import { generateKeyPairSync, randomUUID } from "node:crypto"

import { assert, layer } from "@effect/vitest"
import { Effect } from "effect"
import { SqlClient } from "effect/sql"
import { afterAll, vi } from "vite-plus/test"

import { createManagedDatabaseRecordEffect } from "@/effect/managed-databases"
import { disposeAppRuntime } from "@/effect/runtime"
import { databaseTableName } from "@/lib/database-config"
import type { AccessPermission } from "@/lib/permissions"
import { encryptPrivateKey } from "@/lib/relay-registry"
import { askCliApi, insertCliCredential } from "@/test/cli-api"
import { TestDatabase, describeMysql, resetDatabase } from "@/test/database"
import { insertGrant, insertRelay, insertRows, insertUser } from "@/test/seed"

// Before the imports above load Better Auth, which reads it.
vi.hoisted(() => vi.stubEnv("BETTER_AUTH_SECRETS", `1:${"x".repeat(32)}`))
afterAll(() => disposeAppRuntime())

const relayId = "1".repeat(12)
const databaseId = "d".repeat(12)

// The Relay is the boundary: the SQL it was asked to run, and, when set,
// the database's refusal of it, as the Relay passes one on.
const relay = vi.hoisted(() => ({
  queries: [] as Array<{ operation: string; payload: Record<string, unknown> }>,
  refusal: null as string | null,
}))

vi.mock("@/lib/relay-connection", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/relay-connection")>()),
  relayConnected: () => true,
  relayConnectionFailing: () => false,
  relayConnectionState: () => ({ status: "authenticated" }),
  relayRpc: async (
    _relay: unknown,
    operation: string,
    payload: Record<string, unknown>
  ) => {
    relay.queries.push({ operation, payload })
    if (relay.refusal !== null) {
      const { RelayUnavailableError } = await import("@/effect/errors")
      throw RelayUnavailableError.make({
        code: "invalid_input",
        message: relay.refusal,
        retryable: false,
      })
    }
    return {
      changes: null,
      columns: [{ name: "email", type: "VARCHAR" }],
      durationMs: 1.5,
      rows: [["ada@example.com"]],
      truncated: false,
    }
  },
}))
vi.mock("@/lib/realtime-source.server", () => ({
  publishRealtimeChange: () => undefined,
}))

const verified = { emailVerifiedAt: new Date() }

const grant = (userId: string, permissions: ReadonlyArray<AccessPermission>) =>
  Effect.gen(function* () {
    const id = randomUUID()
    yield* insertGrant({
      id,
      relayId,
      resourceId: databaseId,
      resourceType: "database",
      state: "active",
      userId,
    })
    yield* insertRows(
      "access_selection",
      permissions.map((permission) => ({
        access_id: id,
        selection_kind: "permission",
        selection_key: permission,
      }))
    )
  })

// A database, someone who may run SQL on it as its viewer's console does,
// and someone who may only browse it there.
const seed = Effect.gen(function* () {
  yield* resetDatabase
  relay.queries.length = 0
  relay.refusal = null
  const { privateKey } = generateKeyPairSync("ed25519")
  yield* insertRelay(relayId, {
    client_private_key_ciphertext: encryptPrivateKey(
      privateKey.export({ format: "pem", type: "pkcs8" }).toString()
    ),
  })
  yield* insertUser("owner", verified)
  yield* createManagedDatabaseRecordEffect({
    brickId: "mysql",
    brickSource: "https://bricks.example/mysql.yml",
    createdBy: "owner",
    databaseId,
    databaseName: "shop",
    engine: "mysql",
    internalPort: 3306,
    name: "Shop",
    password: "db-password-never-shown",
    relayId,
    username: "shop",
  })
  yield* insertUser("editor", verified)
  yield* grant("editor", ["database.read", "database.data.write"])
  yield* insertUser("browser", verified)
  yield* grant("browser", ["database.read", "database.data.read"])
  const editor = yield* insertCliCredential("editor")
  return {
    editor,
    editorReadOnly: (yield* insertCliCredential("editor", {
      mode: "read_only",
    })).token,
    browser: (yield* insertCliCredential("browser")).token,
  }
})

const query = (token: string, sql: string, write: boolean) =>
  askCliApi(`/instances/${databaseId}/query`, {
    body: { sql, write },
    method: "POST",
    token,
  })

describeMysql("running SQL from the CLI", () => {
  layer(TestDatabase)((it) => {
    it.effect(
      "runs it as the viewer's console does, only for someone who may edit the database's tables",
      () =>
        Effect.gen(function* () {
          const tokens = yield* seed
          const sql = "SELECT email FROM users"

          const read = yield* query(tokens.editor.token, sql, false)
          assert.strictEqual(read.status, 200, read.text)
          assert.deepStrictEqual(read.body, {
            id: databaseId,
            columns: [{ name: "email", type: "VARCHAR" }],
            rows: [["ada@example.com"]],
            truncated: false,
            changes: null,
            durationMs: 1.5,
          })
          assert.notInclude(read.text, "db-password-never-shown")
          const written = yield* query(tokens.editor.token, sql, true)
          assert.strictEqual(written.status, 200, written.text)
          // Read-only unless asked to write, with the database's own login.
          assert.deepStrictEqual(
            relay.queries.map(({ operation, payload }) => ({
              operation,
              readOnly: payload.readOnly,
              request: payload.request,
              username: payload.username,
            })),
            [true, false].map((readOnly) => ({
              operation: "database.data.write",
              readOnly,
              request: { action: "query", maxRows: 1_000, sql },
              username: "shop",
            }))
          )

          // A read-only link may not, even to read, nor may someone who may
          // only browse the tables: the Relay is never asked.
          for (const token of [tokens.editorReadOnly, tokens.browser]) {
            const refused = yield* query(token, sql, false)
            assert.strictEqual(refused.status, 403, refused.text)
          }
          assert.lengthOf(relay.queries, 2)

          // Each run is in Hearth's audit as the CLI's, written off the
          // request's path.
          const sqlClient = yield* SqlClient.SqlClient
          const audited = yield* sqlClient<{
            actor_credential_id: string | null
            actor_kind: string
          }>`
            SELECT actor_kind, actor_credential_id
              FROM ${sqlClient(databaseTableName("audit_event"))}
             WHERE action = 'database.data.write' AND target_id = ${databaseId}
               AND outcome = 'succeeded'
          `.pipe(
            Effect.filterOrFail((rows) => rows.length >= 2),
            Effect.eventually
          )
          assert.deepStrictEqual(
            audited.map((row) => ({ ...row })),
            [1, 2].map(() => ({
              actor_credential_id: tokens.editor.id,
              actor_kind: "cli",
            }))
          )
        })
    )

    it.effect("answers the database's refusal of the SQL in its words", () =>
      Effect.gen(function* () {
        const tokens = yield* seed
        relay.refusal =
          "You have an error in your SQL syntax; check the manual that corresponds to your MySQL server version for the right syntax to use near 'SELEC 1' at line 1"
        const refused = yield* query(tokens.editor.token, "SELEC 1", false)
        assert.strictEqual(refused.status, 400, refused.text)
        assert.strictEqual(refused.body?._tag, "CliInvalid")
        assert.strictEqual(refused.body?.message, relay.refusal)
      })
    )
  })
})
