import {
  describeBackupFailure,
  knownBackupFailureCode,
  scopeType,
  type InstanceHealth,
  type ResourceType,
} from "@workspace/contracts"
import type { RowDataPacket } from "mysql2/promise"
import { Clock, Effect } from "effect"

import type { AlertCondition, AlertReading } from "@/alerts/decisions"
import type { AlertSource } from "@/alerts/worker.server"
import { Database } from "@/effect/database"
import { promiseEffect } from "@/effect/promise"
import {
  nobodysUptime,
  uptimeMonitorsEffect,
  uptimeOwnersEffect,
  uptimeRecordsEffect,
  type UptimeRecord,
} from "@/effect/uptime"
import { databaseTable } from "@/lib/database-config"
import type { NotificationResource } from "@/lib/notifications"
import { relayConnected, relayInstanceHealth } from "@/lib/relay-connection"
import { listPersistedRelaysEffect } from "@/lib/relay-registry"
import { uptimeDefaults, uptimeTiming } from "@/lib/uptime"
import { readRelayVolumes } from "@/lib/volume-reads.server"
import { checkedTooLongAgo } from "@/uptime/decisions"

const minute = 60_000
const day = 86_400_000

// How far back a failure still counts, and how recent it must be to open an
// alert, so a Hearth that starts watching doesn't tell of old ones.
const failureWindow = 30 * day
export const backupFailureWindow = failureWindow
export const failureIsNews = 3 * day

/** The key of an instance's failed backup or deployment. */
export const instanceFailureKey = (
  kind: "instance.backup-failed" | "instance.deploy-failed",
  relayId: string,
  id: string
) => `${kind}:${relayId}:${id}`

type NamedInstance = Pick<NotificationResource, "id" | "relayId"> & {
  readonly type: ResourceType
}

interface NamedRow extends RowDataPacket {
  id: string
  name: string
  relay_id: string
  type: ResourceType
}

const nameKey = ({ id, relayId, type }: NamedInstance) =>
  `${type}:${relayId}:${id}`

/**
 * What Hearth calls each of these, for one it has of that kind on that Relay.
 * A Relay says which instances it runs, and only Hearth knows whose they are:
 * without this one could have another Relay's named to its own people.
 */
export const instanceNamesEffect = Effect.fnUntraced(function* (
  instances: ReadonlyArray<NamedInstance>
) {
  const names = new Map<string, string>()
  const nameOf = (instance: NamedInstance) => names.get(nameKey(instance))
  const ids = [...new Set(instances.map(({ id }) => id))]
  if (!ids.length) return nameOf
  const database = yield* Database
  const list = ids.map(() => "?").join(", ")
  const rows = yield* database.queryRows<NamedRow>(
    "alerts.instanceNames",
    `SELECT 'app' AS type, relay_id, app_id AS id, name
       FROM ${databaseTable("app")}
      WHERE app_id IN (${list})
     UNION ALL
     SELECT 'database', relay_id, database_id, name
       FROM ${databaseTable("database")}
      WHERE database_id IN (${list})
     UNION ALL
     SELECT 'instance', relay_id, instance_id,
            COALESCE(display_name, source_name, instance_id)
       FROM ${databaseTable("instance")}
      WHERE instance_id IN (${list})`,
    [...ids, ...ids, ...ids]
  )
  for (const { id, name, relay_id: relayId, type } of rows)
    names.set(nameKey({ id, relayId, type }), name)
  return nameOf
})

const unhealthyKey = (relayId: string, id: string) =>
  `instance.unhealthy:${relayId}:${id}`

/** Instances failing their health check, or down when nobody stopped them. */
export const instanceHealthSource: AlertSource = {
  every: "15 seconds",
  kinds: ["instance.unhealthy"],
  name: "instance health",
  patience: { opensAfterMs: minute, recoversAfterMs: minute },
  read: Effect.gen(function* () {
    const relays = (yield* listPersistedRelaysEffect()).filter(
      ({ enabled }) => enabled
    )
    const health = new Map<string, InstanceHealth["state"]>()
    const silent = new Set<string>()
    const wrong: Array<InstanceHealth & { relayId: string }> = []
    for (const { id: relayId } of relays) {
      const reported = relayInstanceHealth(relayId)
      if (!reported) silent.add(relayId)
      for (const instance of reported ?? []) {
        health.set(unhealthyKey(relayId, instance.id), instance.state)
        if (instance.state === "down" || instance.state === "unhealthy")
          wrong.push({ ...instance, relayId })
      }
    }
    const nameOf = yield* instanceNamesEffect(wrong)
    return {
      conditions: wrong.flatMap((instance): Array<AlertCondition> => {
        const { id, reason, relayId, service, state, type } = instance
        const name = nameOf(instance)
        // Not one of Hearth's, such as an App whose delete didn't finish.
        if (name === undefined) return []
        return [
          {
            key: unhealthyKey(relayId, id),
            news: true,
            subject: {
              detail: service && reason ? `${service}: ${reason}` : reason,
              kind: "instance.unhealthy",
              resource: { id, name, relayId, type },
              state: state === "down" ? "down" : "unhealthy",
            },
          },
        ]
      }),
      outcome: (key) => {
        if (silent.has(key.split(":")[1] ?? "")) return "unknown"
        switch (health.get(key)) {
          case "healthy":
            return "recovered"
          case "starting":
            return "unknown"
          default:
            return "ended"
        }
      },
    }
  }),
}

const unreachableKey = (appId: string) => `instance.unreachable:${appId}`

// While an App's Relay is away, its people hear of the Relay first.
const relayExplainsFor = 3 * minute

/**
 * Apps whose visitors can't reach them. The checks have settled that
 * already (docs/uptime.md), so nothing here waits.
 */
export const unreachableAppsSource: AlertSource = {
  every: "15 seconds",
  kinds: ["instance.unreachable"],
  name: "uptime",
  patience: { opensAfterMs: 0, recoversAfterMs: 0 },
  read: Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis
    const monitors = yield* uptimeMonitorsEffect()
    const owners = yield* uptimeOwnersEffect()
    const records = yield* uptimeRecordsEffect("apps")
    const tooOld = (record: UptimeRecord) => {
      const { settings } = monitors.get(record.instanceId) ?? {}
      const { preferences } = owners.get(record.instanceId) ?? nobodysUptime
      const { intervalSeconds } = uptimeTiming(
        settings ?? uptimeDefaults,
        preferences
      )
      return checkedTooLongAgo(record, intervalSeconds, now)
    }
    const down = [...records.values()].filter(
      (record) => record.state === "down" && !tooOld(record)
    )
    const nameOf = yield* instanceNamesEffect(
      down.map(({ instanceId: id, relayId }) => ({ id, relayId, type: "app" }))
    )
    return {
      conditions: down.flatMap((record): Array<AlertCondition> => {
        const { detail, instanceId: id, relayId, since, url } = record
        const name = nameOf({ id, relayId, type: "app" })
        if (name === undefined) return []
        return [
          {
            key: unreachableKey(id),
            news:
              now - since < failureIsNews &&
              (relayConnected(relayId) || now - since > relayExplainsFor),
            subject: {
              detail,
              kind: "instance.unreachable",
              resource: { id, name, relayId, type: "app" },
              url,
            },
            toldBy: [unhealthyKey(relayId, id), `relay.offline:${relayId}`],
          },
        ]
      }),
      outcome: (key) => {
        const record = records.get(key.split(":")[1] ?? "")
        if (record && tooOld(record)) return "unknown"
        if (record?.state === "up") return "recovered"
        // No Relay can tell for now, unless this address never answered.
        return record?.state === "unknown" && record.upAt !== null
          ? "unknown"
          : "ended"
      },
    }
  }),
}

interface FailedDeploymentRow extends RowDataPacket {
  finished_at: number | string | null
  instance_id: string
  instance_kind: "app" | "database" | "server"
  relay_id: string
  triggered_by: string | null
}

/** Instances whose newest deployment failed. */
export const failedDeploymentsSource: AlertSource = {
  every: "30 seconds",
  kinds: ["instance.deploy-failed"],
  name: "deployments",
  patience: { opensAfterMs: 0, recoversAfterMs: 0 },
  read: Effect.gen(function* () {
    const database = yield* Database
    const now = yield* Clock.currentTimeMillis
    const table = databaseTable("deployment")
    const rows = yield* database.queryRows<FailedDeploymentRow>(
      "alerts.failedDeployments",
      `SELECT failed.instance_kind, failed.instance_id, failed.relay_id,
              failed.triggered_by, failed.finished_at
         FROM ${table} failed
        WHERE failed.status = 'failed'
          AND failed.instance_kind IN ('app', 'database', 'server')
          AND failed.started_at > ?
          AND NOT EXISTS (
            SELECT 1 FROM ${table} newer
             WHERE newer.instance_kind = failed.instance_kind
               AND newer.instance_id = failed.instance_id
               AND newer.started_at > failed.started_at
               AND newer.status IN ('succeeded', 'failed')
          )`,
      [now - failureWindow]
    )
    return yield* failuresReading(
      "instance.deploy-failed",
      rows.map((row) => ({
        actorUserId: row.triggered_by,
        at: Number(row.finished_at ?? 0),
        detail: null,
        id: row.instance_id,
        relayId: row.relay_id,
        type: scopeType(row.instance_kind),
      })),
      now
    )
  }),
}

interface FailedBackupRow extends RowDataPacket {
  error_code: string | null
  /** When it was given up on, or made, for one that never ran. */
  failed_at: number | string
  name: string
  relay_id: string
  target_id: string
  target_kind: "platform" | "volume" | ResourceType
}

/**
 * The newest finished backup of everything backed up, where it or one of its
 * copies failed, newest first. One somebody cancelled says nothing either
 * way.
 */
const failedBackupsEffect = Effect.fnUntraced(function* (since: number) {
  const database = yield* Database
  const backup = databaseTable("backup")
  const cancelled = (alias: string) => `EXISTS (
    SELECT 1 FROM ${databaseTable("backup_task")} task
     WHERE task.backup_id = ${alias}.id AND task.task_kind = 'create'
       AND task.status = 'cancelled')`
  return yield* database.queryRows<FailedBackupRow>(
    "alerts.failedBackups",
    `SELECT failed.relay_id, failed.target_kind, failed.target_id,
            COALESCE(failed.completed_at, failed.created_at) AS failed_at,
            failed.name,
            (SELECT MAX(artifact.error_code)
               FROM ${databaseTable("backup_artifact")} artifact
              WHERE artifact.backup_id = failed.id
                AND artifact.status = 'failed') AS error_code
       FROM ${backup} failed
      WHERE failed.created_at > ?
        AND failed.status IN ('available', 'failed')
        AND (failed.status = 'failed' OR EXISTS (
          SELECT 1 FROM ${databaseTable("backup_artifact")} copy
           WHERE copy.backup_id = failed.id AND copy.status = 'failed'))
        AND NOT ${cancelled("failed")}
        AND NOT EXISTS (
          SELECT 1 FROM ${backup} newer
           WHERE newer.relay_id = failed.relay_id
             AND newer.target_kind = failed.target_kind
             AND newer.target_id = failed.target_id
             AND newer.created_at > failed.created_at
             AND newer.status NOT IN ('queued', 'running')
             AND NOT ${cancelled("newer")}
        )
      ORDER BY failed.created_at DESC`,
    [since]
  )
})

interface OwnedFailedBackup {
  readonly instance: { readonly id: string; readonly type: ResourceType } | null
  readonly row: FailedBackupRow
}

/**
 * Whose the volumes on these Relays are. `appOf` is the one App that uses a
 * volume, whose failed backups are the App's: null when none or several do,
 * undefined for one that isn't there. `sharedBy` is those an App uses with
 * others. Only its Relay knows, and those that can't say now are in `unsure`.
 */
export const volumeAppsEffect = Effect.fnUntraced(function* (
  relayIds: ReadonlySet<string>
) {
  const relays = relayIds.size ? yield* listPersistedRelaysEffect() : []
  const apps = new Map<string, string | null>()
  const shared = new Map<string, Array<string>>()
  const unsure = new Set(relayIds)
  yield* Effect.forEach(
    relays.filter(({ enabled, id }) => enabled && relayIds.has(id)),
    (relay) =>
      promiseEffect(() => readRelayVolumes(relay, undefined, 15_000)).pipe(
        Effect.map(({ protection, volumes }) => {
          if (!protection.ready) return
          unsure.delete(relay.id)
          for (const { id, users } of volumes) {
            if (id === null) continue
            const [appId, ...others] = new Set(users.map(({ appId }) => appId))
            const only = appId !== undefined && !others.length ? appId : null
            apps.set(`${relay.id}:${id}`, only)
            if (only !== null || appId === undefined) continue
            for (const user of [appId, ...others]) {
              const key = `${relay.id}:${user}`
              shared.set(key, [...(shared.get(key) ?? []), id])
            }
          }
        }),
        Effect.ignore
      ),
    { concurrency: 8, discard: true }
  )
  return {
    appOf: (relayId: string, id: string) => apps.get(`${relayId}:${id}`),
    sharedBy: (relayId: string, appId: string) =>
      shared.get(`${relayId}:${appId}`) ?? [],
    unsure,
  }
})

/**
 * Failed backups, newest first, with the instance each is of: null for Kiln's
 * own, and for a volume that no App or several use. Only a volume's Relay
 * knows which Apps use it, so those of a Relay that can't say now are left
 * out, and it is in `unsure`. One of a volume that's gone is over.
 */
export const ownedFailedBackupsEffect = Effect.fnUntraced(function* (
  since: number
) {
  const failed = yield* failedBackupsEffect(since)
  const asked = new Set(
    failed.flatMap((row) =>
      row.target_kind === "volume" ? [row.relay_id] : []
    )
  )
  const { appOf, unsure } = yield* volumeAppsEffect(asked)
  const backups = failed.flatMap((row): Array<OwnedFailedBackup> => {
    const { relay_id: relayId, target_id: id, target_kind: type } = row
    if (type === "platform") return [{ instance: null, row }]
    if (type !== "volume") return [{ instance: { id, type }, row }]
    const appId = appOf(relayId, id)
    if (appId === undefined) return []
    return [
      { instance: appId === null ? null : { id: appId, type: "app" }, row },
    ]
  })
  return { backups, unsure }
})

/** Why a backup failed, in a few words, when Kiln knows. */
export function backupFailureTitle(errorCode: string | null) {
  const code = knownBackupFailureCode(errorCode)
  return code && describeBackupFailure(code, null).title
}

/** Instances whose newest backup failed, or one of its copies did. */
export const failedBackupsSource: AlertSource = {
  every: "1 minute",
  kinds: ["instance.backup-failed"],
  name: "instance backups",
  patience: { opensAfterMs: 0, recoversAfterMs: 0 },
  read: Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis
    const { backups, unsure } = yield* ownedFailedBackupsEffect(
      now - backupFailureWindow
    )
    return yield* failuresReading(
      "instance.backup-failed",
      backups.flatMap(({ instance, row }) =>
        instance
          ? [
              {
                ...instance,
                at: Number(row.failed_at),
                detail: backupFailureTitle(row.error_code),
                relayId: row.relay_id,
              },
            ]
          : []
      ),
      now,
      unsure
    )
  }),
}

// What's wrong with instances whose newest of something failed. It's over
// once a newer one works.
const failuresReading = Effect.fnUntraced(function* (
  kind: "instance.backup-failed" | "instance.deploy-failed",
  failures: ReadonlyArray<{
    actorUserId?: string | null
    at: number
    detail: string | null
    id: string
    relayId: string
    type: ResourceType
  }>,
  now: number,
  /** Relays whose failures might not all be here. */
  unsure: ReadonlySet<string> = new Set()
) {
  const nameOf = yield* instanceNamesEffect(failures)
  const seen = new Set<string>()
  return {
    conditions: failures.flatMap((failure): Array<AlertCondition> => {
      const { actorUserId, at, detail, id, relayId, type } = failure
      const name = nameOf(failure)
      const key = instanceFailureKey(kind, relayId, id)
      // Several of an App's volumes can fail, and its alert tells of the newest.
      if (name === undefined || seen.has(key)) return []
      seen.add(key)
      const resource: NotificationResource = { id, name, relayId, type }
      return [
        {
          actorUserId,
          key,
          news: now - at < failureIsNews,
          subject: { detail, kind, resource },
        },
      ]
    }),
    outcome: (key: string) =>
      unsure.has(key.split(":")[1] ?? "") ? "unknown" : "recovered",
  } satisfies AlertReading
})
