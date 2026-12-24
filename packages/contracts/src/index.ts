// Every contract, for the Relay, the CLI, and Hearth's server. Importing
// this builds every schema in the package, so Hearth's browser code imports
// each from its module instead (`@workspace/contracts/instance-id`). Keep
// what browser code reads in a module of its own rather than here.
import {
  hostedScopeTypeSchema,
  resourceKindSchema,
  resourceTypeSchema,
} from "./instance-kind.js"
import { z } from "zod"

export { validateBrickIconSvg } from "./brick-icons"

import {
  MAXIMUM_INSTANCE_NAME_LENGTH,
  MINIMUM_INSTANCE_DISK_LIMIT_BYTES,
} from "./instance-limits.js"
import { APP_COMMAND_MAX_LENGTH, APP_IMAGE_MAX_LENGTH } from "./app-bricks.js"
import {
  backupIdSchema,
  backupLocalSourceSchema,
  backupRemoteSourceSchema,
} from "./backups.js"
import { brickCatalogMetadataShape } from "./brick-catalog.js"
import { readBrick } from "./brick-conversion.js"
import { dockerCleanupSelectionSchema } from "./docker-cleanup.js"
import { GITHUB_REPOSITORY_NAME_PATTERN } from "./git-repository.js"
import {
  brickIdSchema,
  brickInputValueSchema,
  brickInputValuesSchema,
  brickRecipeSchema,
  brickSchema,
  brickSourceSchema,
} from "./brick-recipe.js"
import {
  appIdSchema,
  databaseIdSchema,
  instanceIdSchema,
  relayIdSchema,
} from "./instance-id.js"
import { databaseEngineSchema } from "./database-engines.js"
import {
  DEFAULT_INSTANCE_DISK_LIMIT_BYTES,
  brickVariableValuesSchema,
  provisioningStateSchema,
  relayInstancePendingPrimaryPortSchema,
  relayInstancePortAllocationSchema,
  relayInstancePortInputsSchema,
  relayInstancePortNameSchema,
  relayInstancePortProtocolSchema,
  relayInstanceResourcesSchema,
  relayInstanceSchema,
  relayNodeSchema,
  relayObservedStateSchema,
  type RelayInstance,
  type RelayNode,
} from "./relay-instance.js"
import {
  relayConsoleLineSchema,
  relayResourceHistoryMaxSamples,
} from "./relay-streams.js"
import { relayVolumeIdSchema, relayVolumeNameSchema } from "./relay-volumes.js"
import {
  relayDockerPolicySchema,
  relayProxyModeSchema,
  type RelayDockerPolicy,
} from "./relay-settings.js"
import { appGitHubBuildSchema, appSourceTypeSchema } from "./app-sources.js"
import { registryLoginsSchema } from "./registry-logins.js"
import { appMountsSchema } from "./app-mounts.js"
import {
  relayInstanceWebRouteIdSchema,
  relayInstanceWebRoutesSchema,
  relayWebRouteInputsSchemaFor,
  relayWebRouteRedirectSchema,
  relayWebRouteWwwSchema,
} from "./relay-web-routes.js"
import { TERMINAL_WRITE_MAX_CHARACTERS } from "./terminal.js"
import { relayInstanceLifecycleEventSchema } from "./instance-lifecycle.js"
import {
  NO_RESOURCE_LIMITS,
  observedResourceLimitsSchema,
  resourceLimitsInputSchema,
  resourceLimitsSchema,
  serviceResourceLimitsSchema,
} from "./resource-limits.js"
import { healthCheckSchema } from "./health-check.js"
import { instanceHealthSchema } from "./instance-health.js"
import {
  databaseReadRequestSchema,
  databaseWriteRequestSchema,
} from "./database-browser.js"
import {
  databaseNameFieldSchema,
  databaseUsernameSchema,
} from "./database-login.js"
import {
  appServiceNameSchema,
  fileRootIdSchema,
  legacyTailscaleMemberId,
  tailscaleMemberIdSchema,
} from "./app-keys.js"
import {
  relayTailscaleDomainSchema,
  relayTailscaleHostnameSchema,
  tunnelNameSchema,
} from "./tailscale.js"

export * from "./access-permissions.js"
export type { DockerCleanupSelection } from "./docker-cleanup.js"
export * from "./web-routes.js"
export * from "./relay-protocol.js"
export * from "./relay-browser-protocol.js"
export * from "./storage-grants.js"
export * from "./relay-transfers.js"
export * from "./installation-id.js"
export * from "./installation-setup.js"
export * from "./kiln-settings.js"
export * from "./kiln-watch.js"
export * from "./log-drain.js"
export * from "./recovery-code.js"
export * from "./backup-passwords.js"
export * from "./container-identity.js"
export * from "./relay-join.js"
export * from "./release-version.js"
export * from "./minecraft-java.js"
export * from "./brick-recipe.js"
export * from "./brick-catalog.js"
export * from "./brick-v1.js"
export * from "./brick-conversion.js"
export * from "./cli.js"
export * from "./relay-subject.js"
export * from "./cli-api/index.js"
export * from "./relay-volumes.js"
export * from "./relay-instance.js"
export * from "./relay-streams.js"
export * from "./relay-settings.js"
export * from "./app-mounts.js"
export * from "./app-sources.js"
export * from "./registry-logins.js"
export * from "./relay-files.js"
export * from "./relay-web-routes.js"
export * from "./terminal.js"
export * from "./database-engines.js"
export * from "./instance-limits.js"
export * from "./resource-limits.js"
export * from "./health-check.js"
export * from "./instance-health.js"
export * from "./uptime.js"
export * from "./relay-capacity.js"
export * from "./database-login.js"
export * from "./app-brick-settings.js"
export * from "./app-bricks.js"
export * from "./app-environment.js"
export * from "./instance-alias.js"
export * from "./instance-tags.js"
export * from "./database-bricks.js"
export * from "./tunnel-bricks.js"
export * from "./group-bricks.js"
export * from "./kiln-file.js"
export * from "./yaml.js"
export * from "./security.js"
export * from "./instance-overview.js"
export * from "./icon-images.js"
export * from "./instance-state.js"
export * from "./instance-inventory.js"
export * from "./instance-lifecycle.js"
export * from "./instance-state-reason.js"
export * from "./backups.js"
export * from "./backup-targets.js"
export * from "./backup-failures.js"
export * from "./git-repository.js"
export * from "./tailscale.js"
export * from "./snbt.js"
export * from "./database-browser.js"
export * from "./database-dumps.js"
export * from "./app-keys.js"
export * from "./instance-id.js"
export * from "./instance-kind.js"
export * from "./instance-id-migration.js"
export * from "./permission-migrations.js"
export const relayFingerprintSchema = z.string().regex(/^[A-Za-z\d_-]{43}$/u)

export const relayAuditQuerySchema = z
  .object({
    /**
     * Where to go on from, newest first: after this record, or with no ID,
     * from before this time.
     */
    before: z
      .strictObject({
        id: z.string().min(1).max(120).nullable(),
        occurredAt: z.number().int().nonnegative(),
      })
      .optional(),
    from: z.number().int().nonnegative().optional(),
    /** Only what happened to game servers, whichever they are. */
    gameServersOnly: z.boolean().optional(),
    instanceIds: z
      .array(z.string().min(1).max(120))
      .min(1)
      .max(2_000)
      .optional(),
    limit: z.number().int().min(1).max(2_000).default(200),
    to: z.number().int().nonnegative().optional(),
  })
  .strict()
  .refine(
    ({ from, to }) => from === undefined || to === undefined || from <= to,
    "Audit start must be before its end"
  )

export const relayAuditRecordSchema = z
  .object({
    clientId: z.string().nullable(),
    details: z.record(z.string(), z.unknown()),
    event: z.string().min(1).max(120),
    id: z.string().min(1),
    occurredAt: z.number().int().nonnegative(),
    requestId: z.string().nullable(),
  })
  .strict()

/** The longest name a database or an App may have. */
export const MAXIMUM_RESOURCE_NAME_LENGTH = 120
export const relayDatabaseNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(MAXIMUM_RESOURCE_NAME_LENGTH)

// What joins a database's network, by its kind's code name: a game server,
// an App (every service of it), or another database.
export const databaseConnectionMemberKindSchema = resourceTypeSchema

export const databaseConnectionMemberSchema = z
  .object({
    id: instanceIdSchema,
    kind: databaseConnectionMemberKindSchema,
  })
  .strict()

// One member of a database's network: what the Relay keeps connected to it,
// what its network holds now, or both.
export const relayDatabaseMemberSchema = z
  .object({
    // Whether its containers are on the database's network now.
    attached: z.boolean(),
    // The names its containers answer to there now: `server-<id>` for a
    // game server, `database-<id>` for a database, and each App service's
    // alias.
    hostnames: z.array(z.string().min(1).max(253)),
    id: instanceIdSchema,
    kind: databaseConnectionMemberKindSchema,
    // Names it doesn't answer to yet: it takes them when its containers
    // join, or, for one that joined before members had names, when it next
    // starts, restarts, or deploys.
    pendingHostnames: z.array(z.string().min(1).max(253)),
    // Whether the Relay keeps the connection, joining its containers
    // whenever they change.
    saved: z.boolean(),
  })
  .strict()

/**
 * A database's public address: the names in its Domains table, each with a
 * certificate of its own, the first's serving a client that names none, and
 * the port its gate publishes on its Relay's host.
 */
export const relayDatabasePublicSchema = z
  .object({
    hostnames: z
      .array(z.string().max(253).regex(z.regexes.domain))
      .min(1)
      .max(16)
      .refine((names) => new Set(names).size === names.length, {
        message: "Each name is listed once",
      }),
    port: z.number().int().min(1).max(65_535),
  })
  .strict()

export type RelayDatabasePublic = z.infer<typeof relayDatabasePublicSchema>

/** Where opening a database to the internet stands. */
export const relayDatabasePublicStateSchema = z.enum([
  // None of its names resolve to the Relay yet.
  "waiting_for_dns",
  // Traefik is asking Let's Encrypt for a certificate.
  "getting_certificate",
  // It has a certificate and its gate is starting.
  "opening",
  "open",
  // It can't open; `error` says why.
  "failed",
])

export const relayDatabasePublicStatusSchema = relayDatabasePublicSchema
  .extend({
    certificateExpiresAt: z.string().datetime().nullable(),
    error: z.string().max(280).nullable(),
    state: relayDatabasePublicStateSchema,
  })
  .strict()

export type RelayDatabasePublicStatus = z.infer<
  typeof relayDatabasePublicStatusSchema
>

export const relayManagedDatabaseSchema = z
  .object({
    containerId: z.string().nullable(),
    createdAt: z.string().datetime(),
    databaseName: databaseNameFieldSchema,
    engine: databaseEngineSchema,
    hostname: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/u),
    id: databaseIdSchema,
    image: z.string().min(1).max(512),
    internalPort: z.number().int().min(1).max(65_535),
    members: z.array(relayDatabaseMemberSchema),
    limits: observedResourceLimitsSchema.default(NO_RESOURCE_LIMITS),
    /** The data volume's size when the Relay last measured it. */
    diskUsedBytes: z.number().int().nonnegative().nullable().default(null),
    name: relayDatabaseNameSchema,
    /** Its public address and where opening it stands; null while private. */
    public: relayDatabasePublicStatusSchema.nullable().default(null),
    observedState: z.enum([
      "provisioning",
      "starting",
      "running",
      "stopped",
      "failed",
    ]),
    /** Where its provisioning is, until the database exists. */
    provisioning: provisioningStateSchema.optional(),
    /** When its container last started; null while it isn't running. */
    startedAt: z.string().datetime().nullable().default(null),
    status: z.string().min(1).max(280),
    supportsImportExport: z.boolean(),
    /**
     * The Brick it runs, by its ID. One made before databases ran Bricks is
     * read as the Brick of its engine.
     */
    brickId: z.string().min(1).max(64).optional(),
    // Which revision of its Brick's recipe it was made from.
    brickRevision: z.number().int().min(1).optional(),
    /**
     * Its Brick's answers that aren't secret, such as its version, which a
     * copy of it is made with.
     */
    variables: z
      .record(
        z.string().regex(/^[a-z][a-z0-9_]{0,47}$/u),
        brickInputValueSchema
      )
      .default({}),
  })
  .strict()

/**
 * A database to create: the Brick it runs, with its answers, and the name
 * and login Kiln gives it. Hearth reads the Brick from its catalog and
 * sends it whole, as it does a game server's.
 */
export const relayCreateDatabaseSchema = z
  .object({
    databaseName: databaseNameFieldSchema,
    id: databaseIdSchema,
    name: relayDatabaseNameSchema,
    password: z.string().min(24).max(256),
    recipe: brickSourceSchema,
    recipeDefinition: brickRecipeSchema,
    username: databaseUsernameSchema,
    variables: z
      .record(
        z.string().regex(/^[a-z][a-z0-9_]{0,47}$/u),
        brickInputValueSchema
      )
      .default({}),
  })
  .strict()

export const relayPrepareDatabaseSchema = relayCreateDatabaseSchema.extend({
  idempotencyKey: z.uuid(),
})

export const relayProvisionDatabaseSchema = z
  .object({ databaseId: databaseIdSchema })
  .strict()

export const relayDeleteDatabaseSchema = z
  .object({
    databaseId: databaseIdSchema,
    deleteData: z.boolean().default(true),
  })
  .strict()

/**
 * A game server, App, database, or Kiln volume being deleted, by its full
 * ID. Frozen, it's quiet (a database keeps running for its live dump), and
 * the Relay refuses every change to it but its final backup and its
 * deletion; unfrozen, it is a resource like any other again.
 */
export const relayResourceFreezeSchema = z.discriminatedUnion("kind", [
  z
    .object({
      deletionId: z.uuid(),
      id: instanceIdSchema,
      kind: resourceTypeSchema,
    })
    .strict(),
  // A volume is a Kiln volume, by its own 40-character ID; an App's own
  // volumes go with it.
  z
    .object({
      deletionId: z.uuid(),
      id: z.string().regex(/^[a-f0-9]{40}$/u),
      kind: z.literal("volume"),
    })
    .strict(),
])

export type RelayResourceFreeze = z.infer<typeof relayResourceFreezeSchema>

export const relayRotateDatabaseCredentialsSchema = z
  .object({
    currentPassword: z.string().min(24).max(256),
    databaseId: databaseIdSchema,
    nextPassword: z.string().min(24).max(256),
    username: databaseUsernameSchema,
  })
  .strict()

// Connects one member to a database, or disconnects it. The Relay keeps the
// connection, and joins the member to it whenever its containers change.
export const relayDatabaseNetworkSchema = z
  .object({
    connected: z.boolean(),
    databaseId: databaseIdSchema,
    member: databaseConnectionMemberSchema,
  })
  .strict()
  .refine(
    (input) =>
      input.member.kind !== "database" || input.member.id !== input.databaseId,
    "A database can't connect to itself"
  )

// Opens a database to the internet at a name and port, or closes it with
// null. The Relay gets the name's certificate, gives it to the database, and
// starts the gate that holds the port, refusing clients without TLS.
export const relayDatabasePublicWriteSchema = z
  .object({
    databaseId: databaseIdSchema,
    public: relayDatabasePublicSchema.nullable(),
  })
  .strict()

// Hands the Relay the database connections Hearth kept in Apps' configs,
// once per Relay. Repeating it changes nothing more: the Relay adds what it
// doesn't have, for Apps and databases it still has.
export const relayDatabaseNetworkImportSchema = z
  .object({
    apps: z
      .array(
        z
          .object({
            appId: instanceIdSchema,
            databaseIds: z.array(databaseIdSchema).min(1).max(32),
          })
          .strict()
      )
      .min(1)
      .max(100),
  })
  .strict()

export const relayDatabaseNetworkImportResultSchema = z
  .object({ imported: z.number().int().nonnegative() })
  .strict()

// A database's login, for the Relay to act on the database as its own user.
// Dumps themselves travel as files (see `databaseFileRootId`): an export
// writes one for the browser to download, and an import reads the one the
// browser uploaded.
export const relayDatabaseExportSchema = z
  .object({
    databaseId: databaseIdSchema,
    password: z.string().min(24).max(256),
    username: databaseUsernameSchema,
  })
  .strict()

// The upload an import runs, which only that import names.
export const relayDatabaseImportFileSchema = z
  .string()
  .regex(/^import-[A-Za-z0-9-]{16,64}$/u)

export const relayDatabaseImportSchema = relayDatabaseExportSchema.extend({
  fileName: relayDatabaseImportFileSchema,
})

export const relayDatabaseInspectRequestSchema = z
  .object({ databaseId: databaseIdSchema })
  .strict()

// The database's container as Docker has it: its name, its data volume's
// folder on the host, and how much that volume holds, or null when Docker
// can't say.
export const relayDatabaseContainerSchema = z
  .object({
    containerName: z.string().min(1).max(256),
    dataDirectory: z.string().min(1).max(4096).nullable(),
    volumeBytes: z.number().int().nonnegative().nullable(),
  })
  .strict()

export const relayDatabaseWipeSchema = relayDatabaseExportSchema

export const relayDatabaseDataReadSchema = relayDatabaseExportSchema.extend({
  request: databaseReadRequestSchema,
})

// Terminals live on the Relay: one session per person per target, kept while
// any Hearth viewer is attached and for an idle timeout after.
const terminalIdSchema = z.string().regex(/^[A-Za-z0-9_.-]{22,96}$/u)
const terminalSizeShape = {
  cols: z.number().int().min(10).max(500),
  rows: z.number().int().min(4).max(300),
}

export const terminalEndReasonSchema = z.enum([
  // The client exited, for example after \q or exit.
  "exited",
  // The container stopped or restarted underneath the client.
  "stopped",
  // No viewer was attached for the idle timeout.
  "timed-out",
  // Someone asked for a fresh session.
  "restarted",
  // What it runs in is being deleted, which ends every session on it.
  "deleting",
  // The client could not be started, as when the container has no shell, or
  // its connection failed.
  "failed",
])

// Which page sets the session's size and is being typed in: the page the
// output is for, another of the person's pages, or none yet.
export const terminalControlSchema = z.enum(["self", "other", "none"])

export const terminalEndSchema = z
  .object({
    at: z.string().datetime(),
    reason: terminalEndReasonSchema,
  })
  .strict()

// Not strict, like the output pushes.
export const relayTerminalAttachedSchema = z.object({
  cols: z.number().int(),
  control: terminalControlSchema,
  // The session's output so far, as the screen and scrollback a terminal
  // shows, ready to write into an empty terminal.
  snapshot: z.string(),
  // Where in the output pushes continue from. Output the snapshot already
  // shows ends here, apart from an unfinished escape sequence, which is
  // pushed again so the page receives it whole.
  offset: z.number().int().nonnegative(),
  // How the person's session before this one ended, if the Relay knows.
  previous: terminalEndSchema.nullable(),
  rows: z.number().int(),
  // The state change the snapshot is in; pushes continue after it.
  seq: z.number().int().nonnegative(),
  sessionId: terminalIdSchema,
  startedAt: z.string().datetime(),
})

export const relayHostFilesSchema = z.object({
  // `mounting` while the Relay restarts itself with the host's filesystem.
  status: z.enum(["disabled", "unmounted", "mounting", "ready"]),
  // Why the Relay can't read or change some host files, when it can tell.
  limitation: z
    .enum(["rootless", "user-namespace", "non-root", "selinux", "read-only"])
    .nullable(),
  // Why the last attempt to mount the host's filesystem failed.
  mountError: z.string().nullable(),
})
export type RelayHostFiles = z.infer<typeof relayHostFilesSchema>
// What asking the Relay to mount its host's filesystem did: `mounting` while
// it restarts with it, `ready` when it was already mounted.
export const relayHostFilesMountSchema = z.object({
  status: z.enum(["mounting", "ready"]),
})
export type RelayHostFilesMount = z.infer<typeof relayHostFilesMountSchema>
export const filesystemExpansionTokenSchema = z
  .string()
  .length(64)
  .regex(/^[a-f0-9]+$/u)
export const filesystemExpansionSchema = z.object({
  device: z.string().regex(/^\/dev\/[a-zA-Z0-9._-]+$/u),
  filesystem: z.enum(["ext4", "xfs"]),
  mountPoint: z.string().startsWith("/").max(4096),
  partitionBytes: z.number().int().positive(),
  totalBytes: z.number().int().positive(),
  token: filesystemExpansionTokenSchema,
})

export const relayHostAccessSchema = z.object({
  terminal: z.boolean(),
  files: relayHostFilesSchema,
  /**
   * The Relay's data folder on its host, where its database and the bundled
   * Traefik's files are, for opening them in its host files.
   */
  dataDirectory: z.string().min(1),
})

// The node's desktop, as the Relay finds it (apps/relay/src/desktop.ts):
// the graphical session someone is signed in to, if any. Only X11 desktops
// can be streamed. On a Mac, where Docker runs in a VM, it's the Mac's own
// Screen Sharing: `screen-sharing`, or `screen-sharing-off` until the Mac's
// owner turns it on. `disabled` means the Relay's host access is off, and
// `paused` that it's paused.
const relayDesktopSessionShape = {
  displayManager: z.boolean(),
  desktop: z.string().max(200).nullable(),
  greeter: z.boolean(),
  user: z.string().max(200).nullable(),
}
// One display's place in the image a desktop's client shows, in its pixels.
export const relayDesktopMonitorSchema = z.object({
  height: z.number().int().positive(),
  width: z.number().int().positive(),
  x: z.number().int().nonnegative(),
  y: z.number().int().nonnegative(),
})
export type RelayDesktopMonitor = z.infer<typeof relayDesktopMonitorSchema>
// Arrangements a node's displays may be in. A Mac keeps every one it has had,
// so the client takes the one that fits the image it's sent.
const relayDesktopLayoutsSchema = z
  .array(z.array(relayDesktopMonitorSchema).max(16))
  .max(64)

export const relayDesktopSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("x11"),
    display: z.string().max(32),
    layouts: relayDesktopLayoutsSchema,
    ...relayDesktopSessionShape,
  }),
  z.object({ status: z.literal("wayland"), ...relayDesktopSessionShape }),
  z.object({
    status: z.literal("screen-sharing"),
    // Accounts the Mac has, to offer at sign-in.
    accounts: z.array(z.string().max(64)).max(32),
    displayManager: z.boolean(),
    layouts: relayDesktopLayoutsSchema,
  }),
  z.object({
    status: z.literal("screen-sharing-off"),
    displayManager: z.boolean(),
  }),
  z.object({ status: z.literal("none"), displayManager: z.boolean() }),
  z.object({ status: z.literal("disabled"), displayManager: z.boolean() }),
  z.object({ status: z.literal("paused"), displayManager: z.boolean() }),
])
export type RelayDesktop = z.infer<typeof relayDesktopSchema>

export const relayDesktopTicketSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/u)
export const relayDesktopAttachedSchema = z.object({
  desktop: relayDesktopSchema,
  ticket: relayDesktopTicketSchema,
})
export const relayDesktopHeartbeatSchema = z.object({
  tickets: z.array(relayDesktopTicketSchema).max(64),
})
export const relayDesktopDetachSchema = z.object({
  ticket: relayDesktopTicketSchema,
})

// A Docker named volume on a Relay. A Kiln volume, kind `kiln`, is one Kiln
// made, named `kiln-<short ID>-<slug>` after its ID and the name it was
// made with, however it came to be: added in Hearth, kept by a Brick, or
// declared in an App's Compose file, which its Relay points at the volume
// when it deploys. No App owns one; any App may mount it, and its ID names
// it to backups and deletion.
//
// The Relay's own data volume, kind `relay`, is the platform backup's and
// has no ID.
const volumeAppIdSchema = instanceIdSchema
// A container that mounts a volume, and the Kiln resource it belongs to, by
// its labels.
export const relayVolumeMountSchema = z.object({
  container: z.string(),
  destination: z.string(),
  kind: z.enum(["app", "database", "instance", "relay", "other"]),
  readOnly: z.boolean(),
  // The app's, database's, or game server's ID, when the container names one.
  resourceId: z.string().nullable(),
  running: z.boolean(),
})
// An App that uses a volume: its configuration names it, deployed or not,
// or one of its containers mounts it now.
export const relayVolumeUserSchema = z.object({
  appId: volumeAppIdSchema,
  // The key the App's Compose file declares the volume under, when it is
  // the volume Kiln keeps for that key; null for any other use of it.
  composeKey: z.string().nullable(),
  configured: z.boolean(),
  mounted: z.boolean(),
})
export const relayVolumeSchema = z.object({
  createdAt: z.string().nullable(),
  dockerName: z.string().min(1),
  // Null for the Relay's own data volume.
  id: relayVolumeIdSchema.nullable(),
  kind: z.enum(["kiln", "relay"]),
  // Where its files are on the host.
  mountpoint: z.string().nullable(),
  mounts: z.array(relayVolumeMountSchema),
  name: z.string(),
  // Null until Docker has measured it.
  sizeBytes: z.number().int().nonnegative().nullable(),
  users: z.array(relayVolumeUserSchema),
})
// What an App's containers mount that no managed volume or the App's folder
// holds, so backups can't cover it: a volume Docker named itself, a named
// volume Kiln doesn't manage, or a path on the node outside the App's
// folder.
export const relayUncoveredMountSchema = z.object({
  appId: volumeAppIdSchema,
  container: z.string(),
  destination: z.string(),
  kind: z.enum(["anonymous", "bind", "volume"]),
  service: z.string(),
  // The volume's Docker name, or the path on the node.
  source: z.string(),
})
// The table needs sizes. Backup and deletion checks need the complete
// inventory, including missing references and mounts outside managed data.
export const relayVolumeReadSchema = z.discriminatedUnion("view", [
  z.strictObject({ view: z.literal("inventory") }),
  z.strictObject({
    view: z.literal("names"),
    id: relayVolumeIdSchema.nullable(),
  }),
  z.strictObject({ view: z.literal("table") }),
  z.strictObject({ view: z.literal("app"), appId: volumeAppIdSchema }),
  // Include configurations that haven't reached the Relay's import yet.
  z.strictObject({
    view: z.literal("app-backups"),
    appId: volumeAppIdSchema,
    configured: z.array(relayVolumeIdSchema).max(64),
  }),
])
export type RelayVolumeRead = z.infer<typeof relayVolumeReadSchema>

export const relayVolumesSchema = z.object({
  // Whether the Relay can reach its host's files, and so volumes' contents.
  filesAvailable: z.boolean(),
  // Whether Docker is measuring the volumes, so sizes are on their way.
  measuring: z.boolean(),
  // Whether every paired Hearth that can configure Apps has told the Relay
  // which volumes its Apps' configurations name. Until they have, `users`
  // may leave some out and deletion is refused, for `reason`.
  protection: z.object({
    ready: z.boolean(),
    reason: z.string().nullable(),
  }),
  // Kiln volumes Apps name, in a configuration or a Compose file, that
  // the Relay doesn't have: data a backup of the App would leave out.
  missing: z.array(
    z.object({ appId: volumeAppIdSchema, volumeId: relayVolumeIdSchema })
  ),
  uncovered: z.array(relayUncoveredMountSchema),
  volumes: z.array(relayVolumeSchema),
})
export const relayVolumeNamesSchema = z.object({
  volumes: z.array(
    relayVolumeSchema.pick({ id: true, name: true, dockerName: true })
  ),
})
export const relayVolumeTableSchema = relayVolumesSchema.omit({
  uncovered: true,
})
export const relayVolumeCreateSchema = z.strictObject({
  id: relayVolumeIdSchema,
  name: relayVolumeNameSchema,
})
export const relayVolumeRenameSchema = relayVolumeCreateSchema
export const relayVolumeDeleteSchema = z.strictObject({
  id: relayVolumeIdSchema,
})
// Every Kiln volume an App's configuration mounts, replacing those the same
// Hearth sent for it before. Hearth sends the configuration's and the
// saved one's together before saving one that adds a volume, so up to
// twice a configuration's 32 mounts, and the saved one's after each save.
export const relayAppVolumesWriteSchema = z.strictObject({
  appId: volumeAppIdSchema,
  volumeIds: z.array(relayVolumeIdSchema).max(64),
})
// Every App configuration's volumes one Hearth keeps for the Relay,
// replacing all it sent before, and the Apps whose configurations it
// couldn't read, which keep deletion waiting until it can.
export const relayAppVolumesImportSchema = z.strictObject({
  apps: z.array(relayAppVolumesWriteSchema).max(10_000),
  unresolvedAppIds: z.array(volumeAppIdSchema).max(10_000),
})
export const defaultDockerPolicy: RelayDockerPolicy = {
  appRetention: {},
  cacheHours: 24,
  criticalPercent: 95,
  pruneCache: false,
  startPercent: 85,
  targetPercent: 75,
}
export const relayDockerPolicyWriteSchema = z.strictObject({
  previous: relayDockerPolicySchema,
  policy: relayDockerPolicySchema,
})

// What a cleanup a person asks for removes beyond what the Relay's passes
// do (docs/relay-runtime.md#docker-cleanup).
export const relayDockerCleanupRequestSchema = z.strictObject({
  // BuildKit's unused cache, the host's own builds' too.
  buildCache: z.boolean(),
  // Unused images no Kiln container ran, such as ones pulled by hand.
  unknownImages: z.boolean(),
})
// Only an interactive cleanup may bypass the grace period or remove
// images and build cache outside the Relay's cleanup policy.
export const relayDockerCleanupInputSchema = z.discriminatedUnion("mode", [
  relayDockerCleanupRequestSchema.extend({ mode: z.literal("manual") }),
  z.strictObject({
    mode: z.literal("scheduled"),
    selection: dockerCleanupSelectionSchema.nullable(),
  }),
])
export type RelayDockerCleanupInput = z.infer<
  typeof relayDockerCleanupInputSchema
>
export const relayDockerCleanupResultSchema = z.object({
  buildCacheBytes: z.number().int().nonnegative(),
  containers: z.number().int().nonnegative(),
  // Why it stopped short, when it did.
  error: z.string().max(2_000).nullable(),
  // What the removed images held of their own, shared layers left out.
  imageBytes: z.number().int().nonnegative(),
  images: z.number().int().nonnegative(),
})
// A cleanup someone asked for runs in the background; the Relay answers as
// it starts, or with the one already running.
export const relayDockerCleanupStartSchema = z.object({
  alreadyRunning: z.boolean(),
  startedAt: z.number().int().nonnegative(),
})
const relayDockerAmountSchema = z.object({
  bytes: z.number().int().nonnegative(),
  images: z.number().int().nonnegative(),
})
// What Docker holds on a Relay's host and what a cleanup could remove.
export const relayDockerStorageSchema = z.object({
  buildCache: z.object({
    bytes: z.number().int().nonnegative(),
    reclaimableBytes: z.number().int().nonnegative(),
  }),
  images: z.object({
    bytes: z.number().int().nonnegative(),
    count: z.number().int().nonnegative(),
  }),
  // A cleanup someone asked for that's still running in the background.
  cleaning: z.object({ startedAt: z.number().int().nonnegative() }).nullable(),
  // The latest cleanup since the Relay started, a pass or asked for.
  lastCleanup: relayDockerCleanupResultSchema
    .extend({
      finishedAt: z.number().int().nonnegative(),
      requested: z.boolean(),
    })
    .nullable(),
  // Containers Docker refused to remove, which passes try again.
  leftoverContainers: z.number().int().nonnegative(),
  networkPool: z.union([
    z.object({
      range: z.string(),
      available: z.number().int().nonnegative(),
      total: z.number().int().positive(),
    }),
    z.enum(["docker", "custom", "unavailable", "full", "unknown"]),
  ]),
  // What a cleanup now would remove of Kiln's own.
  reclaimable: relayDockerAmountSchema,
  // Unused images no Kiln container ran, removed only when asked.
  unknown: relayDockerAmountSchema,
})
export type RelayDockerCleanupRequest = z.infer<
  typeof relayDockerCleanupRequestSchema
>
export type RelayDockerCleanupResult = z.infer<
  typeof relayDockerCleanupResultSchema
>
export type RelayDockerStorage = z.infer<typeof relayDockerStorageSchema>
// The Relay's refusal while it waits for that import, followed by why.
export const RELAY_VOLUME_REFERENCES_PENDING =
  "The Relay doesn't know yet which Apps use its volumes"
export type RelayVolume = z.infer<typeof relayVolumeSchema>
export type RelayVolumes = z.infer<typeof relayVolumesSchema>
export type RelayVolumeMount = z.infer<typeof relayVolumeMountSchema>
export type RelayVolumeUser = z.infer<typeof relayVolumeUserSchema>
export type RelayUncoveredMount = z.infer<typeof relayUncoveredMountSchema>

// Relay to Hearth: output for one attachment, in order. `ended` arrives with
// the session's last output. Not strict: a Relay newer than its Hearth may
// send fields this Hearth doesn't know yet.
export const hearthTerminalOutputSchema = z.object({
  attachmentId: terminalIdSchema,
  // The session's size this output is shown at.
  cols: z.number().int().min(10).max(500),
  control: terminalControlSchema,
  // Raw terminal bytes, base64 encoded; chunks may split characters.
  data: z.string(),
  ended: terminalEndSchema.nullable(),
  offset: z.number().int().nonnegative(),
  rows: z.number().int().min(4).max(300),
  // Numbers each change to size and control, in order. A page knows its
  // claim took effect once it sees the number the claim returned.
  seq: z.number().int().nonnegative(),
  sessionId: terminalIdSchema,
})

// Apps run any container workload: a Docker image, a Dockerfile, or a
// Compose project. Hearth keeps each app's configuration; the Relay deploys
// it and reports the containers it finds by their labels.
export const appNameSchema = relayDatabaseNameSchema

// The volumes an App's Compose file will find under these keys, made before
// its first deployment and named as the App's: what a copy of an App is
// given to be filled before it ever runs.
export const relayAppVolumesKeepSchema = z.strictObject({
  appId: volumeAppIdSchema,
  keys: z.array(z.string().min(1).max(255)).max(32),
  name: appNameSchema,
})
export const relayAppVolumesKeptSchema = z.array(
  z.strictObject({ id: relayVolumeIdSchema, key: z.string() })
)

// A file in a repository, from its root: no leading slash, no `..`.
export const appRepositoryPathSchema = z
  .string()
  .min(1)
  .max(1_024)
  .refine(
    (path) =>
      !path.startsWith("/") &&
      !path.includes("\\") &&
      !path.includes("\0") &&
      path
        .split("/")
        .every(
          (segment) => segment !== "" && segment !== "." && segment !== ".."
        ),
    "Use a path inside the repository, like Dockerfile or deploy/compose.yaml"
  )

export const githubRepositoryNameSchema = z
  .string()
  .regex(GITHUB_REPOSITORY_NAME_PATTERN)

export const githubBranchNameSchema = z
  .string()
  .trim()
  .min(1, "Choose a branch")
  .max(255)
  .refine((branch) => !branch.includes(".."), "Invalid branch name")

export const gitCommitShaSchema = z.string().regex(/^[a-f0-9]{40}$/u)

// What a GitHub deployment builds: one commit of one repository, read with a
// token that only reads that repository and expires within the hour. The
// Relay keeps neither once the deployment finishes.
export const relayAppGitHubCheckoutSchema = z
  .object({
    build: appGitHubBuildSchema,
    commit: gitCommitShaSchema,
    path: appRepositoryPathSchema,
    repository: githubRepositoryNameSchema,
    token: z.string().min(1).max(1_024),
  })
  .strict()

/** How many ports one App publishes at most. */
export const MAXIMUM_APP_PORTS = 32

export const appPortSchema = z
  .object({
    containerPort: z.number().int().min(1).max(65_535),
    hostPort: z.number().int().min(1).max(65_535),
    protocol: z.enum(["tcp", "udp"]),
  })
  .strict()

// Memory and CPU limits by service name. A service without an entry has
// none.
export const appServiceLimitsSchema = z
  .record(appServiceNameSchema, serviceResourceLimitsSchema)
  .refine((limits) => Object.keys(limits).length <= 64, "Too many services")

export const appServiceHealthchecksSchema = z
  .record(appServiceNameSchema, healthCheckSchema)
  .refine((checks) => Object.keys(checks).length <= 64, "Too many services")

// Every source is kept, so switching between them loses nothing; only
// `sourceType` deploys.
export const appConfigSchema = z
  .object({
    // Replaces the image's command, for images and Dockerfiles.
    command: z.string().max(APP_COMMAND_MAX_LENGTH),
    compose: z.string().max(400_000),
    dockerfile: z.string().max(200_000),
    // KEY=VALUE lines, as in an env file.
    environment: z.string().max(65_536),
    // How its container is checked, for images and Dockerfiles. It takes the
    // place of a health check the image has.
    healthcheck: healthCheckSchema.optional(),
    image: z.string().trim().max(APP_IMAGE_MAX_LENGTH),
    // Configs saved before mounts have none.
    mounts: appMountsSchema.default([]),
    ports: z.array(appPortSchema).max(MAXIMUM_APP_PORTS),
    // How a Compose project's services are checked, by name, over what its
    // file or their images say. Configs saved before these have none.
    serviceHealthchecks: appServiceHealthchecksSchema.default({}),
    serviceLimits: appServiceLimitsSchema.default({}),
    sourceType: appSourceTypeSchema,
  })
  .strict()

export const defaultAppConfig: z.infer<typeof appConfigSchema> = {
  command: "",
  compose: "",
  dockerfile: "",
  environment: "",
  image: "",
  mounts: [],
  ports: [],
  serviceHealthchecks: {},
  serviceLimits: {},
  sourceType: "image",
}

export const appDeploymentStateSchema = z.enum([
  "running",
  "succeeded",
  "failed",
])

// Not strict: a newer Relay may report more about its containers.
// One thing a container mounts: a named volume by its name, a bind by its
// path on the node, or a tmpfs, which has no source.
export const relayAppContainerMountSchema = z.object({
  destination: z.string(),
  readOnly: z.boolean(),
  source: z.string(),
  type: z.string(),
})

export const relayAppContainerSchema = z.object({
  createdAt: z.string().datetime().nullable(),
  exitCode: z.number().int().nullable(),
  // The TCP ports it says it listens on, published on the Relay or not.
  exposedPorts: z.array(z.number().int().min(1).max(65_535)).default([]),
  id: z.string().min(1),
  image: z.string(),
  // Docker's local image ID and the reference used to create the container.
  // The display image above can instead be the tag Kiln resolved at deploy.
  imageId: z.string().nullable(),
  imageReference: z.string(),
  labels: z.record(z.string(), z.string()),
  // The memory and CPU it runs with.
  limits: observedResourceLimitsSchema,
  // What it mounts.
  mounts: z.array(relayAppContainerMountSchema),
  name: z.string().min(1),
  networks: z.array(z.string()),
  ports: z.array(appPortSchema),
  running: z.boolean(),
  service: appServiceNameSchema,
  startedAt: z.string().datetime().nullable(),
  state: z.string(),
  status: z.string(),
})

export const relayAppDeploymentSchema = z.object({
  // The commit a GitHub deployment built. Absent from older Relays.
  commit: gitCommitShaSchema.nullable().default(null),
  error: z.string().max(2_000).nullable(),
  finishedAt: z.string().datetime().nullable(),
  id: z.string().min(1).max(64),
  // Whether the new containers started beside the old ones and took over
  // once healthy, rather than replacing them stopped. Null until decided,
  // and from older Relays.
  rolling: z.boolean().nullable().default(null),
  sourceType: appSourceTypeSchema,
  startedAt: z.string().datetime(),
  state: appDeploymentStateSchema,
})

export const relayAppSchema = z.object({
  // Databases whose networks its containers are on now.
  connectedDatabaseIds: z.array(databaseIdSchema),
  containers: z.array(relayAppContainerSchema),
  // The app's folder on the Relay's host: a pasted Compose file's project
  // directory and a Dockerfile's build context.
  dataDirectory: z.string(),
  deployment: relayAppDeploymentSchema.nullable(),
  // The name its containers answer to on the app's network.
  hostname: z.string(),
  id: appIdSchema,
  network: z.string(),
  observedState: z.enum([
    "provisioning",
    "starting",
    "running",
    "stopped",
    "failed",
  ]),
  /** Where its provisioning is, until the app exists. */
  provisioning: provisioningStateSchema.optional(),
  // Databases the Relay keeps it connected to, joined on every deploy.
  savedDatabaseIds: z.array(databaseIdSchema),
  status: z.string().min(1).max(280),
})

export const relayCreateAppSchema = z
  .object({
    // The databases it's connected to from the start, which may still be
    // provisioning. Jobs saved before this have none.
    databaseIds: z.array(databaseIdSchema).max(32).default([]),
    id: appIdSchema,
    name: appNameSchema,
  })
  .strict()

export const relayPrepareAppSchema = relayCreateAppSchema.extend({
  idempotencyKey: z.uuid(),
})

export const relayProvisionAppSchema = z.object({ appId: appIdSchema }).strict()

/** A manifest digest, as registries name an image's exact content. */
export const imageDigestSchema = z.string().regex(/^sha256:[a-f0-9]{64}$/u)

// The Brick an instance was installed from, and which revision of it:
// what Hearth compares with the catalog's to offer a newer recipe.
export const relayInstalledBrickSchema = z.object({
  revision: z.number().int().min(1),
  source: brickSourceSchema,
})

export const relayDeployAppSchema = z
  .object({
    /** Private App networks granted by Hearth when installing a group. */
    peers: z.array(instanceIdSchema).max(15).optional(),
    storageGateway: z.literal(true).optional(),
    appId: appIdSchema,
    // The Brick its configuration was made from, for an App that follows
    // one. The Relay keeps it on the containers it deploys, to say which
    // revision runs.
    brick: relayInstalledBrickSchema.optional(),
    config: appConfigSchema,
    // Required when the config's source is GitHub.
    github: relayAppGitHubCheckoutSchema.optional(),
    // For an image source, the digest to deploy in place of whatever its
    // tag names when the deployment pulls it.
    imageDigest: imageDigestSchema.optional(),
    name: appNameSchema,
    // Build every layer afresh, ignoring Docker's build cache.
    noCache: z.boolean().optional(),
    // The registry logins the App uses, for this deployment only.
    registryLogins: registryLoginsSchema.optional(),
  })
  .strict()

/**
 * Deploying an instance again: one request for every kind, which names the
 * kind beside its ID. A game server and a database deploy as they are set
 * up, under the deployment Hearth recorded, which names its log on the
 * Relay. An App's configuration is Hearth's, so its deploy carries what it
 * deploys.
 */
export const relayDeployInstanceSchema = z.discriminatedUnion("kind", [
  z
    .object({
      deploymentId: z.uuid(),
      id: instanceIdSchema,
      kind: z.literal("instance"),
    })
    .strict(),
  z
    .object({
      deploymentId: z.uuid(),
      id: instanceIdSchema,
      kind: z.literal("database"),
      // A newer revision of its Brick to install with the deploy, in place
      // of deploying it again as it is.
      recipe: brickSourceSchema.optional(),
      recipeDefinition: brickRecipeSchema.optional(),
      // Answers it takes in place of those it has, with that revision: its
      // version, as its Kiln file moves it to another. None secret.
      variables: brickInputValuesSchema.optional(),
    })
    .strict()
    .refine(
      (deploy) => deploy.variables === undefined || deploy.recipeDefinition,
      "New answers come with the revision of its Brick they answer"
    ),
  relayDeployAppSchema
    .omit({ appId: true })
    .extend({ id: appIdSchema, kind: z.literal("app") })
    .strict(),
  // Its two containers made again from their images, pulled anew.
  z
    .object({
      deploymentId: z.uuid(),
      id: instanceIdSchema,
      kind: z.literal("tunnel"),
    })
    .strict(),
])

// Asks what each of these instances' image tags name now, against what
// their containers run. One kind a request, since reading each kind is its
// own permission.
export const relayInstanceImageCheckSchema = z
  .object({
    instances: z
      .array(
        z
          .object({
            id: instanceIdSchema,
            // An App's image as its config names it, which may have changed
            // since it deployed. A game server and a database run what
            // their container was made from, which the Relay reads itself.
            image: z.string().trim().min(1).max(512).optional(),
            // An App's login for that image's registry, for this check only.
            registryLogins: registryLoginsSchema.optional(),
          })
          .strict()
      )
      .min(1)
      .max(16),
    kind: resourceTypeSchema,
  })
  .strict()

// Said with every answer, whatever the image check found.
const installedBrick = { brick: relayInstalledBrickSchema.optional() }

export const relayInstanceImageCheckResultSchema = z.discriminatedUnion(
  "status",
  [
    // The image it runs by tag, that tag's digest now, and the digest it
    // runs: the one it deployed, or for a container Kiln didn't label with
    // one, the digests its image was pulled as.
    z.object({
      ...installedBrick,
      id: instanceIdSchema,
      image: z.string().min(1).max(512),
      latestDigest: imageDigestSchema,
      runningDigests: z.array(imageDigestSchema),
      status: z.literal("checked"),
    }),
    // Its container runs another image than the one named, as when an
    // App's config changed since it deployed.
    z.object({
      ...installedBrick,
      id: instanceIdSchema,
      status: z.literal("changed"),
    }),
    z.object({
      ...installedBrick,
      id: instanceIdSchema,
      status: z.literal("not_deployed"),
    }),
    // A deployment is running; its outcome decides what runs.
    z.object({
      ...installedBrick,
      id: instanceIdSchema,
      status: z.literal("deploying"),
    }),
    // It names a digest, which never moves, or no image at all: an App
    // built from a Dockerfile, or run as a Compose project.
    z.object({
      ...installedBrick,
      id: instanceIdSchema,
      status: z.literal("pinned"),
    }),
    z.object({
      ...installedBrick,
      error: z.string().max(500),
      id: instanceIdSchema,
      status: z.literal("error"),
    }),
  ]
)

export const relayInstanceImageCheckResultsSchema = z.array(
  relayInstanceImageCheckResultSchema
)

/** Stops an App's running deployment, as before it's deleted. */
export const relayAppDeploymentAbortSchema = z
  .object({ appId: appIdSchema })
  .strict()

export const relayDeleteAppSchema = z
  .object({
    appId: appIdSchema,
    deleteData: z.boolean().default(true),
  })
  .strict()

export const relayDatabaseDataWriteSchema = relayDatabaseExportSchema.extend({
  // Runs a query in a read-only transaction, guarding against accidental
  // writes by someone allowed to write.
  readOnly: z.boolean().optional(),
  request: databaseWriteRequestSchema,
})

export const relayInstanceNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(
    MAXIMUM_INSTANCE_NAME_LENGTH,
    `Names must be ${MAXIMUM_INSTANCE_NAME_LENGTH} characters or fewer`
  )
export const RELAY_NODE_DISK_RESERVE_BYTES = 10 * 1024 ** 3
const relayRequestedDiskLimitBytesSchema = z
  .number()
  .int()
  .min(MINIMUM_INSTANCE_DISK_LIMIT_BYTES)

export function relayDiskAllocationAvailableBytes(
  nodeTotalBytes: number,
  otherAllocatedBytes: number,
  currentLimitBytes = 0
): number {
  const assignableBytes = Math.max(
    nodeTotalBytes - RELAY_NODE_DISK_RESERVE_BYTES,
    0
  )
  const remainingBytes = Math.max(assignableBytes - otherAllocatedBytes, 0)
  return Math.max(remainingBytes, currentLimitBytes)
}

export const relayCreateInstanceSchema = z.object({
  // The disk limit when `limits` names none.
  diskLimitBytes: relayRequestedDiskLimitBytesSchema.default(
    DEFAULT_INSTANCE_DISK_LIMIT_BYTES
  ),
  limits: resourceLimitsInputSchema.optional(),
  name: relayInstanceNameSchema.optional(),
  recipe: brickSourceSchema,
  recipeDefinition: brickRecipeSchema.optional(),
  variables: brickVariableValuesSchema,
  start: z.boolean().default(true),
})

export const relayPrepareInstanceSchema = relayCreateInstanceSchema.extend({
  idempotencyKey: z.uuid(),
  instanceId: instanceIdSchema,
})

export const relayProvisionInstanceSchema = z.object({
  instanceId: instanceIdSchema,
})

// Claiming a game server's provisioning names the deployment Hearth
// recorded its install as, which names the install's log on the Relay.
export const relayClaimInstanceProvisioningSchema =
  relayProvisionInstanceSchema.extend({ deploymentId: z.uuid() })

// The ID a deployment's log goes by on its Relay: the one Hearth gave a
// game server's or a database's, or the one the Relay gave an App's. It
// names the log's file, so it is only ever letters, digits and dashes.
export const relayDeploymentIdSchema = z.string().regex(/^[0-9A-Za-z-]{1,64}$/u)

// One of an instance's recent deployments, with its log, for every kind:
// the running one, or one the Relay kept.
export const relayDeploymentReadSchema = z
  .object({
    deploymentId: relayDeploymentIdSchema,
    id: instanceIdSchema,
    kind: hostedScopeTypeSchema,
  })
  .strict()

/**
 * Changing an instance's resource limits: one request for every kind, which
 * names the kind beside its ID. A game server's are what it will have,
 * whole, from its next restart; a database's are the ones that change; an
 * App's are each service's.
 */
export const relayInstanceLimitsWriteSchema = z.discriminatedUnion("kind", [
  z
    .object({
      id: instanceIdSchema,
      kind: z.literal("instance"),
      limits: resourceLimitsSchema,
    })
    .strict(),
  z
    .object({
      id: databaseIdSchema,
      kind: z.literal("database"),
      limits: resourceLimitsInputSchema,
    })
    .strict(),
  z
    .object({
      id: appIdSchema,
      kind: z.literal("app"),
      serviceLimits: appServiceLimitsSchema,
    })
    .strict(),
])

export const relayUpdateInstanceStartupSchema = z
  .object({
    diskLimitBytes: relayRequestedDiskLimitBytesSchema.optional(),
    limits: resourceLimitsInputSchema.optional(),
    recipe: brickSourceSchema.optional(),
    recipeDefinition: brickRecipeSchema.optional(),
    // The deployment Hearth recorded a change of Brick as, which names its
    // log on the Relay. Absent for other startup changes.
    deploymentId: z.uuid().optional(),
    variables: brickVariableValuesSchema.optional(),
    start: z.boolean().default(true),
  })
  .superRefine((value, context) => {
    if (value.variables === undefined) {
      context.addIssue({
        code: "custom",
        message: "Enter startup variables",
        path: ["variables"],
      })
    }
  })

export const relayTailscaleAuthKeySchema = z
  .string()
  .trim()
  .min(16)
  .max(512)
  .regex(/^tskey-[A-Za-z0-9?=_-]+$/u, "Enter a Tailscale auth key")

export const tunnelIdSchema = instanceIdSchema

export const MAXIMUM_TUNNEL_BINDINGS = 245

export const tunnelBindingInputSchema = z
  .object({
    // Absent means direct membership. Only an App service may use a proxy.
    httpsPort: z.number().int().min(1).max(65535).optional(),
    enabled: z.boolean().default(true),
    // A game server, an App's service, or a database (see
    // `tailscaleMemberIdSchema`).
    memberId: tailscaleMemberIdSchema,
  })
  .strict()

/**
 * The Brick a tunnel was made from, as its Relay keeps it: which it is, and
 * the images it runs, resolved when it was made. One made before tunnels
 * ran Bricks reads as Kiln's `tailscale` Brick, with no source.
 */
export const tunnelBrickRecordSchema = z
  .object({
    id: brickIdSchema,
    images: z
      .object({
        dns: z.string().min(1).max(512),
        tailscale: z.string().min(1).max(512),
      })
      .strict(),
    revision: z.number().int().min(1),
    source: brickSourceSchema.nullable(),
  })
  .strict()

export const tunnelApplySchema = z
  .object({
    authKey: relayTailscaleAuthKeySchema.optional(),
    // The Brick it is made from, given when it is made: a tunnel keeps the
    // one it was made from.
    brick: z
      .object({ definition: brickRecipeSchema, source: brickSourceSchema })
      .strict()
      .optional(),
    bindings: z.array(tunnelBindingInputSchema).max(MAXIMUM_TUNNEL_BINDINGS),
    // Its tailnet's TLDs, which its CoreDNS answers for.
    domains: z.array(relayTailscaleDomainSchema).min(1).max(16),
    hostname: relayTailscaleHostnameSchema,
    id: tunnelIdSchema,
    name: relayInstanceNameSchema,
    // The tailnet it is one of: its Tailscale account's tunnels.
    tailnetId: instanceIdSchema,
  })
  .strict()

// One of a member's names in its tailnet, whole, and the address it has
// on the tunnel that answers for it.
export const tunnelDnsRecordSchema = z
  .object({
    address: z.ipv4(),
    name: tunnelNameSchema,
  })
  .strict()

// DNS has been applied. Proxy failures need a retry but must not roll
// back unrelated membership changes.
export const tunnelDnsResultSchema = z.strictObject({
  httpsError: z.string().nullable(),
})
export type TunnelDnsResult = z.infer<typeof tunnelDnsResultSchema>

export const tunnelDnsSchema = z
  .object({
    // One chain per local HTTPS member and suffix. Each covers at
    // least one of the 4096 DNS records. Never part of a snapshot.
    certificates: z
      .array(
        z.strictObject({
          memberId: tailscaleMemberIdSchema,
          chain: z.string().max(128_000),
          key: z.string().max(4096),
        })
      )
      .max(4_096),
    id: tunnelIdSchema,
    records: z.array(tunnelDnsRecordSchema).max(4_096),
  })
  .strict()

export const tunnelRemoveSchema = z
  .object({
    controlPlaneDeviceRemoved: z.boolean().default(false),
    id: tunnelIdSchema,
    mode: z.enum(["prepare", "commit", "rollback"]).default("commit"),
  })
  .strict()

export const DEFAULT_RELAY_NAME = "K100"
export const MAXIMUM_INITIAL_RELAY_NAME_LENGTH = 13

export function truncateInitialRelayName(value: string): string {
  return [...value.trim()]
    .slice(0, MAXIMUM_INITIAL_RELAY_NAME_LENGTH)
    .join("")
    .trimEnd()
}

// Sent only to the Hearth that requested this dial. Never forward raw
// network errors, which can include private addresses and credentials.
export const relayDialIssueSchema = z
  .enum(["dns", "refused", "timeout", "tls", "unreachable"])
  .nullable()
export type RelayDialIssue = z.infer<typeof relayDialIssueSchema>

export function relayDialIssue(error: Error): NonNullable<RelayDialIssue> {
  const code = "code" in error ? String(error.code) : ""
  if (code === "ENOTFOUND" || code === "EAI_AGAIN") return "dns"
  if (code === "ECONNREFUSED") return "refused"
  if (code === "ETIMEDOUT" || error.message.includes("timed out"))
    return "timeout"
  if (/CERT|TLS|SSL|SELF_SIGNED|UNABLE_TO_VERIFY/u.test(code)) return "tls"
  return "unreachable"
}

// What a trial of a Relay's public route is named by, in the path anyone on
// that route sees, and what only the Relay answers with.
const relayProxyTrialSecretSchema = z
  .string()
  .regex(/^[A-Za-z0-9_-]{32,64}$/u, "Use a random URL-safe value")

/**
 * One step of trying a Hearth-mode Relay's public route: its Traefik comes
 * up beside the Relay's own listener, Hearth reaches it from outside on port
 * 80 (`start`) and then over HTTPS (`certificate`), and only then does the
 * Relay move to Traefik mode (`commit`). `stop` ends it with nothing changed.
 * `automatic` asks only of a Relay installed to look for one.
 */
export const relayProxyTrialInputSchema = z.discriminatedUnion("step", [
  z
    .object({
      answer: relayProxyTrialSecretSchema,
      automatic: z.boolean(),
      id: relayProxyTrialSecretSchema,
      step: z.literal("start"),
    })
    .strict(),
  z
    .object({
      id: relayProxyTrialSecretSchema,
      step: z.enum(["certificate", "commit", "stop"]),
    })
    .strict(),
])

/** Why the step couldn't happen; null when it did. */
export const relayProxyTrialResultSchema = z
  .object({ problem: z.string().max(1024).nullable() })
  .strict()

export type RelayProxyTrialInput = z.infer<typeof relayProxyTrialInputSchema>

export const relayProxyReadInputSchema = z
  .object({
    includeDiagnostics: z.boolean().optional().default(true),
  })
  .strict()

export const relayProxyBrowserMetadataSchema = z
  .object({
    browserOrigin: z.url(),
    mode: relayProxyModeSchema,
  })
  .strict()

/**
 * The web routes a Relay had marked primary before Hearth kept each
 * instance's primary address, until Hearth has taken them.
 */
export const relayCarriedPrimaryRoutesSchema = z
  .object({
    routes: z.array(
      z
        .object({
          id: relayInstanceWebRouteIdSchema,
          resourceId: instanceIdSchema,
          resourceType: z.enum(["app", "instance"]),
        })
        .strict()
    ),
  })
  .strict()

export const relayForgetCarriedPrimaryRoutesSchema = z
  .object({ routeIds: z.array(relayInstanceWebRouteIdSchema).max(4_096) })
  .strict()

export const relayInstanceWebRouteStateSchema = z
  .object({
    // Whether the proxy serving the routes compresses those that ask it to:
    // the Relay's own Traefik does, from v3.6.
    compresses: z.boolean(),
    edgeConnected: z.boolean(),
    message: z.string().min(1),
    proxyConnected: z.boolean(),
    requiresRestart: z.boolean(),
    routes: relayInstanceWebRoutesSchema,
    status: z.enum(["blocked", "pending_restart", "ready"]),
  })
  .strict()

// Names that point elsewhere, as ones being moved here: no certificate is
// asked for until they're released, since Let's Encrypt would check the old
// place and fail.
const holdCertificatesSchema = z
  .array(z.string().min(1).max(253))
  .max(1_000)
  .optional()

/**
 * An instance's web routes: one request reads them and one saves them, for
 * every kind that has any, naming the kind beside its ID.
 */
export const relayInstanceWebRoutesReadSchema = z.discriminatedUnion("kind", [
  z.object({ id: instanceIdSchema, kind: z.literal("instance") }).strict(),
  z.object({ id: appIdSchema, kind: z.literal("app") }).strict(),
])

export const relayInstanceWebRoutesWriteSchema = z.discriminatedUnion("kind", [
  z
    .object({
      holdCertificates: holdCertificatesSchema,
      deferCertificates: holdCertificatesSchema,
      id: instanceIdSchema,
      kind: z.literal("instance"),
      routes: relayWebRouteInputsSchemaFor("instance"),
    })
    .strict(),
  z
    .object({
      holdCertificates: holdCertificatesSchema,
      deferCertificates: holdCertificatesSchema,
      id: appIdSchema,
      kind: z.literal("app"),
      routes: relayWebRouteInputsSchemaFor("app"),
    })
    .strict(),
])

/**
 * What a Relay's own Traefik answers for each hostname of an instance's
 * routes: what the instance does, nothing it has a route for yet, or that it
 * can't reach the instance. Null for a Relay whose websites another proxy
 * serves, which it can't ask.
 */
export const relayInstanceWebRoutesCheckSchema = z
  .object({
    answers: z
      .array(
        z
          .object({
            hostname: z.string(),
            state: z.enum(["served", "unrouted", "down"]),
          })
          .strict()
      )
      .nullable(),
  })
  .strict()

export const RELAY_PROXY_TRIAL_PATH = "/.well-known/kiln-route"

/**
 * Whether something answers at a public host's website ports, asked of a Relay
 * for how another network sees it. Never of a private address.
 */
export const relayWebReachInputSchema = z
  .object({ host: z.string().trim().min(1).max(253) })
  .strict()
export const relayWebReachResultSchema = z
  .object({ reached: z.boolean() })
  .strict()

export const relayProxyDiagnosticsSchema = z
  .object({
    browserOrigin: z.url(),
    containerRunning: z.boolean(),
    mode: relayProxyModeSchema,
    ports: z.array(
      z.object({
        available: z.boolean(),
        owner: z.string().nullable(),
        port: z.union([z.literal(80), z.literal(443)]),
      })
    ),
    publicReachability: z.enum(["unknown", "reachable", "unreachable"]),
    status: z.enum(["blocked", "disabled", "hearth", "ready", "starting"]),
    warnings: z.array(z.string()),
    // Whether App domains and game server web routes are served: by the
    // Relay's own Traefik or Coolify's, or, on the Relay that runs Kiln in
    // Hearth mode, by the Traefik in front of Hearth.
    webRoutes: z.boolean(),
  })
  .strict()

// What the Relay's proxy serves: the Traefik configuration it generates (the
// static file only for its bundled Traefik), and each web route with the
// server or app it reaches.
export const relayProxyConfigurationSchema = z.object({
  // Both files only exist for the bundled Traefik.
  dynamicConfiguration: z.string().nullable(),
  routes: z.array(
    z.object({
      hostname: z.string(),
      id: z.string(),
      name: z.string(),
      owner: z.object({
        id: z.string(),
        kind: z.enum(["app", "server"]),
        service: z.string().nullable(),
      }),
      path: z.string().nullable(),
      redirect: relayWebRouteRedirectSchema.nullable(),
      stripPrefix: z.boolean(),
      targetPort: z.number().int().nullable(),
      // Where requests go: the upstream it proxies to, or a redirect's URL.
      upstream: z.string(),
      www: relayWebRouteWwwSchema.default("none"),
    })
  ),
  staticConfiguration: z.string().nullable(),
})

export type RelayProxyConfiguration = z.infer<
  typeof relayProxyConfigurationSchema
>

/** A web route hostname the bundled Traefik has no certificate for yet. */
export const relayPendingCertificateSchema = z.object({
  /**
   * Let's Encrypt refused Traefik's account, so checking it by hand restarts
   * the Relay's Traefik, which registers a new one.
   */
  accountRefused: z.boolean(),
  checkedAt: z.number().nullable(),
  dns: z
    .enum(["ready", "missing", "elsewhere", "propagating", "unknown"])
    .nullable(),
  deferred: z.boolean(),
  retryAt: z.number().nullable(),
  /** Why Traefik's last ask failed, as it logged it; null when it didn't say. */
  error: z.string().max(500).nullable(),
  /** Its name didn't resolve, or Traefik asked over two minutes ago. */
  failed: z.boolean(),
  hostname: z.string().min(1).max(253),
  /** The game server or App whose route serves it. */
  owner: z.object({
    id: z.string().min(1),
    kind: resourceKindSchema,
  }),
  /** `dns`: its name doesn't resolve yet, so Traefik doesn't ask. */
  waitingFor: z.enum(["certificate", "dns"]),
})

export type RelayPendingCertificate = z.infer<
  typeof relayPendingCertificateSchema
>

export const relayCertificateCheckInputSchema = z.object({
  action: z.enum(["check", "retry", "force", "restart"]),
  hostname: z.string().min(1).max(253),
  /** The game server or App whose route it should be. */
  owner: relayPendingCertificateSchema.shape.owner,
})

/** Names whose records now point at the Relay. */
export const relayCertificateReleaseInputSchema = z
  .object({
    hostnames: z.array(z.string().min(1).max(253)).min(1).max(1_000),
    // Omitted at the end of a move. A confirmed DNS write supplies
    // the proxy origin or null for a DNS-only record.
    proxiedTarget: z.string().min(1).max(253).nullable().optional(),
  })
  .strict()

/**
 * What a hostname still waits for (null once it has one), whether Traefik
 * asked, and whether it was restarted to.
 */
export const relayCertificateCheckResultSchema = z.object({
  asked: z.boolean(),
  pending: relayPendingCertificateSchema.nullable(),
  restarted: z.boolean(),
})

export const relayInstancePortLeaseRequestSchema = z
  .object({
    externalPort: z.number().int().min(1).max(65_535).optional(),
    leaseId: z
      .string()
      .regex(/^[a-f0-9]{32}$/u)
      .optional(),
    overridePortRange: z.boolean().optional(),
    protocol: relayInstancePortProtocolSchema,
  })
  .strict()

export const relayInstancePortLeaseReleaseSchema = z
  .object({
    leaseId: z.string().regex(/^[a-f0-9]{32}$/u),
  })
  .strict()

export const relayInstancePortLeaseSchema = z
  .object({
    expiresAt: z.string().datetime(),
    externalPort: z.number().int().min(1).max(65_535),
    id: z.string().regex(/^[a-f0-9]{32}$/u),
    protocol: relayInstancePortProtocolSchema,
  })
  .strict()

export const relayInstanceCustomRouteLabelSchema = z
  .object({
    internal: z.number().int().min(1).max(65_535),
    name: relayInstancePortNameSchema,
    protocol: relayInstancePortProtocolSchema,
    public: z.number().int().min(1).max(65_535),
  })
  .strict()

/**
 * A game server's ports as a save of them was derived from: every
 * allocation in full, public port included, and the game port set aside
 * for its next restart, null when there's none. The Relay compares all of
 * it with what it has, inside the server's lane and before it changes
 * anything, and refuses the save (`state_conflict`) on any difference, so
 * a save it accepts was derived from the ports as they stand.
 */
export const relayInstancePortsStateSchema = z
  .object({
    allocations: z.array(relayInstancePortAllocationSchema).max(16),
    pendingPrimaryPort: relayInstancePendingPrimaryPortSchema.nullable(),
  })
  .strict()

/**
 * A save of a game server's whole list of ports. `expected` is the state a
 * list derived inside Hearth's lane was derived from (one port added,
 * changed or removed), which the Relay checks, and which lets it answer a
 * list that asks for nothing new without touching the container. The
 * Network page's save sends null: it saves the list a person edited, not
 * one derived from a read, and the Relay saves it as it is.
 */
export const relayInstancePortsWriteSchema = z.object({
  expected: relayInstancePortsStateSchema.nullable(),
  ports: relayInstancePortInputsSchema,
})

export const relayRemoveDatabaseConnectionSchema = z.object({
  instanceId: z.string().regex(/^[a-f0-9]{40}$/u),
  databaseId: databaseIdSchema,
  databaseRelayId: relayIdSchema,
})

/**
 * What a save of a game server's ports did: the server as it left it,
 * whether it changed anything, and whether it made the container again.
 * A game port set aside for the next restart changes the ports without
 * making the container again; a save that asked for nothing new does
 * neither.
 */
export const relayInstancePortsWriteResultSchema = z.object({
  changed: z.boolean(),
  instance: relayInstanceSchema,
  recreated: z.boolean(),
})

export const tunnelBindingSchema = tunnelBindingInputSchema.extend({
  address: z.ipv4(),
})

/**
 * Rewrites a stack saved before members were typed: its bindings named the
 * member `instanceId`, a game server by its bare ID. Returns the stack with
 * `memberId` in their place, or null when it has nothing to rewrite. The
 * Relay's `stack.json` and removal snapshots and Hearth's deployments
 * share this shape. Migrations only; everything else reads typed IDs.
 */
export function migrateLegacyTailscaleBindings(
  stack: unknown
): Record<string, unknown> | null {
  if (!stack || typeof stack !== "object" || Array.isArray(stack)) return null
  const { bindings } = stack as { bindings?: unknown }
  if (!Array.isArray(bindings)) return null
  if (
    !bindings.some(
      (binding) =>
        binding && typeof binding === "object" && "instanceId" in binding
    )
  )
    return null
  return {
    ...stack,
    bindings: bindings.map((binding: unknown) => {
      if (!binding || typeof binding !== "object" || !("instanceId" in binding))
        return binding
      const { instanceId, ...rest } = binding as Record<string, unknown>
      const memberId =
        typeof instanceId === "string"
          ? legacyTailscaleMemberId(instanceId)
          : null
      if (!memberId) {
        throw new Error(
          `Tailscale binding names an unknown member: ${String(instanceId)}`
        )
      }
      return { ...rest, memberId }
    }),
  }
}

export const tunnelConfigSchema = z
  .object({
    bindings: z.array(tunnelBindingSchema).max(MAXIMUM_TUNNEL_BINDINGS),
    brick: tunnelBrickRecordSchema,
    // Its tailnet's TLDs, which its CoreDNS answers for.
    domains: z.array(relayTailscaleDomainSchema).min(1).max(16),
    hostname: relayTailscaleHostnameSchema,
    id: tunnelIdSchema,
    name: relayInstanceNameSchema,
    tailnetId: instanceIdSchema,
    subnet: z.string().regex(/^10\.(?:\d{1,3}\.){2}0\/24$/u),
  })
  .strict()

export const tunnelSchema = z
  .object({
    bindings: z.array(tunnelBindingSchema),
    brick: tunnelBrickRecordSchema,
    components: z
      .object({
        coreDnsRunning: z.boolean(),
        tailscaleRunning: z.boolean(),
      })
      .strict(),
    // Its tailnet's TLDs, which its CoreDNS answers for.
    domains: z.array(relayTailscaleDomainSchema).min(1).max(16),
    hostname: relayTailscaleHostnameSchema,
    id: tunnelIdSchema,
    name: relayInstanceNameSchema,
    // Its Tailscale container's, which its CoreDNS container follows.
    observedState: relayObservedStateSchema,
    tailnetId: instanceIdSchema,
    status: z
      .object({
        connected: z.boolean(),
        ipv4Address: z.ipv4().nullable(),
        ipv6Address: z.ipv6().nullable(),
        message: z.string().nullable(),
      })
      .strict(),
    subnet: z.string().regex(/^10\.(?:\d{1,3}\.){2}0\/24$/u),
  })
  .strict()

export const tunnelsSchema = z.array(tunnelSchema)

/**
 * What a tailnet's DNS is made from on one tunnel (`tunnel.state`): its
 * members, each marked frozen while its resource is frozen for deletion,
 * and whether the tunnel is being removed. Hearth builds every tunnel's
 * records from these: the enabled members that aren't frozen, of tunnels
 * not being removed.
 */
export const tunnelStateSchema = z
  .object({
    bindings: z.array(tunnelBindingSchema.extend({ frozen: z.boolean() })),
    id: tunnelIdSchema,
    removalPending: z.boolean(),
    tailnetId: instanceIdSchema,
  })
  .strict()

export const tunnelStatesSchema = z.array(tunnelStateSchema)

export type TunnelState = z.infer<typeof tunnelStateSchema>

export const relaySftpPublicationStatusSchema = z.enum([
  "published",
  "not_published",
  "loopback_only",
  "unknown",
])

export const relaySftpSnapshotSchema = z.object({
  developmentAuthentication: z.boolean(),
  host: z.string().min(1).max(253),
  hostKeyFingerprint: z.string().startsWith("SHA256:"),
  port: z.number().int().min(1).max(65_535),
  publication: relaySftpPublicationStatusSchema.default("unknown"),
})

/**
 * Kiln's own services on a Relay's Docker host: Hearth, its MySQL database,
 * and its cache. A Relay in platform mode installed them and manages them
 * (`relay`); otherwise they were deployed some other way, such as Compose or
 * Coolify, and the Relay only reports them (`external`).
 */
export const relayPlatformManagementSchema = z.enum(["relay", "external"])

export const relayPlatformServiceRoleSchema = z.enum([
  "hearth",
  "database",
  "cache",
])

/**
 * Which of Kiln's containers a v2 request is for: a service, or the Traefik
 * in front of Hearth (`proxy`).
 */
export const relayPlatformTargetSchema = z.enum([
  "hearth",
  "database",
  "cache",
  "proxy",
])

export const relayPlatformServiceSchema = z.object({
  /** Actions this Hearth may take on it. Empty for external services. */
  actions: z.array(z.enum(["restart"])).max(4),
  /**
   * Who runs it: this Relay (`kiln`), Coolify, Docker Compose, or something
   * else. Absent when it has no container and this Relay doesn't run it.
   */
  managedBy: z.enum(["kiln", "coolify", "compose", "external"]).optional(),
  container: z.string().min(1).max(255).nullable(),
  health: z.enum(["healthy", "starting", "unhealthy"]).nullable(),
  image: z.string().min(1).max(500).nullable(),
  role: relayPlatformServiceRoleSchema,
  startedAt: z.string().datetime().nullable(),
  state: z.enum([
    "running",
    "starting",
    "unhealthy",
    "restarting",
    "stopped",
    "missing",
    "updating",
  ]),
  /**
   * Whether it has a shell to open a terminal in; Hearth's image doesn't.
   * Null until checked.
   */
  shell: z.boolean().nullable(),
  version: z.string().min(1).max(100).nullable(),
})

export const relayPlatformProxySchema = relayPlatformServiceSchema
  .omit({ role: true })
  .extend({ managedBy: z.enum(["kiln", "coolify", "external"]) })

export const relayPlatformStatusSchema = z.object({
  /** Whether this Hearth may restart and repair them. */
  canManage: z.boolean(),
  checkedAt: z.string().datetime(),
  hearthUrl: z.string().max(2_000).nullable(),
  installationId: z.string().min(1).max(120).nullable(),
  /** Why the Relay is holding off, such as a missing database volume. */
  issue: z.string().max(2_000).nullable(),
  management: relayPlatformManagementSchema,
  /**
   * `installing` until Hearth first starts, `maintenance` while an operator
   * holds Hearth stopped from the Relay's command line, `blocked` when the
   * Relay won't continue without one.
   */
  phase: z.enum(["installing", "ready", "maintenance", "blocked"]),
  /**
   * The Traefik in front of Hearth: the one this Relay runs (`kiln`),
   * Coolify's, or another found on ports 80 and 443 (`external`), or null
   * when there's none. Only Kiln's own can be restarted from here.
   */
  proxy: relayPlatformProxySchema.nullable(),
  /**
   * Whether this Relay holds Kiln's recovery code
   * (`relay.platform.recovery.read`).
   */
  recovery: z.boolean(),
  /** When Kiln was last restored from a platform backup, and how old it was. */
  restored: z
    .object({
      at: z.string().datetime(),
      backupCreatedAt: z.string().datetime(),
      /** Why it failed, after which what was there before was put back. */
      error: z.string().nullable(),
      /** Whether what it replaced can be put back. */
      undo: z.boolean(),
    })
    .nullable(),
  services: z.array(relayPlatformServiceSchema).max(8),
})

export const relayPlatformActionInputSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("restart"),
    role: relayPlatformTargetSchema,
  }),
  // Recreates whatever is missing and starts whatever stopped.
  z.object({ action: z.literal("repair") }),
  // Stops Hearth, puts a platform backup back, or what the last restore
  // replaced, and starts Hearth again. Answers once the backup is checked.
  z.object({
    action: z.literal("restore"),
    source: z.discriminatedUnion("kind", [
      z.object({
        archive: z.union([backupLocalSourceSchema, backupRemoteSourceSchema]),
        backupId: backupIdSchema,
        kind: z.literal("backup"),
      }),
      z.object({ kind: z.literal("undo") }),
    ]),
  }),
])

/** A Relay's Kiln installation ID, and whether it can change (`relay.installation.read`). */
export const relayInstallationSchema = z.object({
  /** Whether KILN_INSTALLATION_ID or the Relay's platform state fixes it. */
  fixed: z.boolean(),
  installationId: z.string().min(1).max(120).nullable(),
})

/**
 * Sets the Relay's installation ID, only while it's still `expected` (null
 * for none). Repeating it once applied succeeds.
 */
export const relayInstallationReplaceInputSchema = z.object({
  expectedInstallationId: z.string().min(1).max(120).nullable(),
  installationId: z.string().min(1).max(120),
})

export type RelayInstallation = z.infer<typeof relayInstallationSchema>

export type RelayPlatformManagement = z.infer<
  typeof relayPlatformManagementSchema
>
export type RelayPlatformStatus = z.infer<typeof relayPlatformStatusSchema>
export type RelayPlatformService = z.infer<typeof relayPlatformServiceSchema>
export type RelayPlatformServiceRole = z.infer<
  typeof relayPlatformServiceRoleSchema
>
export type RelayPlatformActionInput = z.infer<
  typeof relayPlatformActionInputSchema
>
export type RelayPlatformProxy = z.infer<typeof relayPlatformProxySchema>
export type RelayPlatformTarget = z.infer<typeof relayPlatformTargetSchema>

// Where a terminal's shell runs. Each person has one session per target.
// - `instance`: a login shell in a game server's container.
// - `app`: a login shell in one of an App's services.
// - `database`: a login shell in a database's container.
// - `relay`: a root shell on the Relay's host.
// - `platform`: a login shell in one of Kiln's own containers.
export const terminalTargetSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("instance"), id: instanceIdSchema }).strict(),
  z
    .object({
      kind: z.literal("app"),
      id: appIdSchema,
      service: appServiceNameSchema,
    })
    .strict(),
  z.object({ kind: z.literal("database"), id: databaseIdSchema }).strict(),
  // A tunnel's shell is in its Tailscale container.
  z.object({ kind: z.literal("tunnel"), id: instanceIdSchema }).strict(),
  z.object({ kind: z.literal("relay") }).strict(),
  z
    .object({ kind: z.literal("platform"), role: relayPlatformTargetSchema })
    .strict(),
])
export type TerminalTarget = z.infer<typeof terminalTargetSchema>

// Opens the person's session on a target, or attaches to the one they have.
export const relayTerminalAttachSchema = z
  .object({
    ...terminalSizeShape,
    // Chosen by Hearth per viewer; output for it is pushed to Hearth.
    attachmentId: terminalIdSchema,
    idleTimeoutMs: z
      .number()
      .int()
      .min(60_000)
      .max(24 * 60 * 60_000),
    target: terminalTargetSchema,
  })
  .strict()

// Every other request names the target too, so the Relay checks the same
// authority for it, and finds the session only on that target.
export const relayTerminalHeartbeatSchema = z
  .object({
    attachmentIds: z.array(terminalIdSchema).max(1_000),
    target: terminalTargetSchema,
  })
  .strict()

export const relayTerminalDetachSchema = z
  .object({ attachmentId: terminalIdSchema, target: terminalTargetSchema })
  .strict()

// Ends the person's session on a target; their pages attach to a new one.
export const relayTerminalRestartSchema = z
  .object({ target: terminalTargetSchema })
  .strict()

export const relayTerminalWriteSchema = z
  .object({
    data: z.string().min(1).max(TERMINAL_WRITE_MAX_CHARACTERS),
    sessionId: terminalIdSchema,
    target: terminalTargetSchema,
  })
  .strict()

// Makes a page the one in control, sized to its window. The page in control
// claims again when its window resizes.
export const relayTerminalClaimSchema = z
  .object({
    ...terminalSizeShape,
    attachmentId: terminalIdSchema,
    sessionId: terminalIdSchema,
    target: terminalTargetSchema,
  })
  .strict()

// Hearth's own database, browsed through its MySQL container with the login
// Hearth itself uses.
const platformDatabaseLoginShape = {
  databaseName: z.string().regex(/^[A-Za-z0-9_$]{1,64}$/u),
  password: z.string().min(1).max(512),
  username: z.string().min(1).max(128),
}

export const relayPlatformDatabaseReadSchema = z
  .object({ ...platformDatabaseLoginShape, request: databaseReadRequestSchema })
  .strict()

export const relayPlatformDatabaseWriteSchema = z
  .object({
    ...platformDatabaseLoginShape,
    // As `relayDatabaseDataWriteSchema`'s: a guard against mistakes.
    readOnly: z.boolean().optional(),
    request: databaseWriteRequestSchema,
  })
  .strict()

export type RelayPlatformDatabaseRead = z.infer<
  typeof relayPlatformDatabaseReadSchema
>
export type RelayPlatformDatabaseWrite = z.infer<
  typeof relayPlatformDatabaseWriteSchema
>

const relaySnapshotRelaySchema = z.object({
  browserOrigin: relayProxyBrowserMetadataSchema.shape.browserOrigin.optional(),
  /** Optional only so an outdated Relay's snapshot parses while it updates. */
  certificates: z.array(relayPendingCertificateSchema).optional(),
  id: relayIdSchema,
  name: z.string().min(1).max(120),
  // Held paused by a Hearth, so it runs no changes. See
  // `relayControlOperationRefusedWhilePaused`.
  paused: z.boolean().optional(),
  /**
   * Present when Kiln's own services run on this Relay's Docker host. See
   * `relay.platform.read`.
   */
  platform: z.object({ management: relayPlatformManagementSchema }).optional(),
  proxyMode: relayProxyModeSchema.optional(),
  /**
   * The address players and web visitors reach this Relay's node at, as
   * game servers advertise it. Absent from Relays that predate it.
   */
  publicHost: z.string().min(1).max(253).optional(),
  sftp: relaySftpSnapshotSchema,
  tls: z
    .object({
      expiresAt: z.number().int().positive(),
      fingerprint: z.string().min(1),
      mode: z.enum(["external", "managed"]),
    })
    .nullable(),
})

export const relaySnapshotSchema = z.object({
  /**
   * Its Apps' and databases' health, once it has looked. A game server's is
   * read from its own entry (`gameServerHealth`). Hearth keeps these from
   * browsers. Optional too so an outdated Relay's snapshot parses while it
   * updates.
   */
  health: z.array(instanceHealthSchema).optional(),
  node: relayNodeSchema,
  instances: z.array(relayInstanceSchema),
  relay: relaySnapshotRelaySchema.optional(),
})

/**
 * Incremental replacement for the repeated full snapshot frames sent over the
 * Relay control socket. A reconnect always starts with a full snapshot, so a
 * delta only needs to describe changes since the previous frame on that
 * authenticated socket.
 */
export const relaySnapshotDeltaSchema = z.object({
  deletedInstanceIds: z.array(relayInstanceSchema.shape.id),
  /** All of it, when any changed. */
  health: z.array(instanceHealthSchema).optional(),
  instances: z.array(relayInstanceSchema),
  node: relayNodeSchema.optional(),
  relay: relaySnapshotRelaySchema.optional(),
})

export const relayFileTreeSchema = z.object({
  instanceId: z.string(),
  modifiedAt: z.record(z.string(), z.number().nonnegative()),
  paths: z.array(z.string()),
  sizes: z.record(z.string(), z.number().int().nonnegative()),
  total: z.number().int().nonnegative(),
  truncated: z.boolean(),
})

export const relayFileEntrySchema = z
  .object({
    kind: z.enum(["directory", "file"]),
    modifiedAt: z.number().nonnegative(),
    path: z.string().min(1).max(8_192),
    size: z.number().int().nonnegative().nullable(),
  })
  .strict()

const relayFileCursorSchema = z.string().uuid().nullable()

export const relayDirectoryPageInputSchema = z
  .object({
    cursor: z.string().uuid().optional(),
    instanceId: fileRootIdSchema,
    path: z.string().max(8_192),
  })
  .strict()

export const relayDirectorySizesInputSchema = z
  .object({
    instanceId: fileRootIdSchema,
    paths: z.array(z.string().min(1).max(8_192)).min(1).max(128),
  })
  .strict()

export const relayDirectorySizesSchema = z
  .object({
    instanceId: z.string(),
    pending: z.array(z.string().min(1).max(8_192)),
    sizes: z.record(z.string(), z.number().int().nonnegative()),
  })
  .strict()

export const relayFileStatInputSchema = z
  .object({
    instanceId: fileRootIdSchema,
    path: z.string().min(1).max(8_192),
  })
  .strict()

export const relayDirectoryPageSchema = z
  .object({
    cursor: relayFileCursorSchema,
    directory: z.string().max(8_192),
    entries: z.array(relayFileEntrySchema),
    instanceId: z.string(),
  })
  .strict()

export const relayFileSearchPageInputSchema = z
  .object({
    cursor: z.string().uuid().optional(),
    instanceId: fileRootIdSchema,
    query: z.string().trim().min(1).max(256),
  })
  .strict()

export const relayFileSearchPageSchema = z
  .object({
    cursor: relayFileCursorSchema,
    entries: z.array(relayFileEntrySchema),
    instanceId: z.string(),
    query: z.string().min(1).max(256),
  })
  .strict()

export const relayFileContentSchema = z.object({
  instanceId: z.string(),
  path: z.string(),
  content: z.string(),
  size: z.number().int().nonnegative(),
  decodedSize: z.number().int().nonnegative(),
  encoding: z.enum(["utf8", "gzip", "nbt", "nbt-gzip", "snbt", "snbt-gzip"]),
  readOnly: z.boolean(),
  modifiedAt: z.string().datetime(),
})

export const relaySaveFileInputSchema = z.object({
  content: z.string().max(2 * 1024 * 1024),
  expectedModifiedAt: z.string().datetime().optional(),
  force: z.boolean().optional(),
})

const relayFileMutationPathSchema = z
  .string()
  .min(1)
  .max(2_048)
  .refine(
    (path) =>
      !path.includes("\0") &&
      !path.startsWith("/") &&
      !path.split(/[\\/]/u).includes(".."),
    "Invalid relative file path"
  )

export const relayRemoteFileUploadSchema = z
  .object({
    instanceId: fileRootIdSchema,
    path: relayFileMutationPathSchema,
    url: z
      .url()
      .max(2_048)
      .refine((value) => new URL(value).protocol === "https:", {
        message: "Remote file URLs must use HTTPS",
      })
      .refine(
        (value) => {
          const url = new URL(value)
          return !url.username && !url.password
        },
        { message: "Remote file URLs cannot contain credentials" }
      ),
  })
  .strict()

/** A file's limit on the Relay, measured after any transport compression. */
export const relayFileTransferMaxBytes = 20 * 1024 * 1024 * 1024

export const relayRemoteFileUploadResultSchema = z
  .object({
    modifiedAt: z.string().datetime(),
    path: relayFileMutationPathSchema,
    sha256: z.string().regex(/^[a-f0-9]{64}$/u),
    size: z.number().int().nonnegative(),
  })
  .strict()

export const relayFilePutInputSchema = z
  .object({
    instanceId: fileRootIdSchema,
    path: relayFileMutationPathSchema,
    /**
     * The file's bytes, base64-encoded. 700 KiB of base64 (about 525 KiB of
     * file) keeps the control frame under `relayControlMaxFrameBytes`.
     */
    contentBase64: z.base64().max(700 * 1024),
    /**
     * Write only if the file is unchanged: its modification time, in whole
     * milliseconds, still matches, or null for a file that must not exist.
     * Omitted to write regardless.
     */
    unlessModifiedSince: z.number().int().nonnegative().nullable().optional(),
  })
  .strict()

/**
 * A precondition that failed leaves the file alone and says what's there,
 * so a caller can tell its own earlier write from someone else's.
 */
export const relayFilePutResultSchema = z.union([
  relayRemoteFileUploadResultSchema.extend({ conflict: z.literal(false) }),
  z
    .object({
      conflict: z.literal(true),
      current: z
        .object({
          /** The content's Git blob ID; null for a file too large to hash. */
          blob: z
            .string()
            .regex(/^[a-f0-9]{40}$/u)
            .nullable(),
          modifiedAt: z.number().int().nonnegative(),
        })
        .strict()
        .nullable(),
    })
    .strict(),
])

// The largest image `instance.icon.read` returns. Its base64 stays well
// under `relayControlMaxFrameBytes`.
export const relayIconMaxBytes = 512 * 1024

/**
 * An image for an icon: a file under a file root (a game server's files, or
 * an app's data directory), or a file inside one of an app's containers, by
 * its absolute path there.
 */
export const relayIconReadInputSchema = z.union([
  z
    .object({
      instanceId: fileRootIdSchema,
      path: relayFileMutationPathSchema,
    })
    .strict(),
  z
    .object({
      appId: appIdSchema,
      service: appServiceNameSchema,
      path: z
        .string()
        .min(2)
        .max(1_024)
        .refine(
          (path) => path.startsWith("/") && !path.includes("\0"),
          "Enter an absolute path inside the container"
        ),
    })
    .strict(),
])

/** The image's bytes, or null when nothing is at the path. */
export const relayIconReadResultSchema = z
  .object({
    contentBase64: z.base64().max(Math.ceil(relayIconMaxBytes / 3) * 4),
    modifiedAt: z.number().int().nonnegative(),
    size: z.number().int().nonnegative().max(relayIconMaxBytes),
  })
  .strict()
  .nullable()

export const relayFileMutationInputSchema = z.discriminatedUnion("operation", [
  z.object({
    operation: z.literal("rename"),
    path: relayFileMutationPathSchema,
    destination: relayFileMutationPathSchema,
  }),
  z.object({
    operation: z.literal("delete"),
    paths: z.array(relayFileMutationPathSchema).min(1).max(500),
    // False deletes a folder only while it's empty.
    recursive: z.boolean().optional(),
  }),
  // A folder, with any missing folders above it.
  z.object({
    operation: z.literal("mkdir"),
    path: relayFileMutationPathSchema,
  }),
  z.object({
    operation: z.literal("duplicate"),
    paths: z.array(relayFileMutationPathSchema).min(1).max(500),
  }),
  z.object({
    operation: z.literal("archive"),
    paths: z.array(relayFileMutationPathSchema).min(1).max(500),
    destination: relayFileMutationPathSchema,
  }),
  z.object({
    operation: z.literal("unarchive"),
    path: relayFileMutationPathSchema,
    destination: relayFileMutationPathSchema,
  }),
])

export const relayFileMutationResultSchema = z
  .object({ mutated: z.literal(true) })
  .strict()

export const relayFileActivityEntrySchema = z.object({
  instanceId: z.string(),
  path: z.string(),
  pinned: z.boolean(),
  lastViewedAt: z.string().datetime(),
  lastEditedAt: z.string().datetime().nullable(),
})

export const relayFileActivitySchema = z.object({
  instanceId: z.string(),
  files: z.array(relayFileActivityEntrySchema),
})

export const relayPowerActionSchema = z.enum([
  "start",
  "stop",
  "restart",
  "kill",
])

/**
 * A power action on a game server, database or App: one request for every
 * kind, naming the kind as `resource.freeze` does. A game server may be
 * named by a reference the Relay resolves.
 */
export const relayInstanceActionSchema = z.discriminatedUnion("kind", [
  z
    .object({
      action: relayPowerActionSchema,
      id: z.string().min(1),
      kind: z.literal("instance"),
    })
    .strict(),
  z
    .object({
      action: relayPowerActionSchema,
      id: appIdSchema,
      kind: z.literal("app"),
    })
    .strict(),
  z
    .object({
      action: relayPowerActionSchema,
      id: databaseIdSchema,
      kind: z.literal("database"),
    })
    .strict(),
  z
    .object({
      action: relayPowerActionSchema,
      id: instanceIdSchema,
      kind: z.literal("tunnel"),
    })
    .strict(),
])

// A deployment as its log records it, for every kind. Whether it rolled
// over (its new containers took over from the old once healthy) is an
// App's alone, null for every other kind.
export const relayDeploymentSummarySchema = z.object({
  error: z.string().max(2_000).nullable(),
  finishedAt: z.string().datetime().nullable(),
  id: relayDeploymentIdSchema,
  rolling: z.boolean().nullable(),
  startedAt: z.string().datetime(),
  state: appDeploymentStateSchema,
})

// One of an instance's deployments as its Relay logged it: a game server's
// install, reinstall or change of Brick, a database's redeploy, or an App's
// deployment. Null when the Relay no longer keeps it.
export const relayDeploymentLogSchema = z
  .object({
    deployment: relayDeploymentSummarySchema,
    // Lines dropped from the front once the log reached its limits.
    dropped: z.number().int().nonnegative(),
    lines: z.array(relayConsoleLineSchema),
  })
  .nullable()

export const relayConsoleSchema = z.object({
  instanceId: z.string().min(1),
  lifecycle: z.array(relayInstanceLifecycleEventSchema).default([]),
  lines: z.array(relayConsoleLineSchema),
  truncated: z.boolean(),
})

// Which history a read of an App's or database's usage carries: the
// resource's, one service's, or none, so no answer holds more than one
// window of it.
export const relayWorkloadUsageHistorySchema = z
  .union([
    z.enum(["none", "resource"]),
    z.object({ service: appServiceNameSchema }).strict(),
  ])
  .default("resource")

export const relayWorkloadUsageReadSchema = z
  .object({ appId: appIdSchema, history: relayWorkloadUsageHistorySchema })
  .strict()

export const relayDatabaseUsageReadSchema = z
  .object({
    databaseId: databaseIdSchema,
    history: z.enum(["none", "resource"]).default("resource"),
  })
  .strict()

export const relayInstanceResourceSnapshotSchema = z.object({
  instance: relayInstanceSchema,
  history: z
    .array(relayInstanceResourcesSchema)
    .max(relayResourceHistoryMaxSamples),
})

export const relayConsoleCommandSchema = z.object({
  command: z
    .string()
    .trim()
    .min(1)
    .max(512)
    .refine((value) => !/[\r\n]/u.test(value), "Command must be one line"),
})

export const relayConsoleCompletionInputSchema = z
  .object({
    input: z
      .string()
      .max(512)
      .refine(
        (value) =>
          Array.from(value).every((character) => {
            const codePoint = character.charCodeAt(0)
            return codePoint >= 32 && codePoint !== 127
          }),
        "Command cannot contain control characters"
      ),
    cursor: z.number().int().min(0).max(512),
  })
  .refine(({ cursor, input }) => cursor <= input.length, {
    message: "Cursor must be within the command",
    path: ["cursor"],
  })

export const relayConsoleShareInputSchema = z.object({
  implementation: z.string().min(1),
  version: z.string().min(1),
  redactSensitive: z.boolean().default(false),
})

export const relayMclogsUploadResultSchema = z.object({
  id: z.string().min(1),
  url: z.url(),
  expires: z.number().int(),
})

export const relayErrorSchema = z.object({
  error: z.string(),
  code: z.string(),
})

export const relayCatalogSchema = z.object({
  format: z.literal("kiln.catalog/v1"),
  ...brickCatalogMetadataShape,
  bricks: z.array(brickSchema),
})

/**
 * A catalog as Hearth stored it. Bricks it holds from while recipes were
 * `kiln.brick/v1` are converted; one that can't be read fails the catalog,
 * as it always did.
 */
export function readRelayCatalog(document: unknown) {
  if (
    !document ||
    typeof document !== "object" ||
    !("bricks" in document) ||
    !Array.isArray(document.bricks)
  ) {
    return relayCatalogSchema.safeParse(document)
  }
  return relayCatalogSchema.safeParse({
    ...document,
    bricks: document.bricks.map((brick: unknown) => {
      const read = readBrick(brick)
      return read.success ? read.data : brick
    }),
  })
}

export type RelayManagedDatabase = z.infer<typeof relayManagedDatabaseSchema>
export type RelayCreateDatabase = z.infer<typeof relayCreateDatabaseSchema>
/** A database's limits to change, as its Relay's manager takes them. */
export interface RelayDatabaseLimits {
  databaseId: string
  limits: z.infer<typeof resourceLimitsInputSchema>
}
export type RelayDeleteDatabase = z.infer<typeof relayDeleteDatabaseSchema>
export type RelayRotateDatabaseCredentials = z.infer<
  typeof relayRotateDatabaseCredentialsSchema
>
export type DatabaseConnectionMember = z.infer<
  typeof databaseConnectionMemberSchema
>
export type DatabaseConnectionMemberKind = z.infer<
  typeof databaseConnectionMemberKindSchema
>
export type RelayDatabaseMember = z.infer<typeof relayDatabaseMemberSchema>
export type RelayDatabaseNetwork = z.infer<typeof relayDatabaseNetworkSchema>
export type RelayDatabaseNetworkImport = z.infer<
  typeof relayDatabaseNetworkImportSchema
>
export type RelayDatabaseExport = z.infer<typeof relayDatabaseExportSchema>
export type RelayDatabaseImport = z.infer<typeof relayDatabaseImportSchema>
export type RelayDatabaseContainer = z.infer<
  typeof relayDatabaseContainerSchema
>
export type RelayDatabaseWipe = z.infer<typeof relayDatabaseWipeSchema>
export type RelayDatabaseDataRead = z.infer<typeof relayDatabaseDataReadSchema>
export type TerminalControl = z.infer<typeof terminalControlSchema>
export type TerminalEnd = z.infer<typeof terminalEndSchema>
export type TerminalEndReason = z.infer<typeof terminalEndReasonSchema>
export type RelayTerminalAttach = z.infer<typeof relayTerminalAttachSchema>
export type RelayTerminalAttached = z.infer<typeof relayTerminalAttachedSchema>
export type HearthTerminalOutput = z.infer<typeof hearthTerminalOutputSchema>
export type RelayDatabaseDataWrite = z.infer<
  typeof relayDatabaseDataWriteSchema
>
export type AppConfig = z.infer<typeof appConfigSchema>
export type AppPort = z.infer<typeof appPortSchema>
export type AppDeploymentState = z.infer<typeof appDeploymentStateSchema>
export type RelayApp = z.infer<typeof relayAppSchema>
export type RelayAppContainer = z.infer<typeof relayAppContainerSchema>
/** An App's limits for each service, as its Relay's manager takes them. */
export interface RelayAppLimits {
  appId: string
  serviceLimits: z.infer<typeof appServiceLimitsSchema>
}
export type RelayAppDeployment = z.infer<typeof relayAppDeploymentSchema>
export type RelayCreateApp = z.input<typeof relayCreateAppSchema>
export type RelayDeployApp = z.infer<typeof relayDeployAppSchema>
export type RelayDeployInstance = z.infer<typeof relayDeployInstanceSchema>
export type RelayAppGitHubCheckout = z.infer<
  typeof relayAppGitHubCheckoutSchema
>
export type RelayInstanceImageCheck = z.infer<
  typeof relayInstanceImageCheckSchema
>
export type RelayInstanceImageCheckResult = z.infer<
  typeof relayInstanceImageCheckResultSchema
>
export type RelayDeleteApp = z.infer<typeof relayDeleteAppSchema>
export type BrickId = z.infer<typeof brickIdSchema>
export type RelayCatalog = z.infer<typeof relayCatalogSchema>
export type RelayCreateInstance = z.infer<typeof relayCreateInstanceSchema>
export type RelayPrepareInstance = z.infer<typeof relayPrepareInstanceSchema>
export type RelayProvisionInstance = z.infer<
  typeof relayProvisionInstanceSchema
>
export type RelayDeploymentRead = z.infer<typeof relayDeploymentReadSchema>
export type RelayDeploymentSummary = z.infer<
  typeof relayDeploymentSummarySchema
>
export type RelayDeploymentLog = z.infer<typeof relayDeploymentLogSchema>
export type RelayUpdateInstanceStartup = z.infer<
  typeof relayUpdateInstanceStartupSchema
>
export type Tunnel = z.infer<typeof tunnelSchema>
export type TunnelBrickRecord = z.infer<typeof tunnelBrickRecordSchema>
export type TunnelApply = z.infer<typeof tunnelApplySchema>
export type TunnelBinding = z.infer<typeof tunnelBindingSchema>
export type TunnelConfig = z.infer<typeof tunnelConfigSchema>
export type TunnelDns = z.infer<typeof tunnelDnsSchema>
export type RelayProxyBrowserMetadata = z.infer<
  typeof relayProxyBrowserMetadataSchema
>
export type RelayProxyDiagnostics = z.infer<typeof relayProxyDiagnosticsSchema>
export type RelayCarriedPrimaryRoutes = z.infer<
  typeof relayCarriedPrimaryRoutesSchema
>
export type RelayInstanceWebRouteState = z.infer<
  typeof relayInstanceWebRouteStateSchema
>
export type RelayInstancePortsState = z.infer<
  typeof relayInstancePortsStateSchema
>
export type RelayInstancePortsWriteResult = z.infer<
  typeof relayInstancePortsWriteResultSchema
>
export type RelayInstancePortLease = z.infer<
  typeof relayInstancePortLeaseSchema
>
export type RelayInstancePortLeaseRequest = z.infer<
  typeof relayInstancePortLeaseRequestSchema
>
export type RelayInstanceCustomRouteLabel = z.infer<
  typeof relayInstanceCustomRouteLabelSchema
>
export type RelaySnapshotDelta = z.infer<typeof relaySnapshotDeltaSchema>
export type RelaySnapshot = z.infer<typeof relaySnapshotSchema>

/**
 * Builds the control-plane portion of a Relay snapshot update. High-frequency
 * resource samples use their dedicated stream and must not wake every Hearth
 * client through the fleet-wide realtime channel.
 *
 * `nodeResources` also sends the node whenever its resource samples (CPU,
 * memory, storage, uptime, Relay memory) change, for Hearths that advertise
 * `relaySnapshotNodeResourcesFeature`. Those Hearths keep their cached node
 * current and strip resource-only node changes with
 * `relaySnapshotControlDelta` before notifying browsers.
 */
export function createRelaySnapshotDelta(
  previous: RelaySnapshot,
  next: RelaySnapshot,
  options: { readonly nodeResources?: boolean } = {}
): RelaySnapshotDelta | null {
  const previousInstances = new Map(
    previous.instances.map((instance) => [instance.id, instance])
  )
  const nextIds = new Set<string>()
  const instances = next.instances.filter((instance) => {
    nextIds.add(instance.id)
    const previousInstance = previousInstances.get(instance.id)
    return (
      previousInstance === undefined ||
      !jsonValueEqual(
        relayInstanceControlState(previousInstance),
        relayInstanceControlState(instance)
      )
    )
  })
  const deletedInstanceIds = previous.instances.flatMap((instance) =>
    nextIds.has(instance.id) ? [] : [instance.id]
  )
  const node = jsonValueEqual(
    options.nodeResources
      ? previous.node
      : relayNodeControlState(previous.node),
    options.nodeResources ? next.node : relayNodeControlState(next.node)
  )
    ? undefined
    : next.node
  const relay = jsonValueEqual(previous.relay, next.relay)
    ? undefined
    : next.relay
  const health = jsonValueEqual(previous.health, next.health)
    ? undefined
    : next.health

  if (
    instances.length === 0 &&
    deletedInstanceIds.length === 0 &&
    !health &&
    !node &&
    !relay
  ) {
    return null
  }
  return {
    deletedInstanceIds,
    ...(health ? { health } : {}),
    instances,
    ...(node ? { node } : {}),
    ...(relay ? { relay } : {}),
  }
}

export function applyRelaySnapshotDelta(
  snapshot: RelaySnapshot,
  delta: RelaySnapshotDelta
): RelaySnapshot {
  // Node resource samples arrive every few seconds; keep the instances array.
  if (delta.instances.length === 0 && delta.deletedInstanceIds.length === 0) {
    return {
      ...snapshot,
      node: delta.node ?? snapshot.node,
      relay: delta.relay ?? snapshot.relay,
    }
  }
  const deleted = new Set(delta.deletedInstanceIds)
  const upserts = new Map(
    delta.instances.map((instance) => [instance.id, instance])
  )
  const retained = snapshot.instances.flatMap((instance) => {
    if (deleted.has(instance.id)) return []
    const updated = upserts.get(instance.id)
    if (updated) upserts.delete(instance.id)
    return [updated ?? instance]
  })
  return {
    ...snapshot,
    instances: [...retained, ...upserts.values()],
    node: delta.node ?? snapshot.node,
    relay: delta.relay ?? snapshot.relay,
  }
}

/**
 * Drops a node that only carries new resource samples, so a delta received
 * with `relaySnapshotNodeResourcesFeature` wakes browsers exactly as often as
 * a control-only delta. Returns null when nothing control-relevant changed.
 */
export function relaySnapshotControlDelta(
  previous: RelaySnapshot,
  delta: RelaySnapshotDelta
): RelaySnapshotDelta | null {
  if (
    !delta.node ||
    !jsonValueEqual(
      relayNodeControlState(previous.node),
      relayNodeControlState(delta.node)
    )
  ) {
    return delta
  }
  const { node: _node, ...control } = delta
  return control.instances.length === 0 &&
    control.deletedInstanceIds.length === 0 &&
    !control.relay
    ? null
    : control
}

function relayInstanceControlState(instance: RelayInstance) {
  const { resources: _resources, ...control } = instance
  return control
}

function relayNodeControlState(node: RelayNode) {
  const {
    cpu: _cpu,
    memory: _memory,
    relayResources: _relayResources,
    storage: _storage,
    uptimeSeconds: _uptimeSeconds,
    ...control
  } = node
  return control
}

function jsonValueEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true
  if (left === null || right === null) return false
  if (typeof left !== "object" || typeof right !== "object") return false
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right)) return false
    return (
      left.length === right.length &&
      left.every((value, index) => jsonValueEqual(value, right[index]))
    )
  }
  const leftRecord = left as Record<string, unknown>
  const rightRecord = right as Record<string, unknown>
  const leftKeys = Object.keys(leftRecord)
  const rightKeys = Object.keys(rightRecord)
  return (
    leftKeys.length === rightKeys.length &&
    leftKeys.every(
      (key) =>
        Object.hasOwn(rightRecord, key) &&
        jsonValueEqual(leftRecord[key], rightRecord[key])
    )
  )
}
export type RelaySftpPublicationStatus = z.infer<
  typeof relaySftpPublicationStatusSchema
>
export type RelayFileTree = z.infer<typeof relayFileTreeSchema>
export type RelayFileEntry = z.infer<typeof relayFileEntrySchema>
export type RelayFileStatInput = z.infer<typeof relayFileStatInputSchema>
export type RelayDirectoryPageInput = z.infer<
  typeof relayDirectoryPageInputSchema
>
export type RelayDirectoryPage = z.infer<typeof relayDirectoryPageSchema>
export type RelayDirectorySizesInput = z.infer<
  typeof relayDirectorySizesInputSchema
>
export type RelayDirectorySizes = z.infer<typeof relayDirectorySizesSchema>
export type RelayFileSearchPageInput = z.infer<
  typeof relayFileSearchPageInputSchema
>
export type RelayFileSearchPage = z.infer<typeof relayFileSearchPageSchema>
export type RelayFileContent = z.infer<typeof relayFileContentSchema>
export type RelaySaveFileInput = z.infer<typeof relaySaveFileInputSchema>
export type RelayFileMutationInput = z.infer<
  typeof relayFileMutationInputSchema
>
export type RelayFileMutationResult = z.infer<
  typeof relayFileMutationResultSchema
>
export type RelayRemoteFileUpload = z.infer<typeof relayRemoteFileUploadSchema>
export type RelayRemoteFileUploadResult = z.infer<
  typeof relayRemoteFileUploadResultSchema
>
export type RelayFilePutInput = z.infer<typeof relayFilePutInputSchema>
export type RelayFilePutResult = z.infer<typeof relayFilePutResultSchema>
export type RelayIconReadInput = z.infer<typeof relayIconReadInputSchema>
export type RelayIconReadResult = z.infer<typeof relayIconReadResultSchema>
export type RelayFileActivityEntry = z.infer<
  typeof relayFileActivityEntrySchema
>
export type RelayFileActivity = z.infer<typeof relayFileActivitySchema>
export type RelayAuditQuery = z.infer<typeof relayAuditQuerySchema>
export type RelayAuditRecord = z.infer<typeof relayAuditRecordSchema>
export type RelayPowerAction = z.infer<typeof relayPowerActionSchema>
export type RelayInstanceAction = z.infer<typeof relayInstanceActionSchema>
export type RelayConsole = z.infer<typeof relayConsoleSchema>
export type RelayWorkloadUsageHistory = z.infer<
  typeof relayWorkloadUsageHistorySchema
>
export type RelayConsoleCommand = z.infer<typeof relayConsoleCommandSchema>
export type RelayConsoleCompletionInput = z.infer<
  typeof relayConsoleCompletionInputSchema
>
export type RelayConsoleShareInput = z.infer<
  typeof relayConsoleShareInputSchema
>
export type RelayMclogsUploadResult = z.infer<
  typeof relayMclogsUploadResultSchema
>
