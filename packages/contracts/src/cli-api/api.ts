import { Effect, Schema } from "effect"
import {
  HttpApi,
  HttpApiEndpoint,
  HttpApiGroup,
  HttpApiSchema,
} from "effect/http-api"

import { InstanceId } from "../instance-id.js"
import {
  CliActivity,
  CliBackupTargets,
  CliBackups,
  CliDirectory,
  CliFile,
  CliFilePath,
  CliInstanceInfo,
  CliInstances,
  CliListKind,
  CliLogEvent,
  CliLogs,
  CliRelayInfo,
  CliRelays,
  CliSftp,
  CliWhoami,
} from "./schemas.js"
import { CliAuthentication, CliRequests } from "./security.js"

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

export class CliAccountApi extends HttpApiGroup.make("account").add(
  HttpApiEndpoint.get("whoami", "/whoami", { success: CliWhoami })
) {}

export class CliRelaysApi extends HttpApiGroup.make("relays").add(
  HttpApiEndpoint.get("list", "/relays", { success: CliRelays }),
  HttpApiEndpoint.get("info", "/relays/:relayId", {
    params: { relayId: InstanceId },
    success: CliRelayInfo,
  })
) {}

export class CliInstancesApi extends HttpApiGroup.make("instances").add(
  HttpApiEndpoint.get("list", "/instances", {
    query: {
      kind: Schema.optionalKey(CliListKind),
      relay: Schema.optionalKey(InstanceId),
    },
    success: CliInstances,
  }),
  HttpApiEndpoint.get("info", "/instances/:id", {
    params: instance,
    success: CliInstanceInfo,
  })
) {}

/** A game server's own: its SFTP. */
export class CliServersApi extends HttpApiGroup.make("servers").add(
  HttpApiEndpoint.get("sftp", "/instances/:id/sftp", {
    params: instance,
    success: CliSftp,
  })
) {}

export class CliLogsApi extends HttpApiGroup.make("logs").add(
  HttpApiEndpoint.get("history", "/instances/:id/logs", {
    params: instance,
    // The latest lines; a Relay keeps at most 5,000 of a console.
    query: { limit: limit(2_000, 5_000) },
    success: CliLogs,
  }),
  HttpApiEndpoint.get("stream", "/instances/:id/logs/stream", {
    params: instance,
    success: HttpApiSchema.StreamNdjson({ schema: CliLogEvent }),
  })
) {}

export class CliFilesApi extends HttpApiGroup.make("files").add(
  HttpApiEndpoint.get("list", "/instances/:id/files", {
    params: instance,
    query: {
      path: CliFilePath.pipe(Schema.withDecodingDefaultKey(Effect.succeed(""))),
      cursor: Schema.optionalKey(Schema.String.check(Schema.isUUID())),
    },
    success: CliDirectory,
  }),
  HttpApiEndpoint.get("read", "/instances/:id/files/content", {
    params: instance,
    query: { path: CliFilePath.check(Schema.isMinLength(1)) },
    success: CliFile,
  })
) {}

export class CliBackupsApi extends HttpApiGroup.make("backups").add(
  HttpApiEndpoint.get("list", "/backups", {
    // Newest first; Hearth reads them 50 to a page, one page after another.
    query: { limit: limit(50, 1_000) },
    success: CliBackups,
  }),
  HttpApiEndpoint.get("targets", "/backups/targets", {
    success: CliBackupTargets,
  })
) {}

export class CliActivityApi extends HttpApiGroup.make("activity").add(
  HttpApiEndpoint.get("list", "/activity", {
    // Newest first; Hearth reads at most 2,000 from each Relay.
    query: { limit: limit(100, 2_000) },
    success: CliActivity,
  })
) {}

export class CliApi extends HttpApi.make("kiln-cli")
  .add(CliAccountApi)
  .add(CliRelaysApi)
  .add(CliInstancesApi)
  .add(CliServersApi)
  .add(CliLogsApi)
  .add(CliFilesApi)
  .add(CliBackupsApi)
  .add(CliActivityApi)
  .middleware(CliAuthentication)
  .middleware(CliRequests)
  .prefix("/api/cli/v2") {}
