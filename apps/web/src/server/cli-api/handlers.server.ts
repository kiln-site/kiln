import { hearthRootEffect } from "@/effect/tunnel-https"
import {
  connectTunnelOperation,
  tunnelConnectionSchema,
} from "@/server/tunnels.server"
import { changeTags, listTags } from "@/server/tags.server"
import { invalidTag } from "@/server/tag-membership.server"
import { tagChange } from "@/lib/tags"
import { aliasNotice, savedVariables } from "@/server/value-catalog.server"
import { createHash, randomUUID } from "node:crypto"

import {
  CliApi,
  appTailscaleMemberId,
  CliBrickId,
  CliConflict,
  CliForbidden,
  CliInvalid,
  CliNotFound,
  CliRelayUnavailable,
  type CliMountSourceRequest,
  appEnvironmentVariables,
  appFileRootId,
  appVolumeFileRootId,
  DATABASE_BROWSER_MAX_QUERY_ROWS,
  databaseFileRootId,
  databaseQueryInputSchema,
  databaseQueryResultSchema,
  relayFileTransferMaxBytes,
  relayFileRootId,
  relaySubject,
  aNoun,
  brickInputRequired,
  brickInputSensitive,
  instanceNouns,
  describeHealthCheck,
  relaySaveFileInputSchema,
  writtenHealthCheck,
  ResourceKind,
  scopeType,
  instanceKind,
  CliVolumeId,
  type CliAppConfig,
  type CliBackupKind,
  type CliBackupRequest,
  type CliInstanceChange,
  type CliLogSelection,
  type RelayConsoleResource,
  type RelayConsoleStreamEvent,
} from "@workspace/contracts"
import { Channel, Effect, Layer, Option, Schema, Stream } from "effect"
import { HttpApiBuilder, HttpApiSchema } from "effect/http-api"
import { z } from "zod"

import {
  getBackupCatalogRecordEffect,
  listTargetBackupsEffect,
  type BackupCatalogRecord,
} from "@/effect/backups"
import {
  InstanceNotFoundError,
  locateInstanceEffect,
  type InstanceLocation,
} from "@/effect/instance-ids"
import type { NamedInstanceGroupMember } from "@/effect/instance-groups"
import { PermissionDeniedError, RelayUnavailableError } from "@/effect/errors"
import { promiseEffect } from "@/effect/promise"
import {
  isPlatformAdmin,
  isRelayCreator,
  requireRelayPermissionEffect,
} from "@/lib/access-control"
import type { InstancePort } from "@/lib/instance-verbs/kind.server"
import type {
  InstanceDeployAnswer,
  InstanceLimitsAnswer,
  InstancePortAnswer,
  InstancePowerAnswer,
} from "@/lib/instance-verbs/registry.server"
import { ResourceDeletionContinuesError } from "@/lib/resource-deletion.server"
import {
  runOperation,
  type Asker,
  type Operation,
} from "@/operations/operation"
import { listPersistedRelays } from "@/lib/relay-registry"
import {
  cancelMigration,
  findResourceMigrationEffect,
  type ResourceMigrationView,
} from "@/lib/resource-migrations.server"
import {
  createRegistryLoginSchema,
  updateRegistryLoginSchema,
} from "@/lib/registry-logins"
import { revokeCliCredentialOperation } from "@/server/account-access.server"
import { createAppFor } from "@/server/app-create.server"
import {
  readAppGitHubSource,
  saveGitHubSource,
  setAutoDeploy,
} from "@/server/app-deployments.server"
import {
  appBrickSettingValuesSchema,
  appConfigPatchSchema,
  changeAppBrickSettings,
  changeAppConfig,
  changeAppMounts,
  changedAppEnvironment,
  getAppBrickSettingsHandler,
  getAppConfigHandler,
} from "@/server/app-access"
import { createAppInputSchema } from "@/server/app-inputs.server"
import { containerPath } from "@/server/app-mounts.server"
import {
  downloadFileForCli,
  uploadFileForCli,
  type CliFileUpload,
} from "@/server/cli-file-transfer.server"
import { readAppStorage } from "@/server/app-storage.server"
import { appMountChangesSchema } from "@/lib/app-mount-changes"
import type { AppStorageMount } from "@/lib/app-storage"
import type { AuthenticatedUser } from "@/lib/auth-session"
import type { BackupRunsQuery } from "@/lib/backup-runs"
import { listLatestActivity } from "@/server/activity-data.server"
import {
  backUpTargets,
  downloadBackup,
  removeBackup,
  restoreDatabase,
  restoreInstance,
  restoreResource,
  syncBackups,
} from "@/server/backup-operations.server"
import { hearOfBackupsEffect } from "@/server/backup-runs.server"
import { appBackupTargetsNow } from "@/server/app-backups.server"
import { readBackupTargets } from "@/server/backup-targets.server"
import {
  getBackupRunForQueryHandler,
  getBackupRunsPageHandler,
} from "@/server/backups.server"
import {
  hearthCreateInstanceInputSchema,
  hearthUpdateInstanceStartupInputSchema,
} from "@/server/brick-inputs.server"
import {
  changeInstanceStartup,
  createGameServerFor,
  saveCustom,
} from "@/server/game-server-changes.server"
import { connectDatabase } from "@/server/database-connections.server"
import { createDatabaseFor } from "@/server/database-create.server"
import {
  importDatabase,
  importDatabaseInputSchema,
} from "@/server/database-dumps.server"
import { changeDatabaseData } from "@/server/database-data.server"
import { createDatabaseInputSchema } from "@/server/database-inputs.server"
import {
  changeFiles,
  saveFile,
  uploadFileFromUrl,
} from "@/server/file-changes.server"
import { sendConsoleCommand } from "@/server/game-server-console.server"
import {
  readConsoleHistory,
  readSftpConnection,
} from "@/server/game-server-reads.server"
import {
  getGitHubSourcesHandler,
  listGitHubRepositoriesHandler,
} from "@/server/github-sync.server"
import {
  installableBrickSource,
  installableBricksFor,
} from "@/server/installable-bricks.server"
import { createKilnFileAppInputSchema } from "@/server/kiln-file-inputs.server"
import {
  followAppKilnFile,
  unfollowAppKilnFile,
} from "@/server/kiln-file-follow.server"
import { createAppFromKilnFile } from "@/server/kiln-file-install.server"
import {
  deleteInstanceGroup,
  listInstanceGroupsForEffect,
} from "@/server/instance-group-access.server"
import {
  addInstanceGroupMembers,
  createManualInstanceGroup,
  readInstanceGroupViewEffect,
  removeInstanceGroupMember,
  renameInstanceGroup,
  splitInstanceGroup,
  type InstanceGroupView,
} from "@/server/instance-group-change.server"
import {
  cliAppImage,
  databaseConnections,
  deployedApp,
  locateReadableInstance,
  observeApp,
  readDatabaseConnections,
  readInstanceInfo,
  readInstanceList,
} from "@/server/instance-reads.server"
import {
  addInstancePort,
  deleteInstanceFor,
  instanceDeploy,
  instanceLimits,
  instancePower,
  instanceRename,
  readInstancePorts,
  removeInstancePort,
  updateInstancePort,
} from "@/server/instance-verbs.server"
import {
  addInstanceDomainFor,
  cliDomain,
  instanceDomains,
  primaryInstanceDomainFor,
  removeInstanceDomainFor,
  syncInstanceDomains,
  updateInstanceDomainFor,
} from "@/server/instance-domains.server"
import { checkCertificate } from "@/server/web-hostname-access.server"
import { requireBackupTargetPermission } from "@/server/backup-target-access.server"
import { openHearthRelayConsoleStream } from "@/server/relay-console-proxy"
import { isWatched, watchInstanceStatus } from "@/server/instance-watch.server"
import {
  cliLogLine,
  followedLog,
  type RelayLogEvent,
} from "@/server/cli-api/followed-log.server"
import { logFilter } from "@/server/cli-api/log-filter.server"
import { refuseFailedCreation } from "@/server/failed-creation.server"
import { mountRelayHostFilesOperation } from "@/server/relay-host-files.server"
import {
  RelayJoinFailure,
  relayJoinViewEffect,
  type RelayJoinView,
} from "@/server/relay-join.server"
import {
  changeRelayConnectionOperation,
  changeRelayConnectionSchema,
  confirmRelayJoinOperation,
  relayAdministration,
  renameRelayOperation,
  renameRelaySchema,
} from "@/server/relay-operations.server"
import {
  appVolumesFor,
  createVolume,
  deleteVolumeFor,
  relayVolumesFor,
  relayVolumeNamesFor,
  renameVolume,
} from "@/server/relay-volumes.server"
import {
  readRelayDirectoryPage,
  readRelayFile,
  readRelayOverviews,
  relayAddressDetails,
} from "@/server/relay-snapshots.server"
import { relayCapacityFor } from "@/server/relay-capacity.server"
import {
  appRegistryLoginsFor,
  createRegistryLogin,
  deleteRegistryLogin,
  listRegistryLoginsFor,
  updateRegistryLogin,
} from "@/server/registry-logins.server"
import { requestMove } from "@/server/resource-migrations.server"

import { cliRefusal, refusals } from "./errors.server"
import { cliPrincipal } from "./middleware.server"

// Each endpoint adapts the read or operation Hearth's pages use for the
// caller it authenticated: no permission check, Relay request or lane of
// its own (docs/cli-api.md).

const person = Effect.map(cliPrincipal, ({ user }) => user)

// The person, and how a Relay is told the CLI asked for them.
const asker = Effect.map(cliPrincipal, (principal): Asker => ({
  person: principal.user,
  subject: relaySubject(principal),
}))

const nounOf = (kind: InstanceLocation["kind"]) =>
  kind === "gateway" ? "gateway" : instanceNouns[kind]

// A verb this kind doesn't have, refused by name: the message is built from
// its noun as a sentence starts with it ("An App").
const lacks = (
  target: InstanceLocation,
  message: (subject: string) => string
) =>
  new CliInvalid({
    message: message(aNoun(nounOf(target.kind))),
    retryable: false,
  })

const located = (id: string) =>
  Effect.flatMap(person, (user) => locateReadableInstance(user, id))

// Who an operation runs for: the person, and the credential they asked
// through, which Hearth's audit and the Relay's record as the CLI's.
const caller = Effect.map(cliPrincipal, ({ credentialId, user }) => ({
  credentialId,
  user,
}))

// Runs the operation Hearth's pages run, for the caller.
const operationFor = <Input, Context, A, E, R>(
  definition: Operation<Input, Context, A, E, R>,
  input: Input
) => Effect.flatMap(caller, (who) => runOperation(definition, input, who))

// What a page's server function checks its input against, for a request
// the CLI API built from its own: anything it refuses is the request's.
const validated = <S extends z.ZodType>(schema: S, input: unknown) =>
  Effect.try({
    try: (): z.infer<S> => schema.parse(input),
    catch: (cause) =>
      new CliInvalid({
        message: "The request contains invalid input.",
        retryable: false,
        ...(cause instanceof z.ZodError
          ? {
              detail: cause.issues
                .map((issue) => issue.message)
                .join("; ")
                .slice(0, 240),
            }
          : {}),
      }),
  })

const account = HttpApiBuilder.group(CliApi, "account", (handlers) =>
  handlers
    .handle("whoami", () =>
      Effect.map(cliPrincipal, ({ credentialId, mode, user }) => ({
        credential: { id: credentialId, mode },
        user: { email: user.email, id: user.id, name: user.name },
      }))
    )
    // Only the credential that asks.
    .handle("revoke", () =>
      caller.pipe(
        Effect.flatMap((who) =>
          operationFor(revokeCliCredentialOperation, {
            credentialId: who.credentialId,
          })
        ),
        Effect.as({ revoked: true as const }),
        refusals
      )
    )
)

type RelayOverview = Awaited<ReturnType<typeof readRelayOverviews>>[number]

const relaySummary = ({ node, relay, status }: RelayOverview) => ({
  id: relay.id,
  name: relay.name,
  status,
  version: node?.version ?? relay.nodeVersion,
  platform: node?.platform ?? relay.nodePlatform,
  arch: node?.arch ?? relay.nodeArch,
})

// A Relay the caller can see; any other is not found, as one that doesn't
// exist is.
const visibleRelay = (relayId: string) =>
  Effect.gen(function* () {
    const user = yield* person
    const [overview] = yield* promiseEffect(() =>
      readRelayOverviews(user, relayId)
    )
    if (!overview) {
      return yield* new CliNotFound({
        message: "Relay not found.",
        retryable: false,
      })
    }
    return overview
  })

const addressOf = ({ hostname, port }: RelayOverview["relay"]) => ({
  hostname,
  port,
})

// A rename that failed once the Relay's new address was saved, which still
// stands: the Relay takes its new name itself, so can't while it's away.
const renameAfterMove = (
  cause: unknown,
  { hostname, port }: { readonly hostname: string; readonly port: number }
) => {
  const refusal = cliRefusal(cause)
  if (!refusal) return Effect.die(cause)
  const fields = {
    message: `Saved its address as ${hostname}:${port}, but couldn't rename it: ${refusal.message}`,
    retryable: refusal.retryable,
    ...(refusal.detail ? { detail: refusal.detail } : {}),
  }
  return Effect.fail(
    refusal._tag === "CliRelayUnavailable"
      ? new CliRelayUnavailable(fields)
      : new CliConflict(fields)
  )
}

// Someone who may add Relays, as joins are only theirs.
const relayAdder = Effect.flatMap(person, (user) =>
  isPlatformAdmin(user) || isRelayCreator(user)
    ? Effect.succeed(user)
    : Effect.fail(
        new CliForbidden({
          message:
            "Adding a Relay takes Relay creator or platform administrator access.",
          retryable: false,
        })
      )
)

// A join's refusals in Hearth's words, as its dialog shows them. One of
// someone else's is not found, as one that doesn't exist is.
const joinRefusals = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.catchIf(
    effect,
    (cause): cause is Extract<E, RelayJoinFailure> =>
      cause instanceof RelayJoinFailure,
    (cause) =>
      Effect.fail(
        cause.message === "Join not found"
          ? new CliNotFound({
              message:
                "No join of yours has that ID. Confirm it as whoever opened Add Relay in Hearth.",
              retryable: false,
            })
          : new CliConflict({ message: cause.message, retryable: false })
      )
  )

const cliJoin = (view: RelayJoinView) => {
  const announced = view.announcement
  return {
    id: view.id,
    state: view.state,
    expiresAt: view.expiresAt,
    relay: announced
      ? {
          fingerprint: announced.relayFingerprint,
          name: announced.defaultName,
          address: new URL(announced.controlEndpoint).host,
          build: announced.relayBuild,
          existing: announced.existingRelay,
          addressTakenBy: announced.addressTakenBy,
        }
      : null,
    pairedRelayId: view.pairedRelayId,
    error: view.error,
  }
}

// Which installation ID the Relay goes on with, as the Add Relay dialog
// chooses before anyone changes it: its own, when it has one other than
// this Kiln's, otherwise this Kiln's.
const joinInstallation = (view: RelayJoinView): "keep" | "use" => {
  const announced = view.announcement
  const reviewed = view.observedInstallation ?? announced?.installation
  const differs =
    reviewed?.id != null &&
    view.hearthInstallationId !== null &&
    reviewed.id !== view.hearthInstallationId
  const fixed =
    reviewed !== undefined &&
    (reviewed.fixed || announced?.installation.replace === false)
  if (differs && fixed) return "keep"
  return view.intent?.installation ?? (differs ? "keep" : "use")
}

const relays = HttpApiBuilder.group(CliApi, "relays", (handlers) =>
  handlers
    .handle("list", () =>
      person.pipe(
        Effect.flatMap((user) => promiseEffect(() => readRelayOverviews(user))),
        Effect.map((overviews) => ({ relays: overviews.map(relaySummary) })),
        refusals
      )
    )
    .handle("info", ({ params }) =>
      Effect.gen(function* () {
        const user = yield* person
        const overview = yield* visibleRelay(params.relayId)
        const { node } = overview
        const addresses = relayAddressDetails(overview.relay)
        const capacity =
          overview.status === "connected"
            ? yield* promiseEffect(() =>
                relayCapacityFor(user, params.relayId)
              ).pipe(
                Effect.tapError((cause) =>
                  Effect.logWarning(
                    "A Relay's capacity couldn't be read",
                    cause
                  )
                ),
                Effect.orElseSucceed(() => null)
              )
            : null
        return {
          relay: relaySummary(overview),
          address: addressOf(overview.relay),
          ...addresses,
          capacity,
          node: node
            ? {
                name: node.name,
                canProvisionServers: node.canProvisionInstances,
                cpuCores: node.cpu.cores,
                cpuLoadPercent: node.cpu.loadPercent,
                memory: {
                  totalBytes: node.memory.totalBytes,
                  usedBytes: node.memory.usedBytes,
                },
                storage: {
                  totalBytes: node.storage.totalBytes,
                  usedBytes: node.storage.usedBytes,
                },
                startedAt: node.startedAt,
                uptimeSeconds: node.uptimeSeconds,
              }
            : null,
        }
      }).pipe(refusals)
    )
    .handle("mountHostFiles", ({ params }) =>
      operationFor(mountRelayHostFilesOperation, {
        relayId: params.relayId,
      }).pipe(refusals)
    )
    // The Edit connection dialog's changes, its address first: a Relay
    // takes its new name itself, which it can't while Hearth reaches for it
    // where it no longer is.
    .handle("update", ({ params, payload }) =>
      Effect.gen(function* () {
        const before = (yield* visibleRelay(params.relayId)).relay
        const name = payload.name?.trim()
        const hostname = payload.hostname?.trim()
        const { port } = payload
        if (
          name === undefined &&
          hostname === undefined &&
          port === undefined
        ) {
          return yield* new CliInvalid({
            message: "Say what changes: a name, a hostname or a port.",
            retryable: false,
          })
        }
        // Only what was given goes in, so a change someone saved since
        // `before` was read stands. Both are checked before either is saved.
        const moved =
          (hostname !== undefined && hostname !== before.hostname) ||
          (port !== undefined && port !== before.port)
        const connection = moved
          ? yield* validated(changeRelayConnectionSchema, {
              id: before.id,
              ...(hostname !== undefined && { hostname }),
              ...(port !== undefined && { port }),
            })
          : null
        const rename =
          name !== undefined && name !== before.name
            ? yield* validated(renameRelaySchema, { name, relayId: before.id })
            : null
        // Nothing to change still takes what changing it would.
        if (!connection && !rename) {
          yield* relayAdministration(yield* person, before.id)
        }
        const saved = connection
          ? yield* operationFor(changeRelayConnectionOperation, connection)
          : null
        if (rename) {
          yield* operationFor(renameRelayOperation, rename).pipe(
            Effect.catch((cause) =>
              saved ? renameAfterMove(cause, saved) : Effect.fail(cause)
            )
          )
        }
        const after = yield* visibleRelay(params.relayId)
        return {
          relay: relaySummary(after),
          address: addressOf(after.relay),
          before: { name: before.name, address: addressOf(before) },
        }
      }).pipe(refusals)
    )
    .handle("join", ({ params }) =>
      relayAdder.pipe(
        Effect.flatMap((user) => relayJoinViewEffect(user.id, params.joinId)),
        Effect.map(cliJoin),
        joinRefusals,
        refusals
      )
    )
    // As the Add Relay button, for the Relay the caller checked: the
    // fingerprint its installer printed must be the answering Relay's, and
    // the announcement confirmed is the one that was checked.
    .handle("confirmJoin", ({ params, payload }) =>
      Effect.gen(function* () {
        const user = yield* relayAdder
        const view = yield* relayJoinViewEffect(user.id, params.joinId)
        const announced = view.announcement
        if (!announced) {
          return yield* new CliConflict({
            message:
              view.state === "waiting"
                ? "No Relay has answered this join yet. Run the installer with its link first."
                : "This join can't be confirmed any more.",
            retryable: view.state === "waiting",
          })
        }
        if (announced.relayFingerprint !== payload.fingerprint) {
          return yield* new CliConflict({
            message:
              "The Relay that answered this join has another fingerprint. Don't confirm it unless it's the one its installer printed.",
            retryable: false,
          })
        }
        const confirmed = yield* operationFor(confirmRelayJoinOperation, {
          envelopeDigest: announced.envelopeDigest,
          installation: joinInstallation(view),
          joinId: view.id,
          name: payload.name?.trim() || (view.intent?.name ?? null),
          uptimeChecks: view.intent?.uptimeChecks,
        })
        return cliJoin(confirmed)
      }).pipe(joinRefusals, refusals)
    )
)

// The instance a verb changes, as its operation is told to expect it: one
// whose ID the directory holds as another's by the time it runs is refused
// before anything changes.
const verbTarget = (id: string) =>
  Effect.map(located(id), (target) => ({
    id: target.id,
    kind: target.kind,
    relayId: target.relayId,
  }))

// A verb's instance, refused when its Relay failed to create it.
const changeTarget = (id: string) =>
  Effect.tap(verbTarget(id), refuseFailedCreation)

// A gateway's failure as the API's errors type theirs.
const gatewayFailureCodes = {
  busy: "CliConflict",
  conflict: "CliConflict",
  failed: "CliRelayUnavailable",
  forbidden: "CliForbidden",
  invalid: "CliInvalid",
  not_found: "CliNotFound",
  unavailable: "CliRelayUnavailable",
} as const

// What a verb's answer says of the instance, by its kind.
const changeOf = (
  id: string,
  answer: InstancePowerAnswer | InstanceDeployAnswer | InstanceLimitsAnswer
): CliInstanceChange => {
  switch (answer.kind) {
    case "server":
      return {
        kind: "server",
        id,
        name: answer.server.name,
        state: answer.server.observedState,
        desiredState: answer.server.desiredState,
      }
    case "app":
      return {
        kind: "app",
        id,
        name: answer.name,
        state: "app" in answer ? answer.app.observedState : null,
        desiredState: null,
      }
    case "database":
      return {
        kind: "database",
        id,
        name: answer.database.name,
        state: answer.database.observedState,
        desiredState: null,
      }
    case "gateway":
      return {
        kind: "gateway",
        id,
        name: answer.gateway.name,
        state: answer.gateway.observedState,
        desiredState: null,
      }
    case "tunnel":
      return {
        kind: "tunnel",
        id,
        name: answer.name,
        state: null,
        desiredState: null,
        gateways: answer.outcomes.map(({ failure, gatewayId, relayId }) => ({
          id: gatewayId,
          relayId,
          failure: failure
            ? {
                code: gatewayFailureCodes[failure.kind],
                message: failure.message,
                retryable: failure.retryable,
                requestId: failure.requestId,
              }
            : null,
        })),
      }
  }
}

// What a limits change saved: a game server's take effect when it next
// restarts, so they are its pending ones until then.
const limitsOf = (answer: InstanceLimitsAnswer) => {
  switch (answer.kind) {
    case "server":
      return { limits: answer.server.pendingLimits ?? answer.server.limits }
    case "database":
      return { limits: answer.database.limits }
    case "app":
      return { serviceLimits: answer.serviceLimits }
  }
}

const instances = HttpApiBuilder.group(CliApi, "instances", (handlers) =>
  handlers
    .handle("tags", () =>
      Effect.gen(function* () {
        const { tags } = yield* listTags(yield* person)
        return {
          tags: tags.map((t) => ({
            id: t.id,
            name: t.name,
            members: t.members.map((m) => m.instanceId),
          })),
        }
      }).pipe(refusals)
    )
    .handle("tag", ({ payload }) =>
      Effect.gen(function* () {
        const user = yield* person
        if (!isPlatformAdmin(user))
          return yield* new CliForbidden({
            message: "Only platform administrators can change tags.",
            retryable: false,
          })
        const { action, name, instances } = payload
        const tag =
          action === "create"
            ? undefined
            : (yield* listTags(user)).tags.find(
                (t) => t.name.toLowerCase() === name.trim().toLowerCase()
              )
        if (action !== "create" && !tag)
          return yield* invalidTag("Tag not found.")
        const input = tagChange.safeParse(
          tag
            ? {
                action: "assign",
                subjects: instances,
                add: action === "add" ? [tag.id] : [],
                remove: action === "remove" ? [tag.id] : [],
              }
            : { action, name }
        )
        if (!input.success)
          return yield* invalidTag(
            input.error.issues[0]?.message ?? "Invalid tag."
          )
        return yield* operationFor(changeTags, input.data)
      }).pipe(refusals)
    )
    .handle("list", ({ query }) =>
      Effect.gen(function* () {
        const user = yield* person
        const rows = yield* readInstanceList(user, {
          ...(query.kind ? { kind: query.kind } : {}),
          ...(query.relay ? { relayId: query.relay } : {}),
        })
        if (query.tag === undefined) return { instances: rows }
        const name = query.tag.trim().toLowerCase()
        const tag = (yield* listTags(user)).tags.find(
          (t) => t.name.toLowerCase() === name
        )
        const ids = new Set(tag ? tag.members.map((m) => m.instanceId) : [])
        return { instances: rows.filter((r) => ids.has(r.id)) }
      }).pipe(refusals)
    )
    .handle("tunnelCa", ({ params }) =>
      Effect.gen(function* () {
        const target = yield* located(params.id)
        if (target.kind !== "tunnel")
          return yield* lacks(target, (s) => s + " has no tunnel CA")
        const certificate = yield* hearthRootEffect()
        if (!certificate)
          return yield* new CliInvalid({
            message:
              "Connect the first private HTTPS App on this Hearth to create its root.",
            retryable: false,
          })
        return { certificate }
      }).pipe(refusals)
    )
    .handle("tunnelHttps", ({ params, payload }) =>
      Effect.gen(function* () {
        const target = yield* located(params.id)
        if (target.kind !== "tunnel")
          return yield* lacks(target, (s) => s + " cannot act as a tunnel")
        const app = yield* anApp(
          payload.appId,
          (s) => s + " cannot serve private HTTPS"
        )
        const [label, ...suffix] = payload.hostname.toLowerCase().split(".")
        const input = yield* validated(tunnelConnectionSchema, {
          tunnelId: target.id,
          relayId: app.relayId,
          connected: true,
          memberId: appTailscaleMemberId(app.appId, payload.service ?? "app"),
          httpsPort: payload.port,
          label,
          domain: suffix.join("."),
        })
        const view = yield* operationFor(connectTunnelOperation, input)
        const tunnel = view.tunnels.find((t) => t.id === target.id)
        return {
          hostname: payload.hostname.toLowerCase(),
          pending: !tunnel || Object.keys(tunnel.dnsPending).length > 0,
        }
      }).pipe(refusals)
    )
    .handle("info", ({ params, query }) =>
      asker.pipe(
        Effect.flatMap((who) =>
          readInstanceInfo(who, params.id, {
            details: query.details !== "skip",
          })
        ),
        refusals
      )
    )
    .handle("power", ({ params, payload }) =>
      Effect.gen(function* () {
        const target = yield* changeTarget(params.id)
        const answer = yield* operationFor(instancePower, {
          ...target,
          action: payload.action,
        })
        return changeOf(target.id, answer)
      }).pipe(refusals)
    )
    .handle("deploy", ({ params, payload }) =>
      Effect.gen(function* () {
        const target = yield* changeTarget(params.id)
        const answer = yield* operationFor(instanceDeploy, {
          ...target,
          ...(payload.noCache ? { noCache: true } : {}),
        })
        return changeOf(target.id, answer)
      }).pipe(refusals)
    )
    .handle("rename", ({ params, payload }) =>
      Effect.gen(function* () {
        const target = yield* changeTarget(params.id)
        const answer = yield* operationFor(instanceRename, {
          ...target,
          name: payload.name,
        })
        return {
          kind: answer.kind,
          id: target.id,
          name: answer.kind === "server" ? answer.server.name : answer.name,
        }
      }).pipe(refusals)
    )
    // A patch, as each kind's operation takes one: an App's is one
    // service's, which its operation asks to be named when it has several.
    .handle("limits", ({ params, payload }) =>
      Effect.gen(function* () {
        const target = yield* changeTarget(params.id)
        const { service, ...limits } = payload
        const answer = yield* operationFor(instanceLimits, {
          ...target,
          limits,
          ...(service === undefined ? {} : { service }),
        })
        return { ...changeOf(target.id, answer), ...limitsOf(answer) }
      }).pipe(refusals)
    )
    .handle("delete", ({ params, payload }) =>
      Effect.gen(function* () {
        const target = yield* verbTarget(params.id)
        const who = yield* caller
        return yield* promiseEffect(() =>
          deleteInstanceFor(who, {
            ...target,
            confirmation: payload.confirmation,
            password: payload.password,
            createBackup: payload.finalBackup,
            storageId: payload.finalBackup ? payload.storageId : null,
            volumeIds: [],
          })
        ).pipe(
          Effect.as({ deleted: true, continuing: false }),
          // One that outlasts Hearth's wait goes on in the background.
          Effect.catchIf(Schema.is(ResourceDeletionContinuesError), () =>
            Effect.succeed({ deleted: false, continuing: true })
          )
        )
      }).pipe(refusals)
    )
    .handle("watch", ({ params }) =>
      Effect.gen(function* () {
        const target = yield* located(params.id)
        if (!isWatched(target)) {
          return yield* lacks(
            target,
            (subject) =>
              `${subject} has no state of its own; watch one of its gateways`
          )
        }
        return yield* watchInstanceStatus(yield* person, target)
      }).pipe(refusals)
    )
)

// A move as the CLI follows it, its Relays named as they are now.
const migrationAnswer = (move: ResourceMigrationView) =>
  Effect.gen(function* () {
    if (move.kind === "volume" || move.mode !== "migrate") {
      return yield* new CliNotFound({
        message: "Move not found.",
        retryable: false,
      })
    }
    const names = new Map(
      (yield* promiseEffect(listPersistedRelays)).map((relay) => [
        relay.id,
        relay.name,
      ])
    )
    const side = (of: ResourceMigrationView["source"]) => ({
      id: of.id,
      name: of.name,
      relay: { id: of.relayId, name: names.get(of.relayId) ?? of.relayId },
    })
    return {
      id: move.id,
      kind: instanceKind(move.kind),
      state: move.state,
      step: move.step,
      part: move.part,
      parts: move.parts,
      receivedBytes: move.receivedBytes,
      totalBytes: move.totalBytes,
      source: side(move.source),
      destination: side(move.destination),
      error: move.error,
    }
  })

// One of the caller's moves, by its ID: another's is not found.
const migrationOf = (id: string) =>
  Effect.gen(function* () {
    const user = yield* person
    const move = yield* findResourceMigrationEffect(user.id, id)
    if (!move) {
      return yield* new CliNotFound({
        message: "Move not found.",
        retryable: false,
      })
    }
    return yield* migrationAnswer(move)
  })

// Starts the move the Move dialog starts, through the same durable
// operation, and answers it as it stands once started.
const migrations = HttpApiBuilder.group(CliApi, "migrations", (handlers) =>
  handlers
    .handle("move", ({ params, payload }) =>
      Effect.gen(function* () {
        const target = yield* located(params.id)
        const { kind, relayId } = target
        if (
          (kind !== "server" && kind !== "app" && kind !== "database") ||
          relayId === null
        ) {
          return yield* lacks(
            target,
            (subject) => `${subject} can't be moved to another Relay`
          )
        }
        yield* refuseFailedCreation(target)
        const started = yield* operationFor(requestMove, {
          writersStopped: payload.writersStopped,
          allowEmpty: payload.allowEmpty,
          id: target.id,
          kind: scopeType(kind),
          relayId,
          destinationRelayId: payload.relayId,
          name: payload.name,
        })
        return {
          ...(yield* migrationOf(started.id)),
          emptyCopy: started.emptyCopy,
          notes: started.notes,
        }
      }).pipe(refusals)
    )
    .handle("cancel", ({ params }) =>
      Effect.gen(function* () {
        const move = yield* migrationOf(params.migrationId)
        yield* operationFor(cancelMigration, { id: move.id }).pipe(
          Effect.catchTag("ResourceMigrationError", (error) =>
            Effect.fail(
              new CliConflict({ message: error.message, retryable: false })
            )
          )
        )
        return yield* migrationOf(move.id)
      }).pipe(refusals)
    )
    .handle("status", ({ params }) =>
      migrationOf(params.migrationId).pipe(refusals)
    )
)

// A Brick as a create takes it: the source of one of its kind the caller
// may create from, named by that or by its ID in their catalogs. An
// address none of theirs has is saved as their own custom Brick first, as
// Hearth's Brick picker does, which takes the permission that does: read
// by the Relay for a game server, by Hearth for an App. A database is only
// ever one of Kiln's own.
const brickSource = (kind: ResourceKind, reference: string, relayId: string) =>
  Effect.gen(function* () {
    const user = yield* person
    const visible = yield* promiseEffect(() =>
      installableBrickSource(user, kind, reference)
    )
    if (visible) return visible
    // Whatever isn't an ID is an address, however it is written.
    const address = !Schema.is(CliBrickId)(reference)
    if (kind === "database" || !address) {
      // An ID is said back; an address isn't, since a link can carry a
      // token of its own.
      const named = address ? "at that address" : reference
      return yield* new CliNotFound({
        message:
          kind === "database"
            ? `Kiln has no database Brick ${named}`
            : `None of your catalogs has a Brick ${named}`,
        retryable: false,
      })
    }
    const saved = yield* operationFor(saveCustom, {
      ...(kind === "server" ? { relayId } : {}),
      source: reference,
    })
    return saved.brick.source
  })

// A game server's own, refused by name for any other kind.
const gameServer = (id: string, lacking: (subject: string) => string) =>
  Effect.flatMap(located(id), (target) =>
    target.kind === "server"
      ? Effect.succeed({ id: target.id, relayId: target.relayId })
      : Effect.fail(lacks(target, lacking))
  )

// A game server to change, refused when its Relay failed to create it.
const changedGameServer = (id: string, lacking: (subject: string) => string) =>
  Effect.tap(gameServer(id, lacking), (server) =>
    refuseFailedCreation({ ...server, kind: "server" })
  )

const servers = HttpApiBuilder.group(CliApi, "servers", (handlers) =>
  handlers
    // Only a game server's files are served over SFTP.
    .handle("sftp", ({ params }) =>
      Effect.gen(function* () {
        const server = yield* gameServer(
          params.id,
          (subject) => `${subject}'s files aren't served over SFTP`
        )
        return yield* readSftpConnection(yield* asker, server)
      }).pipe(refusals)
    )
    .handle("create", ({ payload }) =>
      Effect.gen(function* () {
        const recipe = yield* brickSource(
          "server",
          payload.brick,
          payload.relayId
        )
        const input = yield* validated(hearthCreateInstanceInputSchema, {
          alias: payload.alias,
          idempotencyKey: payload.idempotencyKey,
          ...(payload.limits ? { limits: payload.limits } : {}),
          name: payload.name,
          recipe,
          relayId: payload.relayId,
          start: payload.start ?? true,
          variables: payload.variables ?? {},
        })
        const who = yield* caller
        const server = yield* promiseEffect(() =>
          createGameServerFor(who, input)
        )
        return {
          ...(yield* aliasNotice(who.user, server.id)),
          ...(server.tagWarning && { tagWarning: server.tagWarning }),
          id: server.id,
          name: server.name,
          relayId: payload.relayId,
          state: server.observedState,
        }
      }).pipe(refusals)
    )
    // The variables a request gives are merged into the ones the game
    // server has by its operation, which reads them under its lane; another
    // Brick starts from its own defaults plus what's given.
    .handle("startup", ({ params, payload }) =>
      Effect.gen(function* () {
        const server = yield* changedGameServer(
          params.id,
          (subject) => `${subject} has no startup of its own`
        )
        const recipe =
          payload.brick === undefined
            ? undefined
            : yield* brickSource("server", payload.brick, server.relayId)
        const input = yield* validated(hearthUpdateInstanceStartupInputSchema, {
          instanceId: server.id,
          ...(recipe !== undefined ? { recipe } : {}),
          relayId: server.relayId,
          start: payload.start ?? true,
          variables: payload.variables ?? {},
        })
        const instance = yield* operationFor(changeInstanceStartup, input)
        return {
          kind: "server" as const,
          id: server.id,
          name: instance.name,
          state: instance.observedState,
          desiredState: instance.desiredState,
        }
      }).pipe(refusals)
    )
    .handle("console", ({ params, payload }) =>
      Effect.gen(function* () {
        const server = yield* changedGameServer(
          params.id,
          (subject) => `${subject} has no console to send commands to`
        )
        const sent = yield* sendConsoleCommand(
          yield* asker,
          server,
          payload.command.trim()
        )
        return { command: sent.command }
      }).pipe(refusals)
    )
)

// What follows each kind's log: a game server's console, an App's or a
// database's output, a gateway's as its Relay calls it, a tunnel.
const consoleResource = (
  target: InstanceLocation
): RelayConsoleResource | null => {
  switch (target.kind) {
    case "server":
      return { id: target.id, kind: "instance" }
    case "app":
    case "database":
      return { id: target.id, kind: target.kind }
    case "gateway":
      return { id: target.id, kind: "tunnel" }
    case "tunnel":
    case "relay":
      return null
  }
}

const bricks = HttpApiBuilder.group(CliApi, "bricks", (handlers) =>
  handlers.handle("list", ({ query }) =>
    person.pipe(
      Effect.flatMap((user) =>
        promiseEffect(() => installableBricksFor(user, query.kind))
      ),
      Effect.map((listed) => ({
        bricks: listed.map(({ brick, inputs, kind }) => ({
          id: brick.metadata.id,
          source: brick.source,
          kind,
          name: brick.metadata.name,
          description: brick.metadata.summary,
          inputs: inputs.map((input) => ({
            key: input.key,
            label: input.label,
            type: input.type,
            required: input.optional !== true,
            ...(input.default === undefined ? {} : { default: input.default }),
            ...(input.options === undefined
              ? {}
              : { options: input.options.map(String) }),
          })),
        })),
      })),
      refusals
    )
  )
)

const sources = HttpApiBuilder.group(CliApi, "sources", (handlers) =>
  handlers
    .handle("list", () =>
      person.pipe(
        Effect.flatMap((user) =>
          promiseEffect(() => getGitHubSourcesHandler(user)).pipe(
            Effect.map(({ sources: listed }) => ({
              sources: listed.map(({ id, installation, ownerId }) => ({
                id,
                account: installation?.accountLogin ?? null,
                usable: installation !== null && !installation.suspended,
                // Whose it is, as a command that names no source picks.
                mine: ownerId === user.id,
              })),
            }))
          )
        ),
        refusals
      )
    )
    .handle("repositories", ({ params }) =>
      person.pipe(
        Effect.flatMap((user) =>
          promiseEffect(() =>
            listGitHubRepositoriesHandler(user, { connectionId: params.id })
          )
        ),
        Effect.map((repositories) => ({
          repositories: repositories.map((repository) => ({
            name: repository.fullName,
            defaultBranch: repository.defaultBranch,
            private: repository.private,
          })),
        })),
        refusals
      )
    )
)

// A saved login, by its ID, as the caller sees it.
const registryLoginOf = (id: string) =>
  person.pipe(
    Effect.flatMap(listRegistryLoginsFor),
    Effect.flatMap((logins) => {
      const login = logins.find((candidate) => candidate.id === id)
      return login
        ? Effect.succeed(login)
        : Effect.fail(
            new CliNotFound({
              message: "This registry login no longer exists.",
              retryable: false,
            })
          )
    })
  )

const registries = HttpApiBuilder.group(CliApi, "registries", (handlers) =>
  handlers
    .handle("list", () =>
      person.pipe(
        Effect.flatMap(listRegistryLoginsFor),
        Effect.map((logins) => ({
          logins: logins.map((login) => ({
            id: login.id,
            name: login.name,
            registry: login.registry,
            username: login.username,
            relays: login.allRelays ? ("all" as const) : login.relayIds,
            apps: login.appCount,
            canManage: login.canManage,
          })),
        })),
        refusals
      )
    )
    .handle("add", ({ payload }) =>
      validated(createRegistryLoginSchema, {
        ...payload,
        name: payload.name ?? payload.username.slice(0, 100),
      }).pipe(
        Effect.flatMap((input) => operationFor(createRegistryLogin, input)),
        refusals
      )
    )
    // What isn't sent is left out, to stay as it's saved when the change
    // takes its turn.
    .handle("update", ({ params, payload }) =>
      Effect.gen(function* () {
        const { id } = yield* registryLoginOf(params.id)
        const input = yield* validated(updateRegistryLoginSchema, {
          id,
          ...payload,
        })
        const { detached } = yield* operationFor(updateRegistryLogin, input)
        return { id, detachedApps: detached }
      }).pipe(refusals)
    )
    .handle("remove", ({ params }) =>
      Effect.gen(function* () {
        const { id } = yield* registryLoginOf(params.id)
        const { detached } = yield* operationFor(deleteRegistryLogin, { id })
        return { id, detachedApps: detached }
      }).pipe(refusals)
    )
)

// What the CLI is told of a source or a first deployment the App didn't
// get: a refusal in its own words, anything else only that it failed.
const failureFor = (failure: unknown, otherwise: string) =>
  failure === null ? null : (cliRefusal(failure)?.message ?? otherwise)

// An App's own, refused by name for any other kind.
const anApp = (id: string, lacking: (subject: string) => string) =>
  Effect.flatMap(located(id), (target) =>
    target.kind === "app"
      ? Effect.succeed({ appId: target.id, relayId: target.relayId })
      : Effect.fail(lacks(target, lacking))
  )

const noConfiguration = (subject: string) =>
  `${subject} has no configuration of an App's; only an App has one`

// The App's configuration as its page reads it for the caller.
const appConfigOf = (app: { appId: string; relayId: string }) =>
  Effect.flatMap(person, (user) =>
    promiseEffect(() => getAppConfigHandler(user, app))
  )

type AppConfigRead = Awaited<ReturnType<typeof getAppConfigHandler>>

// And its repository, and whether it runs a Compose file, its own or its
// repository's, which says its services' commands, checks and ports itself.
const appConfigShown = Effect.fnUntraced(function* (app: {
  appId: string
  relayId: string
}) {
  const user = yield* person
  const [{ read, registryLogins, source }, deployed] = yield* Effect.all(
    [
      promiseEffect(async () => {
        const read = await getAppConfigHandler(user, app)
        const [source, registryLogins] = await Promise.all([
          read.config.sourceType === "github"
            ? readAppGitHubSource(user, app)
            : null,
          // Only for those who may configure it, as its environment is.
          read.environmentHidden ? null : appRegistryLoginsFor(user, app),
        ])
        return { read, registryLogins, source }
      }),
      // The saved configuration stays readable when the Relay can't answer.
      observeApp(user, { id: app.appId, relayId: app.relayId }).pipe(
        Effect.flatMap(({ relayApp }) => deployedApp(relayApp, app.relayId)),
        Effect.timeout("5 seconds"),
        Effect.tapError((cause) =>
          Effect.logWarning("An App's deployment couldn't be read", cause)
        ),
        Effect.orElseSucceed(() => null)
      ),
    ],
    { concurrency: 2 }
  )
  return {
    ...read,
    deployed,
    registryLogins,
    source,
    runsCompose:
      read.config.sourceType === "compose" || source?.build === "compose",
  }
})

// What it runs, without its environment or the files it mounts, and of its
// Compose file and Dockerfile only how long each is.
const appConfigAnswer = ({
  brick,
  config,
  deployed,
  kilnFile,
  registryLogins,
  runsCompose,
  source,
}: AppConfigRead & {
  deployed: CliAppConfig["deployed"]
  registryLogins: CliAppConfig["registryLogins"]
  runsCompose: boolean
  source: CliAppConfig["source"]
}): CliAppConfig => ({
  deployed,
  sourceType: config.sourceType,
  source,
  image: cliAppImage(config.image)?.image ?? "",
  command: config.command,
  healthCheck: config.healthcheck
    ? describeHealthCheck(config.healthcheck)
    : null,
  ports: config.ports.map(({ containerPort, hostPort, protocol }) => ({
    hostPort,
    containerPort,
    protocol,
  })),
  composeLength: config.compose === "" ? null : config.compose.length,
  dockerfileLength: config.dockerfile === "" ? null : config.dockerfile.length,
  brick: brick ? { name: brick.name } : null,
  kilnFile: kilnFile
    ? {
        path: kilnFile.path,
        command: kilnFile.holds.includes("command"),
        healthCheck: kilnFile.holds.includes("healthcheck"),
        ports: kilnFile.ports,
      }
    : null,
  containerSettingsApply: !runsCompose,
  registryLogins:
    registryLogins?.map(({ id, name, registry }) => ({ id, name, registry })) ??
    null,
})

// Its variables by name, as the page shows them to those who manage it,
// and to no one else.
const appEnvironmentAnswer = ({
  config,
  environmentHidden,
  kilnFile,
}: AppConfigRead) =>
  environmentHidden
    ? Effect.fail(
        new CliForbidden({
          message:
            "Only those who can configure this App see its variables' names.",
          retryable: false,
        })
      )
    : Effect.succeed({
        variables: [...appEnvironmentVariables(config.environment).keys()].map(
          (name) => ({
            name,
            kilnFile: kilnFile?.environment.includes(name) ?? false,
          })
        ),
      })

const noBrick = (subject: string) =>
  `${subject} has no install answers of an App's; only an App has them`

// The questions of its Brick, as its page's Configure shows them: a
// sensitive answer isn't among what it reads.
const appBrickShown = (app: { appId: string; relayId: string }) =>
  Effect.flatMap(person, (user) =>
    promiseEffect(() => getAppBrickSettingsHandler(user, app))
  ).pipe(
    Effect.map(({ brick, settings }) => ({
      brick,
      settings: settings.map(({ input, lock, value }) => {
        const sensitive = brickInputSensitive(input)
        return {
          key: input.key,
          label: input.label,
          type: input.type,
          required: brickInputRequired(input),
          sensitive,
          lock,
          ...(input.help === undefined ? {} : { help: input.help }),
          ...(input.warning === undefined ? {} : { warning: input.warning }),
          ...(input.options === undefined || sensitive
            ? {}
            : { options: input.options.map(String) }),
          ...(value === undefined || sensitive ? {} : { value }),
        }
      }),
    }))
  )

const apps = HttpApiBuilder.group(CliApi, "apps", (handlers) =>
  handlers
    .handle("create", ({ payload }) =>
      Effect.gen(function* () {
        const { relayId } = payload
        const brick = yield* brickSource("app", payload.brick, relayId)
        const database =
          payload.database === undefined
            ? undefined
            : "id" in payload.database
              ? { id: payload.database.id, kind: "existing" as const }
              : {
                  brick: yield* brickSource(
                    "database",
                    payload.database.brick,
                    relayId
                  ),
                  kind: "new" as const,
                  ...(payload.database.name === undefined
                    ? {}
                    : { name: payload.database.name }),
                  ...(payload.database.variables === undefined
                    ? {}
                    : { variables: payload.database.variables }),
                }
        const source =
          payload.source === undefined
            ? undefined
            : "file" in payload.source
              ? { content: payload.source.file, kind: "file" as const }
              : {
                  kind: "repository" as const,
                  repository: payload.source.repository,
                  ...(payload.source.source === undefined
                    ? {}
                    : { connectionId: payload.source.source }),
                  ...(payload.source.branch === undefined
                    ? {}
                    : { branch: payload.source.branch }),
                  ...(payload.source.path === undefined
                    ? {}
                    : { path: payload.source.path }),
                  ...(payload.source.autoDeploy === undefined
                    ? {}
                    : { autoDeploy: payload.source.autoDeploy }),
                }
        const input = yield* validated(createAppInputSchema, {
          references: payload.references,
          sharedVariables: payload.sharedVariables,
          registryLogins: payload.registryLogins,
          alias: payload.alias,
          brick,
          ...(database ? { database } : {}),
          deploy: payload.deploy,
          idempotencyKey: payload.idempotencyKey,
          name: payload.name,
          relayId,
          ...(source ? { source } : {}),
          ...(payload.variables ? { variables: payload.variables } : {}),
        })
        const who = yield* caller
        const created = yield* promiseEffect(() => createAppFor(who, input))
        return {
          ...(yield* aliasNotice(who.user, created.id)),
          ...(created.tagWarning && { tagWarning: created.tagWarning }),
          id: created.id,
          name: input.name,
          relayId: created.relayId,
          state: created.observedState,
          databaseId: created.databaseId,
          databases:
            created.databaseId === null
              ? []
              : [
                  {
                    id: created.databaseId,
                    key: null,
                    made: database?.kind === "new",
                  },
                ],
          volumes: created.volumes,
          groupId: null,
          routes: [],
          deployError: failureFor(
            created.deployFailure,
            "Its first deployment could not be asked for."
          ),
          groupError: null,
          routeError: null,
          sourceError: failureFor(
            created.sourceFailure,
            "Its source could not be saved."
          ),
        }
      }).pipe(refusals)
    )
    // Its Kiln file says what a Brick and its answers would: read as the
    // caller, it makes the App, and its source is saved as any App's is.
    .handle("createFromKilnFile", ({ payload }) =>
      Effect.gen(function* () {
        const input = yield* validated(createKilnFileAppInputSchema, {
          references: payload.references,
          variables: payload.sharedVariables,
          registryLogins: payload.registryLogins,
          alias: payload.alias,
          ...(payload.autoDeploy === undefined
            ? {}
            : { autoDeploy: payload.autoDeploy }),
          ...(payload.branch === undefined ? {} : { branch: payload.branch }),
          ...(payload.source === undefined
            ? {}
            : { connectionId: payload.source }),
          ...(payload.databases === undefined
            ? {}
            : { databases: payload.databases }),
          deploy: payload.deploy,
          ...(payload.group === undefined ? {} : { group: payload.group }),
          idempotencyKey: payload.idempotencyKey,
          mode: payload.mode,
          name: payload.name,
          relayId: payload.relayId,
          repository: payload.repository,
        })
        const who = yield* caller
        const created = yield* promiseEffect(() =>
          createAppFromKilnFile(who, input)
        )
        return {
          ...(yield* aliasNotice(who.user, created.id)),
          ...(created.tagWarning && { tagWarning: created.tagWarning }),
          id: created.id,
          name: input.name,
          relayId: created.relayId,
          state: created.observedState,
          // The first its file names, as an App from a Brick has one.
          databaseId: created.databases[0]?.id ?? null,
          databases: created.databases,
          volumes: created.volumes,
          groupId: created.groupId,
          routes: created.routes,
          // Asked for as its source is saved.
          deployError: null,
          groupError: failureFor(
            created.groupFailure,
            "It could not be put in a group."
          ),
          routeError: failureFor(
            created.routeFailure,
            "Its routes could not be saved."
          ),
          sourceError: failureFor(
            created.sourceFailure,
            "Its source could not be saved."
          ),
        }
      }).pipe(refusals)
    )
    // Only an App deploys from a repository.
    .handle("source", ({ params, payload }) =>
      Effect.gen(function* () {
        const app = yield* anApp(
          params.id,
          (subject) => `${subject} has no source to deploy from`
        )
        return yield* operationFor(setAutoDeploy, {
          ...app,
          autoDeploy: payload.autoDeploy,
        })
      }).pipe(refusals)
    )
    // What the Source dialog saves, with what it would show left out.
    .handle("saveSource", ({ params, payload }) =>
      Effect.gen(function* () {
        const app = yield* anApp(
          params.id,
          (subject) => `${subject} has no source to deploy from`
        )
        const { queued, source } = yield* operationFor(saveGitHubSource, {
          ...app,
          deploy: payload.deploy,
          repository: payload.repository,
          ...(payload.source === undefined
            ? {}
            : { connectionId: payload.source }),
          ...(payload.branch === undefined ? {} : { branch: payload.branch }),
          ...(payload.build === undefined ? {} : { build: payload.build }),
          ...(payload.path === undefined ? {} : { path: payload.path }),
          ...(payload.autoDeploy === undefined
            ? {}
            : { autoDeploy: payload.autoDeploy }),
        })
        return {
          repository: source.repository,
          branch: source.branch,
          build: source.build,
          path: source.path,
          autoDeploy: source.autoDeploy,
          deployQueued: queued,
        }
      }).pipe(refusals)
    )
    .handle("config", ({ params }) =>
      anApp(params.id, noConfiguration).pipe(
        Effect.flatMap(appConfigShown),
        Effect.map(appConfigAnswer),
        refusals
      )
    )
    // What the Source dialog and the editors save, as one patch of
    // `app.config.update`. Its ports are the ports group's.
    .handle("configure", ({ params, payload }) =>
      Effect.gen(function* () {
        const app = yield* anApp(params.id, noConfiguration)
        const { runs } = payload
        const config = yield* validated(appConfigPatchSchema, {
          ...(runs === undefined
            ? {}
            : "image" in runs
              ? { image: runs.image, sourceType: "image" }
              : "compose" in runs
                ? { compose: runs.compose, sourceType: "compose" }
                : { dockerfile: runs.dockerfile, sourceType: "dockerfile" }),
          ...(payload.command === undefined
            ? {}
            : { command: payload.command }),
          ...(payload.healthCheck === undefined
            ? {}
            : {
                healthcheck:
                  payload.healthCheck === null
                    ? undefined
                    : writtenHealthCheck(payload.healthCheck),
              }),
        })
        // A health check removed is named as one left undefined, which the
        // save spreads over the one saved.
        yield* operationFor(changeAppConfig, {
          ...app,
          config,
          registryLogins: payload.registryLogins,
        })
        return appConfigAnswer(yield* appConfigShown(app))
      }).pipe(refusals)
    )
    .handle("environment", ({ params }) =>
      anApp(
        params.id,
        (subject) => `${subject} has no environment of its own`
      ).pipe(
        Effect.flatMap(appConfigOf),
        Effect.flatMap(appEnvironmentAnswer),
        refusals
      )
    )
    // Changed by name in the environment saved when its lane is held, so a
    // variable someone saved meanwhile stays. One that would change nothing
    // runs nothing: nothing is saved, asked of its Relay or recorded.
    .handle("changeEnvironment", ({ params, payload }) =>
      Effect.gen(function* () {
        const app = yield* anApp(
          params.id,
          (subject) => `${subject} has no environment of its own`
        )
        const variables = { set: payload.set, unset: payload.unset }
        const read = yield* appConfigOf(app)
        // Only to those who may configure it, as its names are.
        yield* appEnvironmentAnswer(read)
        const planned = yield* Effect.try({
          try: () => changedAppEnvironment(read.config.environment, variables),
          catch: (cause) => cause,
        })
        const changed =
          planned.set.length === 0 && planned.removed.length === 0
            ? planned
            : (yield* operationFor(changeAppConfig, {
                ...app,
                config: {},
                variables,
              })).variables
        return {
          ...(yield* appEnvironmentAnswer(
            changed === planned ? read : yield* appConfigOf(app)
          )),
          set: changed?.set ?? [],
          unchanged: changed?.unchanged ?? [],
          removed: changed?.removed ?? [],
          notSet: changed?.notSet ?? [],
        }
      }).pipe(refusals)
    )
    .handle("brick", ({ params }) =>
      anApp(params.id, noBrick).pipe(Effect.flatMap(appBrickShown), refusals)
    )
    // What its page's Configure saves. A value is text here, read as its
    // input holds it when it is saved.
    .handle("configureBrick", ({ params, payload }) =>
      Effect.gen(function* () {
        const app = yield* anApp(params.id, noBrick)
        const settings = yield* validated(appBrickSettingValuesSchema, {
          ...Object.fromEntries(
            payload.set.map(({ key, value }) => [key, value])
          ),
          ...Object.fromEntries(payload.unset.map((key) => [key, null])),
        })
        const { image, variables } = yield* operationFor(
          changeAppBrickSettings,
          { ...app, settings }
        )
        return {
          ...(yield* appBrickShown(app)),
          changed: image || variables > 0,
        }
      }).pipe(refusals)
    )
    // As its page's Follow does: the deployment that reads the file is
    // asked for too, and one that couldn't be is said, the App following
    // either way.
    .handle("followKilnFile", ({ params }) =>
      Effect.gen(function* () {
        const app = yield* anApp(
          params.id,
          (subject) => `${subject} has no Kiln file to follow`
        )
        const who = yield* caller
        const followed = yield* promiseEffect(() => followAppKilnFile(who, app))
        return {
          following: true,
          changed: true,
          path: followed.path,
          deployError: failureFor(
            followed.deployFailure,
            "Its deployment could not be asked for."
          ),
        }
      }).pipe(refusals)
    )
    .handle("unfollowKilnFile", ({ params }) =>
      Effect.gen(function* () {
        const app = yield* anApp(
          params.id,
          (subject) => `${subject} has no Kiln file to follow`
        )
        const who = yield* caller
        const { changed } = yield* promiseEffect(() =>
          unfollowAppKilnFile(who, app)
        )
        return { following: false, changed, path: null, deployError: null }
      }).pipe(refusals)
    )
)

// A database, by its ID: its connections are its own, and anything else is
// connected from a database's side. Another kind is refused saying `why`.
const databaseOf = (id: string, why = "connect it from the database's side") =>
  Effect.flatMap(located(id), (target) =>
    target.kind === "database"
      ? Effect.succeed({ id: target.id, relayId: target.relayId })
      : Effect.fail(
          lacks(target, (subject) => `${subject} isn't a database; ${why}`)
        )
  )

// What connects to a database, by its ID: a game server, an App or
// another database on the database's Relay. Connecting it to itself is
// refused by the operation.
const memberOf = (database: { relayId: string }, id: string) =>
  Effect.gen(function* () {
    const target = yield* located(id)
    if (
      target.kind !== "server" &&
      target.kind !== "app" &&
      target.kind !== "database"
    ) {
      return yield* lacks(
        target,
        (subject) => `${subject} can't connect to a database`
      )
    }
    if (target.relayId !== database.relayId) {
      return yield* lacks(
        target,
        (subject) =>
          `${subject} on another Relay can't connect to this database`
      )
    }
    return { id: target.id, kind: scopeType(target.kind) }
  })

// Connects a member to the database or disconnects it, as its Network page
// does, and answers with its connections after, as the Relay answered the
// change and as the person may see them: naming them can't fail a change
// already made.
const connection = (
  params: { readonly id: string; readonly memberId: string },
  connected: boolean
) =>
  Effect.gen(function* () {
    const database = yield* databaseOf(params.id)
    const member = yield* memberOf(database, params.memberId)
    const changed = yield* operationFor(connectDatabase, {
      connected,
      databaseId: database.id,
      member,
      relayId: database.relayId,
    })
    return yield* databaseConnections(database, changed)
  }).pipe(refusals)

// The checksum covers the dump the database will read. Only a clean end
// (including gzip's trailer) and a matching Relay receipt allow an import.
function dumpUpload(
  payload: Stream.Stream<Uint8Array, unknown>,
  gzip: boolean
) {
  const hash = createHash("sha256")
  let size = 0
  let sha256: string | undefined
  let invalid: CliInvalid | undefined
  const bytes = gzip
    ? payload.pipe(
        // The web transform needs an ArrayBuffer-backed view. Reuse
        // ordinary request chunks and copy only a shared buffer.
        Stream.map((chunk) =>
          chunk.buffer instanceof ArrayBuffer
            ? new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength)
            : new Uint8Array(chunk)
        ),
        Stream.pipeThroughChannelOrFail(
          Channel.fromTransformStream({
            evaluate: () => new DecompressionStream("gzip"),
            onError: () =>
              new CliInvalid({
                message: "The compressed dump is incomplete or corrupt.",
                retryable: false,
              }),
          })
        )
      )
    : payload
  // A transform starts its writer when opened. Defer opening it until
  // the pass-through pulls the body, after it has checked the capability.
  const stream = Stream.unwrap(Effect.succeed(bytes)).pipe(
    Stream.tap((chunk) => {
      size += chunk.byteLength
      if (size > relayFileTransferMaxBytes) {
        return Effect.fail(
          new CliInvalid({
            message: "The dump exceeds the Relay's 20 GiB transfer limit.",
            retryable: false,
          })
        )
      }
      hash.update(chunk)
      return Effect.void
    }),
    Stream.onEnd(
      Effect.sync(() => {
        sha256 = hash.digest("hex")
      })
    ),
    // The pass-through sees a broken body as a lost connection. Keep the
    // actual refusal so it isn't reported as a busy or unreachable Relay.
    Stream.tapError((cause) =>
      Effect.sync(() => {
        if (cause instanceof CliInvalid) invalid = cause
      })
    )
  )
  const verify = (answer: CliFileUpload, path: string) => {
    if (invalid) return Effect.fail(invalid)
    if (!answer.ok && answer.status === 413) {
      return Effect.fail(
        new CliInvalid({
          message:
            "HTTP 413 while uploading the uncompressed dump to the Relay. Check the upload limit between Hearth and the Relay. Nothing was imported.",
          retryable: false,
        })
      )
    }
    if (!answer.ok) return transferRefused(answer)
    if (
      size === 0 ||
      answer.path !== path ||
      answer.size !== size ||
      answer.sha256 !== sha256
    ) {
      return Effect.fail(
        new CliInvalid({
          message:
            size === 0
              ? "The dump is empty. Nothing was imported."
              : "The Relay did not receive the complete dump. Nothing was imported.",
          retryable: false,
        })
      )
    }
    return Effect.succeed(answer)
  }
  return { stream, verify }
}

const databases = HttpApiBuilder.group(CliApi, "databases", (handlers) =>
  handlers
    .handle("connections", ({ params }) =>
      Effect.gen(function* () {
        const database = yield* databaseOf(params.id)
        return yield* readDatabaseConnections(yield* person, database)
      }).pipe(refusals)
    )
    .handle("connect", ({ params }) => connection(params, true))
    .handle("disconnect", ({ params }) => connection(params, false))
    // Uploaded as the page's import dialog uploads it, to the database's
    // dump folder under a name of its own, then run from there by the same
    // operation. The Relay removes it once it has run.
    .handle("import", ({ params, payload, request }) =>
      Effect.gen(function* () {
        const database = yield* databaseOf(
          params.id,
          "only a database imports a dump"
        )
        const principal = yield* cliPrincipal
        const input = yield* validated(importDatabaseInputSchema, {
          databaseId: database.id,
          fileName: `import-${randomUUID()}`,
          relayId: database.relayId,
        })
        // The upload belongs to the request: its scope ends it however
        // the request ends, the CLI hanging up included.
        const lifecycle = yield* Effect.acquireRelease(
          Effect.sync(() => new AbortController()),
          (controller) => Effect.sync(() => controller.abort())
        )
        // A refusal before the Relay reads it lets the request go.
        const dump = dumpUpload(
          payload,
          /^application\/gzip\s*(?:;|$)/iu.test(
            request.headers["content-type"]?.trim() ?? ""
          )
        )
        const body = yield* Effect.acquireRelease(
          Stream.toReadableStreamEffect(dump.stream, {
            strategy: { highWaterMark: 0 },
          }),
          (readable) =>
            readable.locked
              ? Effect.void
              : Effect.tryPromise(() => readable.cancel()).pipe(Effect.ignore)
        )
        // Nothing is imported until the import is asked for, so a Relay
        // that couldn't take the dump, offline or busy, is only busy:
        // the CLI tells that apart from an import that may have run.
        const uploaded = yield* Effect.gen(function* () {
          const answer = yield* promiseEffect(() =>
            uploadFileForCli({
              body,
              credentialId: principal.credentialId,
              path: input.fileName,
              relayId: input.relayId,
              rootId: databaseFileRootId(input.databaseId),
              signal: lifecycle.signal,
              user: principal.user,
            })
          )
          return yield* dump.verify(answer, input.fileName)
        }).pipe(
          // Not ready for the transfer, such as while it reconnects.
          Effect.catchIf(
            (cause): cause is RelayUnavailableError =>
              cause instanceof RelayUnavailableError &&
              cliRefusal(cause) === null,
            (cause) =>
              Effect.fail(
                new CliRelayUnavailable({
                  message: "Hearth could not reach the Relay.",
                  retryable: cause.retryable ?? true,
                })
              )
          ),
          refusals,
          Effect.mapError((refusal) =>
            refusal instanceof CliRelayUnavailable
              ? new CliConflict({
                  message: refusal.message,
                  retryable: refusal.retryable,
                  ...(refusal.detail === undefined
                    ? {}
                    : { detail: refusal.detail }),
                })
              : refusal
          )
        )
        yield* operationFor(importDatabase, input)
        return {
          id: database.id,
          bytes: uploaded.size,
          sha256: uploaded.sha256,
        }
      }).pipe(refusals)
    )
    // The viewer's console: the same operation, permission and audit, and
    // the database's own words when it refuses the SQL.
    .handle("query", ({ params, payload }) =>
      Effect.gen(function* () {
        const database = yield* databaseOf(
          params.id,
          "only a database runs SQL"
        )
        const request = yield* validated(databaseQueryInputSchema, {
          action: "query",
          maxRows: DATABASE_BROWSER_MAX_QUERY_ROWS,
          sql: payload.sql,
        })
        const answer = yield* operationFor(changeDatabaseData, {
          databaseId: database.id,
          readOnly: !payload.write,
          relayId: database.relayId,
          request,
        })
        const result = databaseQueryResultSchema.parse(answer)
        return {
          id: database.id,
          columns: result.columns,
          rows: result.rows,
          truncated: result.truncated,
          changes: result.changes,
          durationMs: result.durationMs,
        }
      }).pipe(refusals)
    )
    .handle("create", ({ payload }) =>
      Effect.gen(function* () {
        const brick = yield* brickSource(
          "database",
          payload.brick,
          payload.relayId
        )
        const input = yield* validated(createDatabaseInputSchema, {
          alias: payload.alias,
          brick,
          ...(payload.databaseName === undefined
            ? {}
            : { databaseName: payload.databaseName }),
          idempotencyKey: payload.idempotencyKey,
          name: payload.name,
          relayId: payload.relayId,
          ...(payload.username === undefined
            ? {}
            : { username: payload.username }),
          ...(payload.variables ? { variables: payload.variables } : {}),
        })
        const who = yield* caller
        const created = yield* promiseEffect(() =>
          createDatabaseFor(who, input)
        )
        return {
          ...(yield* aliasNotice(who.user, created.id)),
          ...(created.tagWarning && { tagWarning: created.tagWarning }),
          id: created.id,
          name: created.name,
          relayId: created.relayId,
          state: created.observedState,
        }
      }).pipe(refusals)
    )
)

// The most of a console a Relay keeps.
const MAX_RELAY_LOG_LINES = 5_000

// The log asked for, or the one the App's logs page shows first.
const logStream = Effect.fnUntraced(function* (
  target: InstanceLocation,
  selection: CliLogSelection
) {
  if (target.kind !== "app" || target.relayId === null) {
    if (selection.service === undefined && selection.source === undefined) {
      return undefined
    }
    return yield* lacks(target, (subject) => `${subject} has one log`)
  }
  if (selection.source === "deployment") return "deployment"
  const { relayApp } = yield* observeApp(yield* person, {
    id: target.id,
    relayId: target.relayId,
  })
  const app = relayApp && "containers" in relayApp ? relayApp : null
  const services = [
    ...new Set((app?.containers ?? []).map(({ service }) => service)),
  ].sort((left, right) => left.localeCompare(right))
  const named = selection.service
  if (named !== undefined) {
    if (services.length > 0 && !services.includes(named)) {
      return yield* new CliInvalid({
        message: `The App has no service ${named}; its services are ${services.join(", ")}`,
        retryable: false,
      })
    }
    return `service:${named}`
  }
  const first = services[0]
  return app?.deployment?.state === "running" || first === undefined
    ? "deployment"
    : `service:${first}`
})

// A log as its Relay streams it; closing the scope it is opened in unsubscribes.
const relayLogEvents = Effect.fnUntraced(function* (
  target: InstanceLocation,
  selection: CliLogSelection
) {
  const kind = consoleResource(target)
  if (!kind || target.relayId === null) {
    return yield* lacks(
      target,
      (subject) => `${subject} has no log of its own; follow a gateway's`
    )
  }
  const stream = yield* logStream(target, selection)
  const resource: RelayConsoleResource =
    stream === undefined ? kind : { ...kind, stream }
  const relayId = target.relayId
  const principal = yield* cliPrincipal
  const iterator = yield* Effect.acquireRelease(
    Effect.sync(() => {
      const lifecycle = new AbortController()
      const events = openHearthRelayConsoleStream({
        credentialId: principal.credentialId,
        relayId,
        resource,
        signal: lifecycle.signal,
        user: principal.user,
      })
      return { events, lifecycle }
    }),
    ({ lifecycle }) => Effect.sync(() => lifecycle.abort())
  ).pipe(Effect.map(({ events }) => events))
  // Its first event comes once the Relay has let the caller in, so a
  // refusal is answered as one rather than ending the stream.
  const first = yield* promiseEffect(() => iterator.next())
  const rest: AsyncIterable<RelayConsoleStreamEvent> = {
    [Symbol.asyncIterator]: () => iterator,
  }
  const events = Stream.fromIterable(first.done ? [] : [first.value]).pipe(
    Stream.concat(Stream.fromAsyncIterable(rest, (cause) => cause)),
    // Its readiness says nothing the CLI shows.
    Stream.filter((event): event is RelayLogEvent => event.type !== "ready")
  )
  return { events, stream }
})

const logs = HttpApiBuilder.group(CliApi, "logs", (handlers) =>
  handlers
    .handle("history", ({ params, query }) =>
      Effect.gen(function* () {
        const target = yield* located(params.id)
        const filter = logFilter(query)
        // A game server's Relay keeps its console's history to read.
        if (target.kind === "server") {
          yield* logStream(target, query)
          const history = yield* readConsoleHistory(
            yield* asker,
            target,
            filter.sparse ? MAX_RELAY_LOG_LINES : query.limit
          )
          const matching = history.lines.filter(filter.keeps)
          const lines = matching.slice(-query.limit)
          const oldest = history.lines[0]
          return {
            lines: lines.map(cliLogLine),
            truncated:
              lines.length < matching.length ||
              (history.truncated &&
                !(oldest !== undefined && filter.endsBefore(oldest))),
          }
        }
        // Any other log's latest lines are those it starts with when followed.
        const first = yield* Effect.scoped(
          Effect.flatMap(relayLogEvents(target, query), ({ events }) =>
            Stream.runHead(followedLog(events, query.limit, filter))
          )
        )
        return Option.match(first, {
          onNone: () => ({ lines: [], truncated: false }),
          onSome: (event) =>
            event.type === "line"
              ? { lines: [event.line], truncated: false }
              : { lines: event.lines, truncated: event.truncated },
        })
      }).pipe(refusals)
    )
    .handle("stream", ({ params, query }) =>
      Effect.gen(function* () {
        const target = yield* located(params.id)
        const { events, stream } = yield* relayLogEvents(target, query)
        return followedLog(events, query.limit, logFilter(query), {
          stream,
          after: query.after,
        })
      }).pipe(refusals)
    )
)

// Where each kind's files are, as file roots name them. A database has
// none to browse: its data is reached through its backups.
const fileRoot = (target: InstanceLocation) => {
  switch (target.kind) {
    case "server":
      return target.id
    case "app":
      return appFileRootId(target.id)
    default:
      return null
  }
}

const filesOf = (id: string) =>
  Effect.gen(function* () {
    const target = yield* located(id)
    if (target.kind === "database") {
      return yield* lacks(
        target,
        (subject) =>
          `${subject} has no files to browse; its data is reached through its backups`
      )
    }
    yield* refuseFailedCreation(target)
    const root = fileRoot(target)
    if (!root || target.relayId === null) {
      return yield* lacks(
        target,
        (subject) => `${subject} has no files of its own`
      )
    }
    return { relayId: target.relayId, root, within: "" }
  })

// One volume's files, among an App's or a Relay's, to read: an App's
// opens as that App's, for its readers' file permissions; a Relay's opens
// at its mountpoint in the Relay's own files, as its Volumes page opens
// it, for theirs. `within` is where that is in the files it opens in.
const volumeFilesOf = (
  id: string,
  name: string,
  options: { readonly changing?: boolean } = {}
) =>
  Effect.gen(function* () {
    // A Relay's volume opens in its host files: read-only here.
    if (options.changing && (yield* volumeHolder(id)).kind === "relay") {
      return yield* new CliInvalid({
        message:
          "A Relay's volume can't be changed from the CLI. Name it with an App that uses it.",
        retryable: false,
      })
    }
    const { filesAvailable, holder, relayId, volume } = yield* volumeAmong(
      id,
      name,
      options
    )
    // Only a Relay's readers are told where it's mounted.
    const mountpoint = holder === "relay" ? volume.mountpoint : ""
    if (!filesAvailable || mountpoint === null) {
      return yield* new CliConflict({
        message:
          "Its Relay can't read volumes' files: its host files aren't mounted.",
        retryable: false,
      })
    }
    if (holder === "relay") {
      return {
        relayId,
        root: relayFileRootId(relayId),
        within: mountpoint.replace(/^\/+/u, ""),
      }
    }
    if (volume.id === null) {
      return yield* new CliInvalid({
        message: "The Relay's own data volume isn't an App's. Name its Relay.",
        retryable: false,
      })
    }
    return { relayId, root: appVolumeFileRootId(id, volume.id), within: "" }
  })

// A path in a volume as its files are opened, and back.
const inside = (within: string, path: string) =>
  within === "" ? path : path === "" ? within : `${within}/${path}`
const outside = (within: string, path: string) => {
  if (within === "") return path
  const relative = path.replace(/^\/+/u, "")
  return relative === within
    ? ""
    : relative.startsWith(`${within}/`)
      ? relative.slice(within.length + 1)
      : relative
}

// Why the Relay didn't send or take a file, as the CLI's refusals say it.
const transferRefused = (refusal: { status: number; message: string }) => {
  const fields = { message: refusal.message, retryable: false }
  switch (refusal.status) {
    case 400:
      return Effect.fail(new CliInvalid(fields))
    case 401:
    case 403:
      return Effect.fail(new CliForbidden(fields))
    case 404:
      return Effect.fail(new CliNotFound(fields))
    case 429:
    case 503:
      return Effect.fail(
        new CliRelayUnavailable({ ...fields, retryable: true })
      )
    default:
      return Effect.die(
        new Error(`The Relay answered ${refusal.status}: ${refusal.message}`)
      )
  }
}

const readableFiles = (id: string, volume: string | undefined) =>
  volume === undefined ? filesOf(id) : volumeFilesOf(id, volume)

const changedFiles = (id: string, volume: string | undefined) =>
  volume === undefined
    ? filesOf(id)
    : volumeFilesOf(id, volume, { changing: true })

// A path to change without empty or `.` parts; never the files' top folder.
const changedPath = (path: string) => {
  const parts = path.split("/").filter((part) => part !== "" && part !== ".")
  return parts.length === 0
    ? Effect.fail(
        new CliInvalid({
          message:
            "Name a file or folder inside its files, not their top folder.",
          retryable: false,
        })
      )
    : Effect.succeed(parts.join("/"))
}

const files = HttpApiBuilder.group(CliApi, "files", (handlers) =>
  handlers
    .handle("list", ({ params, query }) =>
      Effect.gen(function* () {
        const { relayId, root, within } = yield* readableFiles(
          params.id,
          query.volume
        )
        const user = yield* person
        const page = yield* promiseEffect(() =>
          readRelayDirectoryPage(user, {
            ...(query.cursor ? { cursor: query.cursor } : {}),
            instanceId: root,
            path: inside(within, query.path),
            relayId,
          })
        )
        return {
          path: outside(within, page.directory),
          entries: page.entries.map((entry) => ({
            ...entry,
            path: outside(within, entry.path),
          })),
          cursor: page.cursor,
        }
      }).pipe(refusals)
    )
    .handle("read", ({ params, query }) =>
      Effect.gen(function* () {
        const { relayId, root, within } = yield* readableFiles(
          params.id,
          query.volume
        )
        const user = yield* person
        const file = yield* promiseEffect(() =>
          readRelayFile(user, {
            instanceId: root,
            path: inside(within, query.path),
            relayId,
          })
        )
        return {
          path: outside(within, file.path),
          content: file.content,
          encoding: file.encoding,
          size: file.size,
          modifiedAt: file.modifiedAt,
          readOnly: file.readOnly,
        }
      }).pipe(refusals)
    )
    .handle("download", ({ params, query }) =>
      Effect.gen(function* () {
        const { relayId, root, within } = yield* readableFiles(
          params.id,
          query.volume
        )
        const principal = yield* cliPrincipal
        // The download belongs to the request: its scope ends it however
        // the request ends, the CLI hanging up included.
        const lifecycle = yield* Effect.acquireRelease(
          Effect.sync(() => new AbortController()),
          (controller) => Effect.sync(() => controller.abort())
        )
        const answer = yield* promiseEffect(() =>
          downloadFileForCli({
            credentialId: principal.credentialId,
            path: inside(within, query.path),
            relayId,
            rootId: root,
            signal: lifecycle.signal,
            user: principal.user,
          })
        )
        if (!answer.ok) return yield* transferRefused(answer)
        return HttpApiSchema.withHeaders({
          body: Stream.fromReadableStream({
            evaluate: () => answer.body,
            onError: (cause) => cause,
          }).pipe(Stream.orDie),
          headers: { "x-kiln-size": answer.size },
        })
      }).pipe(refusals)
    )
    .handle("write", ({ params, payload }) =>
      Effect.gen(function* () {
        const { relayId, root } = yield* filesOf(params.id)
        const { content, expectedModifiedAt } = yield* validated(
          relaySaveFileInputSchema,
          {
            content: payload.content,
            expectedModifiedAt: payload.expectedModifiedAt,
          }
        )
        const file = yield* operationFor(saveFile, {
          content,
          ...(expectedModifiedAt ? { expectedModifiedAt } : {}),
          instanceId: root,
          path: payload.path,
          relayId,
        })
        return {
          path: file.path,
          size: file.size,
          modifiedAt: file.modifiedAt,
        }
      }).pipe(refusals)
    )
    .handle("uploadUrl", ({ params, payload }) =>
      Effect.gen(function* () {
        const { relayId, root } = yield* filesOf(params.id)
        const uploaded = yield* operationFor(uploadFileFromUrl, {
          instanceId: root,
          path: payload.path,
          relayId,
          url: payload.url,
        })
        return {
          path: uploaded.path,
          size: uploaded.size,
          sha256: uploaded.sha256,
          modifiedAt: uploaded.modifiedAt,
        }
      }).pipe(refusals)
    )
    .handle("delete", ({ params, payload }) =>
      Effect.gen(function* () {
        const { relayId, root } = yield* changedFiles(params.id, payload.volume)
        const paths = yield* Effect.forEach(payload.paths, changedPath)
        yield* operationFor(changeFiles, {
          instanceId: root,
          operation: "delete",
          paths,
          recursive: payload.recursive,
          relayId,
        })
        return { paths }
      }).pipe(refusals)
    )
    .handle("mkdir", ({ params, payload }) =>
      Effect.gen(function* () {
        const { relayId, root } = yield* changedFiles(params.id, payload.volume)
        const path = yield* changedPath(payload.path)
        yield* operationFor(changeFiles, {
          instanceId: root,
          operation: "mkdir",
          path,
          relayId,
        })
        return { path }
      }).pipe(refusals)
    )
    .handle("move", ({ params, payload }) =>
      Effect.gen(function* () {
        const { relayId, root } = yield* changedFiles(params.id, payload.volume)
        const from = yield* changedPath(payload.from)
        const to = yield* changedPath(payload.to)
        yield* operationFor(changeFiles, {
          destination: to,
          instanceId: root,
          operation: "rename",
          path: from,
          relayId,
        })
        return { from, to }
      }).pipe(refusals)
    )
)

type BackupRun = Awaited<
  ReturnType<typeof getBackupRunsPageHandler>
>["items"][number]

const backupSummary = (backup: BackupRun) => ({
  id: backup.id,
  name: backup.name,
  status: backup.status,
  targetKind: backup.targetKind,
  targetId: backup.targetId,
  relayId: backup.relayId,
  artifactKind: backup.artifactKind,
  backupMode: backup.backupMode,
  bytes: backup.bytes,
  createdAt: backup.createdAt,
  completedAt: backup.completedAt,
  reason: backup.reason,
  ...(backup.startedBy === null ? {} : { startedBy: backup.startedBy }),
  destinations: [
    ...new Set(
      backup.artifacts.map(({ storageId }) =>
        storageId ? ("s3" as const) : ("local" as const)
      )
    ),
  ],
  taskKind: backup.taskKind,
  taskStatus: backup.taskStatus,
  taskError: backup.taskError,
})

// What a backup of an ID backs up, as `GET /backups/targets` names them:
// a game server, a database, or for a Relay's ID its Kiln platform.
// Each is found only as the caller may see it, a Relay as its list shows
// Relays, so one they can't see answers just as an unknown ID. An App is
// backed up as its volumes, by `requestedTargets`.
const backupTarget = (id: string) =>
  Effect.gen(function* () {
    const where = yield* locateInstanceEffect(id)
    if (where.kind === "relay") {
      const user = yield* person
      const [visible] = yield* promiseEffect(() =>
        readRelayOverviews(user, where.id)
      )
      if (!visible) return yield* new InstanceNotFoundError({ id })
      return { id: where.id, kind: "platform" as const, relayId: where.id }
    }
    const target = yield* located(id)
    switch (target.kind) {
      case "server":
        return {
          id: target.id,
          kind: "instance" as const,
          relayId: target.relayId,
        }
      case "database":
        return {
          id: target.id,
          kind: "database" as const,
          relayId: target.relayId,
        }
      case "app":
        return yield* new CliInvalid({
          message:
            "That ID is an App's: back it up as app, each volume it uses.",
          retryable: false,
        })
      default:
        return yield* lacks(target, (subject) => `${subject} isn't backed up`)
    }
  })

// What each kind a backup request names is called.
const requestNouns = {
  app: "an App",
  database: "a database",
  platform: "a Relay's Kiln platform",
  server: "a game server",
  volume: "a volume",
} as const

// What a backup request backs up: the target of the kind it names, refused
// where its ID is another kind's. A volume is named among a Relay's or an
// App's volumes; an App is each volume it uses, as its scheduled backup
// would take them now.
const requestedTargets = (request: typeof CliBackupRequest.Type) =>
  Effect.gen(function* () {
    const refuse = (message: string) =>
      new CliInvalid({ message, retryable: false })
    if (request.volume !== undefined && request.kind !== "volume") {
      return yield* refuse("Only a volume's backup names a volume.")
    }
    if (
      request.consistency === "stopped" &&
      request.kind !== "volume" &&
      request.kind !== "app"
    ) {
      return yield* refuse(
        "Only volumes, and so Apps, are backed up with what uses them stopped."
      )
    }
    switch (request.kind) {
      case "volume": {
        if (request.volume === undefined) {
          return yield* refuse("Name the volume to back up.")
        }
        const { relayId, volume } = yield* volumeAmong(
          request.targetId,
          request.volume
        )
        if (volume.id === null) {
          return yield* refuse("The Relay's own data volume isn't backed up.")
        }
        return [{ id: volume.id, kind: "volume" as const, relayId }]
      }
      case "app": {
        const where = yield* locateInstanceEffect(request.targetId)
        if (where.kind === "relay") {
          // Not found, unless the caller may see the Relay.
          yield* backupTarget(request.targetId)
          return yield* refuse(
            "That ID is a Relay's: back up its Kiln platform as platform, or a volume on it as volume."
          )
        }
        const app = yield* located(request.targetId)
        if (app.kind !== "app") {
          return yield* lacks(
            app,
            (subject) => `${subject} isn't backed up as an App`
          )
        }
        const user = yield* person
        return yield* promiseEffect(() =>
          appBackupTargetsNow(user, { appId: app.id, relayId: app.relayId })
        )
      }
      default: {
        const target = yield* backupTarget(request.targetId)
        const asked =
          request.kind === "platform" ? request.kind : scopeType(request.kind)
        if (target.kind !== asked) {
          const is =
            target.kind === "platform" ? target.kind : instanceKind(target.kind)
          return yield* refuse(
            `That ID is ${requestNouns[is]}'s, not ${requestNouns[request.kind]}'s: back it up as ${is}.`
          )
        }
        return [target]
      }
    }
  })

// What a list of backups narrows to, as the Backups page filters it: one
// target's, as `backupTarget` names them, an App's volumes', one volume's
// among a Relay's or an App's, or every one of a kind. A volume's ID
// reaches among a Relay's the backups it left after it was deleted; a
// name, one it has now.
const backupsFilter = (query: {
  readonly instance?: string
  readonly kind?: typeof CliBackupKind.Type
  readonly volume?: string
}) =>
  Effect.gen(function* () {
    type Filter = Pick<BackupRunsQuery, "app" | "scope">
    const refuse = (message: string) =>
      new CliInvalid({ message, retryable: false })
    if (query.kind !== undefined) {
      if (query.instance !== undefined) {
        return yield* refuse(
          "A kind lists every backup of that kind. Name a kind or an ID, not both."
        )
      }
      if (query.volume !== undefined) {
        return yield* refuse(
          "Name the Relay or App the volume is on, by its ID, not a kind."
        )
      }
      const kind = query.kind
      return {
        scope: {
          kind:
            kind === "platform" || kind === "volume" ? kind : scopeType(kind),
        },
      } satisfies Filter
    }
    const id = query.instance
    if (id === undefined) {
      if (query.volume === undefined) return {} satisfies Filter
      return yield* refuse(
        "Name the Relay or App the volume is on, by its ID, before the volume."
      )
    }
    const wanted = query.volume
    if (wanted !== undefined) {
      const holder = yield* volumeHolder(id)
      // Among an App's, only what it uses.
      const app =
        holder.kind === "relay"
          ? {}
          : { app: { appId: holder.id, relayId: holder.relayId } }
      // A name, even one that looks like an ID, is a volume there now. An
      // ID none there has now may be one deleted since, whose backups stay,
      // as may one asked of a Relay that can't answer. An ambiguous name,
      // or an App's volumes its Relay doesn't know all of yet, is refused.
      const volumeId = yield* volumeAmong(id, wanted).pipe(
        Effect.map(({ volume }) => volume.id),
        Effect.catch((error) =>
          Schema.is(CliVolumeId)(wanted) &&
          !(error instanceof CliInvalid) &&
          !(error instanceof CliConflict)
            ? Effect.succeed(wanted)
            : Effect.fail(error)
        )
      )
      if (volumeId === null) {
        return yield* refuse("The Relay's own data volume isn't backed up.")
      }
      return {
        ...app,
        scope: { kind: "volume", relayId: holder.relayId, targetId: volumeId },
      } satisfies Filter
    }
    const where = yield* locateInstanceEffect(id)
    if (where.kind !== "relay") {
      const readable = yield* located(id)
      if (readable.kind === "app") {
        return {
          app: { appId: readable.id, relayId: readable.relayId },
        } satisfies Filter
      }
    }
    const target = yield* backupTarget(id)
    return {
      scope: {
        kind: target.kind,
        relayId: target.relayId,
        targetId: target.id,
      },
    } satisfies Filter
  })

// Where a restore goes instead of the backup's own: another of its kind,
// on whichever Relay that is on.
const restoreInto = (
  id: string,
  backup: { readonly relayId: string; readonly targetKind: string }
) =>
  Effect.flatMap(located(id), (target) =>
    (target.kind === "server" && backup.targetKind === "instance") ||
    (target.kind === "database" && backup.targetKind === "database")
      ? Effect.succeed({
          targetId: target.id,
          ...(target.relayId !== backup.relayId
            ? { relayId: target.relayId }
            : {}),
        })
      : Effect.fail(
          new CliNotFound({
            message:
              "No game server or database of this backup's kind has that ID",
            retryable: false,
          })
        )
  )

// A backup the caller may read, as the Backups page lists it; one they
// can't is not found, just as one that doesn't exist.
const readableBackup = (backupId: string) =>
  Effect.gen(function* () {
    const user = yield* person
    const listed = yield* Effect.tryPromise({
      try: (signal) =>
        getBackupRunForQueryHandler(
          user,
          { backupId, direction: "desc", search: "", sort: "createdAt" },
          signal
        ),
      catch: (cause) => cause,
    })
    const backup = listed ? yield* getBackupCatalogRecordEffect(backupId) : null
    if (!backup) {
      return yield* new CliNotFound({
        message: "Backup not found",
        retryable: false,
      })
    }
    return backup
  })

const backups = HttpApiBuilder.group(CliApi, "backups", (handlers) =>
  handlers
    .handle("list", ({ query }) =>
      Effect.gen(function* () {
        const user = yield* person
        const filter = yield* backupsFilter(query)
        const found: Array<BackupRun> = []
        let cursor: string | null = null
        // The page reads 50 at a time, newest first.
        do {
          const page: Awaited<ReturnType<typeof getBackupRunsPageHandler>> =
            yield* Effect.tryPromise({
              try: (signal) =>
                getBackupRunsPageHandler(
                  user,
                  {
                    ...filter,
                    cursor,
                    direction: "desc",
                    search: query.search ?? "",
                    sort: "createdAt",
                    status: query.status ?? null,
                  },
                  signal
                ),
              catch: (cause) => cause,
            })
          found.push(...page.items)
          cursor = page.nextCursor
        } while (cursor !== null && found.length < query.limit)
        return { backups: found.slice(0, query.limit).map(backupSummary) }
      }).pipe(refusals)
    )
    .handle("targets", () =>
      person.pipe(
        Effect.flatMap(readBackupTargets),
        Effect.map((targets) => ({ targets })),
        refusals
      )
    )
    .handle("create", ({ payload }) =>
      Effect.gen(function* () {
        const targets = yield* requestedTargets(payload)
        yield* hearOfBackupsEffect(targets.map(({ relayId }) => relayId))
        const run = yield* operationFor(backUpTargets, {
          consistency: payload.consistency ?? "live",
          ...(payload.mode ? { mode: payload.mode } : {}),
          name: payload.name,
          storageIds: [payload.storageId],
          targets,
        })
        const [backupId] = run.backupIds
        if (!backupId) {
          return yield* Effect.die(new Error("A backup run reserved nothing"))
        }
        return {
          backupId,
          backupIds: run.backupIds,
          waiting: run.waiting,
          relayAccepted: run.relayAccepted,
        }
      }).pipe(refusals)
    )
    .handle("sync", () =>
      operationFor(syncBackups, undefined).pipe(
        Effect.as({ synced: true as const }),
        refusals
      )
    )
    // Each kind of backup is restored by its own operation.
    .handle("restore", ({ params, payload }) =>
      Effect.gen(function* () {
        const backup = yield* readableBackup(params.backupId)
        const input = {
          backupId: backup.id,
          safetyBackup: payload.safetyBackup,
          ...(payload.to ? yield* restoreInto(payload.to, backup) : {}),
        }
        const started =
          backup.targetKind === "instance"
            ? yield* operationFor(restoreInstance, input)
            : backup.targetKind === "database"
              ? yield* operationFor(restoreDatabase, input)
              : backup.targetKind === "volume"
                ? yield* operationFor(restoreResource, input)
                : yield* new CliInvalid({
                    message: "Kiln's own backups are restored from Hearth",
                    retryable: false,
                  })
        return {
          restoreTaskId: started.restoreTaskId,
          safetyBackupId: started.safetyBackupId,
          relayAccepted: started.relayAccepted,
        }
      }).pipe(refusals)
    )
    // A link for the caller alone, not a page to share it from.
    .handle("download", ({ params, payload }) =>
      Effect.gen(function* () {
        const link = yield* operationFor(downloadBackup, {
          afterExport: payload.poll,
          backupId: params.backupId,
          expiresInSeconds: 300,
          ...(payload.format ? { format: payload.format } : {}),
          preview: false,
        })
        if ("preparing" in link) {
          return { status: "preparing" as const, taskId: link.taskId }
        }
        if (!link.filename) {
          return yield* Effect.die(
            new Error("An unshared download has no name")
          )
        }
        return {
          status: "ready" as const,
          url: link.url,
          filename: link.filename,
          expiresAt: link.expiresAt,
        }
      }).pipe(refusals)
    )
    .handle("delete", ({ params, payload }) =>
      Effect.gen(function* () {
        if (payload.confirmation !== params.backupId) {
          return yield* new CliForbidden({
            message: "Type the backup's ID to confirm deleting it.",
            retryable: false,
          })
        }
        const removed = yield* operationFor(removeBackup, {
          backupId: params.backupId,
          mode: "delete",
        })
        return {
          backupId: params.backupId,
          relayAccepted: removed.forgotten || removed.relayAccepted,
        }
      }).pipe(refusals)
    )
)

const activity = HttpApiBuilder.group(CliApi, "activity", (handlers) =>
  handlers.handle("list", ({ query }) =>
    person.pipe(
      Effect.flatMap((user) =>
        promiseEffect(() => listLatestActivity(user, { limit: query.limit }))
      ),
      // Without the raw event, which is the Relay's own record.
      Effect.map((items) => ({
        entries: items.map((entry) => ({
          id: entry.id,
          occurredAt: entry.occurredAt,
          label: entry.label,
          type: entry.type,
          source: entry.source,
          permission: entry.permission,
          actor: entry.actor,
          relay: { id: entry.relay.id, name: entry.relay.name },
          target: entry.target
            ? {
                id: entry.target.id,
                kind: entry.target.kind,
                name: entry.target.name,
              }
            : null,
        })),
      })),
      refusals
    )
  )
)

// An instance with domains of its own: a game server, an App or a
// database. A tunnel's names are its members', saved with it.
const withDomains = (id: string) =>
  Effect.flatMap(located(id), (target) => {
    const kind = target.kind
    return Schema.is(ResourceKind)(kind) && target.relayId !== null
      ? Effect.succeed({ id: target.id, kind, relayId: target.relayId })
      : Effect.fail(
          lacks(target, (subject) => `${subject} has no domains of its own`)
        )
  })

// Where a domain to change, remove or star answers: its hostname, and its path
// where several web routes answer on it.
const domainAt = (hostname: string, path: string | undefined) => ({
  hostname,
  ...(path === undefined ? {} : { path }),
})

const domains = HttpApiBuilder.group(CliApi, "domains", (handlers) =>
  handlers
    .handle("list", ({ params }) =>
      Effect.gen(function* () {
        const target = yield* withDomains(params.id)
        const listed = yield* instanceDomains(yield* asker, target)
        return { domains: listed.map(cliDomain) }
      }).pipe(refusals)
    )
    .handle("certificate", ({ params, payload }) =>
      Effect.gen(function* () {
        const target = yield* withDomains(params.id)
        return yield* operationFor(checkCertificate, {
          resourceType: scopeType(target.kind),
          resourceId: target.id,
          relayId: target.relayId,
          hostname: params.hostname.toLowerCase(),
          action: payload.action,
        })
      }).pipe(refusals)
    )
    .handle("sync", ({ params }) =>
      Effect.gen(function* () {
        const target = yield* withDomains(params.id)
        return yield* operationFor(syncInstanceDomains, target)
      }).pipe(refusals)
    )
    .handle("add", ({ params, payload }) =>
      Effect.gen(function* () {
        const target = yield* withDomains(params.id)
        return cliDomain(
          yield* addInstanceDomainFor(yield* caller, target, payload)
        )
      }).pipe(refusals)
    )
    .handle("update", ({ params, query, payload }) =>
      Effect.gen(function* () {
        const target = yield* withDomains(params.id)
        return cliDomain(
          yield* updateInstanceDomainFor(yield* caller, target, {
            ...domainAt(params.hostname, query.path),
            change: payload,
          })
        )
      }).pipe(refusals)
    )
    .handle("remove", ({ params, query }) =>
      Effect.gen(function* () {
        const target = yield* withDomains(params.id)
        yield* removeInstanceDomainFor(
          yield* caller,
          target,
          domainAt(params.hostname, query.path)
        )
        return { removed: true as const }
      }).pipe(refusals)
    )
    .handle("primary", ({ params, query }) =>
      Effect.gen(function* () {
        const target = yield* withDomains(params.id)
        return cliDomain(
          yield* primaryInstanceDomainFor(
            yield* caller,
            target,
            domainAt(params.hostname, query.path)
          )
        )
      }).pipe(refusals)
    )
)

const cliPort = (port: InstancePort) => ({
  id: port.id,
  name: port.name,
  kind: port.kind,
  internalPort: port.internalPort,
  externalPort: port.externalPort,
  protocol: port.protocol,
  address: port.address,
  status: port.status,
})

// What a port change says of the instance, and what is left to do: a game
// server's restart, or an App's deploy.
const portChange = (id: string, answer: InstancePortAnswer) => {
  const { changed, port } = answer
  switch (answer.kind) {
    case "server":
      return {
        instance: {
          kind: "server" as const,
          id,
          name: answer.server.name,
          state: answer.server.observedState,
          desiredState: answer.server.desiredState,
        },
        port: port && cliPort(port),
        restartRequired: answer.restartRequired,
        restarting: answer.restarting,
        deployRequired: false,
        changed,
      }
    case "app":
      return {
        instance: {
          kind: "app" as const,
          id,
          name: answer.name,
          state: null,
          desiredState: null,
        },
        port: port && cliPort(port),
        restartRequired: false,
        restarting: false,
        deployRequired: answer.deployRequired,
        changed,
      }
  }
}

// Any instance's, by its ID, through the read and operations Hearth's
// pages use: a kind without ports of its own is refused by name there.
// Each change reads the ports once it holds their lane, so a port someone
// else saved meanwhile is kept.
const ports = HttpApiBuilder.group(CliApi, "ports", (handlers) =>
  handlers
    .handle("list", ({ params }) =>
      Effect.gen(function* () {
        const target = yield* verbTarget(params.id)
        const read = yield* readInstancePorts(yield* asker, target)
        return { ports: read.ports.map(cliPort) }
      }).pipe(refusals)
    )
    .handle("add", ({ params, payload }) =>
      Effect.gen(function* () {
        const target = yield* verbTarget(params.id)
        const answer = yield* operationFor(addInstancePort, {
          ...target,
          ...payload,
        })
        return portChange(target.id, answer)
      }).pipe(refusals)
    )
    .handle("update", ({ params, payload }) =>
      Effect.gen(function* () {
        const target = yield* verbTarget(params.id)
        const answer = yield* operationFor(updateInstancePort, {
          ...target,
          ...payload,
          port: params.port,
        })
        return portChange(target.id, answer)
      }).pipe(refusals)
    )
    .handle("remove", ({ params }) =>
      Effect.gen(function* () {
        const target = yield* verbTarget(params.id)
        const answer = yield* operationFor(removeInstancePort, {
          ...target,
          port: params.port,
        })
        return portChange(target.id, answer)
      }).pipe(refusals)
    )
)

type CliVolumeRow = Awaited<
  ReturnType<typeof relayVolumesFor>
>["volumes"][number]

const cliVolume = (volume: CliVolumeRow) => ({
  id: volume.id,
  name: volume.name,
  kind: volume.kind,
  dockerName: volume.dockerName,
  sizeBytes: volume.sizeBytes,
  createdAt: volume.createdAt,
  apps: volume.users.map((user) => ({
    id: user.appId,
    configured: user.configured,
    mounted: user.mounted,
  })),
  mounts: volume.mounts.map((mount) => ({
    kind: mount.kind,
    resourceId: mount.resourceId,
    destination: mount.destination,
    readOnly: mount.readOnly,
    running: mount.running,
  })),
})

// What holds the volumes an ID asks among: a Relay, read as one, or an App.
// One the caller may not read is not found, as one that doesn't exist.
const volumeHolder = (id: string) =>
  Effect.gen(function* () {
    const user = yield* person
    const target = yield* locateInstanceEffect(id)
    if (target.kind !== "relay") {
      const readable = yield* locateReadableInstance(user, id)
      if (readable.kind === "app") return readable
      return yield* lacks(
        readable,
        (subject) =>
          `${subject} isn't asked for volumes. Name its Relay, or an App`
      )
    }
    yield* requireRelayPermissionEffect({
      permission: "relay.read",
      relayId: target.relayId,
      user,
    }).pipe(
      Effect.catchTag("PermissionDeniedError", () =>
        Effect.fail(new InstanceNotFoundError({ id }))
      )
    )
    return target
  })

// The volumes an ID asks among, read as its page reads them: a Relay's
// every volume, or those an App uses, as that App's readers see them.
const volumesAmong = (id: string) =>
  Effect.gen(function* () {
    const user = yield* person
    const holder = yield* volumeHolder(id)
    // Until its Relay knows which volumes Apps' settings name, an App's
    // may lack one it names and doesn't mount, and a volume's Apps may be
    // too few.
    const read = yield* promiseEffect(
      async (): Promise<{
        filesAvailable: boolean
        measuring: boolean
        referencesKnown: boolean
        volumes: ReadonlyArray<CliVolumeRow>
      }> => {
        if (holder.kind !== "relay") {
          return appVolumesFor(user, {
            appId: holder.id,
            relayId: holder.relayId,
          })
        }
        const relay = await relayVolumesFor(user, holder.relayId)
        return { ...relay, referencesKnown: relay.protection.ready }
      }
    )
    return {
      filesAvailable: read.filesAvailable,
      holder: holder.kind === "relay" ? ("relay" as const) : ("app" as const),
      measuring: read.measuring,
      referencesKnown: read.referencesKnown,
      // A name not found among an App's then isn't known to be gone.
      partial: holder.kind !== "relay" && !read.referencesKnown,
      relayId: holder.relayId,
      volumes: read.volumes,
    }
  })

// One of the volumes an ID asks among, by its ID or name. Until its Relay
// knows which volumes Apps' settings name, what an App uses may be too
// few, or stale, as after Hearth was restored: a name not found isn't
// known to be gone, and one found isn't known to be the App's, so nothing
// is changed through the App meanwhile.
const volumeAmong = (
  id: string,
  name: string,
  options: { readonly changing?: boolean } = {}
) =>
  Effect.gen(function* () {
    const among = yield* volumesAmong(id)
    const unsure = new CliConflict({
      message:
        "Its Relay doesn't know yet which volumes its Apps use. Try again shortly, or name the volume among its Relay's.",
      retryable: true,
    })
    if (among.partial && options.changing) return yield* unsure
    const volume = yield* namedVolume(among.volumes, name).pipe(
      Effect.mapError((error) =>
        error._tag === "CliNotFound" && among.partial ? unsure : error
      )
    )
    return { ...among, volume }
  })

// One of them, by its ID, or its name where only one has it. A name can
// look like an ID, so one that's another volume's ID too names neither.
const namedVolume = <
  V extends Pick<CliVolumeRow, "id" | "name" | "dockerName">,
>(
  volumes: ReadonlyArray<V>,
  name: string
): Effect.Effect<V, CliNotFound | CliInvalid> => {
  const wanted = name.trim()
  const [first, ...others] = volumes.filter(
    (volume) => volume.id === name || volume.name === wanted
  )
  if (!first) {
    return Effect.fail(
      new CliNotFound({ message: "Volume not found.", retryable: false })
    )
  }
  if (others.length === 0) return Effect.succeed(first)
  return Effect.fail(
    new CliInvalid({
      message: [first, ...others].some((volume) => volume.id === name)
        ? `${wanted} is one volume's ID and another's name. Rename the one named ${wanted} in Hearth to tell them apart.`
        : `${others.length + 1} volumes are named ${wanted}. Name one by its ID.`,
      retryable: false,
      detail: [first, ...others]
        .map((volume) => volume.id ?? volume.dockerName)
        .join(", ")
        .slice(0, 240),
    })
  )
}

// A volume to change: a Kiln volume, which has an ID; the Relay's own data
// volume is the Relay's.
const changedVolume = (id: string, name: string) =>
  Effect.gen(function* () {
    const { relayId, volume } = yield* volumeAmong(id, name, {
      changing: true,
    })
    if (volume.id === null) {
      return yield* new CliInvalid({
        message: "The Relay's own data volume can't be changed.",
        retryable: false,
      })
    }
    return { relayId, volume, volumeId: volume.id }
  })

const volumeBackup = (record: BackupCatalogRecord | undefined) =>
  record
    ? {
        id: record.id,
        status: record.status,
        bytes: record.bytes,
        createdAt: record.createdAt,
        completedAt: record.completedAt,
      }
    : null

// Its newest backup and newest it can be restored from, for someone who may
// read its backups.
const volumeBackups = (relayId: string, volumeId: string | null) =>
  Effect.gen(function* () {
    if (volumeId === null) return null
    const user = yield* person
    const target = { id: volumeId, kind: "volume" as const }
    const readable = yield* promiseEffect(() =>
      requireBackupTargetPermission(user, relayId, target, "backup.read")
    ).pipe(
      Effect.as(true),
      Effect.catchIf(Schema.is(PermissionDeniedError), () =>
        Effect.succeed(false)
      )
    )
    if (!readable) return null
    const { available, latest } = yield* listTargetBackupsEffect(relayId, [
      target,
    ])
    return {
      latest: volumeBackup(latest[0]),
      available: volumeBackup(available[0]),
    }
  })

const volumes = HttpApiBuilder.group(CliApi, "volumes", (handlers) =>
  handlers
    .handle("list", ({ params }) =>
      volumesAmong(params.id).pipe(
        Effect.map((read) => ({
          relayId: read.relayId,
          volumes: read.volumes.map(cliVolume),
          measuring: read.measuring,
          referencesKnown: read.referencesKnown,
        })),
        refusals
      )
    )
    .handle("info", ({ params }) =>
      Effect.gen(function* () {
        const { referencesKnown, relayId, volume } = yield* volumeAmong(
          params.id,
          params.volume
        )
        return {
          relayId,
          volume: cliVolume(volume),
          referencesKnown,
          backups: yield* volumeBackups(relayId, volume.id),
        }
      }).pipe(refusals)
    )
    // On a Relay: an App's new volume is made by the mount that names it.
    .handle("create", ({ params, payload }) =>
      Effect.gen(function* () {
        const target = yield* volumeHolder(params.id)
        if (target.kind !== "relay") {
          return yield* lacks(
            target,
            (subject) =>
              `${subject} doesn't hold volumes. Name the Relay to make one on`
          )
        }
        const made = yield* operationFor(createVolume, {
          name: payload.name,
          relayId: target.relayId,
        })
        // A Kiln volume always has the ID it was made with.
        if (made.id === null) {
          return yield* Effect.die(new Error("A new volume has no ID"))
        }
        return { relayId: target.relayId, id: made.id, name: made.name }
      }).pipe(refusals)
    )
    .handle("rename", ({ params, payload }) =>
      Effect.gen(function* () {
        const { relayId, volumeId } = yield* changedVolume(
          params.id,
          params.volume
        )
        yield* operationFor(renameVolume, {
          name: payload.name,
          relayId,
          volumeId,
        })
        return { relayId, id: volumeId, name: payload.name }
      }).pipe(refusals)
    )
    .handle("delete", ({ params, payload }) =>
      Effect.gen(function* () {
        const { relayId, volumeId } = yield* changedVolume(
          params.id,
          params.volume
        )
        const who = yield* caller
        return yield* promiseEffect(() =>
          deleteVolumeFor(who, {
            confirmation: payload.confirmation,
            createBackup: payload.finalBackup,
            password: payload.password,
            relayId,
            storageId: payload.finalBackup ? payload.storageId : null,
            volumeId,
          })
        ).pipe(
          Effect.as({ deleted: true, continuing: false }),
          // One that outlasts Hearth's wait goes on in the background.
          Effect.catchIf(Schema.is(ResourceDeletionContinuesError), () =>
            Effect.succeed({ deleted: false, continuing: true })
          )
        )
      }).pipe(refusals)
    )
)

// The App whose mounts an ID names: only an App has mounts of its own here.
const mountsOwner = (id: string) =>
  Effect.gen(function* () {
    const target = yield* located(id)
    if (target.kind !== "app") {
      return yield* lacks(
        target,
        (subject) => `${subject} has no mounts of its own; only an App has`
      )
    }
    return { appId: target.id, relayId: target.relayId }
  })

const cliMount = (mount: AppStorageMount) => ({
  id:
    mount.origin.kind === "config"
      ? mount.origin.mount.id
      : mount.origin.mount.key,
  origin:
    mount.origin.kind === "config"
      ? ("settings" as const)
      : ("compose" as const),
  service: mount.service,
  target: mount.target,
  readOnly: mount.readOnly,
  source: mount.source,
  notKept: mount.kept,
  heldBy: mount.held,
  awaitsDeploy: mount.awaitsDeploy,
})

// What a change asks a mount to mount, as its page's save takes it: a
// volume named by its name is found among its Relay's, which anyone who
// may change the App may read, its grant being the Relay's.
const mountSource = (
  user: AuthenticatedUser,
  app: { appId: string; relayId: string },
  source: typeof CliMountSourceRequest.Type
) =>
  Effect.gen(function* () {
    switch (source.type) {
      case "new-volume":
        return {
          key: source.key,
          name: source.name,
          type: "new-volume" as const,
        }
      case "host":
        return { path: source.path, type: "host" as const }
      case "file":
        return { content: source.content, type: "file" as const }
      case "volume": {
        if (Schema.is(CliVolumeId)(source.volume)) {
          return { type: "volume" as const, volumeId: source.volume }
        }
        const { volumes } = yield* promiseEffect(() =>
          relayVolumeNamesFor(user, app.relayId)
        )
        const volume = yield* namedVolume(volumes, source.volume)
        if (volume.id === null) {
          return yield* new CliInvalid({
            message: "The Relay's own data volume can't be mounted.",
            retryable: false,
          })
        }
        return { type: "volume" as const, volumeId: volume.id }
      }
    }
  })

// One of an App's settings' mounts, as a change names it: by its ID, or by
// its path and maybe its service.
const mountNamed = (query: {
  readonly id?: string
  readonly service?: string
  readonly target?: string
}) => {
  if (query.id !== undefined) {
    return query.target === undefined && query.service === undefined
      ? Effect.succeed({ id: query.id })
      : Effect.fail(
          new CliInvalid({
            message: "Name a mount by its ID or by its path, not both.",
            retryable: false,
          })
        )
  }
  if (query.target !== undefined) {
    return Effect.succeed({
      target: query.target,
      ...(query.service === undefined ? {} : { service: query.service }),
    })
  }
  return Effect.fail(
    new CliInvalid({
      message: "Name the mount by its ID or by its path.",
      retryable: false,
    })
  )
}

// One change to what an App mounts, run as its page's save runs it, and
// the mount it leaves where it was asked for, without a file's contents.
const changeMounts = (
  app: { appId: string; relayId: string },
  change: unknown,
  at:
    | { readonly id: string }
    | { readonly service?: string | null; readonly target: string }
    | null
) =>
  Effect.gen(function* () {
    const changes = yield* validated(appMountChangesSchema, [change])
    const { changed, mounts } = yield* operationFor(changeAppMounts, {
      ...app,
      changes,
    })
    const mount =
      at === null
        ? undefined
        : "id" in at
          ? mounts.find((candidate) => candidate.id === at.id)
          : mounts.find(
              (candidate) =>
                containerPath(candidate.target) === containerPath(at.target) &&
                (at.service === undefined || candidate.service === at.service)
            )
    return {
      changed,
      mount: mount
        ? {
            id: mount.id,
            service: mount.service,
            target: mount.target,
            readOnly: mount.readOnly,
            source:
              mount.source.type === "file"
                ? { type: "file" as const }
                : mount.source,
          }
        : null,
      deployRequired: changed,
    }
  })

const mounts = HttpApiBuilder.group(CliApi, "mounts", (handlers) =>
  handlers
    .handle("list", ({ params }) =>
      Effect.gen(function* () {
        const app = yield* mountsOwner(params.id)
        const storage = yield* readAppStorage(yield* person, app)
        return {
          mounts: storage.mounts.map(cliMount),
          unkept: storage.unkept,
          pending: storage.pending,
          composeKnown: storage.composeKnown,
          volumesKnown: storage.volumesKnown,
          measuring: storage.measuring,
        }
      }).pipe(refusals)
    )
    .handle("add", ({ params, payload }) =>
      Effect.gen(function* () {
        const app = yield* mountsOwner(params.id)
        const source = yield* mountSource(yield* person, app, payload.source)
        const service = payload.service ?? null
        return yield* changeMounts(
          app,
          {
            kind: "add",
            mount: {
              readOnly: payload.readOnly,
              service,
              source,
              target: payload.target,
            },
          },
          { service, target: payload.target }
        )
      }).pipe(refusals)
    )
    .handle("update", ({ params, payload, query }) =>
      Effect.gen(function* () {
        const named = yield* mountNamed(query)
        const app = yield* mountsOwner(params.id)
        const source =
          payload.source === undefined
            ? undefined
            : yield* mountSource(yield* person, app, payload.source)
        return yield* changeMounts(
          app,
          {
            kind: "update",
            named,
            ...(payload.readOnly === undefined
              ? {}
              : { readOnly: payload.readOnly }),
            ...(source === undefined ? {} : { source }),
          },
          named
        )
      }).pipe(refusals)
    )
    .handle("remove", ({ params, query }) =>
      Effect.gen(function* () {
        const named = yield* mountNamed(query)
        const app = yield* mountsOwner(params.id)
        return yield* changeMounts(app, { kind: "remove", named }, null)
      }).pipe(refusals)
    )
)

// A group's Brick as the CLI shows it: an HTTPS URL without the
// credentials, query or fragment it can carry.
const groupBrick = (source: string | null) => {
  const url = source ? URL.parse(source) : null
  return url?.protocol === "https:" ? `${url.origin}${url.pathname}` : null
}

const groupMember = (member: NamedInstanceGroupMember) => ({
  id: member.instanceId,
  kind: member.kind,
  name: member.name,
  relayId: member.relayId,
})

const groupInfo = (view: InstanceGroupView) => ({
  id: view.id,
  name: view.name,
  brick: groupBrick(view.brick),
  hidden: view.hidden,
  members: view.members.map((member) => ({
    ...groupMember(member),
    canRemove: member.canRemove,
  })),
  canRename: view.canRename,
  canDelete: view.canDelete,
})

// One group as the caller may see it, as its page reads it. One they can
// see none of is, to them, one that doesn't exist.
const groupView = (id: string) =>
  person.pipe(
    Effect.flatMap((user) => readInstanceGroupViewEffect(user, id)),
    Effect.catchTag("InvalidRequestError", () =>
      Effect.fail(
        new CliNotFound({ message: "Group not found.", retryable: false })
      )
    )
  )

const groups = HttpApiBuilder.group(CliApi, "groups", (handlers) =>
  handlers
    .handle("list", () =>
      person.pipe(
        Effect.flatMap(listInstanceGroupsForEffect),
        Effect.map((found) => ({
          groups: found.map((group) => ({
            id: group.id,
            name: group.name,
            brick: groupBrick(group.brick),
            hidden: group.hidden,
            members: group.members.map(groupMember),
          })),
        })),
        refusals
      )
    )
    .handle("info", ({ params }) =>
      groupView(params.id).pipe(Effect.map(groupInfo), refusals)
    )
    .handle("create", ({ payload }) =>
      Effect.gen(function* () {
        const created = yield* operationFor(createManualInstanceGroup, {
          idempotencyKey: payload.idempotencyKey,
          members: payload.members,
          name: payload.name,
        })
        return groupInfo(yield* groupView(created.id))
      }).pipe(refusals)
    )
    .handle("add", ({ params, payload }) =>
      Effect.gen(function* () {
        yield* operationFor(addInstanceGroupMembers, {
          groupId: params.id,
          members: payload.members,
        })
        return groupInfo(yield* groupView(params.id))
      }).pipe(refusals)
    )
    .handle("remove", ({ params }) =>
      operationFor(removeInstanceGroupMember, {
        groupId: params.id,
        instanceId: params.instanceId,
      }).pipe(
        Effect.map((removed) => ({
          id: removed.id,
          instanceId: params.instanceId,
          ended: removed.ended,
        })),
        refusals
      )
    )
    .handle("split", ({ params, payload }) =>
      Effect.gen(function* () {
        const split = yield* operationFor(splitInstanceGroup, {
          groupId: params.id,
          idempotencyKey: payload.idempotencyKey,
          members: payload.members,
          name: payload.name,
        })
        return {
          group: groupInfo(yield* groupView(split.id)),
          from: split.from,
          ended: split.ended,
        }
      }).pipe(refusals)
    )
    .handle("rename", ({ params, payload }) =>
      operationFor(renameInstanceGroup, {
        groupId: params.id,
        name: payload.name,
      }).pipe(
        Effect.map((renamed) => ({ id: renamed.id, name: renamed.name })),
        refusals
      )
    )
    // Asks the group's name and the account password, as its page does. A
    // member to delete with it is one of those the caller sees in it.
    .handle("delete", ({ params, payload }) =>
      Effect.gen(function* () {
        const group = yield* groupView(params.id)
        const doomed = [...new Set(payload.delete ?? [])]
        const stray = doomed.find(
          (id) => !group.members.some((member) => member.instanceId === id)
        )
        if (stray !== undefined) {
          return yield* new CliInvalid({
            message: `${stray} isn't in ${group.name}.`,
            retryable: false,
          })
        }
        const deleted = yield* operationFor(deleteInstanceGroup, {
          confirmation: payload.confirmation,
          delete: doomed,
          groupId: group.id,
          password: payload.password,
        })
        return { deleted: true as const, deleting: deleted.deleting }
      }).pipe(refusals)
    )
)

const variables = HttpApiBuilder.group(CliApi, "variables", (handlers) =>
  handlers.handle("list", () =>
    person.pipe(
      Effect.flatMap(savedVariables),
      Effect.map(({ sources }) => ({
        variables: sources.flatMap((source) =>
          source.scope
            ? [
                {
                  id: source.id,
                  name: source.label,
                  scope: { ...source.scope, label: source.context },
                  reference: "{{ var." + source.label + " }}",
                  notes: source.notes ?? null,
                },
              ]
            : []
        ),
      })),
      refusals
    )
  )
)

/** Every endpoint's handler. */
export const CliApiHandlersLive = Layer.mergeAll(
  account,
  relays,
  instances,
  migrations,
  servers,
  bricks,
  sources,
  registries,
  apps,
  databases,
  logs,
  files,
  backups,
  activity,
  domains,
  ports,
  volumes,
  mounts,
  variables,
  groups
)
