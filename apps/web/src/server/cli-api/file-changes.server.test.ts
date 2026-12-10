import { randomUUID } from "node:crypto"

import { assert, layer } from "@effect/vitest"
import { defaultAppConfig } from "@workspace/contracts"
import { Effect } from "effect"
import { afterAll, vi } from "vite-plus/test"

import { InstanceDirectory } from "@/effect/instance-ids"
import { disposeAppRuntime } from "@/effect/runtime"
import { askCliApi, insertCliCredential } from "@/test/cli-api"
import { TestDatabase, describeMysql, resetDatabase } from "@/test/database"
import { betterAuthSecrets } from "@/lib/environment"
import { insertGrant, insertRelay, insertRows, insertUser } from "@/test/seed"

import { encryptWithKeyring } from "../../../keyring.mjs"

// Before the imports above load Better Auth, which reads it.
vi.hoisted(() => vi.stubEnv("BETTER_AUTH_SECRETS", `1:${"x".repeat(32)}`))

const relayId = "1".repeat(12)
const appId = "a".repeat(12)
const ownerId = "owner"

// "data" is the App's; "loose" is no App's, on the Relay alone.
const volumes = vi.hoisted(() => [
  { id: "d".repeat(40), name: "data", appId: "a".repeat(12) },
  { id: "f".repeat(40), name: "loose", appId: null },
])
const mountpoint = (id: string) => `/var/lib/docker/volumes/kiln-${id}/_data`

// The Relay is the boundary: its volumes, and every change to files it was
// asked for, by root.
const relay = vi.hoisted(() => ({
  changes: [] as Array<Record<string, unknown>>,
  // Whether it knows yet which volumes Apps' settings name.
  referencesKnown: true,
  // Whether it finds a folder to delete isn't empty.
  notEmpty: false,
}))

vi.mock("@/lib/relay-connection", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/relay-connection")>()),
  relayRpc: async (
    _relay: unknown,
    operation: string,
    payload: Record<string, unknown>
  ) => {
    if (operation === "relay.volumes.read") {
      return {
        filesAvailable: true,
        measuring: false,
        missing: [],
        protection: { ready: relay.referencesKnown, reason: null },
        uncovered: [],
        volumes: volumes.map((volume) => ({
          createdAt: null,
          dockerName: `kiln-${volume.id}`,
          id: volume.id,
          kind: "kiln",
          mountpoint: mountpoint(volume.id),
          mounts: [],
          name: volume.name,
          sizeBytes: null,
          users: volume.appId
            ? [
                {
                  appId: volume.appId,
                  composeKey: null,
                  configured: true,
                  mounted: true,
                },
              ]
            : [],
        })),
      }
    }
    if (operation === "instance.files.mutate.result") {
      if (relay.notEmpty) {
        const { RelayUnavailableError } = await import("@/effect/errors")
        throw new RelayUnavailableError({
          code: "state_conflict",
          message: "A folder to delete isn't empty",
          retryable: false,
        })
      }
      relay.changes.push(payload)
      return { mutated: true }
    }
    throw new Error(`Unexpected Relay operation ${operation}`)
  },
}))

afterAll(() => disposeAppRuntime())

const seed = (
  permissions: ReadonlyArray<string>,
  mode: "full_access" | "read_only" = "full_access"
) =>
  Effect.gen(function* () {
    yield* resetDatabase
    relay.changes.length = 0
    relay.referencesKnown = true
    relay.notEmpty = false
    yield* insertRelay(relayId)
    yield* insertUser(ownerId, { emailVerifiedAt: new Date() })
    yield* insertRows("app", {
      app_id: appId,
      config_ciphertext: encryptWithKeyring(
        JSON.stringify({ ...defaultAppConfig, image: "nginx" }),
        betterAuthSecrets(),
        "kiln-app-config"
      ),
      created_at: Date.UTC(2026, 0, 1),
      created_by: ownerId,
      name: "Website",
      relay_id: relayId,
      updated_at: Date.UTC(2026, 0, 1),
    })
    const grant = randomUUID()
    yield* insertGrant({
      id: grant,
      relayId,
      resourceId: relayId,
      resourceType: "relay",
      state: "active",
      userId: ownerId,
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
    yield* directory.claim("app", appId, relayId)
    return (yield* insertCliCredential(ownerId, { mode })).token
  })

const change = (
  token: string,
  id: string,
  verb: "delete" | "folders" | "move",
  body: Record<string, unknown>
) =>
  askCliApi(`/instances/${id}/files/${verb}`, {
    token,
    method: "POST",
    body,
  })

const everyFilePermission = [
  "app.read",
  "instance.files.read",
  "instance.files.write",
  "instance.files.delete",
  "relay.files.read",
  "relay.files.write",
]

describeMysql("changing files from the CLI", () => {
  layer(TestDatabase)((it) => {
    it.effect(
      "deletes, moves and makes folders in an App's files, as its permissions allow",
      () =>
        Effect.gen(function* () {
          const token = yield* seed(["app.read", "instance.files.write"])
          const made = yield* change(token, appId, "folders", {
            path: "./uploads//images/",
          })
          assert.strictEqual(made.status, 200, made.text)
          assert.deepStrictEqual(made.body, { path: "uploads/images" })
          const moved = yield* change(token, appId, "move", {
            from: "a.txt",
            to: "uploads/a.txt",
          })
          assert.strictEqual(moved.status, 200, moved.text)
          // Changing files isn't deleting them.
          const refused = yield* change(token, appId, "delete", {
            paths: ["uploads"],
            recursive: true,
          })
          assert.strictEqual(refused.status, 403, refused.text)
          assert.deepStrictEqual(relay.changes, [
            {
              instanceId: `app:${appId}`,
              operation: "mkdir",
              path: "uploads/images",
            },
            {
              destination: "uploads/a.txt",
              instanceId: `app:${appId}`,
              operation: "rename",
              path: "a.txt",
            },
          ])
        }),
      60_000
    )

    it.effect(
      "changes an App's volume only inside it, and never a Relay's volume",
      () =>
        Effect.gen(function* () {
          const token = yield* seed(everyFilePermission)
          const deleted = yield* change(token, appId, "delete", {
            paths: ["cache", "logs/old.log"],
            recursive: false,
            volume: "data",
          })
          assert.strictEqual(deleted.status, 200, deleted.text)
          assert.deepStrictEqual(deleted.body, {
            paths: ["cache", "logs/old.log"],
          })

          // The volume's top folder is the volume, never deleted or moved
          // whole, nor is a path out of it taken.
          for (const path of [".", "./", "/", "../escape", "a/../../b"]) {
            const refused = yield* change(token, appId, "delete", {
              paths: [path],
              recursive: true,
              volume: "data",
            })
            assert.strictEqual(refused.status, 400, `${path}: ${refused.text}`)
          }
          for (const [from, to] of [
            [".", "moved"],
            ["cache", "."],
            ["cache", "../cache"],
          ] as const) {
            const refused = yield* change(token, appId, "move", {
              from,
              to,
              volume: "data",
            })
            assert.strictEqual(refused.status, 400, `${from}: ${refused.text}`)
          }

          // A Relay's volume opens in its host files, which a link left in
          // it can lead out of, so it's read here and never changed, which
          // is said before its Relay is asked for the volume.
          for (const [verb, body] of [
            ["delete", { paths: ["cache"], recursive: true, volume: "loose" }],
            ["folders", { path: "mods", volume: "loose" }],
            ["move", { from: "a.txt", to: "b.txt", volume: "loose" }],
            ["folders", { path: "mods", volume: "nowhere" }],
          ] as const) {
            const refused = yield* change(token, relayId, verb, body)
            assert.strictEqual(refused.status, 400, `${verb}: ${refused.text}`)
          }
          assert.deepStrictEqual(relay.changes, [
            {
              instanceId: `app:${appId}:volume:${volumes[0]!.id}`,
              operation: "delete",
              paths: ["cache", "logs/old.log"],
              recursive: false,
            },
          ])
        }),
      60_000
    )

    it.effect(
      "refuses a read-only link, and changes an App's own volume for its file permissions",
      () =>
        Effect.gen(function* () {
          const readOnly = yield* seed(everyFilePermission, "read_only")
          for (const [verb, body] of [
            ["delete", { paths: ["a.txt"], recursive: false }],
            ["folders", { path: "mods" }],
            ["move", { from: "a.txt", to: "b.txt" }],
          ] as const) {
            const refused = yield* change(readOnly, appId, verb, body)
            assert.strictEqual(refused.status, 403, `${verb}: ${refused.text}`)
          }

          // The App's own volume is changed for the App's file permissions.
          const token = yield* seed([
            "app.read",
            "instance.files.read",
            "instance.files.write",
            "instance.files.delete",
          ])
          const own = yield* change(token, appId, "folders", {
            path: "mods",
            volume: "data",
          })
          assert.strictEqual(own.status, 200, own.text)
          assert.deepStrictEqual(relay.changes, [
            {
              instanceId: `app:${appId}:volume:${volumes[0]!.id}`,
              operation: "mkdir",
              path: "mods",
            },
          ])
        }),
      60_000
    )

    it.effect(
      "changes none of an App's volumes until its Relay knows which are the App's",
      () =>
        Effect.gen(function* () {
          const token = yield* seed(everyFilePermission)
          relay.referencesKnown = false
          for (const [verb, body] of [
            ["delete", { paths: ["a.txt"], recursive: true, volume: "data" }],
            ["folders", { path: "mods", volume: "data" }],
            ["move", { from: "a.txt", to: "b.txt", volume: "data" }],
          ] as const) {
            const refused = yield* change(token, appId, verb, body)
            assert.strictEqual(refused.status, 409, `${verb}: ${refused.text}`)
          }
          assert.deepStrictEqual(relay.changes, [])
        }),
      60_000
    )

    it.effect(
      "says a folder to delete wasn't empty, so the CLI can name --recursive",
      () =>
        Effect.gen(function* () {
          const token = yield* seed(everyFilePermission)
          relay.notEmpty = true
          const refused = yield* change(token, appId, "delete", {
            paths: ["uploads"],
            recursive: false,
          })
          assert.strictEqual(refused.status, 409, refused.text)
          assert.strictEqual(refused.body?.reason, "directory_not_empty")
        }),
      60_000
    )
  })
})
