import { createHash, generateKeyPairSync, randomUUID } from "node:crypto"
import { gzipSync } from "node:zlib"

import { assert, layer } from "@effect/vitest"
import {
  CliActivity,
  databaseFileRootId,
  relayAuditSubject,
  RelayBrowserCapabilitySchema,
  type RelayAuditRecord,
} from "@workspace/contracts"
import { Effect, Schema } from "effect"
import { afterAll, vi } from "vite-plus/test"

import { InstanceDirectory } from "@/effect/instance-ids"
import { createManagedDatabaseRecordEffect } from "@/effect/managed-databases"
import { disposeAppRuntime } from "@/effect/runtime"
import type { AccessPermission } from "@/lib/permissions"
import { encryptPrivateKey } from "@/lib/relay-registry"
import { askCliApi, insertCliCredential } from "@/test/cli-api"
import { TestDatabase, describeMysql, resetDatabase } from "@/test/database"
import {
  insertGrant,
  insertInstance,
  insertRelay,
  insertRows,
  insertUser,
  selectRows,
} from "@/test/seed"

// Before the imports above load Better Auth, which reads it.
vi.hoisted(() => vi.stubEnv("BETTER_AUTH_SECRETS", `1:${"x".repeat(32)}`))
afterAll(() => disposeAppRuntime())

const relayId = "1".repeat(12)
const databaseId = "d".repeat(12)
const serverId = "a".repeat(12)

// The Relay is the boundary: the files it was sent, by root and path, as
// it saves an upload once it has all of it, and the dumps it was asked to
// import.
const relay = vi.hoisted(() => ({
  refusal: null as "busy" | "offline" | "tooLarge" | null,
  files: new Map<string, Buffer>(),
  corrupt: false,
  imported: [] as Array<Record<string, unknown>>,
  audits: [] as Array<RelayAuditRecord>,
}))

vi.mock("@/lib/relay-connection", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/relay-connection")>()),
  relayBrowserAuthorizationReady: async () => {
    if (relay.refusal !== "offline") return 1
    const { RelayUnavailableError } = await import("@/effect/errors")
    throw RelayUnavailableError.make({
      code: "browser_authorization_not_connected",
      message: "Relay browser authorization is not connected",
      retryable: true,
    })
  },
  relayConnected: () => true,
  relayConnectionFailing: () => false,
  relayConnectionState: () => ({ status: "authenticated" }),
  relayRpc: async (
    _relay: unknown,
    operation: string,
    payload: Record<string, unknown>,
    _timeout: number,
    subject: string
  ) => {
    if (operation === "relay.audit.list") return relay.audits
    if (operation === "database.dump.import") {
      relay.imported.push(payload)
      relay.audits.unshift({
        id: "import",
        event: "control.mutation",
        clientId: null,
        requestId: null,
        occurredAt: 2,
        details: {
          ...relayAuditSubject(subject),
          databaseId: payload.databaseId,
          operation,
        },
      })
      return { databaseId: payload.databaseId, imported: true }
    }
    throw new Error(`Unexpected Relay operation ${operation}`)
  },
}))
vi.mock("@/lib/relay-browser-passthrough.server", () => ({
  passRelayBrowserRequest: async (
    _relayId: string,
    route: string,
    request: Request
  ) => {
    if (relay.refusal === "tooLarge") {
      return Response.json({ error: "private proxy details" }, { status: 413 })
    }
    if (relay.refusal === "busy") {
      return Response.json({ error: "Too many transfers" }, { status: 429 })
    }
    const header = request.headers.get("authorization") ?? ""
    const encoded = header.slice("Kiln ".length).split(".")[0]!
    const capability = Schema.decodeUnknownSync(RelayBrowserCapabilitySchema)(
      JSON.parse(Buffer.from(encoded, "base64url").toString())
    )
    relay.audits.unshift({
      id: "upload",
      event: "browser.file.upload",
      clientId: capability.issuer,
      requestId: capability.capabilityId,
      occurredAt: 1,
      details: {
        ...relayAuditSubject(capability.subject, capability.loginSessionId),
        instanceId: capability.instanceId,
        permission: capability.actions[0],
      },
    })
    const path = new URL(request.url).searchParams.get("path") ?? ""
    const bytes = Buffer.from(await request.arrayBuffer())
    if (relay.corrupt) bytes.fill(0)
    relay.files.set(`${route}/${path}`, bytes)
    return Response.json({
      modifiedAt: "2026-01-01T00:00:00.000Z",
      path,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      size: bytes.byteLength,
    })
  },
}))
vi.mock("@/lib/realtime-source.server", () => ({
  publishRealtimeChange: () => undefined,
}))

const verified = { emailVerifiedAt: new Date() }

const grant = (
  userId: string,
  scope: { id: string; type: "database" | "instance" },
  permissions: ReadonlyArray<AccessPermission>
) =>
  Effect.gen(function* () {
    const id = randomUUID()
    yield* insertGrant({
      id,
      relayId,
      resourceId: scope.id,
      resourceType: scope.type,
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

// A Relay whose key signs capabilities, a database on it, and someone who
// may import into it beside someone who may only read it.
const seed = Effect.gen(function* () {
  yield* resetDatabase
  relay.refusal = null
  relay.corrupt = false
  relay.files.clear()
  relay.imported.length = 0
  relay.audits.length = 0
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
  const directory = yield* InstanceDirectory
  yield* directory.claim("server", serverId, relayId)
  yield* insertInstance(relayId, serverId, { display_name: "Survival" })
  yield* insertUser("importer", verified)
  yield* grant("importer", { id: databaseId, type: "database" }, [
    "database.read",
    "database.dump.import",
  ])
  yield* grant("importer", { id: serverId, type: "instance" }, [
    "instance.read",
  ])
  yield* insertUser("reader", verified)
  yield* grant("reader", { id: databaseId, type: "database" }, [
    "database.read",
    "database.dump.export",
  ])
  const importer = yield* insertCliCredential("importer")
  return {
    importer: importer.token,
    importerCredentialId: importer.id,
    reader: (yield* insertCliCredential("reader")).token,
  }
})

const importInto = (id: string, token: string, dump: string | Blob) =>
  askCliApi(`/instances/${id}/import`, {
    bytes: dump,
    method: "POST",
    token,
  })

describeMysql("importing a dump from the CLI", () => {
  layer(TestDatabase)((it) => {
    it.effect(
      "refuses a database move before preflight without writer confirmation",
      () =>
        Effect.gen(function* () {
          const tokens = yield* seed
          const result = yield* askCliApi(`/instances/${databaseId}/move`, {
            token: tokens.importer,
            method: "POST",
            body: {
              relayId: "2".repeat(12),
              writersStopped: false,
              allowEmpty: true,
            },
          })
          assert.strictEqual(result.status, 400, result.text)
          assert.strictEqual(result.body?._tag, "CliInvalid")
          const audit = yield* selectRows<{
            action: string
            actor_credential_id: string
            actor_kind: string
            target_id: string
          }>("audit_event").pipe(
            Effect.map((rows) =>
              rows.find((row) => row.action === "resource.migration.request")
            ),
            Effect.filterOrFail((row) => row !== undefined),
            Effect.eventually
          )
          assert.strictEqual(audit.actor_kind, "cli")
          assert.strictEqual(
            audit.actor_credential_id,
            tokens.importerCredentialId
          )
          assert.strictEqual(audit.target_id, databaseId)
          assert.isEmpty(yield* selectRows("resource_migration"))
        })
    )
    it.effect(
      "lets only the requester cancel and records the cancelling credential",
      () =>
        Effect.gen(function* () {
          const tokens = yield* seed
          const id = randomUUID()
          const destination = "2".repeat(12)
          yield* insertRelay(destination, {
            name: "Destination",
            fingerprint: "t".repeat(43),
          })
          yield* insertRows("resource_migration", {
            id,
            operation_id: randomUUID(),
            requested_by: "importer",
            actor: JSON.stringify({ id: "importer" }),
            kind: "database",
            mode: "migrate",
            source_relay_id: relayId,
            source_id: databaseId,
            source_name: "Shop",
            destination_relay_id: destination,
            destination_id: "b".repeat(12),
            destination_name: "Copy",
            create_key: randomUUID(),
            options: JSON.stringify({ deleteSource: null }),
            transfer_id: randomUUID(),
            state: "running",
            step: "copy",
            created_at: Date.now(),
            updated_at: Date.now(),
          })
          const cancel = (token: string) =>
            askCliApi(`/migrations/${id}/cancel`, { token, method: "POST" })
          const refused = yield* cancel(tokens.reader)
          assert.strictEqual(refused.status, 404, refused.text)
          const accepted = yield* cancel(tokens.importer)
          assert.strictEqual(accepted.status, 200, accepted.text)
          assert.strictEqual(accepted.body?.state, "cancelling")
          const audit = yield* selectRows<{
            action: string
            actor_credential_id: string
            actor_kind: string
            target_kind: string
            target_id: string
          }>("audit_event").pipe(
            Effect.map((rows) =>
              rows.find((row) => row.action === "resource.migration.cancel")
            ),
            Effect.filterOrFail((row) => row !== undefined),
            Effect.eventually
          )
          assert.strictEqual(audit.actor_kind, "cli")
          assert.strictEqual(
            audit.actor_credential_id,
            tokens.importerCredentialId
          )
          assert.strictEqual(audit.target_kind, "resource-migration")
          assert.strictEqual(audit.target_id, id)
        })
    )
    it.effect(
      "shows the upload and import on the database to an auditor without disclosing the CLI credential",
      () =>
        Effect.gen(function* () {
          const tokens = yield* seed
          yield* insertUser("auditor", { ...verified, role: "admin" })
          const auditor = yield* insertCliCredential("auditor", {
            mode: "read_only",
          })
          const imported = yield* importInto(
            databaseId,
            tokens.importer,
            "SELECT 123;"
          )
          assert.strictEqual(imported.status, 200, imported.text)

          const activity = (token: string) =>
            askCliApi("/activity?limit=10", { token })
          const result = yield* activity(auditor.token)
          assert.strictEqual(result.status, 200, result.text)
          const { entries } = Schema.decodeUnknownSync(CliActivity)(result.body)
          assert.deepStrictEqual(
            entries.map((entry) => entry.type),
            ["server", "files"]
          )
          for (const entry of entries) {
            assert.strictEqual(entry.actor.id, "importer")
            assert.strictEqual(entry.source, "cli")
            assert.strictEqual(entry.permission, "database.dump.import")
            assert.deepStrictEqual(entry.target, {
              id: databaseId,
              kind: "database",
              name: "Shop",
            })
          }
          assert.notInclude(result.text, tokens.importerCredentialId)
          assert.notInclude(result.text, "SELECT 123")
          assert.notInclude(result.text, "db-password-never-shown")
          // Reading the database and one game server doesn't confer Relay audit access.
          assert.deepStrictEqual((yield* activity(tokens.importer)).body, {
            entries: [],
          })
        })
    )

    it.effect(
      "imports the dump it uploaded, for someone who may import, and nothing else",
      () =>
        Effect.gen(function* () {
          const tokens = yield* seed
          const dump =
            "CREATE TABLE cats (id INT);\nINSERT INTO cats VALUES (1);\n"

          const imported = yield* importInto(databaseId, tokens.importer, dump)
          assert.strictEqual(imported.status, 200, imported.text)
          assert.deepStrictEqual(imported.body, {
            id: databaseId,
            bytes: Buffer.byteLength(dump),
            sha256: createHash("sha256").update(dump).digest("hex"),
          })
          // The upload went to the database's dump folder, and the import
          // ran that one upload, with the database's own login.
          const [[uploaded, bytes]] = [...relay.files] as [[string, Buffer]]
          assert.strictEqual(bytes.toString(), dump)
          const [request] = relay.imported as [Record<string, unknown>]
          assert.strictEqual(
            uploaded,
            `files/${databaseFileRootId(databaseId)}/${String(request.fileName)}`
          )
          assert.deepStrictEqual(
            { ...request, fileName: null },
            {
              databaseId,
              fileName: null,
              password: "db-password-never-shown",
              username: "shop",
            }
          )

          // Someone who may only read and export it sends nothing.
          const refused = yield* importInto(databaseId, tokens.reader, dump)
          assert.strictEqual(refused.status, 403, refused.text)
          // Nor does a game server import a dump.
          const server = yield* importInto(serverId, tokens.importer, dump)
          assert.strictEqual(server.status, 400, server.text)
          assert.strictEqual(server.body?._tag, "CliInvalid")
          assert.strictEqual(relay.files.size, 1)
          assert.lengthOf(relay.imported, 1)
        })
    )

    it.effect(
      "imports one verified dump, preserving non-UTF-8 bytes and the original permissions",
      () =>
        Effect.gen(function* () {
          const tokens = yield* seed
          const readOnly = yield* insertCliCredential("importer", {
            mode: "read_only",
          })
          const dump = Buffer.concat([
            Buffer.from("INSERT INTO cats VALUES ('"),
            Buffer.alloc(160_000, 0xe9),
            Buffer.from("');\n"),
          ])
          const compressed = new Blob([gzipSync(dump)], {
            type: "application/gzip",
          })
          for (const token of [tokens.reader, readOnly.token]) {
            const refused = yield* importInto(databaseId, token, compressed)
            assert.strictEqual(refused.status, 403, refused.text)
          }
          assert.strictEqual(relay.files.size, 0)
          const imported = yield* importInto(
            databaseId,
            tokens.importer,
            compressed
          )
          assert.strictEqual(imported.status, 200, imported.text)
          assert.deepStrictEqual(imported.body, {
            id: databaseId,
            bytes: dump.length,
            sha256: createHash("sha256").update(dump).digest("hex"),
          })
          assert.deepStrictEqual([...relay.files.values()], [dump])
          assert.lengthOf(relay.imported, 1)
        })
    )

    it.effect(
      "never runs SQL from a truncated gzip stream or a mismatched Relay receipt",
      () =>
        Effect.gen(function* () {
          const tokens = yield* seed
          const dump = gzipSync("INSERT INTO cats VALUES (1);\n".repeat(10_000))
          const compressed = new Blob([dump], { type: "application/gzip" })
          const truncated = yield* importInto(
            databaseId,
            tokens.importer,
            compressed.slice(0, -4, compressed.type)
          )
          assert.strictEqual(truncated.status, 400, truncated.text)
          assert.strictEqual(truncated.body?._tag, "CliInvalid")
          assert.strictEqual(relay.files.size, 0)
          relay.corrupt = true
          const mismatch = yield* importInto(
            databaseId,
            tokens.importer,
            compressed
          )
          assert.strictEqual(mismatch.status, 400, mismatch.text)
          assert.strictEqual(mismatch.body?._tag, "CliInvalid")
          assert.lengthOf(relay.imported, 0)
        })
    )

    it.effect(
      "only offers to retry a refused transfer when the Relay is busy or offline",
      () =>
        Effect.gen(function* () {
          const tokens = yield* seed
          for (const state of ["busy", "offline", "tooLarge"] as const) {
            relay.refusal = state
            const refused = yield* importInto(
              databaseId,
              tokens.importer,
              "INSERT INTO cats VALUES (1);\n"
            )
            if (state === "tooLarge") {
              assert.strictEqual(refused.status, 400, refused.text)
              assert.strictEqual(refused.body?.retryable, false)
              assert.notInclude(refused.text, "private proxy details")
            } else {
              assert.strictEqual(refused.status, 409, refused.text)
              assert.strictEqual(refused.body?._tag, "CliConflict")
              assert.strictEqual(refused.body?.retryable, true)
            }
          }
          assert.lengthOf(relay.imported, 0)
        })
    )
  })
})
