import type { InstalledLink, EnvironmentEdits } from "@/lib/shared-values"
import { reconcileLinks } from "@/effect/value-links"
import type { RowDataPacket } from "mysql2/promise"
import { Cause, Clock, Effect, Predicate } from "effect"

import {
  claimAppStorage,
  advanceStorage,
  type GatewayGrant,
} from "./storage-paths"
import type { AppConfig } from "@workspace/contracts"
import {
  APP_SERVICE,
  appConfigSchema,
  appEnvironmentVariables,
  brickInputValueSchema,
  brickNamePattern,
  brickSourceSchema,
  databaseIdSchema,
  instanceIdSchema,
  defaultAppConfig,
  sameHealthCheck,
} from "@workspace/contracts"
import { z } from "zod"

import { decryptWithKeyring, encryptWithKeyring } from "../../keyring.mjs"
import { Database } from "@/effect/database"
import { claimInstanceIdEffect } from "@/effect/instance-ids"
import {
  CredentialError,
  KilnFileError,
  StateConflictError,
} from "@/effect/errors"
import { removeIconsEffect } from "@/effect/icons"
import { pickRegistryLogins } from "@/effect/registry-logins"
import { invalidateScheduleDeploymentsEffect } from "@/effect/schedule-invalidation"
import {
  configuredVolumeIds,
  importAppVolumeReferencesEffect,
  sendAppVolumeReferencesEffect,
} from "@/lib/app-volume-references.server"
import { databaseTable } from "@/lib/database-config"
import { heldByKilnFile, type KilnFileHeld } from "@/lib/kiln-file.server"
import { volumeReferencesHeld } from "@/lib/volume-reference-gate"
import { betterAuthSecrets } from "@/lib/environment"

const APP_CONFIG_PURPOSE = "kiln-app-config"

// Configs saved before Relays kept Apps' database connections name them in
// `databaseIds`. Edits keep the field until Hearth hands it to the App's
// Relay and then drops it (lib/app-database-connections.server.ts); nothing
// else reads it.
const storedAppConfigSchema = appConfigSchema
  .extend({
    databaseIds: z.array(databaseIdSchema).max(32).optional(),
    // Issued by Hearth at install. Separate from the detachable Brick
    // and excluded from editable configuration and copies.
    peers: z.array(instanceIdSchema).max(15).optional(),
  })
  .strip()

type StoredAppConfig = z.infer<typeof storedAppConfigSchema>

interface AppRow extends RowDataPacket {
  app_id: string
  created_at: number
  created_by: string
  name: string
  relay_id: string
}

interface AppBrickRow extends RowDataPacket {
  app_id: string
  brick_ciphertext: string
  relay_id: string
}

interface AppConfigRow extends AppRow {
  holds_destination?: number
  gateway_read_only?: number
  gateway_active?: number
  gateway_storage_id?: string | null
  /** Only where it was asked for. */
  brick_ciphertext?: string | null
  config_ciphertext: string
  /** Only where it was asked for. */
  kiln_file?: string | null
}

/**
 * What an App keeps of the Kiln file it follows: where the file is in its
 * repository, the commit its settings were last read at, and which of its
 * settings the file set (`KilnFileHeld`). It names settings and holds no
 * value of one. A web route the file set says so itself, where its Relay
 * keeps it.
 */
export const appKilnFileSchema = z.strictObject({
  // Permission to read a database field outlives individual environment
  // names. A followed repository cannot add a new credential by itself.
  databaseFields: z.record(databaseIdSchema, z.array(z.string())).optional(),
  /** Empty until a deployment has read it. */
  commit: z.string().max(64),
  /**
   * The database each one it makes or connects is, by the key the file
   * knows it by. What each is, its engine and its Brick, is the database's
   * own to say.
   */
  databases: z
    .record(z.string().regex(brickNamePattern), databaseIdSchema)
    .default({}),
  /**
   * Databases the file no longer names that the App is still connected
   * to, by the key it knew each by, disconnected once a deployment without
   * them has succeeded. One the file names again is bound again.
   */
  disconnect: z
    .record(z.string().regex(brickNamePattern), databaseIdSchema)
    .default({}),
  environment: z.array(z.string().max(256)).max(1_024).default([]),
  holds: z.array(z.enum(["command", "healthcheck"])).default([]),
  limits: z.record(z.string(), z.array(z.enum(["cpu", "memory"]))).default({}),
  mounts: z.array(z.string().max(600)).max(64).default([]),
  path: z.string().min(1).max(1_024),
  ports: z.array(z.string().max(16)).max(64).default([]),
  /** Whether it names its App's primary address, among its routes. */
  primary: z.boolean().default(false),
}) satisfies z.ZodType<KilnFileHeld>
export type AppKilnFile = z.infer<typeof appKilnFileSchema>

const APP_BRICK_PURPOSE = "kiln-app-brick"

/**
 * What an App keeps of the Brick it follows, beside its configuration: the
 * Brick and the revision its configuration was last made from, the answers
 * that made it, and which of its variables are the Brick's. An App made
 * from one of Kiln's generic Bricks keeps none: everything about it is its
 * owner's.
 */
export const appBrickRecordSchema = z.strictObject({
  id: z.string().optional(),
  /** Its answers, a secret Kiln made among them. A group's are the group's. */
  answers: z.record(z.string(), brickInputValueSchema).default({}),
  /**
   * The members of its group the Brick connected it to, by what the Brick
   * calls them. A revision writes it their addresses, and connects nothing.
   */
  connect: z.array(z.string()).optional(),
  /** The variables of its environment the Brick set. */
  environment: z.array(z.string()).default([]),
  /** Which App of a group Brick it is. */
  member: z.string().min(1).max(64).optional(),
  /** The Brick's name, as it was when installed. */
  name: z.string().min(1).max(80),
  /**
   * The ports of its container the Brick published when it was installed,
   * each as `25/tcp`; none without it. Where on its Relay each is
   * published is its owner's.
   */
  ports: z.array(z.string()).optional(),
  revision: z.number().int().min(1),
  source: brickSourceSchema,
  /**
   * The folders the Brick keeps, each on a volume mounted there. Which
   * volume is its owner's to say.
   */
  volumes: z.array(z.string()).default([]),
  /**
   * Whether the Brick carries the Compose file or Dockerfile the App runs.
   * It is the Brick's then, as an image is: a revision replaces it.
   */
  written: z.boolean().optional(),
})
export type AppBrickRecord = z.infer<typeof appBrickRecordSchema>

export interface AppRecord {
  appId: string
  createdAt: string
  createdBy: string
  name: string
  relayId: string
}

export const listAppRecordsEffect = Effect.fn("apps.list")(function* () {
  const database = yield* Database
  const rows = yield* database.queryRows<AppRow>(
    "apps_list",
    `SELECT app_id, relay_id, name, created_by, created_at
       FROM ${databaseTable("app")}
      ORDER BY name ASC, created_at ASC`
  )
  return rows.map(toRecord)
})

/**
 * The name of the Brick each App follows, keyed by `relayId:appId`, as it
 * was when installed. One whose Brick can't be read is left out, as one
 * that follows none is.
 */
export const listAppBrickNamesEffect = Effect.fn("apps.brickNames")(
  function* () {
    const names = new Map<string, string>()
    for (const { row, brick } of yield* installedAppBricks()) {
      names.set(`${row.relay_id}:${row.app_id}`, brick.name)
    }
    return names
  }
)

/**
 * Where the Brick each App follows came from, as it was when installed. One
 * whose Brick can't be read is left out, as one that follows none is.
 */
export const listAppBrickSourcesEffect = Effect.fn("apps.brickSources")(
  function* () {
    return (yield* installedAppBricks()).map(({ brick }) => brick.source)
  }
)

/** The same, with the App each is for. */
export const listAppsWithBrickSourceEffect = Effect.fn("apps.withBrickSource")(
  function* () {
    return (yield* installedAppBricks()).map(({ brick, row }) => ({
      appId: row.app_id,
      source: brick.source,
    }))
  }
)

const installedAppBricks = Effect.fnUntraced(function* () {
  const database = yield* Database
  const rows = yield* database.queryRows<AppBrickRow>(
    "apps_brick_names",
    `SELECT app_id, relay_id, brick_ciphertext
       FROM ${databaseTable("app")}
      WHERE brick_ciphertext IS NOT NULL`
  )
  const bricks: Array<{ row: AppBrickRow; brick: AppBrickRecord }> = []
  for (const row of rows) {
    const brick = yield* Effect.orElseSucceed(decryptBrick(row), () => null)
    if (brick) bricks.push({ row, brick })
  }
  return bricks
})

export const appNameExistsEffect = Effect.fn("apps.nameExists")(function* (
  relayId: string,
  name: string
) {
  const database = yield* Database
  const rows = yield* database.queryRows<AppRow>(
    "app_name_exists",
    `SELECT app_id FROM ${databaseTable("app")}
      WHERE relay_id = ? AND name = ?
      LIMIT 1`,
    [relayId, name]
  )
  return rows.length > 0
})

// What an App keeps of its Kiln file, as it is stored. One that couldn't be
// read back would leave the App unreadable whole, so it is never written.
const kilnFileText = (kilnFile: AppKilnFile | null | undefined) => {
  if (!kilnFile) return Effect.succeed(null)
  const kept = appKilnFileSchema.safeParse(kilnFile)
  if (kept.success) return Effect.succeed(JSON.stringify(kept.data))
  const issue = kept.error.issues[0]
  return Effect.fail(
    new KilnFileError({
      message: `${kilnFile.path} sets more than an App can keep track of (${[
        issue?.path.join("."),
        issue?.message,
      ]
        .filter(Boolean)
        .join(": ")})`,
    })
  )
}

export const createAppRecordEffect = Effect.fn("apps.create")(
  function* (input: {
    appId: string
    gatewayGrant?: GatewayGrant | undefined
    peers?: string[] | undefined
    /** The Brick it follows, when it follows one. */
    brick?: AppBrickRecord
    createdBy: string
    /**
     * What it deploys: what its Brick does, or all another App's
     * configuration says, for a copy of it. Without one, nothing yet.
     */
    deploys?: Pick<AppConfig, "sourceType"> &
      Partial<Omit<AppConfig, "environment" | "mounts" | "sourceType">>
    installedLinks?: ReadonlyArray<InstalledLink> | undefined
    environment?: string
    /** The Kiln file it follows, when it follows one. */
    kilnFile?: AppKilnFile
    /** What it mounts from the start: the volumes its Brick keeps. */
    mounts?: AppConfig["mounts"]
    name: string
    /** The saved registry logins it pulls its images with, by ID. */
    registryLogins?: ReadonlyArray<string> | undefined
    relayId: string
    /** How its Relay is told who made it (`relaySubject`). */
    subject?: string | undefined
  }) {
    const database = yield* Database
    const now = yield* Clock.currentTimeMillis
    // The directory says where it is from here on; an ID another Relay's
    // instance holds makes no App.
    yield* claimInstanceIdEffect("app", input.appId, input.relayId)
    // Before its Relay hears anything of it.
    const kilnFile = yield* kilnFileText(input.kilnFile)
    const config = appConfigSchema.parse({
      ...defaultAppConfig,
      ...input.deploys,
      environment: input.environment ?? "",
      mounts: input.mounts ?? [],
    })
    // Its Relay hears of the volumes it mounts before it is kept, as before
    // any save that takes one up (`changeAppEffect`): a Relay that can't
    // take them keeps the App from being made.
    const mounted = configuredVolumeIds(config)
    if (mounted.length > 0) {
      yield* sendAppVolumeReferencesEffect(
        input.relayId,
        input.appId,
        mounted,
        input.subject
      )
    }
    const ciphertext = yield* encryptConfig({ ...config, peers: input.peers })
    // One that isn't kept after all names what is saved for it, if
    // anything is: nothing, unless this ID's App was already there.
    const unkept =
      mounted.length === 0
        ? Effect.void
        : sendSavedAppVolumeReferencesEffect(
            input.relayId,
            input.appId,
            input.subject
          ).pipe(Effect.catchCause(() => Effect.void))
    const insert = database.execute(
      "app_create",
      `INSERT INTO ${databaseTable("app")}
      (app_id, relay_id, name, config_ciphertext, brick_ciphertext,
       kiln_file, gateway_allocation_id, gateway_active, gateway_read_only, gateway_storage_id,gateway_secret, created_by, owner_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        input.appId,
        input.relayId,
        input.name,
        ciphertext,
        input.brick ? yield* encryptBrick(input.brick) : null,
        kilnFile,
        input.gatewayGrant?.allocationId ?? null,
        input.gatewayGrant?.replaces ? 0 : 1,
        input.gatewayGrant?.readOnly ? 1 : 0,
        input.gatewayGrant?.storageId ?? null,
        input.gatewayGrant?.secret ?? null,
        input.createdBy,
        input.createdBy,
        now,
        now,
      ]
    )
    const grant = input.gatewayGrant
    const create = grant
      ? database.transaction("app_storage_claim", (tx) =>
          claimAppStorage(
            tx,
            grant,
            input.appId,
            input.name,
            input.createdBy,
            input.relayId
          ).pipe(
            Effect.andThen(insert),
            Effect.andThen(advanceStorage(tx, input.relayId))
          )
        )
      : insert
    const links = input.installedLinks
    const picked = input.registryLogins
    const save =
      links?.length || picked?.length
        ? database.transaction("app_create_links", (tx) =>
            create.pipe(
              Effect.andThen(
                links?.length
                  ? reconcileLinks(
                      tx,
                      input.appId,
                      "",
                      config.environment,
                      links
                    )
                  : Effect.void
              ),
              Effect.andThen(
                picked?.length
                  ? pickRegistryLogins(tx, input.relayId, input.appId, picked)
                  : Effect.void
              ),
              Effect.asVoid
            )
          )
        : Effect.asVoid(create)
    yield* save.pipe(Effect.tapError(() => unkept))
  }
)

export const loadAppConfigEffect = Effect.fn("apps.config")(function* (
  relayId: string,
  appId: string
) {
  const database = yield* Database
  const rows = yield* database.queryRows<AppConfigRow>(
    "app_config",
    `SELECT app_id, relay_id, name, config_ciphertext, brick_ciphertext,
            kiln_file, gateway_storage_id,gateway_active,gateway_read_only,destination_resource IS NOT NULL AS holds_destination, created_by, created_at
       FROM ${databaseTable("app")}
      WHERE relay_id = ? AND app_id = ?
      LIMIT 1`,
    [relayId, appId]
  )
  const row = rows.at(0)
  if (!row) return null
  const {
    databaseIds: _legacy,
    peers,
    ...config
  } = yield* decryptStoredConfig(row)
  return {
    ...toRecord(row),
    ...(peers ? { peers } : {}),
    ...(row.gateway_storage_id && !row.gateway_active
      ? { storageInactive: true as const }
      : {}),
    ...(row.gateway_read_only ? { storageReadOnly: true as const } : {}),
    ...(row.gateway_storage_id ? { storageGateway: true as const } : {}),
    ...(row.holds_destination ? { holdsDestination: true } : {}),
    brick: yield* decryptBrick(row),
    config,
    kilnFile: yield* readAppKilnFile(row),
  }
})

/**
 * The Kiln file an App follows, or null: for whoever needs only that, so
 * none of its configuration is read.
 */
export const loadAppKilnFileEffect = Effect.fn("apps.kilnFile")(function* (
  relayId: string,
  appId: string
) {
  const database = yield* Database
  const rows = yield* database.queryRows<
    RowDataPacket & { kiln_file: string | null }
  >(
    "app_kiln_file",
    `SELECT kiln_file FROM ${databaseTable("app")}
      WHERE relay_id = ? AND app_id = ?
      LIMIT 1`,
    [relayId, appId]
  )
  const row = rows.at(0)
  return row ? yield* readAppKilnFile(row) : null
})

/** Whose an App is: no one's once their account is gone, or null. */
export const loadAppOwnerIdEffect = Effect.fn("apps.owner")(function* (
  relayId: string,
  appId: string
) {
  const database = yield* Database
  const rows = yield* database.queryRows<
    RowDataPacket & { owner_id: string | null }
  >(
    "app_owner",
    `SELECT owner_id FROM ${databaseTable("app")}
      WHERE relay_id = ? AND app_id = ?
      LIMIT 1`,
    [relayId, appId]
  )
  return rows.at(0)?.owner_id ?? null
})

/**
 * Every app on a Relay with its config. One that can't be read, as when
 * the secret it was saved with is gone, is left out.
 */
export const listRelayAppConfigsEffect = Effect.fn("apps.configs")(function* (
  relayId: string
) {
  const database = yield* Database
  const rows = yield* database.queryRows<AppConfigRow>(
    "app_configs",
    `SELECT app_id, relay_id, name, config_ciphertext, brick_ciphertext,
            kiln_file, created_by, created_at
       FROM ${databaseTable("app")}
      WHERE relay_id = ?`,
    [relayId]
  )
  return yield* Effect.forEach(rows, (row) =>
    Effect.all({
      brick: decryptBrick(row),
      config: decryptConfig(row),
      kilnFile: readAppKilnFile(row),
    }).pipe(
      Effect.map((read) => [{ ...toRecord(row), ...read }]),
      Effect.catchCause(() => Effect.succeed([]))
    )
  ).pipe(Effect.map((apps) => apps.flat()))
})

/**
 * Changes part of an app's config against the one saved now, holding its
 * row while it does, so an edit saved meanwhile isn't overwritten.
 *
 * The Relay keeps which Kiln volumes the config mounts, so it can refuse to
 * delete them, and each message replaces the whole set. Before saving a
 * config that takes up a volume, the Relay gets the old and new configs'
 * volumes together, and a Relay that can't take them keeps the config from
 * saving; after every save it gets the saved config's. So the Relay never
 * knows of fewer than the saved config names, and a message lost after a
 * save is made good by the next save, or by the import when Hearth next
 * connects to the Relay. Its Relay is told those as whoever asked for the
 * save (`subject`), or as no one's for one that is Kiln's own.
 */
export const updateAppConfigEffect = <E = never, R = never>(
  relayId: string,
  appId: string,
  update: (config: AppConfig) => AppConfig,
  subject?: string,
  /**
   * What must happen before a change its Brick and Kiln file allow is
   * saved, holding the App's row: a check of the saved and the new config,
   * or a volume it mounts made. Failing, nothing is saved.
   */
  settle?: (saved: AppConfig, next: AppConfig) => Effect.Effect<void, E, R>,
  environmentEdits?: EnvironmentEdits,
  /** The registry logins it's to use from now on, saved with it or not at all. */
  registryLogins?: ReadonlyArray<string>
) =>
  changeAppEffect(
    relayId,
    appId,
    ({
      brick,
      config,
      kilnFile,
    }): Effect.Effect<AppChange, E | KilnFileError | StateConflictError, R> => {
      const next = update(config)
      // What its Brick set stays as the Brick set it, for as long as the App
      // follows the Brick: the next revision would put it back anyway.
      const held = brick ? heldByAppBrick(config, next, brick) : null
      if (held !== null) {
        return Effect.fail(
          new StateConflictError({
            message: `${held} is set by its Brick, ${brick?.name}. Change it with Configure on the App's Info page if the Brick offers it there, or detach the App from the Brick.`,
          })
        )
      }
      // And what its Kiln file set, for as long as it follows the file: the
      // next deployment would put it back.
      const filed = kilnFile ? heldByKilnFile(config, next, kilnFile) : null
      if (filed !== null && kilnFile !== null) {
        return Effect.fail(
          new KilnFileError({
            message: heldByKilnFileMessage(filed, kilnFile),
          })
        )
      }
      if (environmentEdits) {
        const heldNames = new Set([
          ...(brick?.environment ?? []),
          ...(kilnFile?.environment ?? []),
        ])
        if (
          [...environmentEdits.release, ...environmentEdits.approve].some(
            (edit) => heldNames.has(edit.name)
          )
        )
          return Effect.fail(
            new StateConflictError({
              message:
                "This environment variable is managed by the App’s recipe.",
            })
          )
      }
      const changed: AppChange = {
        brick,
        config: next,
        environmentEdits,
        registryLogins,
      }
      return settle
        ? settle(config, next).pipe(Effect.as(changed))
        : Effect.succeed(changed)
    },
    subject
  ).pipe(Effect.map(({ config }) => config))

/** Why a change to what an App's Kiln file set is refused. */
export const heldByKilnFileMessage = (
  held: string,
  kilnFile: Pick<AppKilnFile, "path">
) =>
  `${held} is set by ${kilnFile.path} in its repository. Change it there, or stop following the file.`

/**
 * What a change would alter that an App's Brick set, or null: what it
 * deploys, the file it runs when the Brick carries it, how it starts and
 * how it is checked, the variables the Brick wrote, and that each folder
 * the Brick keeps is on a volume. Which volume that is, and
 * everything else about an App, is its owner's, following a Brick or not.
 */
export function heldByAppBrick(
  saved: AppConfig,
  next: AppConfig,
  brick: Pick<AppBrickRecord, "environment" | "volumes" | "written">
): string | null {
  if (next.sourceType !== saved.sourceType) return "What it deploys"
  if (next.image !== saved.image) return "Its image"
  if (brick.written) {
    if (next.compose !== saved.compose) return "Its Compose file"
    if (next.dockerfile !== saved.dockerfile) return "Its Dockerfile"
  }
  if (next.command !== saved.command) return "Its start command"
  if (!sameHealthCheck(next.healthcheck, saved.healthcheck)) {
    return "Its health check"
  }
  if (next.mounts !== saved.mounts) {
    const unkept = brick.volumes.find(
      (folder) =>
        !next.mounts.some(
          (mount) =>
            mount.target === folder &&
            mount.source.type === "volume" &&
            !mount.readOnly &&
            // In the one container an image or a Dockerfile runs: a mount
            // for another service is mounted nowhere.
            (mount.service === null || mount.service === APP_SERVICE)
        )
    )
    if (unkept !== undefined) return `The volume at ${unkept}`
  }
  if (next.environment === saved.environment) return null
  const before = appEnvironmentVariables(saved.environment)
  const after = appEnvironmentVariables(next.environment)
  return (
    brick.environment.find((name) => before.get(name) !== after.get(name)) ??
    null
  )
}

/**
 * What an App is: its configuration, the Brick it follows, if any, and the
 * Kiln file it follows, if any.
 */
export interface AppFollowing {
  brick: AppBrickRecord | null
  config: AppConfig
  kilnFile: AppKilnFile | null
}

/** A change to one: a Kiln file it leaves out stays as it was. */
export type AppChange = Omit<AppFollowing, "kilnFile"> & {
  installedLinks?: ReadonlyArray<InstalledLink>
  environmentEdits?: EnvironmentEdits | undefined
  kilnFile?: AppKilnFile | null
  /** The registry logins it's to use, by ID; those it uses when left out. */
  registryLogins?: ReadonlyArray<string> | undefined
}

/**
 * Stops an App following its Brick. It stays as it is, and every part of
 * it becomes its owner's to change.
 */
export const detachAppBrickEffect = (
  relayId: string,
  appId: string,
  subject?: string
) =>
  changeAppEffect(
    relayId,
    appId,
    ({ config }) => Effect.succeed({ brick: null, config }),
    subject
  )

/**
 * Changes an App's configuration, and the Brick it follows, against what
 * is saved now. For the changes its Brick makes itself: what someone edits
 * goes through `updateAppConfigEffect`, which holds what the Brick set.
 */
export const changeAppEffect = Effect.fn("apps.change")(function* <E, R>(
  relayId: string,
  appId: string,
  change: (app: AppFollowing) => Effect.Effect<AppChange, E, R>,
  /** How its Relay is told who asked for the change (`relaySubject`). */
  subject?: string
) {
  const database = yield* Database
  const now = yield* Clock.currentTimeMillis
  const changed = yield* database.transaction(
    "app_config_update",
    (transaction) =>
      Effect.gen(function* () {
        const rows = yield* transaction.queryRows<AppConfigRow>(
          `SELECT app_id, relay_id, name, config_ciphertext, brick_ciphertext,
                  kiln_file, created_by, created_at
             FROM ${databaseTable("app")}
            WHERE relay_id = ? AND app_id = ?
            LIMIT 1
              FOR UPDATE`,
          [relayId, appId]
        )
        const row = rows.at(0)
        if (!row) return yield* Effect.fail(new Error("App not found"))
        const { databaseIds, peers, ...previous } =
          yield* decryptStoredConfig(row)
        const followed = yield* readAppKilnFile(row)
        const previousBrick = yield* decryptBrick(row)
        const {
          brick,
          config,
          installedLinks,
          environmentEdits,
          kilnFile = followed,
          registryLogins,
        } = yield* change({
          brick: previousBrick,
          config: previous,
          kilnFile: followed,
        })
        if (
          previous.environment !== config.environment ||
          installedLinks ||
          environmentEdits
        ) {
          yield* reconcileLinks(
            transaction,
            appId,
            previous.environment,
            config.environment,
            installedLinks,
            installedLinks
              ? (followed?.environment ?? previousBrick?.environment)
              : [],
            environmentEdits
          )
        }
        if (registryLogins) {
          yield* pickRegistryLogins(transaction, relayId, appId, registryLogins)
        }
        const kept = yield* kilnFileText(kilnFile)
        const before = configuredVolumeIds(previous)
        const after = configuredVolumeIds(config)
        // Its backup takes the volumes it uses, so one taken up or let go
        // of changes what a schedule backing it up was sent.
        if (before.join() !== after.join()) {
          yield* invalidateScheduleDeploymentsEffect(transaction, {
            backupOnly: true,
            relayId,
            target: { id: appId, kind: "app" },
          })
        }
        if (after.some((id) => !before.includes(id))) {
          yield* sendAppVolumeReferencesEffect(
            relayId,
            appId,
            [...new Set([...before, ...after])],
            subject
          )
        }
        yield* transaction.execute(
          `UPDATE ${databaseTable("app")}
              SET config_ciphertext = ?, brick_ciphertext = ?, kiln_file = ?,
                  updated_at = ?
            WHERE relay_id = ? AND app_id = ?`,
          [
            yield* encryptConfig({ ...config, databaseIds, peers }),
            brick ? yield* encryptBrick(brick) : null,
            kept,
            now,
            relayId,
            appId,
          ]
        )
        return { brick, config, kilnFile }
      })
  )
  // Saved either way: until the Relay hears, it only keeps a volume too
  // many, as when it's offline, and the next save or import tells it.
  yield* sendSavedAppVolumeReferencesEffect(relayId, appId, subject).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning(
        "The Relay didn't take the volumes an App's saved configuration mounts",
        Cause.squash(cause)
      )
    )
  )
  return changed
})

/**
 * Tells the Relay the volumes the saved config names, holding its row so a
 * save meanwhile can't reach the Relay out of order. An App Hearth keeps no
 * record of names none.
 */
export const sendSavedAppVolumeReferencesEffect = Effect.fn(
  "apps.volumeReferences.sendSaved"
)(function* (relayId: string, appId: string, subject?: string) {
  const database = yield* Database
  yield* database.transaction("app_volume_references", (transaction) =>
    Effect.gen(function* () {
      const rows = yield* transaction.queryRows<AppConfigRow>(
        `SELECT app_id, relay_id, name, config_ciphertext, created_by, created_at
           FROM ${databaseTable("app")}
          WHERE relay_id = ? AND app_id = ?
          LIMIT 1
            FOR UPDATE`,
        [relayId, appId]
      )
      const row = rows.at(0)
      yield* sendAppVolumeReferencesEffect(
        relayId,
        appId,
        row ? configuredVolumeIds(yield* decryptConfig(row)) : [],
        subject
      )
    })
  )
})

/**
 * Sends a Relay the volumes every App's config on it names, holding their
 * rows so no save reaches the Relay in between. A config that can't be read
 * is sent as unresolved, so the Relay keeps refusing deletions until it
 * can be; answers how many there were.
 */
export const importRelayAppVolumeReferencesEffect = Effect.fn(
  "apps.volumeReferences.importRelay"
)(function* (relayId: string) {
  // Not while the database is replaced: what it reads may be gone after.
  for (let held = volumeReferencesHeld(); held; held = volumeReferencesHeld()) {
    yield* Effect.promise(() => held!)
  }
  const database = yield* Database
  return yield* database.transaction(
    "app_volume_references_import",
    (transaction) =>
      Effect.gen(function* () {
        const rows = yield* transaction.queryRows<AppConfigRow>(
          `SELECT app_id, relay_id, name, config_ciphertext, created_by, created_at
           FROM ${databaseTable("app")}
          WHERE relay_id = ?
            FOR UPDATE`,
          [relayId]
        )
        const read = yield* Effect.forEach(rows, (row) =>
          decryptConfig(row).pipe(
            Effect.map((config) => ({
              appId: row.app_id,
              volumeIds: configuredVolumeIds(config),
            })),
            Effect.catchCause(() => Effect.succeed(row.app_id))
          )
        )
        const unresolved = read.filter(Predicate.isString)
        yield* importAppVolumeReferencesEffect(
          relayId,
          read.flatMap((entry) => (Predicate.isString(entry) ? [] : [entry])),
          unresolved
        )
        return { unresolved: unresolved.length }
      })
  )
})

/**
 * The Apps on a Relay whose configs still keep database connections, with
 * them, and those whose configs can't be read now, as when the secret they
 * were saved with is gone, so whether they keep any is unknown.
 */
export const listLegacyAppDatabaseIdsEffect = Effect.fn(
  "apps.legacyDatabaseIds"
)(function* (relayId: string) {
  const database = yield* Database
  const rows = yield* database.queryRows<AppConfigRow>(
    "app_configs_legacy_database_ids",
    `SELECT app_id, relay_id, name, config_ciphertext, created_by, created_at
       FROM ${databaseTable("app")}
      WHERE relay_id = ?
      ORDER BY app_id`,
    [relayId]
  )
  const read = yield* Effect.forEach(rows, (row) =>
    decryptStoredConfig(row).pipe(
      Effect.map(({ databaseIds }) => ({
        appId: row.app_id,
        databaseIds: databaseIds ?? null,
      })),
      Effect.orElseSucceed(() => ({ appId: row.app_id, unreadable: true }))
    )
  )
  return {
    apps: read.flatMap((app) =>
      "databaseIds" in app && app.databaseIds !== null
        ? [{ appId: app.appId, databaseIds: app.databaseIds }]
        : []
    ),
    unreadable: read.flatMap((app) => ("unreadable" in app ? [app.appId] : [])),
  }
})

/**
 * Removes `databaseIds` from these Apps' configs, one App at a time, each
 * holding its row as an edit does. Safe to repeat: a config without it, or
 * one that can't be read, is left as it is.
 */
export const clearLegacyAppDatabaseIdsEffect = Effect.fn(
  "apps.clearLegacyDatabaseIds"
)(function* (relayId: string, appIds: ReadonlyArray<string>) {
  const database = yield* Database
  for (const appId of appIds) {
    yield* database.transaction(
      "app_config_clear_database_ids",
      (transaction) =>
        Effect.gen(function* () {
          const [row] = yield* transaction.queryRows<AppConfigRow>(
            `SELECT app_id, relay_id, name, config_ciphertext, created_by, created_at
               FROM ${databaseTable("app")}
              WHERE relay_id = ? AND app_id = ?
              LIMIT 1
                FOR UPDATE`,
            [relayId, appId]
          )
          if (!row) return
          const stored = yield* decryptStoredConfig(row).pipe(
            Effect.orElseSucceed(() => null)
          )
          if (!stored || stored.databaseIds === undefined) return
          const { databaseIds: _cleared, ...config } = stored
          yield* transaction.execute(
            `UPDATE ${databaseTable("app")}
                SET config_ciphertext = ?
              WHERE relay_id = ? AND app_id = ?`,
            [yield* encryptConfig(config), relayId, appId]
          )
        })
    )
  }
})

function decryptConfig(row: AppConfigRow) {
  return decryptStoredConfig(row).pipe(
    Effect.map(
      ({ databaseIds: _legacy, peers: _peers, ...config }): AppConfig => config
    )
  )
}

function decryptStoredConfig(row: AppConfigRow) {
  return Effect.try({
    try: () =>
      decryptWithKeyring(
        row.config_ciphertext,
        betterAuthSecrets(),
        APP_CONFIG_PURPOSE
      ),
    catch: (cause) =>
      CredentialError.make({ operation: "decrypt_app_config", cause }),
  }).pipe(
    // Fields apps no longer have, like the data mount and disk limit, are
    // dropped from configs saved before.
    Effect.map((decrypted) =>
      storedAppConfigSchema.parse({
        ...defaultAppConfig,
        ...(JSON.parse(decrypted.plaintext) as object),
      })
    )
  )
}

// Hearth keeps the name; the Relay uses it only to label deployment logs.
export const renameAppRecordEffect = Effect.fn("apps.rename")(function* (
  relayId: string,
  appId: string,
  name: string
) {
  const database = yield* Database
  const taken = yield* database.queryRows<AppRow>(
    "app_rename_conflict",
    `SELECT app_id FROM ${databaseTable("app")}
      WHERE relay_id = ? AND name = ? AND app_id <> ?
      LIMIT 1`,
    [relayId, name, appId]
  )
  if (taken.length > 0) {
    return yield* Effect.fail(
      new Error(`An app named "${name}" already exists on this Relay`)
    )
  }
  const now = yield* Clock.currentTimeMillis
  const result = yield* database.execute(
    "app_rename",
    `UPDATE ${databaseTable("app")}
        SET name = ?, updated_at = ?
      WHERE relay_id = ? AND app_id = ?`,
    [name, now, relayId, appId]
  )
  if (result.affectedRows !== 1) {
    return yield* Effect.fail(new Error("App not found"))
  }
})

export const deleteAppRecordEffect = Effect.fn("apps.delete")(function* (
  relayId: string,
  appId: string
) {
  const database = yield* Database
  const revoked = yield* database.transaction("app_delete", (tx) =>
    Effect.gen(function* () {
      const [row] = yield* tx.queryRows<
        RowDataPacket & { gateway_allocation_id: string }
      >(
        `SELECT gateway_allocation_id FROM ${databaseTable("app")} WHERE relay_id=? AND app_id=? AND gateway_storage_id IS NOT NULL FOR UPDATE`,
        [relayId, appId]
      )
      if (row) {
        const [writer] = yield* tx.queryRows<
          RowDataPacket & { resource: string }
        >(
          `SELECT resource FROM ${databaseTable("app_storage")} WHERE id=? AND writer_id=? FOR UPDATE`,
          [row.gateway_allocation_id, appId]
        )
        yield* advanceStorage(tx, relayId)
        if (writer) {
          yield* tx.execute(
            `UPDATE ${databaseTable("app_storage")} SET writer_id=NULL WHERE id=?`,
            [row.gateway_allocation_id]
          )
          yield* tx.execute(
            `INSERT INTO ${databaseTable("storage_retired")} (resource,relay_id,revision) SELECT ?,relay_id,revision FROM ${databaseTable("storage_revision")} WHERE relay_id=? ON DUPLICATE KEY UPDATE resource=VALUES(resource)`,
            [writer.resource, relayId]
          )
        }
      }
      yield* tx.execute(
        `DELETE FROM ${databaseTable("shared_variable")} WHERE scope_kind='app' AND scope_id=? AND EXISTS (SELECT 1 FROM ${databaseTable("app")} WHERE app_id=? AND relay_id=?)`,
        [appId, appId, relayId]
      )
      yield* tx.execute(
        `DELETE FROM ${databaseTable("value_link")} WHERE app_id=? AND EXISTS (SELECT 1 FROM ${databaseTable("app")} WHERE app_id=? AND relay_id=?)`,
        [appId, appId, relayId]
      )
      yield* tx.execute(
        `DELETE FROM ${databaseTable("app_registry_login")} WHERE app_id=? AND EXISTS (SELECT 1 FROM ${databaseTable("app")} WHERE app_id=? AND relay_id=?)`,
        [appId, appId, relayId]
      )
      yield* tx.execute(
        `DELETE FROM ${databaseTable("app")} WHERE relay_id = ? AND app_id = ?`,
        [relayId, appId]
      )
      return !!row
    })
  )
  if (revoked) {
    const { syncRelayStorage } = yield* Effect.promise(
      () => import("./app-destinations")
    )
    yield* syncRelayStorage(relayId).pipe(Effect.ignore)
  }
  yield* removeIconsEffect({ kind: "app", relayId, id: appId })
})

function toRecord(row: AppRow): AppRecord {
  return {
    appId: row.app_id,
    createdAt: new Date(Number(row.created_at)).toISOString(),
    createdBy: row.created_by,
    name: row.name,
    relayId: row.relay_id,
  }
}

function encryptBrick(brick: AppBrickRecord) {
  return Effect.try({
    try: () =>
      encryptWithKeyring(
        JSON.stringify(brick),
        betterAuthSecrets(),
        APP_BRICK_PURPOSE
      ),
    catch: (cause) =>
      CredentialError.make({ operation: "encrypt_app_brick", cause }),
  })
}

// The Kiln file an App follows, or null for one that follows none.
function readAppKilnFile(row: { kiln_file?: string | null }) {
  const written = row.kiln_file
  if (written === null || written === undefined) return Effect.succeed(null)
  return Effect.try({
    try: () => appKilnFileSchema.parse(JSON.parse(written)),
    catch: (cause) =>
      CredentialError.make({ operation: "read_app_kiln_file", cause }),
  })
}

// The Brick an App follows, or null for one that follows none.
function decryptBrick(row: Pick<AppConfigRow, "brick_ciphertext">) {
  const ciphertext = row.brick_ciphertext
  if (ciphertext === null || ciphertext === undefined) {
    return Effect.succeed(null)
  }
  return Effect.try({
    try: () =>
      appBrickRecordSchema.parse(
        JSON.parse(
          decryptWithKeyring(ciphertext, betterAuthSecrets(), APP_BRICK_PURPOSE)
            .plaintext
        )
      ),
    catch: (cause) =>
      CredentialError.make({ operation: "decrypt_app_brick", cause }),
  })
}

function encryptConfig(config: StoredAppConfig) {
  return Effect.try({
    try: () =>
      encryptWithKeyring(
        JSON.stringify(config),
        betterAuthSecrets(),
        APP_CONFIG_PURPOSE
      ),
    catch: (cause) =>
      CredentialError.make({ operation: "encrypt_app_config", cause }),
  })
}
