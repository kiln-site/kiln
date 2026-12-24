import {
  databaseIdFromFileRoot,
  fileTransferAction,
  isServerFileRoot,
} from "@workspace/contracts/app-keys"
import {
  aNoun,
  instanceNouns,
  type ResourceKind,
} from "@workspace/contracts/instance-kind"
import type { RelayControlOperation } from "@workspace/contracts/relay-protocol"
import { parseCliRelaySubject } from "@workspace/contracts/relay-subject"
import type { RelayAuditRecord } from "@workspace/contracts"
import { z } from "zod"

// Only categories and counts may cross from secret-bearing saves into
// Activity. Neither field values nor user-defined variable names belong here.
export const configurationSummary = z.strictObject({
  fields: z.array(
    z.enum([
      "command",
      "compose",
      "dockerfile",
      "healthcheck",
      "image",
      "sourceType",
      "environment",
      "brick",
      "rebuild",
      "mounts",
      "ports",
      "registryLogins",
    ])
  ),
  variables: z.number().int().nonnegative(),
})
export type ConfigurationSummary = z.infer<typeof configurationSummary>
const fieldNames = {
  command: "start command",
  compose: "Compose file",
  dockerfile: "Dockerfile",
  healthcheck: "health check",
  image: "image",
  sourceType: "source type",
  environment: "environment",
  brick: "Brick",
  rebuild: "container rebuilt",
  mounts: "mounts",
  ports: "ports",
  registryLogins: "registry logins",
}
export function describeConfiguration(summary: ConfigurationSummary) {
  const labels: string[] = summary.fields.map((field) => fieldNames[field])
  if (summary.variables)
    labels.push(
      `${summary.variables} ${summary.variables === 1 ? "variable" : "variables"}`
    )
  return labels.join(", ")
}

export const activityTypes = [
  "server",
  "power",
  "console",
  "files",
  "network",
  "access",
  "relay",
  "updates",
  "system",
] as const

export type ActivityType = (typeof activityTypes)[number]

export const activitySources = ["web", "cli"] as const
export type ActivitySource = (typeof activitySources)[number]

// The Activity page's whole-kind scopes; "relay" is activity on no instance.
export const activityScopeKinds = [
  "app",
  "database",
  "relay",
  "server",
] as const
export type ActivityScopeKind = (typeof activityScopeKinds)[number]

const activitySourceValues: ReadonlySet<string> = new Set(activitySources)

export function isActivitySource(value: string): value is ActivitySource {
  return activitySourceValues.has(value)
}

const activityTypeValues: ReadonlySet<string> = new Set(activityTypes)

export function isActivityType(value: string): value is ActivityType {
  return activityTypeValues.has(value)
}

export const activityInstantSchema = z.iso.datetime()

export interface ActivityScope {
  relayAudit: boolean
  allInstances: boolean
  instanceIds: ReadonlySet<string>
}

export function auditInstanceId(audit: RelayAuditRecord): string | null {
  const { instanceId } = audit.details
  // A dump folder occupies the file transfer's instanceId field. It must
  // never match a game server grant or a game server's inherited history.
  return typeof instanceId === "string" && !databaseIdFromFileRoot(instanceId)
    ? instanceId
    : null
}

export function auditDatabaseId(audit: RelayAuditRecord): string | null {
  const { databaseId, instanceId } = audit.details
  if (typeof databaseId === "string") return databaseId
  return typeof instanceId === "string"
    ? databaseIdFromFileRoot(instanceId)
    : null
}

export function auditAppId(audit: RelayAuditRecord): string | null {
  return typeof audit.details.appId === "string" ? audit.details.appId : null
}

/**
 * The kind of instance a power change was for, or null for anything else.
 * One request covers every kind now; a Relay's older records name an App's
 * or a database's by requests of their own.
 */
function auditPowerKind(audit: RelayAuditRecord): ResourceKind | null {
  const operation = auditOperation(audit)
  if (operation === "app.action") return "app"
  if (operation === "database.action") return "database"
  if (operation !== "instance.action") return null
  if (auditAppId(audit)) return "app"
  return auditDatabaseId(audit) ? "database" : "server"
}

/**
 * What Activity calls a change Hearth owns, by the operation that made it,
 * and for the kind of instance it was made to: one name for every kind.
 * Hearth's audit record of a change by one of these is Activity's record
 * of it, marked as it's written (`activity`), and the Relay records of the
 * requests it sent, which name it, aren't shown beside it: an App's port
 * change reaches its Relay only as the volumes its configuration names, a
 * game server's as its port allocations. Every other change is shown by
 * its Relay's records.
 */
const operationActivity: Readonly<
  Record<
    string,
    {
      readonly configuration: boolean
      readonly label: (noun: string) => string
      readonly type: ActivityType
    }
  >
> = {
  "instance.startup.update": {
    configuration: true,
    label: () => "Updated game server startup settings",
    type: "server",
  },
  "instance.rename": {
    configuration: true,
    label: (noun) => `Renamed ${noun}`,
    type: "server",
  },
  "relay.rename": {
    configuration: true,
    label: () => "Renamed a Relay",
    type: "relay",
  },
  "instance.port.add": {
    configuration: true,
    label: (noun) => `Added a port to ${noun}`,
    type: "network",
  },
  "instance.port.update": {
    configuration: true,
    label: (noun) => `Changed a port on ${noun}`,
    type: "network",
  },
  "instance.port.remove": {
    configuration: true,
    label: (noun) => `Removed a port from ${noun}`,
    type: "network",
  },
  "instance.limits.update": {
    configuration: true,
    label: (noun) => `Changed ${noun}’s resource limits`,
    type: "server",
  },
  // What an App's configuration saves that has no name of its own here.
  "app.config.update": {
    configuration: true,
    label: () => "Changed an App’s configuration",
    type: "server",
  },
  "app.uptime.update": {
    configuration: true,
    label: () => "Changed how an App’s uptime is checked",
    type: "server",
  },
  "app.mounts.change": {
    configuration: true,
    label: () => "Changed what an App mounts",
    type: "server",
  },
  "app.source.save": {
    configuration: true,
    label: () => "Changed an App’s source",
    type: "server",
  },
  "app.brick.configure": {
    configuration: true,
    label: () => "Changed an App’s Brick settings",
    type: "server",
  },
  "app.brick.detach": {
    configuration: true,
    label: () => "Detached an App from its Brick",
    type: "server",
  },
  "app.kilnFile.unfollow": {
    configuration: true,
    label: () => "Stopped an App following its Kiln file",
    type: "server",
  },
}

/** Whether Hearth's audit of an operation is Activity's record of it. */
export function shownInActivity(operation: string): boolean {
  return Object.hasOwn(operationActivity, operation)
}

/**
 * What Activity shows for Hearth's audit record of a change, by its
 * operation and the kind of instance it was made to. One kept from an
 * operation it no longer names reads as that operation.
 */
export function activityForOperation(
  operation: string,
  kind: ResourceKind
): {
  readonly configuration: boolean
  readonly label: string
  readonly type: ActivityType
} {
  if (!shownInActivity(operation)) {
    return {
      configuration: false,
      label: humanizeEvent(operation),
      type: "system",
    }
  }
  const shown = operationActivity[operation]!
  return { ...shown, label: shown.label(aKindNoun(kind)) }
}

// "an App", "a game server", as a sentence goes on with it.
function aKindNoun(kind: ResourceKind): string {
  const phrase = aNoun(instanceNouns[kind])
  return `${phrase.charAt(0).toLowerCase()}${phrase.slice(1)}`
}

export function auditInstanceCreatorId(
  audit: RelayAuditRecord,
  instanceId: string
): string | null {
  if (
    (audit.details.operation !== "instance.create" &&
      audit.details.operation !== "instance.provision.prepare") ||
    auditInstanceId(audit) !== instanceId
  ) {
    return null
  }
  return auditUserId(audit)
}

export function scopeAllowsAudit(
  scope: ActivityScope,
  audit: RelayAuditRecord
): boolean {
  if (scope.relayAudit) return true
  const instanceId = auditInstanceId(audit)
  return (
    instanceId !== null &&
    // App and Relay file roots also occupy instanceId on transfers.
    // Keep the root for display, but never grant access through it.
    isServerFileRoot(instanceId) &&
    (scope.allInstances || scope.instanceIds.has(instanceId))
  )
}

export function activityLocalRangeToUtc(
  from: Date,
  to: Date
): { from: string; to: string } {
  const start = new Date(from)
  start.setHours(0, 0, 0, 0)
  const end = new Date(to)
  end.setHours(23, 59, 59, 999)
  return {
    from: start.toISOString(),
    to: end.toISOString(),
  }
}

// Classify the recorded action, independent of its display label and of
// whether Hearth has a reversible revision for this change.
const relayConfigurationChanges = new Set<string>([
  "instance.rename",
  "instance.limits.write",
  "instance.network.ports.write",
  "instance.network.databases.remove",
  "instance.network.routes.write",
  "app.volumes.write",
  "database.network.write",
  "database.public.write",
  "relay.rename",
  "relay.proxy.write",
  "relay.settings.write",
  "relay.log-drain.write",
  "tunnel.apply",
  "tunnel.dns",
  "tunnel.remove",
] satisfies RelayControlOperation[])

export function isConfigurationAudit(audit: RelayAuditRecord): boolean {
  if (audit.event === "relay.renamed") return true
  const operation = auditOperation(audit)
  // Older audit journals recorded these settings separately.
  if (
    operation === "relay.networking.write" ||
    operation === "relay.tailscale.write"
  )
    return true
  if (operation === "instance.startup.write")
    return audit.details.reinstall !== true
  return operation !== null && relayConfigurationChanges.has(operation)
}

export function activityTypeForAudit(audit: RelayAuditRecord): ActivityType {
  const operation = auditOperation(audit)
  if (
    audit.event === "browser.console.write" ||
    operation === "instance.console.write" ||
    operation === "terminal.attach"
  ) {
    return "console"
  }
  if (
    audit.event.startsWith("browser.file.") ||
    audit.event === "peer.transfer.download" ||
    operation?.startsWith("transfer.") ||
    operation === "instance.files.write" ||
    operation === "instance.files.put" ||
    operation === "instance.files.database.write" ||
    operation === "instance.files.upload-url"
  ) {
    return "files"
  }
  if (auditPowerKind(audit)) return "power"
  if (
    operation?.startsWith("instance.network.") ||
    operation?.startsWith("relay.networking.") ||
    operation?.startsWith("relay.proxy.") ||
    operation?.startsWith("relay.tailscale.")
  ) {
    return "network"
  }
  if (
    operation?.startsWith("instance.") ||
    operation === "database.dump.import" ||
    operation === "database.dump.export" ||
    audit.event.startsWith("instance.")
  ) {
    return "server"
  }
  if (
    audit.event.includes("invitation") ||
    audit.event.includes("client.") ||
    operation?.startsWith("relay.pairing.") ||
    operation?.startsWith("relay.clients.")
  ) {
    return "access"
  }
  if (
    audit.event.includes("update") ||
    operation?.startsWith("relay.update.")
  ) {
    return "updates"
  }
  if (audit.event.startsWith("relay.") || operation?.startsWith("relay.")) {
    return "relay"
  }
  return "system"
}

export function activityLabelForAudit(audit: RelayAuditRecord): string {
  const operation = auditOperation(audit)
  if (audit.event === "browser.console.write") return "Sent a console command"
  // Uploading the dump can succeed even if the later import is refused.
  if (audit.event === "browser.file.upload" && auditDatabaseId(audit)) {
    return "Uploaded a database dump for import"
  }
  if (audit.event === "browser.file.download" && auditDatabaseId(audit)) {
    if (audit.details.method === "HEAD") return "Inspected a database dump"
    return audit.details.outcome === "aborted"
      ? "Database dump download interrupted"
      : "Downloaded a database dump"
  }
  if (operation === "database.dump.import") return "Imported a database dump"
  if (operation === "database.dump.export") return "Exported a database dump"
  if (audit.event === "browser.file.upload") return "Uploaded a file"
  if (audit.event === "browser.file.download") return "Downloaded a file"
  if (audit.event === "browser.backup.download") return "Downloaded a backup"
  if (audit.event === "peer.transfer.download") {
    return "Sent files to another Relay"
  }
  if (audit.event === "relay.client.paired") return "Paired a Hearth client"
  if (audit.event === "system.update_started") return "Started a system update"
  if (audit.event === "invitation.created") {
    return "Created a Relay invitation"
  }
  if (audit.event === "invitation.revoked") {
    return "Revoked a Relay invitation"
  }
  if (audit.event === "client.policy_changed") {
    return "Changed a Hearth client policy"
  }
  if (audit.event === "client.revoked") return "Revoked a Hearth client"
  if (audit.event === "relay.renamed") return "Renamed a Relay"

  const power = auditPowerKind(audit)
  if (power) {
    const noun = aKindNoun(power)
    const action = audit.details.action
    if (action === "start") return `Started ${noun}`
    if (action === "restart") return `Restarted ${noun}`
    if (action === "stop") return `Stopped ${noun}`
    if (action === "kill") return `Killed ${noun} process`
    return `Changed ${noun} power state`
  }
  if (operation === "instance.create") return "Created a game server"
  if (operation === "instance.delete") return "Deleted a game server"
  if (operation === "instance.rename") return "Renamed a game server"
  // One request deploys every kind again; a Relay's older records have a
  // game server's as a startup change that reinstalled it.
  if (operation === "instance.deploy") {
    return auditAppId(audit)
      ? "Deployed an App"
      : auditDatabaseId(audit)
        ? "Redeployed a database"
        : "Redeployed a game server"
  }
  if (operation === "instance.startup.write") {
    return audit.details.reinstall === true
      ? "Redeployed a game server"
      : "Updated game server startup settings"
  }
  if (
    operation === "instance.files.write" ||
    operation === "instance.files.put"
  ) {
    return "Saved a game server file"
  }
  if (operation === "instance.files.database.write") {
    return "Edited a game server database"
  }
  if (operation === "instance.files.upload-url") {
    return "Downloaded a URL to a game server"
  }
  if (operation === "transfer.source.prepare") {
    return "Started copying files to another Relay"
  }
  if (operation === "transfer.pull.start") {
    return "Started receiving files from another Relay"
  }
  if (
    operation === "transfer.source.discard" ||
    operation === "transfer.pull.cancel"
  ) {
    return "Ended a copy between Relays"
  }
  if (operation === "terminal.attach") return "Connected to the terminal"
  if (operation === "instance.console.write") return "Sent a console command"
  if (operation === "instance.network.ports.write") {
    return "Updated game server port allocations"
  }
  if (operation === "instance.network.databases.remove")
    return "Removed a saved database connection"
  if (operation === "instance.network.routes.write") {
    return "Updated web routes"
  }
  // Hearth saves an App's configuration and tells its Relay only which
  // volumes it names, around every save. A save Hearth's audit doesn't
  // stand for, as before it did, has nothing else of what changed.
  if (operation === "app.volumes.write") {
    return "Changed an App’s configuration"
  }
  if (operation === "relay.storage.sync") return "Synced Relay storage"
  if (operation === "relay.rename") return "Renamed a Relay"
  if (operation === "relay.settings.write") return "Updated Relay settings"
  if (operation === "relay.log-drain.write") return "Updated the log drain"
  if (operation === "relay.proxy.write") return "Updated Relay proxy settings"
  if (operation === "relay.proxy.trial") return "Tried a Relay's public route"
  if (operation === "relay.networking.write") {
    return "Updated Relay networking"
  }
  if (operation === "relay.tailscale.install") return "Installed Tailscale"
  if (operation === "relay.tailscale.write") {
    return "Updated Tailscale settings"
  }
  if (operation === "tunnel.apply") {
    return "Applied a Tailscale stack"
  }
  if (operation === "tunnel.dns") {
    return "Updated Tailscale DNS"
  }
  if (operation === "tunnel.remove") {
    return "Removed a Tailscale stack"
  }
  if (operation === "relay.update.apply") return "Applied a Relay update"
  if (operation === "relay.restart") return "Restarted the Relay"
  if (operation === "relay.restart.wait.end")
    return "Stopped waiting for the Relay's deployments"
  if (operation === "relay.docker.policy.write")
    return "Changed Docker cleanup settings"
  if (operation === "relay.docker.cleanup") return "Started Docker cleanup"
  if (operation === "relay.host.filesystem.expand")
    return "Expanded the node’s filesystem"
  if (operation === "relay.host.restart") return "Restarted the Relay’s host"
  if (operation === "relay.host.packages.update")
    return "Updated the Relay’s host packages"
  if (operation === "relay.pairing.create") {
    return "Created a Relay invitation"
  }
  if (operation === "relay.pairing.revoke") {
    return "Revoked a Relay invitation"
  }
  if (operation === "relay.clients.update") {
    return "Changed a Hearth client policy"
  }
  if (operation === "relay.clients.revoke") {
    return "Revoked a Hearth client"
  }

  return humanizeEvent(operation ?? audit.event)
}

export function activityPermissionForAudit(
  audit: RelayAuditRecord
): string | null {
  if (typeof audit.details.permission === "string") {
    return audit.details.permission
  }

  if (audit.event === "browser.console.write") {
    return "instance.console.write"
  }
  if (
    audit.event === "browser.file.upload" ||
    audit.event === "browser.file.download"
  ) {
    const { instanceId } = audit.details
    const direction =
      audit.event === "browser.file.upload" ? "upload" : "download"
    return typeof instanceId === "string"
      ? fileTransferAction(instanceId, direction)
      : `instance.files.${direction}`
  }
  if (audit.event === "peer.transfer.download") {
    return "instance.files.download"
  }
  if (audit.event === "system.update_started") return "relay.update"
  if (audit.event === "invitation.created") return "relay.pairing.create"
  if (audit.event === "invitation.revoked") return "relay.pairing.revoke"
  if (audit.event === "client.policy_changed") return "relay.clients.update"
  if (audit.event === "client.revoked") return "relay.clients.revoke"
  if (audit.event === "relay.renamed") return "relay.rename"

  const operation = auditOperation(audit)
  if (
    operation === "database.dump.import" ||
    operation === "database.dump.export"
  ) {
    return operation
  }
  if (
    operation === "transfer.source.prepare" ||
    operation === "transfer.source.discard"
  ) {
    return "instance.files.download"
  }
  if (
    operation === "transfer.pull.start" ||
    operation === "transfer.pull.cancel"
  ) {
    return "instance.files.upload"
  }
  if (operation === "relay.update.apply") return "relay.update"
  if (operation === "relay.restart") return "relay.update"
  if (operation === "relay.restart.wait.end") return "relay.update"
  if (
    operation === "relay.docker.cleanup" ||
    operation === "relay.docker.policy.write"
  )
    return "relay.configure"
  if (operation === "relay.host.filesystem.expand") return "relay.terminal"
  if (operation === "relay.host.restart") return "relay.terminal"
  if (operation === "relay.host.packages.update") return "relay.terminal"
  if (operation === "relay.rename") return "relay.rename"
  if (operation === "relay.networking.write") return "relay.configure"
  if (
    operation === "relay.tailscale.install" ||
    operation === "relay.tailscale.write" ||
    operation === "relay.proxy.write" ||
    operation === "relay.proxy.trial"
  ) {
    return "relay.configure"
  }
  if (operation === "tunnel.apply") return "instance.create"
  if (operation === "tunnel.dns") {
    return "instance.network.write"
  }
  if (operation === "tunnel.remove") return "instance.delete"
  if (
    operation === "instance.files.database.write" ||
    operation === "instance.files.put"
  ) {
    return "instance.files.write"
  }
  if (
    operation === "relay.pairing.create" ||
    operation === "relay.pairing.revoke" ||
    operation === "relay.clients.update" ||
    operation === "relay.clients.revoke" ||
    operation === "instance.create" ||
    operation === "instance.rename" ||
    operation === "instance.delete" ||
    operation === "instance.files.write" ||
    operation === "instance.files.upload-url" ||
    operation === "instance.console.write" ||
    operation === "instance.network.ports.write" ||
    operation === "instance.network.routes.write" ||
    operation === "instance.network.databases.remove"
  ) {
    return operation === "instance.network.ports.write" ||
      operation === "instance.network.routes.write" ||
      operation === "instance.network.databases.remove"
      ? "instance.network.write"
      : operation
  }
  if (operation === "instance.startup.write") return "instance.create"
  if (operation === "instance.deploy") return "instance.deploy"
  if (operation === "instance.action") {
    const action = audit.details.action
    if (
      action === "start" ||
      action === "stop" ||
      action === "restart" ||
      action === "kill"
    ) {
      return `instance.power.${action}`
    }
  }
  return null
}

// A Relay records a CLI's request as the person's, from the CLI. Some older
// records kept the CLI's whole subject instead, which names the same.
function auditCliSubject(audit: RelayAuditRecord) {
  return typeof audit.details.subject === "string"
    ? parseCliRelaySubject(audit.details.subject)
    : null
}

export function auditUserId(audit: RelayAuditRecord): string | null {
  if (typeof audit.details.subject !== "string") return null
  return auditCliSubject(audit)?.userId ?? audit.details.subject
}

export function activitySourceForAudit(
  audit: RelayAuditRecord
): ActivitySource {
  return audit.details.source === "cli" || auditCliSubject(audit)
    ? "cli"
    : "web"
}

function auditOperation(audit: RelayAuditRecord): string | null {
  return typeof audit.details.operation === "string"
    ? audit.details.operation
    : null
}

function humanizeEvent(value: string): string {
  const words = value
    .split(/[._-]/u)
    .filter(Boolean)
    .map((word) => word.toLowerCase())
  if (words.length === 0) return "Recorded activity"
  const [first, ...rest] = words
  return `${first?.charAt(0).toUpperCase()}${first?.slice(1)} ${rest.join(" ")}`.trim()
}
