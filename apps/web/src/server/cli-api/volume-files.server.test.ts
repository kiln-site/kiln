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
const otherAppId = "b".repeat(12)
const ownerId = "owner"

// The App uses "data"; another App uses "other"; none uses "loose".
const volumes = vi.hoisted(() => [
  { id: "d".repeat(40), name: "data", appId: "a".repeat(12) },
  { id: "e".repeat(40), name: "other", appId: "b".repeat(12) },
  { id: "f".repeat(40), name: "loose", appId: null },
])
const mountpoint = (id: string) => `/var/lib/docker/volumes/kiln-${id}/_data`

// The Relay is the boundary: its volumes, whether it can read their files,
// and every folder or file it was asked for, by root and path.
const relay = vi.hoisted(() => ({
  filesAvailable: true,
  asked: [] as Array<{ root: string; path: string }>,
}))

vi.mock("@/lib/relay-connection", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/relay-connection")>()),
  relayRpc: async (
    _relay: unknown,
    operation: string,
    payload: { instanceId?: string; path?: string }
  ) => {
    if (operation === "relay.volumes.read") {
      return {
        filesAvailable: relay.filesAvailable,
        measuring: false,
        missing: [],
        protection: { ready: true, reason: null },
        uncovered: [],
        volumes: volumes.map((volume) => ({
          createdAt: null,
          dockerName: `kiln-${volume.id}`,
          id: volume.id,
          kind: "kiln",
          mountpoint: `/var/lib/docker/volumes/kiln-${volume.id}/_data`,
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
    // As the Relay answers: relative paths, a folder's ending in a slash.
    const root = payload.instanceId!
    const path = (payload.path ?? "").replace(/^\/+|\/+$/gu, "")
    relay.asked.push({ root, path })
    if (operation === "instance.files.directory.list") {
      const directory = path ? `${path}/` : ""
      return {
        cursor: null,
        directory,
        entries: [
          {
            kind: "directory",
            modifiedAt: 1,
            path: `${directory}sub/`,
            size: null,
          },
          {
            kind: "file",
            modifiedAt: 1,
            path: `${directory}hello.txt`,
            size: 6,
          },
        ],
        instanceId: root,
      }
    }
    if (operation === "instance.files.read") {
      return {
        content: "hello\n",
        decodedSize: 6,
        encoding: "utf8",
        instanceId: root,
        modifiedAt: "2026-01-01T00:00:00.000Z",
        path,
        readOnly: false,
        size: 6,
      }
    }
    throw new Error(`Unexpected Relay operation ${operation}`)
  },
}))

afterAll(() => disposeAppRuntime())

// The owner may read the Relay's Apps and their files, and with
// `relay.files.read` the Relay's own files.
const seed = (permissions: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    yield* resetDatabase
    relay.filesAvailable = true
    relay.asked.length = 0
    yield* insertRelay(relayId)
    yield* insertUser(ownerId, { emailVerifiedAt: new Date() })
    for (const id of [appId, otherAppId]) {
      yield* insertRows("app", {
        app_id: id,
        config_ciphertext: encryptWithKeyring(
          JSON.stringify({ ...defaultAppConfig, image: "nginx" }),
          betterAuthSecrets(),
          "kiln-app-config"
        ),
        created_at: Date.UTC(2026, 0, 1),
        created_by: ownerId,
        name: `App ${id.slice(0, 1)}`,
        relay_id: relayId,
        updated_at: Date.UTC(2026, 0, 1),
      })
    }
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
    yield* directory.claim("app", otherAppId, relayId)
    return (yield* insertCliCredential(ownerId)).token
  })

const listed = (token: string, id: string, volume: string, path = "") =>
  askCliApi(`/instances/${id}/files?volume=${volume}&path=${path}`, { token })

describeMysql("reading a volume's files from the CLI", () => {
  layer(TestDatabase)((it) => {
    it.effect(
      "reads one of an App's volumes as that App's files, and no other App's",
      () =>
        Effect.gen(function* () {
          const token = yield* seed(["app.read", "instance.files.read"])
          const [data] = volumes
          const list = yield* listed(token, appId, "data", "sub")
          assert.strictEqual(list.status, 200, list.text)
          assert.deepStrictEqual(list.body, {
            path: "sub/",
            entries: [
              {
                kind: "directory",
                modifiedAt: 1,
                path: "sub/sub/",
                size: null,
              },
              { kind: "file", modifiedAt: 1, path: "sub/hello.txt", size: 6 },
            ],
            cursor: null,
          })
          const read = yield* askCliApi(
            `/instances/${appId}/files/content?volume=${data!.id}&path=hello.txt`,
            { token }
          )
          assert.strictEqual(read.status, 200, read.text)
          assert.strictEqual(read.body?.content, "hello\n")
          assert.deepStrictEqual(relay.asked, [
            { root: `app:${appId}:volume:${data!.id}`, path: "sub" },
            { root: `app:${appId}:volume:${data!.id}`, path: "hello.txt" },
          ])

          // Another App's volume, or one no App uses, isn't among this App's.
          for (const volume of ["other", "loose"]) {
            const refused = yield* listed(token, appId, volume)
            assert.strictEqual(refused.status, 404, refused.text)
          }
          // Through the Relay, its files take `relay.files.read`.
          const relayFiles = yield* listed(token, relayId, "loose")
          assert.strictEqual(relayFiles.status, 403, relayFiles.text)
          assert.strictEqual(relay.asked.length, 2)
        }),
      60_000
    )

    it.effect(
      "refuses an App's volume to those who may read the App but not its files",
      () =>
        Effect.gen(function* () {
          const token = yield* seed(["app.read"])
          const refused = yield* listed(token, appId, "data")
          assert.strictEqual(refused.status, 403, refused.text)
          const read = yield* askCliApi(
            `/instances/${appId}/files/content?volume=data&path=hello.txt`,
            { token }
          )
          assert.strictEqual(read.status, 403, read.text)
          assert.deepStrictEqual(relay.asked, [])
        }),
      60_000
    )

    it.effect(
      "reads a Relay's volume where it's mounted on the node, as the Relay's files",
      () =>
        Effect.gen(function* () {
          const token = yield* seed(["relay.files.read"])
          const loose = volumes[2]!
          const within = mountpoint(loose.id).slice(1)
          const list = yield* listed(token, relayId, "loose", "sub")
          assert.strictEqual(list.status, 200, list.text)
          // Its paths are the volume's, not the node's.
          assert.deepStrictEqual(list.body, {
            path: "sub/",
            entries: [
              {
                kind: "directory",
                modifiedAt: 1,
                path: "sub/sub/",
                size: null,
              },
              { kind: "file", modifiedAt: 1, path: "sub/hello.txt", size: 6 },
            ],
            cursor: null,
          })
          const top = yield* listed(token, relayId, "loose")
          assert.strictEqual(top.status, 200, top.text)
          assert.strictEqual(top.body?.path, "")
          assert.deepStrictEqual(relay.asked, [
            { root: `relay:${relayId}`, path: `${within}/sub` },
            { root: `relay:${relayId}`, path: within },
          ])

          // A Relay that can't read its volumes' files says so.
          relay.filesAvailable = false
          const unavailable = yield* listed(token, relayId, "loose")
          assert.strictEqual(unavailable.status, 409, unavailable.text)
        }),
      60_000
    )
  })
})
