import type { RelayNode, RelaySystemUpdate } from "@workspace/contracts"
import type { RowDataPacket } from "mysql2/promise"
import { Clock, Effect } from "effect"

import type { AlertCondition, AlertOutcome } from "@/alerts/decisions"
import {
  backupFailureTitle,
  backupFailureWindow,
  failureIsNews,
  ownedFailedBackupsEffect,
} from "@/alerts/instance-sources.server"
import type { AlertSource } from "@/alerts/worker.server"
import { Database } from "@/effect/database"
import { databaseTable } from "@/lib/database-config"
import { formatBytes } from "@/lib/format-bytes"
import {
  isRelayUpdating,
  relayConnectionNode,
  relayConnectionState,
  relaySystemUpdates,
} from "@/lib/relay-connection"
import { listPersistedRelaysEffect } from "@/lib/relay-registry"

const minute = 60_000
const day = 86_400_000

/** What each enabled Relay is called, by its ID. */
const enabledRelaysEffect = Effect.fnUntraced(function* () {
  const relays = yield* listPersistedRelaysEffect()
  return new Map(
    relays.flatMap(({ enabled, id, name }) => (enabled ? [[id, name]] : []))
  )
})

const relayResource = (id: string, name: string) =>
  ({ id, name, relayId: id, type: "relay" }) as const

const offlineKey = (relayId: string) => `relay.offline:${relayId}`

/** Relays Hearth can't reach. One replacing itself is expected to go away. */
export const offlineRelaysSource: AlertSource = {
  every: "15 seconds",
  kinds: ["relay.offline"],
  name: "Relay connections",
  patience: { opensAfterMs: 2 * minute, recoversAfterMs: 30_000 },
  read: Effect.gen(function* () {
    const relays = yield* enabledRelaysEffect()
    const outcomes = new Map<string, AlertOutcome>()
    const conditions: Array<AlertCondition> = []
    for (const [id, name] of relays) {
      const key = offlineKey(id)
      if (relayConnectionState(id).status === "authenticated") {
        outcomes.set(key, "recovered")
      } else if (isRelayUpdating(id)) {
        outcomes.set(key, "unknown")
      } else {
        conditions.push({
          key,
          news: true,
          subject: {
            detail: null,
            kind: "relay.offline",
            resource: relayResource(id, name),
          },
        })
      }
    }
    return {
      conditions,
      // One removed or turned off has no outcome of its own.
      outcome: (key) => outcomes.get(key) ?? "ended",
    }
  }),
}

const gib = 1024 ** 3

/**
 * How little is little: a tenth of what the host has, but no more than `most`,
 * since a tenth of a large disk is still plenty. What it says is rounded up to
 * `step`, so an alert doesn't change with every reading.
 */
const hostResources = [
  {
    kind: "relay.disk-low",
    left: "free",
    most: 20 * gib,
    read: ({ storage }: RelayNode) => storage,
    step: gib,
  },
  {
    // What programs could still get, caches the host would give up included.
    kind: "relay.memory-low",
    left: "available",
    most: 2 * gib,
    read: ({ memory }: RelayNode) => memory,
    step: gib / 2,
  },
] as const

/** Relays whose host is running out of disk space or memory. */
export const lowHostResourcesSource: AlertSource = {
  every: "30 seconds",
  kinds: hostResources.map(({ kind }) => kind),
  name: "host resources",
  // Builds, backups and starting game servers use a lot for a moment.
  patience: { opensAfterMs: 5 * minute, recoversAfterMs: 5 * minute },
  read: Effect.gen(function* () {
    const relays = yield* enabledRelaysEffect()
    const outcomes = new Map<string, AlertOutcome>()
    const conditions: Array<AlertCondition> = []
    for (const [id, name] of relays) {
      const node = relayConnectionNode(id)
      for (const { kind, left, most, read, step } of hostResources) {
        const key = `${kind}:${id}`
        const reading = node && read(node)
        // Away, its Relay can't say.
        if (!reading || reading.totalBytes <= 0) {
          outcomes.set(key, "unknown")
          continue
        }
        const free = Math.max(0, reading.totalBytes - reading.usedBytes)
        const little = Math.min(reading.totalBytes / 10, most)
        if (free < little) {
          const under = formatBytes(Math.max(1, Math.ceil(free / step)) * step)
          conditions.push({
            key,
            news: true,
            subject: {
              detail: `Less than ${under} of ${formatBytes(reading.totalBytes)} ${left}`,
              kind,
              resource: relayResource(id, name),
            },
          })
        } else {
          // Only clearly more ends it, so hovering at the limit doesn't.
          outcomes.set(key, free < little * 1.25 ? "unknown" : "recovered")
        }
      }
    }
    return {
      conditions,
      outcome: (key) => outcomes.get(key) ?? "ended",
    }
  }),
}

/** Updates of Hearth or a Relay whose newest attempt failed. */
export const failedUpdatesSource: AlertSource = {
  every: "30 seconds",
  kinds: ["kiln.update-failed"],
  name: "Kiln updates",
  patience: { opensAfterMs: 0, recoversAfterMs: 0 },
  read: Effect.gen(function* () {
    const relays = yield* enabledRelaysEffect()
    const now = yield* Clock.currentTimeMillis
    const unsure = new Set<string>()
    const conditions: Array<AlertCondition> = []
    for (const [relayId, name] of relays) {
      const updates = relaySystemUpdates(relayId)
      for (const component of ["hearth", "relay"] as const) {
        const key = `kiln.update-failed:${relayId}:${component}`
        const newest = updates && newestUpdate(updates, component)
        // One that still runs doesn't say yet whether it fixed the last
        // failure, which its Relay no longer reports.
        if (!updates || newest?.status === "running") unsure.add(key)
        if (newest?.status !== "failed") continue
        const running =
          component === "relay"
            ? relayConnectionNode(relayId)?.version
            : import.meta.env.VITE_KILN_VERSION
        // Its report outlives its connection, which says what it runs.
        if (component === "relay" && running === undefined) {
          unsure.add(key)
          continue
        }
        // It got there another way since.
        if (running === newest.version) continue
        const failedAt = Date.parse(newest.finishedAt ?? newest.startedAt)
        conditions.push({
          key,
          news: now - failedAt < failureIsNews,
          subject: {
            detail: newest.error?.split("\n")[0]?.slice(0, 280) || null,
            kind: "kiln.update-failed",
            ...(component === "relay" && {
              resource: relayResource(relayId, name),
            }),
            version: newest.version,
          },
        })
      }
    }
    return {
      conditions,
      outcome: (key) => (unsure.has(key) ? "unknown" : "recovered"),
    }
  }),
}

function newestUpdate(
  updates: ReadonlyArray<RelaySystemUpdate>,
  component: RelaySystemUpdate["component"]
) {
  return updates
    .filter((update) => update.component === component)
    .reduce<RelaySystemUpdate | null>(
      (newest, update) =>
        newest && Date.parse(newest.startedAt) >= Date.parse(update.startedAt)
          ? newest
          : update,
      null
    )
}

/** The key of a failed backup of Kiln, or of a volume no one App owns. */
export const kilnBackupFailureKey = (
  relayId: string,
  kind: string,
  id: string
) => `kiln.backup-failed:${relayId}:${kind}:${id}`

/**
 * Backups of Kiln itself, and of volumes that belong to no one App, whose
 * newest failed.
 */
export const failedKilnBackupsSource: AlertSource = {
  every: "1 minute",
  kinds: ["kiln.backup-failed"],
  name: "Kiln backups",
  patience: { opensAfterMs: 0, recoversAfterMs: 0 },
  read: Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis
    const { backups, unsure } = yield* ownedFailedBackupsEffect(
      now - backupFailureWindow
    )
    return {
      conditions: backups.flatMap(
        ({ instance, row }): Array<AlertCondition> => {
          if (instance) return []
          const failedAt = Number(row.failed_at)
          return [
            {
              key: kilnBackupFailureKey(
                row.relay_id,
                row.target_kind,
                row.target_id
              ),
              news: now - failedAt < failureIsNews,
              subject: {
                detail: backupFailureTitle(row.error_code),
                kind: "kiln.backup-failed",
                name: row.name,
                target: row.target_kind === "platform" ? "kiln" : "volume",
              },
            },
          ]
        }
      ),
      outcome: (key) => {
        const [, relayId = "", target] = key.split(":")
        return target === "volume" && unsure.has(relayId)
          ? "unknown"
          : "recovered"
      },
    }
  }),
}

// Kiln deletes backups past their retention again and again until it works.
// This many failures of one within a day are more than bad luck.
const deleteAttempts = 3

interface StuckDeletesRow extends RowDataPacket {
  backups: number | string
  relay_id: string
}

/**
 * Relays whose old backups can't be deleted, which otherwise shows only as
 * storage that keeps growing.
 */
export const stuckBackupDeletesSource: AlertSource = {
  every: "5 minutes",
  kinds: ["kiln.backup-cleanup-failed"],
  name: "backup deletes",
  patience: { opensAfterMs: 0, recoversAfterMs: 0 },
  read: Effect.gen(function* () {
    const database = yield* Database
    const relays = yield* enabledRelaysEffect()
    const now = yield* Clock.currentTimeMillis
    const rows = yield* database.queryRows<StuckDeletesRow>(
      "alerts.stuckDeletes",
      `SELECT stuck.relay_id, COUNT(*) AS backups
         FROM (
           SELECT backup.relay_id, backup.id
             FROM ${databaseTable("backup_task")} task
             JOIN ${databaseTable("backup")} backup
               ON backup.id = task.backup_id AND backup.status <> 'deleted'
            WHERE task.task_kind = 'delete' AND task.status = 'failed'
              AND task.updated_at > ?
            GROUP BY backup.relay_id, backup.id
           HAVING COUNT(*) >= ${deleteAttempts}
         ) stuck
        GROUP BY stuck.relay_id`,
      [now - day]
    )
    return {
      conditions: rows.flatMap((row): Array<AlertCondition> => {
        const name = relays.get(row.relay_id)
        const backups = Number(row.backups)
        if (name === undefined) return []
        return [
          {
            key: `kiln.backup-cleanup-failed:${row.relay_id}`,
            news: true,
            subject: {
              detail: `${backups === 1 ? "1 backup" : `${backups} backups`} can't be deleted`,
              kind: "kiln.backup-cleanup-failed",
              resource: relayResource(row.relay_id, name),
            },
          },
        ]
      }),
      outcome: () => "recovered",
    }
  }),
}
