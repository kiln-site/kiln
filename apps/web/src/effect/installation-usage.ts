import type { RowDataPacket } from "mysql2/promise"
import { Clock, Effect, Predicate } from "effect"

import {
  hostedKinds,
  type HostedKind,
  type ResourceKind,
} from "@workspace/contracts"

import { databaseTable } from "@/lib/database-config"

import { Database } from "./database"
import { installationSettingId } from "./installation"
import { listAppBrickSourcesEffect } from "./managed-apps"

/**
 * The shape of an installation, for Hearth's usage telemetry: how many of
 * each thing it has, which features it uses, and how far its setup got.
 * Counts and yes-or-no answers only; nothing anyone named or typed, except
 * the Brick each instance came from, which the reader of this narrows to
 * Kiln's own.
 */
export interface InstallationUsage {
  readonly relays: ReadonlyArray<string>
  readonly instances: Readonly<Record<HostedKind, number>>
  readonly users: number
  /**
   * People with a session used in the last 30 days. Hearth keeps no record
   * of a sign-in beyond its session, so one who signed out isn't counted.
   */
  readonly usersWithSession: number
  readonly features: Readonly<Record<InstallationFeature, boolean>>
  /**
   * The milestones what's there now shows were reached. One can stop
   * showing, as when a Relay is removed; `recordInstallationMilestonesEffect`
   * keeps every one ever seen.
   */
  readonly milestones: Readonly<Record<InstallationMilestone, boolean>>
  /** When Hearth first started on this database, in epoch milliseconds. */
  readonly installedAt: number | null
  /** What each game server, App and database was made from. */
  readonly bricks: ReadonlyArray<InstalledBrick>
}

/** How many instances of one kind were made from one Brick. */
export interface InstalledBrick {
  readonly kind: ResourceKind
  /** Its ID, where Hearth keeps one: a game server's and a database's. */
  readonly id: string | null
  /** Where its recipe came from, where Hearth keeps it. */
  readonly source: string | null
  readonly count: number
}

export type InstallationFeature =
  | "backups_scheduled"
  | "backup_storage_s3"
  | "schedules"
  | "dns_integration"
  | "custom_domains"
  | "github_app"
  | "github_sync"
  | "github_source"
  | "cli_credentials"
  | "push_notifications"
  | "instance_groups"
  | "custom_bricks"
  | "brick_catalogs"
  | "two_factor"

/** The steps of setting Kiln up, each reached once it has ever happened. */
export const installationMilestones = [
  "admin_created",
  "relay_connected",
  "second_relay_joined",
  "first_instance_created",
  "first_backup_completed",
] as const
export type InstallationMilestone = (typeof installationMilestones)[number]

interface SummaryRow extends RowDataPacket {
  apps: number | string
  tunnels: number | string
  users: number | string
  users_with_session: number | string
  admin_created: number | string
  first_backup_completed: number | string
  backups_scheduled: number | string
  schedules: number | string
  backup_storage_s3: number | string
  dns_integration: number | string
  custom_domains: number | string
  github_app: number | string
  github_sync: number | string
  github_source: number | string
  cli_credentials: number | string
  push_notifications: number | string
  instance_groups: number | string
  custom_bricks: number | string
  brick_catalogs: number | string
  two_factor: number | string
  installed_at: number | string | null
}

interface RelayRow extends RowDataPacket {
  id: string
  connected_once: number | string
}

interface BrickRow extends RowDataPacket {
  brick_id: string | null
  brick_source: string | null
  count: number | string
}

const yes = (value: number | string) => Number(value) > 0

/**
 * Reads the installation's shape. Every count is one indexed lookup or a
 * scan of a table with a row per person, Relay or instance; none reads
 * logs, activity or backups beyond the first available.
 */
export const readInstallationUsageEffect = Effect.fn("Installation.usage.read")(
  function* () {
    const database = yield* Database
    const now = yield* Clock.currentTimeMillis
    const table = databaseTable
    const [[summary], relays, servers, databases, appSources] =
      yield* Effect.all(
        [
          database.queryRows<SummaryRow>(
            "installation_usage",
            `SELECT
               (SELECT COUNT(*) FROM ${table("app")}) AS apps,
               (SELECT COUNT(*) FROM ${table("tunnel")}
                 WHERE deletion_requested_at IS NULL) AS tunnels,
               (SELECT COUNT(*) FROM ${table("user")}) AS users,
               (SELECT COUNT(DISTINCT userId) FROM ${table("session")}
                 WHERE updatedAt >= UTC_TIMESTAMP(3) - INTERVAL 30 DAY)
                 AS users_with_session,
               EXISTS (SELECT 1 FROM ${table("user")} WHERE role = 'admin')
                 AS admin_created,
               EXISTS (SELECT 1 FROM ${table("backup")}
                 WHERE status = 'available') AS first_backup_completed,
               EXISTS (SELECT 1 FROM ${table("schedule")} AS schedule
                 JOIN ${table("schedule_action")} AS action
                   ON action.schedule_id = schedule.id
                 WHERE schedule.enabled = 1 AND schedule.deleted_at IS NULL
                   AND action.action_type = 'backup') AS backups_scheduled,
               EXISTS (SELECT 1 FROM ${table("schedule")}
                 WHERE enabled = 1 AND deleted_at IS NULL AND created_by <> 'kiln:system') AS schedules,
               EXISTS (SELECT 1 FROM ${table("backup_storage")}
                 WHERE kind = 's3' AND enabled = 1 AND deleting = 0)
                 AS backup_storage_s3,
               EXISTS (SELECT 1 FROM ${table("domain_integration")})
                 AS dns_integration,
               EXISTS (SELECT 1 FROM ${table("instance_address")}
                 WHERE is_generated = 0) AS custom_domains,
               EXISTS (SELECT 1 FROM ${table("github_connection")})
                 AS github_app,
               EXISTS (SELECT 1 FROM ${table("github_sync")}) AS github_sync,
               EXISTS (SELECT 1 FROM ${table("app_github_source")})
                 AS github_source,
               EXISTS (SELECT 1 FROM ${table("cli_credential")}
                 WHERE revoked_at IS NULL
                   AND (expires_at IS NULL OR expires_at > ?))
                 AS cli_credentials,
               EXISTS (SELECT 1 FROM ${table("push_subscription")})
                 AS push_notifications,
               EXISTS (SELECT 1 FROM ${table("instance_group")})
                 AS instance_groups,
               EXISTS (SELECT 1 FROM ${table("custom_brick")})
                 AS custom_bricks,
               EXISTS (SELECT 1 FROM ${table("brick_catalog")})
                 AS brick_catalogs,
               EXISTS (SELECT 1 FROM ${table("user")}
                 WHERE twoFactorEnabled = 1) AS two_factor,
               (SELECT created_at FROM ${table("setting")} WHERE id = ?)
                 AS installed_at`,
            [now, installationSettingId]
          ),
          database.queryRows<RelayRow>(
            "installation_usage_relays",
            `SELECT id, last_connected_at IS NOT NULL AS connected_once
               FROM ${table("relay")}`
          ),
          // A game server's Brick is in what its Relay last reported of it.
          // A row still reserved for one being made isn't one yet.
          database.queryRows<BrickRow>(
            "installation_usage_servers",
            `SELECT CASE
                      WHEN JSON_TYPE(JSON_EXTRACT(directory_metadata, '$.brickId')) = 'STRING'
                      THEN JSON_UNQUOTE(JSON_EXTRACT(directory_metadata, '$.brickId'))
                    END AS brick_id,
                    NULL AS brick_source, COUNT(*) AS count
               FROM ${table("instance")}
              WHERE provisioning_reserved_until IS NULL
              GROUP BY brick_id`
          ),
          database.queryRows<BrickRow>(
            "installation_usage_databases",
            `SELECT brick_id, brick_source, COUNT(*) AS count
               FROM ${table("database")}
              GROUP BY brick_id, brick_source`
          ),
          listAppBrickSourcesEffect(),
        ],
        // One at a time: a background read takes one of the pool's
        // connections, never several.
        { concurrency: 1 }
      )
    const installed = (kind: ResourceKind, rows: ReadonlyArray<BrickRow>) =>
      rows.map((row): InstalledBrick => ({
        kind,
        id: row.brick_id,
        source: row.brick_source,
        count: Number(row.count),
      }))
    const serverBricks = installed("server", servers)
    const databaseBricks = installed("database", databases)
    const total = (bricks: ReadonlyArray<InstalledBrick>) =>
      bricks.reduce((sum, brick) => sum + brick.count, 0)
    const connectedOnce = relays.filter((relay) => yes(relay.connected_once))
    // The summary always has its one row; a failed read fails the pass.
    const row = summary!
    const instances = {
      server: total(serverBricks),
      app: Number(row.apps),
      database: total(databaseBricks),
      tunnel: Number(row.tunnels),
    } satisfies Record<HostedKind, number>
    return {
      relays: relays.map((relay) => relay.id),
      instances,
      users: Number(row.users),
      usersWithSession: Number(row.users_with_session),
      features: {
        backups_scheduled: yes(row.backups_scheduled),
        backup_storage_s3: yes(row.backup_storage_s3),
        schedules: yes(row.schedules),
        dns_integration: yes(row.dns_integration),
        custom_domains: yes(row.custom_domains),
        github_app: yes(row.github_app),
        github_sync: yes(row.github_sync),
        github_source: yes(row.github_source),
        cli_credentials: yes(row.cli_credentials),
        push_notifications: yes(row.push_notifications),
        instance_groups: yes(row.instance_groups),
        custom_bricks: yes(row.custom_bricks),
        brick_catalogs: yes(row.brick_catalogs),
        two_factor: yes(row.two_factor),
      },
      milestones: {
        admin_created: yes(row.admin_created),
        relay_connected: connectedOnce.length > 0,
        second_relay_joined: connectedOnce.length > 1,
        // An instance that was made, not an ID reserved for one whose
        // creation may yet fail: a game server once its Relay reported it,
        // an App, database or tunnel once its record was saved.
        first_instance_created: hostedKinds.some((kind) => instances[kind] > 0),
        // A backup that's available, which only one with a complete copy
        // is: a failed one has completed too, and once deleted the two look
        // alike, so one deleted before a pass saw it isn't counted.
        first_backup_completed: yes(row.first_backup_completed),
      },
      installedAt: row.installed_at === null ? null : Number(row.installed_at),
      bricks: [
        ...serverBricks,
        ...databaseBricks,
        ...appSources.map((source): InstalledBrick => ({
          kind: "app",
          id: null,
          source,
          count: 1,
        })),
      ],
    } satisfies InstallationUsage
  }
)

// One installation-wide row, so its fixed ID keeps it unique.
const milestonesSettingId = "00000000-0000-4000-8000-000000000009"
const milestonesSettingKey = "kiln.installation.milestones"

/**
 * Saves the milestones `observed` shows were reached beside those saved
 * before, each with when it was first seen, and answers every one reached.
 * A milestone once reached stays reached, whatever is removed later. Run
 * one at a time (its operation's lane), since it reads then writes.
 */
export const recordInstallationMilestonesEffect = Effect.fn(
  "Installation.milestones.record"
)(function* (observed: Readonly<Record<InstallationMilestone, boolean>>) {
  const database = yield* Database
  const now = yield* Clock.currentTimeMillis
  const [row] = yield* database.queryRows<
    RowDataPacket & { setting_value: unknown }
  >(
    "installation.milestones.read",
    `SELECT setting_value FROM ${databaseTable("setting")} WHERE id = ?`,
    [milestonesSettingId]
  )
  const raw = row?.setting_value
  const saved: unknown = typeof raw === "string" ? JSON.parse(raw) : raw
  const reachedAt: Record<string, number> = {}
  for (const name of installationMilestones) {
    const at = Predicate.hasProperty(saved, name) ? saved[name] : undefined
    if (typeof at === "number") reachedAt[name] = at
  }
  const added = installationMilestones.filter(
    (name) => observed[name] && reachedAt[name] === undefined
  )
  if (added.length > 0) {
    for (const name of added) reachedAt[name] = now
    yield* database.execute(
      "installation.milestones.save",
      `INSERT INTO ${databaseTable("setting")}
         (id, user_id, setting_key, setting_value, created_at, updated_at)
       VALUES (?, NULL, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value),
                               updated_at = VALUES(updated_at)`,
      [
        milestonesSettingId,
        milestonesSettingKey,
        JSON.stringify(reachedAt),
        now,
        now,
      ]
    )
  }
  return Object.fromEntries(
    installationMilestones.map((name) => [name, reachedAt[name] !== undefined])
  ) as Record<InstallationMilestone, boolean>
})
