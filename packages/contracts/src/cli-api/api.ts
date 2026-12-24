import { Effect, Schema } from "effect"
import {
  HttpApi,
  HttpApiEndpoint,
  HttpApiGroup,
  HttpApiSchema,
} from "effect/http-api"

import { InstanceId } from "../instance-id.js"
import { ResourceKind } from "../instance-kind.js"
import {
  CliActivity,
  CliAppConfig,
  CliAppConfigRequest,
  CliAppBrick,
  CliAppBrickChanged,
  CliAppBrickRequest,
  CliAppEnvironment,
  CliAppEnvironmentChanged,
  CliAppEnvironmentRequest,
  CliAppKilnFile,
  CliAppSource,
  CliAppSourceRequest,
  CliAppSourceSave,
  CliAppSourceSaved,
  CliBackupDeleteRequest,
  CliBackupDeleted,
  CliBackupDownload,
  CliBackupId,
  CliBackupRequest,
  CliBackupStarted,
  CliBackupTargets,
  CliBackupKind,
  CliBackups,
  CliBackupSearch,
  CliBackupStatus,
  CliBackupsSynced,
  CliBricks,
  CliConsoleRequest,
  CliConsoleSent,
  CliCreateAppRequest,
  CliCreateDatabaseRequest,
  CliCreateKilnFileAppRequest,
  CliCreateServerRequest,
  CliCreatedApp,
  CliCreatedDatabase,
  CliCreatedServer,
  CliDatabaseConnections,
  CliDatabaseImported,
  CliDatabaseQueryRequest,
  CliDatabaseQueryResult,
  CliDeleteRequest,
  CliDeleted,
  CliDeployRequest,
  CliDirectory,
  CliCertificateCheck,
  CliDomain,
  CliDomainHostname,
  CliDomainPath,
  CliDomainRemoved,
  CliDomainRequest,
  CliDomainUpdateRequest,
  CliDomains,
  CliDomainsSynced,
  CliDownloadRequest,
  CliFile,
  CliFileMoved,
  CliFileMoveRequest,
  CliFilePath,
  CliFilesDeleted,
  CliFilesDeleteRequest,
  CliFileUploaded,
  CliFileWriteRequest,
  CliFileWritten,
  CliFolderMade,
  CliFolderRequest,
  CliGroupCreateRequest,
  CliGroupDeleteRequest,
  CliGroupDeleted,
  CliGroupInfo,
  CliGroupMemberRemoved,
  CliGroupMembersRequest,
  CliGroupRenameRequest,
  CliGroupRenamed,
  CliGroupSplit,
  CliGroupSplitRequest,
  CliGroups,
  CliSavedVariables,
  CliInstanceChange,
  CliInstanceInfo,
  CliInstanceStatus,
  cliInstanceStatusMaxBytes,
  CliInstances,
  CliLimitsRequest,
  CliListKind,
  CliLogCursor,
  CliMigration,
  CliMigrationId,
  CliMoveRequest,
  CliMoveStarted,
  CliLogEvent,
  cliLogEventMaxBytes,
  CliLogs,
  CliLogSelection,
  CliPortChange,
  CliPortName,
  CliPortRequest,
  CliPortUpdateRequest,
  CliPorts,
  CliPowerRequest,
  CliRelayHostFiles,
  CliRelayInfo,
  CliRelayJoin,
  CliRelayJoinConfirmRequest,
  CliRelayJoinId,
  CliRelayUpdated,
  CliRelayUpdateRequest,
  CliRelays,
  CliRenameRequest,
  CliRenamed,
  CliRepositories,
  CliRestoreRequest,
  CliRestoreStarted,
  CliRevoked,
  CliSftp,
  CliSourceId,
  CliRegistryLoginChange,
  CliRegistryLoginChanged,
  CliRegistryLoginId,
  CliRegistryLoginRequest,
  CliRegistryLogins,
  CliSources,
  CliStartupRequest,
  CliUploadUrlRequest,
  CliMountChange,
  CliMountName,
  CliMountRequest,
  CliMountUpdateRequest,
  CliMounts,
  CliVolumeInfo,
  CliVolumeName,
  CliVolumeRequest,
  CliVolumeSaved,
  CliVolumes,
  CliWhoami,
} from "./schemas.js"
import { CliAuthentication, CliChanges, CliRequests } from "./security.js"

// The CLI API (docs/cli-api.md), defined once: Hearth builds its handlers
// from it and the CLI its client. Every endpoint is authenticated by its
// credential, and every one that changes something is marked `CliChanges`;
// `CliRequests` comes last, so it wraps them both.

// How many of something a list answers, as a query parameter.
const limit = (fallback: number, maximum: number) =>
  Schema.NumberFromString.check(
    Schema.isInt(),
    Schema.isBetween({ minimum: 1, maximum })
  ).pipe(Schema.withDecodingDefaultKey(Effect.succeed(String(fallback))))

// An instance, by its ID alone.
const instance = { id: InstanceId }

// A backup, by its ID.
const backup = { backupId: CliBackupId }

export class CliAccountApi extends HttpApiGroup.make("account").add(
  HttpApiEndpoint.get("whoami", "/whoami", { success: CliWhoami }),
  // Unlinks the credential that asks, as signing out does.
  HttpApiEndpoint.delete("revoke", "/credential", { success: CliRevoked })
) {}

export class CliRelaysApi extends HttpApiGroup.make("relays").add(
  HttpApiEndpoint.get("list", "/relays", { success: CliRelays }),
  HttpApiEndpoint.get("info", "/relays/:relayId", {
    params: { relayId: InstanceId },
    success: CliRelayInfo,
  }),
  // Restarts the Relay with its host's filesystem mounted, as its Files
  // page's Mount host files button does.
  HttpApiEndpoint.post("mountHostFiles", "/relays/:relayId/host-files", {
    params: { relayId: InstanceId },
    success: CliRelayHostFiles,
  }).middleware(CliChanges),
  // Renames it, or changes where Hearth reaches it, as its Edit connection
  // dialog does.
  HttpApiEndpoint.patch("update", "/relays/:relayId", {
    params: { relayId: InstanceId },
    payload: CliRelayUpdateRequest,
    success: CliRelayUpdated,
  }).middleware(CliChanges),
  // A join the caller opened in Hearth's Add Relay dialog, and the Relay
  // that answered it.
  HttpApiEndpoint.get("join", "/relays/joins/:joinId", {
    params: { joinId: CliRelayJoinId },
    success: CliRelayJoin,
  }),
  // Adds the Relay that answered it, as the dialog's Add Relay button does.
  HttpApiEndpoint.post("confirmJoin", "/relays/joins/:joinId/confirm", {
    params: { joinId: CliRelayJoinId },
    payload: CliRelayJoinConfirmRequest,
    success: CliRelayJoin,
  }).middleware(CliChanges)
) {}

export class CliInstancesApi extends HttpApiGroup.make("instances").add(
  HttpApiEndpoint.get("list", "/instances", {
    query: {
      tag: Schema.optionalKey(Schema.String),
      kind: Schema.optionalKey(CliListKind),
      relay: Schema.optionalKey(InstanceId),
    },
    success: CliInstances,
  }),
  HttpApiEndpoint.get("tunnelCa", "/instances/:id/tunnel-ca", {
    params: instance,
    success: Schema.Struct({ certificate: Schema.String }),
  }),
  HttpApiEndpoint.post("tunnelHttps", "/instances/:id/tunnel-https", {
    params: instance,
    payload: Schema.Struct({
      appId: InstanceId,
      hostname: CliDomainHostname,
      port: CliDomainRequest.fields.port.schema,
      service: CliDomainRequest.fields.service,
    }),
    success: Schema.Struct({
      hostname: Schema.String,
      pending: Schema.Boolean,
    }),
  }).middleware(CliChanges),
  HttpApiEndpoint.get("tags", "/tags", {
    success: Schema.Struct({
      tags: Schema.Array(
        Schema.Struct({
          id: Schema.String,
          name: Schema.String,
          members: Schema.Array(InstanceId),
        })
      ),
    }),
  }),
  HttpApiEndpoint.post("tag", "/tags", {
    payload: Schema.Struct({
      action: Schema.Literals(["create", "add", "remove"]),
      name: Schema.String,
      instances: Schema.Array(InstanceId),
    }),
    success: Schema.Struct({ id: Schema.String }),
  }).middleware(CliChanges),
  HttpApiEndpoint.get("info", "/instances/:id", {
    params: instance,
    // `skip` leaves out its domains and an App's volumes, then null.
    query: { details: Schema.optionalKey(Schema.Literal("skip")) },
    success: CliInstanceInfo,
  }),
  HttpApiEndpoint.post("power", "/instances/:id/power", {
    params: instance,
    payload: CliPowerRequest,
    success: CliInstanceChange,
  }).middleware(CliChanges),
  HttpApiEndpoint.post("deploy", "/instances/:id/deploy", {
    params: instance,
    payload: CliDeployRequest,
    success: CliInstanceChange,
  }).middleware(CliChanges),
  HttpApiEndpoint.post("rename", "/instances/:id/rename", {
    params: instance,
    payload: CliRenameRequest,
    success: CliRenamed,
  }).middleware(CliChanges),
  HttpApiEndpoint.patch("limits", "/instances/:id/limits", {
    params: instance,
    payload: CliLimitsRequest,
    success: CliInstanceChange,
  }).middleware(CliChanges),
  HttpApiEndpoint.delete("delete", "/instances/:id", {
    params: instance,
    payload: CliDeleteRequest,
    success: CliDeleted,
  }).middleware(CliChanges),
  // An instance's status now and on each change (heartbeat while idle); ends when it goes, or after a few minutes.
  HttpApiEndpoint.get("watch", "/instances/:id/watch", {
    params: instance,
    success: HttpApiSchema.StreamNdjson({
      schema: CliInstanceStatus,
      maxElementBytes: cliInstanceStatusMaxBytes,
    }),
  })
) {}

/**
 * Moving a game server, an App or a database to another Relay, as the Move
 * dialog does, and following that move until it ends.
 */
export class CliMigrationsApi extends HttpApiGroup.make("migrations").add(
  HttpApiEndpoint.post("move", "/instances/:id/move", {
    params: instance,
    payload: CliMoveRequest,
    success: CliMoveStarted,
  }).middleware(CliChanges),
  HttpApiEndpoint.post("cancel", "/migrations/:migrationId/cancel", {
    params: { migrationId: CliMigrationId },
    success: CliMigration,
  }).middleware(CliChanges),
  HttpApiEndpoint.get("status", "/migrations/:migrationId", {
    params: { migrationId: CliMigrationId },
    success: CliMigration,
  })
) {}

/** A game server's own: creating one, its startup, console and SFTP. */
export class CliServersApi extends HttpApiGroup.make("servers").add(
  HttpApiEndpoint.get("sftp", "/instances/:id/sftp", {
    params: instance,
    success: CliSftp,
  }),
  HttpApiEndpoint.post("create", "/servers", {
    payload: CliCreateServerRequest,
    success: CliCreatedServer,
  }).middleware(CliChanges),
  HttpApiEndpoint.patch("startup", "/instances/:id/startup", {
    params: instance,
    payload: CliStartupRequest,
    success: CliInstanceChange,
  }).middleware(CliChanges),
  HttpApiEndpoint.post("console", "/instances/:id/console", {
    params: instance,
    payload: CliConsoleRequest,
    success: CliConsoleSent,
  }).middleware(CliChanges)
) {}

/** What an App, a database or a game server is created from. */
export class CliBricksApi extends HttpApiGroup.make("bricks").add(
  HttpApiEndpoint.get("list", "/bricks", {
    query: { kind: Schema.optionalKey(ResourceKind) },
    success: CliBricks,
  })
) {}

/** The caller's GitHub sources, which an App's repository is read through. */
export class CliSourcesApi extends HttpApiGroup.make("sources").add(
  HttpApiEndpoint.get("list", "/sources", { success: CliSources }),
  HttpApiEndpoint.get("repositories", "/sources/:id/repositories", {
    params: { id: CliSourceId },
    success: CliRepositories,
  })
) {}

/**
 * Saved logins for private registries, which Apps are given by ID. A
 * password is sent to be saved and never answered.
 */
export class CliRegistriesApi extends HttpApiGroup.make("registries").add(
  HttpApiEndpoint.get("list", "/registry-logins", {
    success: CliRegistryLogins,
  }),
  HttpApiEndpoint.post("add", "/registry-logins", {
    payload: CliRegistryLoginRequest,
    success: Schema.Struct({ id: CliRegistryLoginId }),
  }).middleware(CliChanges),
  HttpApiEndpoint.patch("update", "/registry-logins/:id", {
    params: { id: CliRegistryLoginId },
    payload: CliRegistryLoginChange,
    success: CliRegistryLoginChanged,
  }).middleware(CliChanges),
  HttpApiEndpoint.delete("remove", "/registry-logins/:id", {
    params: { id: CliRegistryLoginId },
    success: CliRegistryLoginChanged,
  }).middleware(CliChanges)
) {}

export class CliAppsApi extends HttpApiGroup.make("apps").add(
  HttpApiEndpoint.post("create", "/apps", {
    payload: CliCreateAppRequest,
    success: CliCreatedApp,
  }).middleware(CliChanges),
  HttpApiEndpoint.post("createFromKilnFile", "/apps/kiln-file", {
    payload: CliCreateKilnFileAppRequest,
    success: CliCreatedApp,
  }).middleware(CliChanges),
  // Its source as it is saved, with what the request changes of it.
  HttpApiEndpoint.patch("source", "/instances/:id/source", {
    params: instance,
    payload: CliAppSourceRequest,
    success: CliAppSource,
  }).middleware(CliChanges),
  // A repository made its source, in place of what it deploys from now.
  HttpApiEndpoint.put("saveSource", "/instances/:id/source", {
    params: instance,
    payload: CliAppSourceSave,
    success: CliAppSourceSaved,
  }).middleware(CliChanges),
  HttpApiEndpoint.get("config", "/instances/:id/config", {
    params: instance,
    success: CliAppConfig,
  }),
  HttpApiEndpoint.patch("configure", "/instances/:id/config", {
    params: instance,
    payload: CliAppConfigRequest,
    success: CliAppConfig,
  }).middleware(CliChanges),
  // Its variables' names, never their values.
  HttpApiEndpoint.get("environment", "/instances/:id/environment", {
    params: instance,
    success: CliAppEnvironment,
  }),
  HttpApiEndpoint.patch("changeEnvironment", "/instances/:id/environment", {
    params: instance,
    payload: CliAppEnvironmentRequest,
    success: CliAppEnvironmentChanged,
  }).middleware(CliChanges),
  // The questions the Brick it follows asked at install, answered again.
  HttpApiEndpoint.get("brick", "/instances/:id/brick", {
    params: instance,
    success: CliAppBrick,
  }),
  HttpApiEndpoint.patch("configureBrick", "/instances/:id/brick", {
    params: instance,
    payload: CliAppBrickRequest,
    success: CliAppBrickChanged,
  }).middleware(CliChanges),
  // Following the Kiln file in the repository it deploys from, and not.
  HttpApiEndpoint.post("followKilnFile", "/instances/:id/kiln-file", {
    params: instance,
    success: CliAppKilnFile,
  }).middleware(CliChanges),
  HttpApiEndpoint.delete("unfollowKilnFile", "/instances/:id/kiln-file", {
    params: instance,
    success: CliAppKilnFile,
  }).middleware(CliChanges)
) {}

/**
 * Creating a database, what it is connected to, importing a dump into it,
 * and running SQL on it. A connection is a game server, an App or another
 * database on its Relay, by the member's ID; each change answers with its
 * connections after it. A dump is the request's body, as it is read: a text
 * dump, or a PostgreSQL custom-format one (pg_dump -Fc). SQL runs as the
 * database viewer's console runs it, and is a change even without `write`:
 * arbitrary SQL can leave a read-only transaction.
 */
export class CliDatabasesApi extends HttpApiGroup.make("databases").add(
  HttpApiEndpoint.post("create", "/databases", {
    payload: CliCreateDatabaseRequest,
    success: CliCreatedDatabase,
  }).middleware(CliChanges),
  HttpApiEndpoint.get("connections", "/instances/:id/connections", {
    params: instance,
    success: CliDatabaseConnections,
  }),
  HttpApiEndpoint.put("connect", "/instances/:id/connections/:memberId", {
    params: { ...instance, memberId: InstanceId },
    success: CliDatabaseConnections,
  }).middleware(CliChanges),
  HttpApiEndpoint.delete("disconnect", "/instances/:id/connections/:memberId", {
    params: { ...instance, memberId: InstanceId },
    success: CliDatabaseConnections,
  }).middleware(CliChanges),
  HttpApiEndpoint.post("import", "/instances/:id/import", {
    params: instance,
    // The generated client sends the first type. A raw dump can also be
    // posted directly. A server that only takes raw bytes refuses gzip.
    payload: HttpApiSchema.StreamUint8Array({
      contentType: ["application/gzip", "application/octet-stream"],
    }),
    success: CliDatabaseImported,
  }).middleware(CliChanges),
  HttpApiEndpoint.post("query", "/instances/:id/query", {
    params: instance,
    payload: CliDatabaseQueryRequest,
    success: CliDatabaseQueryResult,
  }).middleware(CliChanges)
) {}

export class CliLogsApi extends HttpApiGroup.make("logs").add(
  HttpApiEndpoint.get("history", "/instances/:id/logs", {
    params: instance,
    // The latest lines; a Relay keeps at most 5,000 of a console.
    query: { limit: limit(2_000, 5_000), ...CliLogSelection.fields },
    success: CliLogs,
  }),
  HttpApiEndpoint.get("stream", "/instances/:id/logs/stream", {
    params: instance,
    query: {
      limit: limit(2_000, 5_000),
      after: Schema.optionalKey(CliLogCursor),
      ...CliLogSelection.fields,
    },
    success: HttpApiSchema.StreamNdjson({
      schema: CliLogEvent,
      maxElementBytes: cliLogEventMaxBytes,
    }),
  })
) {}

export class CliFilesApi extends HttpApiGroup.make("files").add(
  HttpApiEndpoint.get("list", "/instances/:id/files", {
    params: instance,
    query: {
      path: CliFilePath.pipe(Schema.withDecodingDefaultKey(Effect.succeed(""))),
      cursor: Schema.optionalKey(Schema.String.check(Schema.isUUID())),
      volume: Schema.optionalKey(CliVolumeName),
    },
    success: CliDirectory,
  }),
  HttpApiEndpoint.get("read", "/instances/:id/files/content", {
    params: instance,
    query: {
      path: CliFilePath.check(Schema.isMinLength(1)),
      volume: Schema.optionalKey(CliVolumeName),
    },
    success: CliFile,
  }),
  // The file's bytes as its Relay sends them, and how many there are;
  // read-only, as reading it is.
  HttpApiEndpoint.get("download", "/instances/:id/files/download", {
    params: instance,
    query: {
      path: CliFilePath.check(Schema.isMinLength(1)),
      volume: Schema.optionalKey(CliVolumeName),
    },
    success: HttpApiSchema.WithHeaders(HttpApiSchema.StreamUint8Array(), {
      "x-kiln-size": Schema.NumberFromString,
    }),
  }),
  HttpApiEndpoint.put("write", "/instances/:id/files/content", {
    params: instance,
    payload: CliFileWriteRequest,
    success: CliFileWritten,
  }).middleware(CliChanges),
  HttpApiEndpoint.post("uploadUrl", "/instances/:id/files/upload-url", {
    params: instance,
    payload: CliUploadUrlRequest,
    success: CliFileUploaded,
  }).middleware(CliChanges),
  // As the Files page's actions change files, through the same operation.
  HttpApiEndpoint.post("delete", "/instances/:id/files/delete", {
    params: instance,
    payload: CliFilesDeleteRequest,
    success: CliFilesDeleted,
  }).middleware(CliChanges),
  HttpApiEndpoint.post("mkdir", "/instances/:id/files/folders", {
    params: instance,
    payload: CliFolderRequest,
    success: CliFolderMade,
  }).middleware(CliChanges),
  HttpApiEndpoint.post("move", "/instances/:id/files/move", {
    params: instance,
    payload: CliFileMoveRequest,
    success: CliFileMoved,
  }).middleware(CliChanges)
) {}

export class CliBackupsApi extends HttpApiGroup.make("backups").add(
  HttpApiEndpoint.get("list", "/backups", {
    // Newest first; Hearth reads them 50 to a page, one page after another.
    // `instance` names one game server's, database's or Relay's Kiln
    // platform's, or an App's volumes'; `volume` one volume of that Relay
    // or App; `kind` every one of a kind, and so stands alone.
    query: {
      limit: limit(50, 1_000),
      instance: Schema.optionalKey(InstanceId),
      volume: Schema.optionalKey(CliVolumeName),
      kind: Schema.optionalKey(CliBackupKind),
      status: Schema.optionalKey(CliBackupStatus),
      search: Schema.optionalKey(CliBackupSearch),
    },
    success: CliBackups,
  }),
  HttpApiEndpoint.get("targets", "/backups/targets", {
    success: CliBackupTargets,
  }),
  HttpApiEndpoint.post("create", "/backups", {
    payload: CliBackupRequest,
    success: CliBackupStarted,
  }).middleware(CliChanges),
  // Catalogs what the Relays report, and sends them what they haven't taken.
  HttpApiEndpoint.post("sync", "/backups/sync", {
    success: CliBackupsSynced,
  }).middleware(CliChanges),
  HttpApiEndpoint.post("restore", "/backups/:backupId/restore", {
    params: backup,
    payload: CliRestoreRequest,
    success: CliRestoreStarted,
  }).middleware(CliChanges),
  // Signing a link changes nothing a read-only credential may not reach,
  // so it stays open to one, as reading the backup would.
  HttpApiEndpoint.post("download", "/backups/:backupId/download", {
    params: backup,
    payload: CliDownloadRequest,
    success: CliBackupDownload,
  }),
  HttpApiEndpoint.delete("delete", "/backups/:backupId", {
    params: backup,
    payload: CliBackupDeleteRequest,
    success: CliBackupDeleted,
  }).middleware(CliChanges)
) {}

export class CliActivityApi extends HttpApiGroup.make("activity").add(
  HttpApiEndpoint.get("list", "/activity", {
    // Newest first, across every Relay.
    query: { limit: limit(100, 2_000) },
    success: CliActivity,
  })
) {}

/**
 * An instance's domains, by its ID: a game server's, an App's or a
 * database's. One to change, remove or star is named by its hostname, and by its
 * path, or `none` for the one with no path, where several web routes
 * answer on it.
 */
export class CliDomainsApi extends HttpApiGroup.make("domains").add(
  HttpApiEndpoint.get("list", "/instances/:id/domains", {
    params: instance,
    success: CliDomains,
  }),
  HttpApiEndpoint.post(
    "certificate",
    "/instances/:id/domains/:hostname/certificate",
    {
      params: { ...instance, hostname: CliDomainHostname },
      payload: Schema.Struct({
        action: Schema.Literals(["check", "retry", "force"]),
      }),
      success: CliCertificateCheck,
    }
  ).middleware(CliChanges),
  HttpApiEndpoint.post("sync", "/instances/:id/domains/sync", {
    params: instance,
    success: CliDomainsSynced,
  }).middleware(CliChanges),
  HttpApiEndpoint.post("add", "/instances/:id/domains", {
    params: instance,
    payload: CliDomainRequest,
    success: CliDomain,
  }).middleware(CliChanges),
  HttpApiEndpoint.patch("update", "/instances/:id/domains/:hostname", {
    params: { ...instance, hostname: CliDomainHostname },
    query: { path: Schema.optionalKey(CliDomainPath) },
    payload: CliDomainUpdateRequest,
    success: CliDomain,
  }).middleware(CliChanges),
  HttpApiEndpoint.delete("remove", "/instances/:id/domains/:hostname", {
    params: { ...instance, hostname: CliDomainHostname },
    query: { path: Schema.optionalKey(CliDomainPath) },
    success: CliDomainRemoved,
  }).middleware(CliChanges),
  HttpApiEndpoint.post("primary", "/instances/:id/domains/:hostname/primary", {
    params: { ...instance, hostname: CliDomainHostname },
    query: { path: Schema.optionalKey(CliDomainPath) },
    success: CliDomain,
  }).middleware(CliChanges)
) {}

/**
 * An instance's ports, by its ID, for a kind that has ports of its own: a
 * game server's and an App's. One to change or remove is named as
 * `CliPortName` says.
 */
export class CliPortsApi extends HttpApiGroup.make("ports").add(
  HttpApiEndpoint.get("list", "/instances/:id/ports", {
    params: instance,
    success: CliPorts,
  }),
  HttpApiEndpoint.post("add", "/instances/:id/ports", {
    params: instance,
    payload: CliPortRequest,
    success: CliPortChange,
  }).middleware(CliChanges),
  HttpApiEndpoint.patch("update", "/instances/:id/ports/:port", {
    params: { ...instance, port: CliPortName },
    payload: CliPortUpdateRequest,
    success: CliPortChange,
  }).middleware(CliChanges),
  HttpApiEndpoint.delete("remove", "/instances/:id/ports/:port", {
    params: { ...instance, port: CliPortName },
    success: CliPortChange,
  }).middleware(CliChanges)
) {}

/**
 * Volumes, by the ID of the Relay they're on, or of an App, for the volumes
 * it uses and only what of them that App's readers may see. One is named as
 * `CliVolumeName` says. Each change is a Relay's, as its Volumes page makes
 * it; what an App mounts is changed through its mounts.
 */
export class CliVolumesApi extends HttpApiGroup.make("volumes").add(
  HttpApiEndpoint.get("list", "/instances/:id/volumes", {
    params: instance,
    success: CliVolumes,
  }),
  HttpApiEndpoint.get("info", "/instances/:id/volumes/:volume", {
    params: { ...instance, volume: CliVolumeName },
    success: CliVolumeInfo,
  }),
  HttpApiEndpoint.post("create", "/instances/:id/volumes", {
    params: instance,
    payload: CliVolumeRequest,
    success: CliVolumeSaved,
  }).middleware(CliChanges),
  HttpApiEndpoint.patch("rename", "/instances/:id/volumes/:volume", {
    params: { ...instance, volume: CliVolumeName },
    payload: CliVolumeRequest,
    success: CliVolumeSaved,
  }).middleware(CliChanges),
  HttpApiEndpoint.delete("delete", "/instances/:id/volumes/:volume", {
    params: { ...instance, volume: CliVolumeName },
    payload: CliDeleteRequest,
    success: CliDeleted,
  }).middleware(CliChanges)
) {}

/**
 * What an App mounts, by its ID: its settings' mounts, which change one at a
 * time as its page changes them, and what its Compose file mounts itself,
 * which is changed in the file. One to change or remove is named as
 * `CliMountName` says. A change applies when the App next deploys.
 */
export class CliMountsApi extends HttpApiGroup.make("mounts").add(
  HttpApiEndpoint.get("list", "/instances/:id/mounts", {
    params: instance,
    success: CliMounts,
  }),
  HttpApiEndpoint.post("add", "/instances/:id/mounts", {
    params: instance,
    payload: CliMountRequest,
    success: CliMountChange,
  }).middleware(CliChanges),
  HttpApiEndpoint.patch("update", "/instances/:id/mounts", {
    params: instance,
    query: CliMountName,
    payload: CliMountUpdateRequest,
    success: CliMountChange,
  }).middleware(CliChanges),
  HttpApiEndpoint.delete("remove", "/instances/:id/mounts", {
    params: instance,
    query: CliMountName,
    success: CliMountChange,
  }).middleware(CliChanges)
) {}

/**
 * Groups of game servers, Apps and databases, by the group's ID; members
 * by their instance IDs alone, as Hearth finds each one's kind and Relay.
 * Changes are a group page's: each answers with the group after it.
 */
export class CliGroupsApi extends HttpApiGroup.make("groups").add(
  HttpApiEndpoint.get("list", "/groups", { success: CliGroups }),
  HttpApiEndpoint.get("info", "/groups/:id", {
    params: instance,
    success: CliGroupInfo,
  }),
  HttpApiEndpoint.post("create", "/groups", {
    payload: CliGroupCreateRequest,
    success: CliGroupInfo,
  }).middleware(CliChanges),
  HttpApiEndpoint.post("add", "/groups/:id/members", {
    params: instance,
    payload: CliGroupMembersRequest,
    success: CliGroupInfo,
  }).middleware(CliChanges),
  HttpApiEndpoint.delete("remove", "/groups/:id/members/:instanceId", {
    params: { ...instance, instanceId: InstanceId },
    success: CliGroupMemberRemoved,
  }).middleware(CliChanges),
  HttpApiEndpoint.post("split", "/groups/:id/split", {
    params: instance,
    payload: CliGroupSplitRequest,
    success: CliGroupSplit,
  }).middleware(CliChanges),
  HttpApiEndpoint.post("rename", "/groups/:id/rename", {
    params: instance,
    payload: CliGroupRenameRequest,
    success: CliGroupRenamed,
  }).middleware(CliChanges),
  HttpApiEndpoint.delete("delete", "/groups/:id", {
    params: instance,
    payload: CliGroupDeleteRequest,
    success: CliGroupDeleted,
  }).middleware(CliChanges)
) {}

export class CliVariablesApi extends HttpApiGroup.make("variables").add(
  HttpApiEndpoint.get("list", "/variables", { success: CliSavedVariables })
) {}

export class CliApi extends HttpApi.make("kiln-cli")
  .add(CliAccountApi)
  .add(CliRelaysApi)
  .add(CliInstancesApi)
  .add(CliMigrationsApi)
  .add(CliServersApi)
  .add(CliBricksApi)
  .add(CliSourcesApi)
  .add(CliRegistriesApi)
  .add(CliAppsApi)
  .add(CliDatabasesApi)
  .add(CliLogsApi)
  .add(CliFilesApi)
  .add(CliBackupsApi)
  .add(CliActivityApi)
  .add(CliDomainsApi)
  .add(CliPortsApi)
  .add(CliVolumesApi)
  .add(CliMountsApi)
  .add(CliGroupsApi)
  .add(CliVariablesApi)
  .middleware(CliAuthentication)
  .middleware(CliRequests)
  .prefix("/api/cli/v2") {}

/**
 * The header on every answer of a release build of Hearth's CLI API, naming
 * the Kiln version it runs. A CLI of another version names both when a
 * request fails, as one Kiln's CLI may not speak another's API.
 */
export const kilnVersionHeader = "kiln-version"
