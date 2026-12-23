import { randomUUID } from "node:crypto"

import { assert, layer } from "@effect/vitest"
import { Effect, Ref } from "effect"
import { TestClock } from "effect/testing"
import { vi } from "vite-plus/test"

import type {
  InstanceHealth,
  RelayNode,
  RelaySystemUpdate,
  RelayVolumes,
} from "@workspace/contracts"
import type {
  AlertCondition,
  AlertOutcome,
  AlertsPending,
} from "@/alerts/decisions"
import {
  failedBackupsSource,
  failedDeploymentsSource,
  instanceHealthSource,
  unreachableAppsSource,
} from "@/alerts/instance-sources.server"
import {
  failedKilnBackupsSource,
  failedUpdatesSource,
  lowHostResourcesSource,
  offlineRelaysSource,
  stuckBackupDeletesSource,
} from "@/alerts/kiln-sources.server"
import { watchSourceEffect, type AlertSource } from "@/alerts/worker.server"
import {
  deleteAlertsEffect,
  listAlertsEffect,
  openAlertEffect,
} from "@/effect/alerts"
import { Database } from "@/effect/database"
import { saveNotificationPreferencesEffect } from "@/effect/notification-preferences"
import {
  listNotificationsEffect,
  notifyUsersEffect,
} from "@/effect/notifications"
import { alertPageSize } from "@/lib/alerts"
import { recordUptimeEffect } from "@/effect/uptime"
import type { AuthenticatedUser } from "@/lib/auth-session"
import { databaseTable } from "@/lib/database-config"
import { TestDatabase, describeMysql, resetDatabase } from "@/test/database"
import {
  insertBackup,
  insertGrant,
  insertInstance,
  insertRelay,
  insertRows,
  insertUser,
} from "@/test/seed"

// The Relays are the boundary: what each says of the instances it runs.
const reported = vi.hoisted(() => new Map<string, Array<InstanceHealth>>())
const updatesOf = vi.hoisted(() => new Map<string, Array<RelaySystemUpdate>>())
vi.mock("@/lib/relay-connection", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/relay-connection")>()),
  relayInstanceHealth: (relayId: string) => reported.get(relayId) ?? null,
  relayConnectionNode: (relayId: string) => {
    const host = hostOf.get(relayId)
    if (host) return host
    const version = versionOf.get(relayId)
    return version === undefined ? null : { version }
  },
  relaySystemUpdates: (relayId: string) => updatesOf.get(relayId) ?? null,
}))
const hostOf = vi.hoisted(
  () => new Map<string, Pick<RelayNode, "memory" | "storage">>()
)
const versionOf = vi.hoisted(() => new Map<string, string>())
const volumesOf = vi.hoisted(() => new Map<string, RelayVolumes>())
vi.mock("@/lib/volume-reads.server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/volume-reads.server")>()),
  readRelayVolumes: async ({ id }: { id: string }) => {
    const volumes = volumesOf.get(id)
    if (!volumes) throw new Error("The Relay can't be reached")
    return volumes
  },
}))

const start = Date.parse("2026-12-01T12:00:00.000Z")
const relayId = "relay0000001"
const lobby = "server000001"
const survival = "server000002"

const person = (id: string, role: "admin" | "user" = "user") =>
  ({ id, role }) as AuthenticatedUser
const admin = person("admin", "admin")
const owner = person("owner")

const kiln = Effect.gen(function* () {
  yield* resetDatabase
  yield* TestClock.setTime(start)
  yield* insertUser("admin", { role: "admin" })
  yield* insertUser("owner")
  yield* insertRelay(relayId)
  yield* insertInstance(relayId, lobby, { display_name: "Lobby" })
  yield* insertInstance(relayId, survival, { display_name: "Survival" })
  const grant = "00000000-0000-4000-8000-0000000000c1"
  yield* insertGrant({
    id: grant,
    relayId,
    resourceId: lobby,
    resourceType: "instance",
    userId: "owner",
  })
  yield* insertRows("access_selection", {
    access_id: grant,
    selection_key: "instance.read",
    selection_kind: "permission",
  })
})

const down = (id: string, name: string): AlertCondition => ({
  key: `instance.unhealthy:${relayId}:${id}`,
  news: true,
  subject: {
    detail: "It exited with code 1",
    kind: "instance.unhealthy",
    resource: { id, name, relayId, type: "instance" },
    state: "down",
  },
})

// A source that finds whatever the test says it does.
const watched = Effect.gen(function* () {
  const pending = yield* Ref.make<AlertsPending>(new Map())
  return (
    conditions: ReadonlyArray<AlertCondition>,
    outcome: AlertOutcome = "recovered"
  ) => {
    const source: AlertSource = {
      every: "1 minute",
      kinds: ["instance.unhealthy"],
      name: "test",
      patience: { opensAfterMs: 0, recoversAfterMs: 0 },
      read: Effect.succeed({ conditions, outcome: () => outcome }),
    }
    return watchSourceEffect(source, pending)
  }
})

const look = (source: AlertSource) =>
  Effect.gen(function* () {
    const pending = yield* Ref.make<AlertsPending>(new Map())
    yield* watchSourceEffect(source, pending)
  })

const inbox = (user: AuthenticatedUser) =>
  Effect.map(listNotificationsEffect(user), (notifications) =>
    notifications.map(({ content }) => ({
      kind: String(content.kind),
      name: "resource" in content ? content.resource?.name : null,
      resolved: "resolvedAt" in content && content.resolvedAt !== null,
    }))
  )

const openNames = (user: AuthenticatedUser) =>
  Effect.map(listAlertsEffect(user, { state: "open" }), (alerts) =>
    alerts.map((alert) => ("resource" in alert ? alert.resource?.name : null))
  )

describeMysql("alerts", () => {
  layer(TestDatabase, { timeout: "300 seconds" })((it) => {
    it.effect("tells those who can see it once, and again once it's over", () =>
      Effect.gen(function* () {
        yield* kiln
        const sees = yield* watched
        yield* sees([down(lobby, "Lobby")])
        yield* sees([down(lobby, "Lobby")])
        const wrong = [
          { kind: "instance.unhealthy", name: "Lobby", resolved: false },
        ]
        assert.deepStrictEqual(yield* inbox(admin), wrong)
        assert.deepStrictEqual(yield* inbox(owner), wrong)

        yield* TestClock.adjust("5 minutes")
        yield* sees([], "unknown")
        assert.deepStrictEqual(yield* openNames(owner), ["Lobby"])

        yield* sees([])
        assert.deepStrictEqual(yield* openNames(owner), [])
        assert.deepStrictEqual(yield* inbox(owner), [
          { kind: "instance.unhealthy", name: "Lobby", resolved: true },
        ])
        const [ended] = yield* listAlertsEffect(owner, { state: "resolved" })
        assert.strictEqual(ended?.resolvedAt, start + 300_000)
      })
    )

    it.effect("clears what people were told when someone stops it", () =>
      Effect.gen(function* () {
        yield* kiln
        const sees = yield* watched
        yield* sees([down(lobby, "Lobby")])
        yield* sees([], "ended")
        assert.deepStrictEqual(yield* inbox(owner), [])
        assert.deepStrictEqual(yield* openNames(admin), [])
      })
    )

    it.effect("shows each person only what they can read", () =>
      Effect.gen(function* () {
        yield* kiln
        yield* insertUser("stranger")
        const sees = yield* watched
        yield* sees([down(lobby, "Lobby"), down(survival, "Survival")])
        assert.sameMembers(yield* openNames(admin), ["Lobby", "Survival"])
        assert.deepStrictEqual(yield* openNames(owner), ["Lobby"])
        assert.deepStrictEqual(yield* openNames(person("stranger")), [])
        assert.deepStrictEqual(yield* inbox(person("stranger")), [])
      })
    )

    it.effect("takes a Relay's word only for instances that are its own", () =>
      Effect.gen(function* () {
        yield* kiln
        const other = "relay0000002"
        yield* insertRelay(other)
        const isDown: InstanceHealth = {
          id: lobby,
          reason: null,
          service: null,
          state: "down",
          type: "instance",
        }
        const pending = yield* Ref.make<AlertsPending>(new Map())
        const watch = watchSourceEffect(instanceHealthSource, pending)
        reported.set(relayId, []).set(other, [isDown])
        yield* watch
        yield* TestClock.adjust("2 minutes")
        yield* watch
        assert.deepStrictEqual(yield* openNames(admin), [])

        reported.set(relayId, [isDown])
        yield* watch
        yield* TestClock.adjust("2 minutes")
        yield* watch
        assert.deepStrictEqual(yield* openNames(admin), ["Lobby"])
        reported.clear()
      })
    )

    it.effect("goes with the instance it was about", () =>
      Effect.gen(function* () {
        yield* kiln
        const sees = yield* watched
        yield* sees([down(lobby, "Lobby"), down(survival, "Survival")])
        yield* deleteAlertsEffect({ id: lobby, kind: "instance", relayId })
        assert.deepStrictEqual(yield* openNames(admin), ["Survival"])
        assert.deepStrictEqual(yield* inbox(owner), [])
      })
    )

    it.effect("takes a volume's failed backup as that of the App it's of", () =>
      Effect.gen(function* () {
        yield* kiln
        const appId = "app000000001"
        const volumeId = "3f786850e387550fdab836ed7e6dc881de23001b"
        yield* insertRows("app", {
          app_id: appId,
          config_ciphertext: "config",
          created_at: 0,
          created_by: "admin",
          name: "Shop",
          owner_id: "admin",
          relay_id: relayId,
          updated_at: 0,
        })
        yield* insertBackup("00000000-0000-4000-8000-0000000000b1", {
          completed_at: start,
          created_at: start,
          relay_id: relayId,
          status: "failed",
          target_id: volumeId,
          target_kind: "volume",
        })
        const used = (...apps: ReadonlyArray<string>) =>
          volumesOf.set(relayId, {
            filesAvailable: true,
            measuring: false,
            missing: [],
            protection: { ready: true, reason: null },
            uncovered: [],
            volumes: [
              {
                createdAt: null,
                dockerName: "shop-data",
                id: volumeId,
                kind: "kiln",
                mountpoint: null,
                mounts: [],
                name: "Shop data",
                sizeBytes: null,
                users: apps.map((id) => ({
                  appId: id,
                  composeKey: null,
                  configured: true,
                  mounted: true,
                })),
              },
            ],
          })
        used(appId)
        yield* look(failedBackupsSource)
        assert.deepStrictEqual(yield* openNames(admin), ["Shop"])

        // Its Relay went away, so nobody knows whose it is.
        volumesOf.clear()
        yield* look(failedBackupsSource)
        assert.deepStrictEqual(yield* openNames(admin), ["Shop"])

        used(appId, "app000000002")
        yield* look(failedBackupsSource)
        assert.deepStrictEqual(yield* openNames(admin), [])
        volumesOf.clear()
      })
    )

    it.effect("tells of a recovery only those who heard of it", () =>
      Effect.gen(function* () {
        yield* kiln
        const hears = (inbox: boolean) =>
          saveNotificationPreferencesEffect("owner", {
            kinds: {
              "instance.unhealthy": { email: false, inbox, push: inbox },
            },
          })
        yield* hears(false)
        const sees = yield* watched
        yield* sees([down(lobby, "Lobby")])
        yield* hears(true)
        yield* sees([])
        assert.deepStrictEqual(yield* inbox(owner), [])
        assert.strictEqual((yield* inbox(admin)).length, 1)
      })
    )

    it.effect("follows an instance's newest deployment and backup", () =>
      Effect.gen(function* () {
        yield* kiln
        const deployed = (
          id: number,
          status: "failed" | "succeeded",
          row: object = {}
        ) =>
          insertRows("deployment", {
            finished_at: start + id,
            id: `00000000-0000-4000-8000-00000000000${id}`,
            instance_id: lobby,
            instance_kind: "server",
            relay_id: relayId,
            started_at: start + id,
            status,
            trigger: "manual",
            ...row,
          })
        const backedUp = (id: number, status: "available" | "failed") =>
          insertBackup(`00000000-0000-4000-8000-0000000000b${id}`, {
            completed_at: start + id,
            created_at: start + id,
            relay_id: relayId,
            status,
            target_id: lobby,
          })
        // Whoever started it knows.
        yield* deployed(1, "failed", { triggered_by: "owner" })
        yield* backedUp(1, "failed")
        yield* look(failedDeploymentsSource)
        yield* look(failedBackupsSource)
        assert.sameMembers(
          (yield* listAlertsEffect(owner, { state: "open" })).map(({ kind }) =>
            String(kind)
          ),
          ["instance.backup-failed", "instance.deploy-failed"]
        )
        assert.deepStrictEqual(
          (yield* inbox(owner)).map(({ kind }) => kind),
          ["instance.backup-failed"]
        )
        yield* deployed(2, "succeeded")
        yield* backedUp(2, "available")
        yield* look(failedDeploymentsSource)
        yield* look(failedBackupsSource)
        assert.deepStrictEqual(yield* openNames(owner), [])
        assert.deepStrictEqual(yield* inbox(admin), [])
      })
    )

    it.effect("tells only those who run Kiln about Kiln", () =>
      Effect.gen(function* () {
        yield* kiln
        yield* insertBackup("00000000-0000-4000-8000-0000000000d1", {
          completed_at: start,
          created_at: start,
          relay_id: relayId,
          status: "failed",
          target_id: relayId,
          target_kind: "platform",
        })
        yield* look(failedKilnBackupsSource)
        yield* look(failedBackupsSource)
        const kinds = (user: AuthenticatedUser) =>
          Effect.map(listAlertsEffect(user, { state: "open" }), (alerts) =>
            alerts.map(({ kind }) => String(kind))
          )
        assert.deepStrictEqual(yield* kinds(admin), ["kiln.backup-failed"])
        assert.deepStrictEqual(yield* kinds(owner), [])
        assert.deepStrictEqual(yield* inbox(owner), [])
        assert.lengthOf(yield* inbox(admin), 1)
        assert.deepStrictEqual(
          yield* listAlertsEffect(admin, { scope: "instance", state: "open" }),
          []
        )
      })
    )

    it.effect("shows why an update failed only to whoever can update", () =>
      Effect.gen(function* () {
        yield* kiln
        for (const [user, permissions] of [
          ["reader", ["relay.read"]],
          ["updater", ["relay.read", "relay.update"]],
        ] as const) {
          yield* insertUser(user)
          const grant = randomUUID()
          yield* insertGrant({
            id: grant,
            relayId,
            resourceId: relayId,
            resourceType: "relay",
            userId: user,
          })
          yield* insertRows(
            "access_selection",
            permissions.map((permission) => ({
              access_id: grant,
              selection_key: permission,
              selection_kind: "permission",
            }))
          )
        }
        const row = (at: number, kind: string, content: object) => ({
          alert_key: `${kind}:${at}`,
          content: JSON.stringify(content),
          id: randomUUID(),
          kind,
          open_key: null,
          opened_at: start + at,
          relay_id: relayId,
          resolved_at: start + at,
          resource_id: relayId,
          scope: "kiln",
        })
        const resource = {
          id: relayId,
          name: "Home",
          relayId,
          type: "relay",
        }
        // The one everyone sees is older than a whole page of the others.
        yield* insertRows("alert", [
          row(0, "relay.offline", { detail: null, resource }),
          ...Array.from({ length: alertPageSize }, (_, index) =>
            row(index + 1, "kiln.update-failed", {
              detail: "No space left in /srv/kiln",
              resource,
              version: "2.0.0",
            })
          ),
        ])
        // Told while they could update it, or as an administrator who looks
        // as a person now.
        for (const id of ["reader", "updater"])
          yield* notifyUsersEffect([id], `told:${id}`, {
            alertId: randomUUID(),
            detail: "No space left in /srv/kiln",
            kind: "kiln.update-failed",
            openedAt: start,
            resolvedAt: null,
            resource: { ...resource, type: "relay" },
            version: "2.0.0",
          })
        for (const view of [undefined, "personal"] as const) {
          const seen = (id: string) =>
            inbox({ ...person(id), ...(view && { adminView: view }) })
          assert.deepStrictEqual(yield* seen("reader"), [])
          assert.strictEqual((yield* seen("updater")).length, 1)
        }
        const kinds = (id: string) =>
          Effect.map(
            listAlertsEffect(person(id), { state: "resolved" }),
            (alerts) => alerts.map(({ kind }) => String(kind))
          )
        assert.deepStrictEqual(yield* kinds("reader"), ["relay.offline"])
        assert.deepStrictEqual(
          yield* kinds("updater"),
          Array.from({ length: alertPageSize }, () => "kiln.update-failed")
        )
      })
    )

    it.effect("tells once of an update that fails again when retried", () =>
      Effect.gen(function* () {
        yield* kiln
        const update = (minutes: number, status: RelaySystemUpdate["status"]) =>
          // A Relay reports only the newest of each component.
          updatesOf.set(relayId, [
            {
              component: "relay",
              error: status === "failed" ? "No space left" : null,
              finishedAt: null,
              id: randomUUID(),
              startedAt: new Date(start + minutes * 60_000).toISOString(),
              status,
              version: "2.0.0",
            },
          ])
        versionOf.set(relayId, "1.0.0")
        for (const status of ["failed", "running", "failed"] as const) {
          update(-1, status)
          yield* look(failedUpdatesSource)
          assert.deepStrictEqual(
            (yield* inbox(admin)).map(({ resolved }) => resolved),
            [false]
          )
          assert.strictEqual(
            (yield* listAlertsEffect(admin, { state: "resolved" })).length,
            0
          )
        }
        const open = Effect.map(
          listAlertsEffect(admin, { state: "open" }),
          (alerts) => alerts.length
        )
        // Updated by hand. That holds once it's away and doesn't say.
        versionOf.set(relayId, "2.0.0")
        yield* look(failedUpdatesSource)
        assert.strictEqual(yield* open, 0)
        versionOf.clear()
        yield* look(failedUpdatesSource)
        assert.strictEqual(yield* open, 0)
        updatesOf.clear()
      })
    )

    it.effect("opens for a Relay that stays away, until it's turned off", () =>
      Effect.gen(function* () {
        yield* kiln
        const pending = yield* Ref.make<AlertsPending>(new Map())
        const watch = watchSourceEffect(offlineRelaysSource, pending)
        yield* watch
        assert.lengthOf(yield* openNames(admin), 0)
        yield* TestClock.adjust("2 minutes")
        yield* watch
        assert.lengthOf(yield* openNames(admin), 1)
        const database = yield* Database
        yield* database.execute(
          "test.disable",
          `UPDATE ${databaseTable("relay")} SET enabled = 0`
        )
        yield* watch
        assert.lengthOf(yield* openNames(admin), 0)
        assert.deepStrictEqual(yield* inbox(admin), [])
      })
    )

    it.effect(
      "tells when a host stays low on disk, until it clearly isn't",
      () =>
        Effect.gen(function* () {
          yield* kiln
          const gib = 1024 ** 3
          const free = (disk: number, memory = 16) =>
            hostOf.set(relayId, {
              memory: {
                assignableBytes: 32 * gib,
                totalBytes: 32 * gib,
                usedBytes: (32 - memory) * gib,
              },
              storage: { totalBytes: 100 * gib, usedBytes: (100 - disk) * gib },
            })
          const pending = yield* Ref.make<AlertsPending>(new Map())
          const watch = watchSourceEffect(lowHostResourcesSource, pending)
          const stays = Effect.gen(function* () {
            yield* watch
            yield* TestClock.adjust("5 minutes")
            yield* watch
          })
          const open = Effect.map(
            listAlertsEffect(admin, { state: "open" }),
            (alerts) => alerts.map(({ kind }) => String(kind))
          )
          free(9)
          yield* watch
          assert.deepStrictEqual(yield* open, [])
          yield* stays
          assert.deepStrictEqual(yield* open, ["relay.disk-low"])

          // Hovering at the limit, or away: nothing says it's over.
          free(11)
          yield* stays
          assert.deepStrictEqual(yield* open, ["relay.disk-low"])
          hostOf.clear()
          yield* stays
          assert.deepStrictEqual(yield* open, ["relay.disk-low"])

          free(40, 1)
          yield* stays
          assert.deepStrictEqual(yield* open, ["relay.memory-low"])
          assert.sameDeepMembers(yield* inbox(admin), [
            { kind: "relay.disk-low", name: relayId, resolved: true },
            { kind: "relay.memory-low", name: relayId, resolved: false },
          ])
          assert.deepStrictEqual(yield* inbox(owner), [])
          hostOf.clear()
        })
    )

    it.effect("doesn't tell those who know why an App can't be reached", () =>
      Effect.gen(function* () {
        yield* kiln
        const sees = yield* watched
        yield* sees([down(lobby, "Lobby")])
        const unreachable: AlertCondition = {
          key: `instance.unreachable:${lobby}`,
          news: true,
          subject: {
            detail: "HTTP 502",
            kind: "instance.unreachable",
            resource: { id: lobby, name: "Lobby", relayId, type: "instance" },
            url: "https://lobby.example.com",
          },
          toldBy: [`instance.unhealthy:${relayId}:${lobby}`],
        }
        yield* insertUser("newcomer", { role: "admin" })
        // They have it, but never heard of it.
        const database = yield* Database
        yield* database.execute(
          "test.mute",
          `UPDATE ${databaseTable("notification")}
              SET dismissed_at = created_at WHERE user_id = 'admin'`
        )
        yield* openAlertEffect(unreachable)
        const kinds = (user: AuthenticatedUser) =>
          Effect.map(inbox(user), (all) => all.map(({ kind }) => kind))
        assert.deepStrictEqual(yield* kinds(owner), ["instance.unhealthy"])
        assert.deepStrictEqual(yield* kinds(person("newcomer", "admin")), [
          "instance.unreachable",
        ])
        assert.deepStrictEqual(yield* kinds(admin), ["instance.unreachable"])
        assert.lengthOf(yield* openNames(owner), 2)
      })
    )

    it.effect("says an App is down only from a check that isn't old", () =>
      Effect.gen(function* () {
        yield* kiln
        const appId = "app000000001"
        yield* insertRows("app", {
          app_id: appId,
          config_ciphertext: "config",
          created_at: 0,
          created_by: "admin",
          name: "Shop",
          owner_id: "admin",
          relay_id: relayId,
          updated_at: 0,
        })
        const minutes = 60_000
        const downAt = (checkedAt: number) =>
          recordUptimeEffect([
            {
              checkedAt,
              counts: { down: 1, latencyMs: null, up: 0 },
              detail: "HTTP 502",
              failingSince: start,
              failures: 2,
              instanceId: appId,
              latencyMs: null,
              relayId,
              routed: true,
              since: start,
              state: "down",
              upAt: start - minutes,
              url: "https://shop.example.com",
              vantages: [],
            },
          ])
        yield* downAt(start)
        yield* TestClock.setTime(start + 20 * minutes)
        yield* look(unreachableAppsSource)
        assert.deepStrictEqual(yield* openNames(admin), [])
        yield* downAt(start + 20 * minutes)
        yield* look(unreachableAppsSource)
        assert.deepStrictEqual(yield* openNames(admin), ["Shop"])
        // Nothing says it's back, either.
        yield* TestClock.setTime(start + 40 * minutes)
        yield* look(unreachableAppsSource)
        assert.deepStrictEqual(yield* openNames(admin), ["Shop"])
      })
    )

    it.effect("notices a backup that can't be deleted", () =>
      Effect.gen(function* () {
        yield* kiln
        const backup = "00000000-0000-4000-8000-0000000000e0"
        yield* insertBackup(backup, {
          relay_id: relayId,
          status: "available",
          target_id: lobby,
        })
        const failsToDelete = (id: number) =>
          insertRows("backup_task", {
            backup_id: backup,
            created_at: start,
            id: `00000000-0000-4000-8000-0000000000e${id}`,
            status: "failed",
            task_kind: "delete",
            updated_at: start,
          })
        yield* failsToDelete(1)
        yield* failsToDelete(2)
        yield* look(stuckBackupDeletesSource)
        assert.lengthOf(yield* openNames(admin), 0)
        yield* failsToDelete(3)
        yield* look(stuckBackupDeletesSource)
        assert.lengthOf(yield* openNames(admin), 1)
        yield* TestClock.adjust("25 hours")
        yield* look(stuckBackupDeletesSource)
        assert.lengthOf(yield* openNames(admin), 0)
      })
    )
  })
})
