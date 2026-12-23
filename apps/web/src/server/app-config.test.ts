import { randomUUID } from "node:crypto"

import { assert, layer } from "@effect/vitest"
import type { AppMount } from "@workspace/contracts"
import { Effect } from "effect"
import { afterAll, vi } from "vite-plus/test"

import {
  createAppRecordEffect,
  loadAppConfigEffect,
  updateAppConfigEffect,
} from "@/effect/managed-apps"
import { disposeAppRuntime } from "@/effect/runtime"
import type { AppMountChange } from "@/lib/app-mount-changes"
import type { AuthenticatedUser } from "@/lib/auth-session"
import type { AccessPermission } from "@/lib/permissions"
import {
  getAppConfigHandler,
  updateAppConfigHandler,
} from "@/server/app-access"
import { TestDatabase, describeMysql, resetDatabase } from "@/test/database"
import { insertGrant, insertRelay, insertRows, insertUser } from "@/test/seed"

vi.stubEnv("BETTER_AUTH_SECRETS", `1:${"x".repeat(32)}`)
afterAll(() => disposeAppRuntime())

// The Relay is the boundary: the volumes it has, and which of them each
// App's configuration names.
const relay = vi.hoisted(() => ({
  references: new Map<string, Array<string>>(),
  volumes: new Map<string, string>(),
  // The Apps besides those it was told of that use each volume.
  users: new Map<string, Array<string>>(),
}))

vi.mock("@/lib/relay-connection", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/relay-connection")>()),
  relayRpc: async (
    _relay: unknown,
    operation: string,
    payload: { appId?: string; volumeIds?: Array<string> }
  ) => {
    if (operation === "relay.volumes.read") {
      return {
        filesAvailable: true,
        measuring: false,
        missing: [],
        protection: { ready: true, reason: null },
        uncovered: [],
        volumes: [...relay.volumes].map(([id, name]) => ({
          createdAt: null,
          dockerName: `kiln-${id.slice(0, 12)}`,
          id,
          kind: "kiln",
          mountpoint: null,
          mounts: [],
          name,
          sizeBytes: null,
          users: [
            ...(relay.users.get(id) ?? []),
            ...[...relay.references]
              .filter(([, volumeIds]) => volumeIds.includes(id))
              .map(([appId]) => appId),
          ].map((appId) => ({
            appId,
            composeKey: null,
            configured: true,
            mounted: false,
          })),
        })),
      }
    }
    if (operation === "app.volumes.write") {
      if (payload.volumeIds!.some((id) => !relay.volumes.has(id))) {
        throw new Error("A volume it mounts no longer exists; choose another")
      }
      relay.references.set(payload.appId!, payload.volumeIds!)
      return payload
    }
    throw new Error(`Unexpected Relay operation ${operation}`)
  },
}))

const relayId = "1".repeat(12)
const appId = "a".repeat(12)
const target = { appId, relayId }

const sessionUser = (id: string): AuthenticatedUser => ({
  email: `${id}@example.test`,
  emailVerified: true,
  emailVerifiedAt: "2026-01-01T00:00:00.000Z",
  id,
  isDevelopmentBypass: false,
  name: id,
  role: "user",
  status: "enabled",
  twoFactorEnabled: false,
})

// App permissions are granted on a Relay, for every app on it.
const grant = (userId: string, permissions: ReadonlyArray<AccessPermission>) =>
  Effect.gen(function* () {
    const id = randomUUID()
    yield* insertGrant({
      id,
      relayId,
      resourceId: relayId,
      resourceType: "relay",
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

const fileMount: AppMount = {
  id: "conffile01",
  readOnly: true,
  service: null,
  source: { content: "secret = hunter2\n", type: "file" },
  target: "/etc/app.conf",
}

const hostMount = (path: string, readOnly: boolean): AppMount => ({
  id: "nodepath01",
  readOnly,
  service: null,
  source: { path, type: "host" },
  target: "/shared",
})

const seed = Effect.gen(function* () {
  yield* resetDatabase
  relay.references.clear()
  relay.volumes.clear()
  relay.users.clear()
  for (const id of [
    "owner",
    "manager",
    "files-manager",
    "host-manager",
    "volume-manager",
    "viewer",
  ]) {
    yield* insertUser(id)
  }
  yield* insertRelay(relayId, { created_by: "owner" })
  yield* grant("manager", ["app.read", "app.manage"])
  yield* grant("host-manager", ["app.read", "app.manage", "relay.files.write"])
  yield* grant("files-manager", [
    "app.read",
    "app.manage",
    "instance.files.write",
  ])
  yield* grant("volume-manager", ["app.read", "app.manage", "relay.configure"])
  yield* grant("viewer", ["app.read"])
  yield* createAppRecordEffect({
    appId,
    createdBy: "manager",
    name: "Website",
    relayId,
  })
  yield* updateAppConfigEffect(relayId, appId, (config) => ({
    ...config,
    environment: "TOKEN=abc",
    mounts: [fileMount, hostMount("/srv/shared", true)],
  }))
})

const saved = Effect.map(
  loadAppConfigEffect(relayId, appId),
  (app) => app!.config
)

const change = (userId: string, mounts: ReadonlyArray<AppMountChange>) =>
  Effect.promise(() =>
    updateAppConfigHandler(sessionUser(userId), {
      ...target,
      config: {},
      mounts,
    }).then(
      () => null,
      (error: unknown) => error
    )
  )

const sharedAt = (readOnly: boolean): AppMountChange => ({
  kind: "update",
  named: { target: "/shared" },
  readOnly,
})

describeMysql("app config", () => {
  layer(TestDatabase)((it) => {
    it.effect(
      "shows the files it mounts and its environment only to those who can change it",
      () =>
        Effect.gen(function* () {
          yield* seed

          const viewed = yield* Effect.promise(() =>
            getAppConfigHandler(sessionUser("viewer"), target)
          )
          assert.strictEqual(viewed.environmentHidden, true)
          assert.strictEqual(viewed.config.environment, "")
          assert.deepStrictEqual(viewed.config.mounts[0]?.source, {
            content: "",
            type: "file",
          })

          const managed = yield* Effect.promise(() =>
            getAppConfigHandler(sessionUser("manager"), target)
          )
          assert.strictEqual(managed.config.environment, "TOKEN=abc")
          assert.deepStrictEqual(managed.config.mounts[0], fileMount)
        })
    )

    it.effect(
      "takes permission to edit the node's files to mount a path on it anew",
      () =>
        Effect.gen(function* () {
          yield* seed

          // The path it already mounts, as it mounts it, needs nothing more.
          assert.isNull(yield* change("manager", [sharedAt(true)]))
          // Another path, or the same one made writable, does.
          for (const mounts of [
            [
              {
                kind: "add",
                mount: {
                  readOnly: true,
                  service: null,
                  source: { path: "/var/run/docker.sock", type: "host" },
                  target: "/docker.sock",
                },
              },
            ],
            [sharedAt(false)],
          ] satisfies Array<Array<AppMountChange>>) {
            assert.isNotNull(yield* change("manager", mounts))
          }
          assert.deepStrictEqual((yield* saved).mounts, [
            fileMount,
            hostMount("/srv/shared", true),
          ])

          assert.isNull(yield* change("host-manager", [sharedAt(false)]))
          assert.deepStrictEqual((yield* saved).mounts, [
            fileMount,
            hostMount("/srv/shared", false),
          ])
        })
    )

    it.effect(
      "mounts a volume already on its Relay only for whoever may reach what it holds",
      () =>
        Effect.gen(function* () {
          yield* seed
          // Another App's volume, and one no App uses.
          const theirs = "b".repeat(40)
          const unused = "c".repeat(40)
          relay.volumes.set(theirs, "Their data")
          relay.volumes.set(unused, "Left behind")
          relay.users.set(theirs, ["b".repeat(12)])
          const mount = (volumeId: string, at: string): AppMountChange => ({
            kind: "add",
            mount: {
              readOnly: false,
              service: null,
              source: { type: "volume", volumeId },
              target: at,
            },
          })

          // Managing this App reaches neither.
          assert.isNotNull(yield* change("manager", [mount(theirs, "/theirs")]))
          assert.isNotNull(yield* change("manager", [mount(unused, "/unused")]))
          assert.lengthOf((yield* saved).mounts, 2)

          // The permission that writes the other App's files reaches its
          // volume; one no App uses is the Relay's.
          assert.isNull(
            yield* change("files-manager", [mount(theirs, "/theirs")])
          )
          assert.isNotNull(
            yield* change("files-manager", [mount(unused, "/unused")])
          )
          assert.isNull(
            yield* change("volume-manager", [mount(unused, "/unused")])
          )
          assert.deepStrictEqual(relay.references.get(appId), [theirs, unused])

          // Once this App mounts it, changing that mount asks nothing more.
          assert.isNull(
            yield* change("manager", [
              { kind: "update", named: { target: "/theirs" }, readOnly: true },
            ])
          )
        })
    )

    it.effect("refuses a mount whose ID would name a path", () =>
      Effect.gen(function* () {
        yield* seed

        const error = yield* change("manager", [
          {
            kind: "add",
            mount: {
              ...fileMount,
              id: "../../network",
              target: "/etc/network.conf",
            },
          },
        ])

        assert.isNotNull(error)
        assert.deepStrictEqual((yield* saved).mounts[0], fileMount)
      })
    )
  })
})
