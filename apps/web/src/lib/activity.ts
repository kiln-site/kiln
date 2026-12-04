import {
  aNoun,
  instanceNouns,
  parseCliRelaySubject,
  type RelayAuditRecord,
  type ResourceKind,
} from "@workspace/contracts"
import { z } from "zod"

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
  return typeof audit.details.instanceId === "string"
    ? audit.details.instanceId
    : null
}

export function auditDatabaseId(audit: RelayAuditRecord): string | null {
  return typeof audit.details.databaseId === "string"
    ? audit.details.databaseId
    : null
}

export function auditAppId(audit: RelayAuditRecord): string | null {
  return typeof audit.details.appId === "string" ? audit.details.appId : null
}

// The kind of instance a record names by the ID it keeps.
function auditKind(audit: RelayAuditRecord): ResourceKind {
  if (auditAppId(audit)) return "app"
  return auditDatabaseId(audit) ? "database" : "server"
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
  return auditKind(audit)
}

/**
 * What was asked of Hearth, for a change whose request one of its
 * operations sent (`instance.port.add`), recorded since Relays keep it.
 * One operation does a thing for every kind, so it names the change the
 * same for each, whatever request carried it: a game server's port change
 * reaches its Relay as its port allocations, an App's only as the volumes
 * its configuration names.
 */
function auditHearthOperation(audit: RelayAuditRecord): string | null {
  return typeof audit.details.hearthOperation === "string"
    ? audit.details.hearthOperation
    : null
}

// What Activity calls a change by the Hearth operation that made it, for
// the kind of instance it was made to; other changes are named by their
// Relay request.
const hearthOperationActivity: Readonly<
  Record<
    string,
    { readonly label: (noun: string) => string; readonly type: ActivityType }
  >
> = {
  "instance.port.add": {
    label: (noun) => `Added a port to ${noun}`,
    type: "network",
  },
  "instance.port.update": {
    label: (noun) => `Changed a port on ${noun}`,
    type: "network",
  },
  "instance.port.remove": {
    label: (noun) => `Removed a port from ${noun}`,
    type: "network",
  },
  "instance.limits.update": {
    label: (noun) => `Changed ${noun}’s resource limits`,
    type: "server",
  },
}

function hearthActivity(audit: RelayAuditRecord) {
  const operation = auditHearthOperation(audit)
  return operation !== null && Object.hasOwn(hearthOperationActivity, operation)
    ? hearthOperationActivity[operation]
    : undefined
}

/**
 * The run of the Hearth operation a record is named by, if it's named by
 * one. One change can reach its Relay as more than one request, as an
 * App's limits are saved in its configuration and set on its running
 * container, and Activity shows it once.
 */
export function activityChangeId(audit: RelayAuditRecord): string | null {
  return hearthActivity(audit) &&
    typeof audit.details.hearthOperationId === "string"
    ? audit.details.hearthOperationId
    : null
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

export function activityTypeForAudit(audit: RelayAuditRecord): ActivityType {
  const hearth = hearthActivity(audit)
  if (hearth) return hearth.type
  const operation = auditOperation(audit)
  if (
    audit.event === "browser.console.write" ||
    operation === "instance.console.write"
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

  const hearth = hearthActivity(audit)
  if (hearth) return hearth.label(aKindNoun(auditKind(audit)))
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
  // volumes it names, around every save. Its Relay's older records have
  // nothing else of what changed.
  if (operation === "app.volumes.write") {
    return "Changed an App’s configuration"
  }
  if (operation === "relay.rename") return "Renamed a Relay"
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
  if (operation === "relay.docker.cleanup") return "Started Docker cleanup"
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
  if (audit.event === "browser.file.upload") {
    return "instance.files.upload"
  }
  if (audit.event === "browser.file.download") {
    return "instance.files.download"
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
  if (operation === "relay.docker.cleanup") return "relay.configure"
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
