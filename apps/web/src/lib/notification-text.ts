import type { KilnOutageKind } from "@workspace/contracts/kiln-watch"

import type {
  AlertContent,
  MigratedNotificationResource,
  NotificationContent,
  NotificationResource,
} from "@/lib/notifications"
import { alertResource } from "@/lib/alerts"
import { formatBytes } from "@/lib/format-bytes"
import { formatElapsed } from "@/lib/format-elapsed"
import { securitySeverityLabels } from "@/lib/security"
import { kilnReleaseLabel } from "@/lib/release-version"

// What a notification says in a line or two, shared by the inbox and the
// push notifications Hearth sends to devices.

export const resourceTypeLabels = {
  app: "App",
  database: "Database",
  instance: "Game Server",
  relay: "Relay",
} satisfies Record<NotificationResource["type"], string>

// What was moved or duplicated, as its notification names it.
const migratedTitles = {
  app: "App",
  database: "Database",
  instance: "Game Server",
  volume: "Volume",
} satisfies Record<MigratedNotificationResource["type"], string>

/** What a Relay says while Kiln isn't working, and Hearth if it can. */
export const kilnOutageTitles = {
  stopped: "Kiln is down",
  unreachable: "Kiln can't be reached",
} satisfies Record<KilnOutageKind, string>

// The release name GitHub gave the build, e.g. "v0.1.0 Nightly #17", or one
// made from its version for notifications written without it.
function releaseName(name: string | undefined, version: string) {
  return name ?? kilnReleaseLabel(version)
}

// "Hearth and 3 Relays", "Frankfurt".
function updatedParts({
  hearth = true,
  relays = [],
}: Extract<NotificationContent, { kind: "kiln.updated" }>) {
  const relayPart =
    relays.length > 1 ? `${relays.length} Relays` : relays[0]?.name
  if (!hearth) return relayPart ?? "Kiln"
  return relayPart ? `Hearth and ${relayPart}` : "Hearth"
}

// "a Game Server", "an App".
function withArticle(label: string) {
  return `${/^[AEIOU]/.test(label) ? "an" : "a"} ${label}`
}

// "Shop - Its health check fails: HTTP 500".
function named({
  detail,
  resource,
}: Extract<AlertContent, { resource: NotificationResource }>) {
  return detail ? `${resource.name} - ${detail}` : resource.name
}

// Titles say what happened to whose thing, short enough for a phone's lock
// screen; the detail names it.
export function notificationTitle(content: NotificationContent): string {
  switch (content.kind) {
    case "kiln.release":
      return "Kiln update available"
    case "kiln.updated":
      return "Kiln updated"
    case "kiln.backup-overdue":
      return "Kiln isn't backed up off its machine"
    case "access.invited": {
      const type = resourceTypeLabels[content.resource.type]
      switch (content.outcome) {
        case undefined:
          return `You've been invited to ${withArticle(type)}`
        case "accepted":
          return `You joined ${withArticle(type)}`
        case "declined":
          return "You declined an invite"
        case "cancelled":
          return "Your invite was cancelled"
        case "expired":
          return "Your invite expired"
      }
    }
    case "access.removed":
      return "Your access was removed"
    case "resource.disk-limit": {
      const type = resourceTypeLabels[content.resource.type]
      // Apps stop at their limit; databases keep running.
      return content.resource.type === "app"
        ? `Your ${type} was stopped at its disk limit`
        : `Your ${type} is over its disk limit`
    }
    case "instance.image-update":
      return "Image update available"
    case "instance.brick-update":
      return `${content.brickName} Brick update`
    case "app.deployed": {
      if (content.status === "failed") return "Deployment failed"
      const times = (content.count ?? 1) > 1 ? ` ${content.count} times` : ""
      return content.update ? `App updated${times}` : `App deployed${times}`
    }
    case "security.report":
      return content.count === 1
        ? "1 new vulnerability found"
        : `${content.count} new vulnerabilities found`
    case "instance.unhealthy": {
      const type = resourceTypeLabels[content.resource.type]
      if (content.resolvedAt !== null) return `Your ${type} recovered`
      return content.state === "down"
        ? `Your ${type} is down`
        : `Your ${type} is unhealthy`
    }
    case "instance.unreachable":
      return content.resolvedAt === null
        ? `Your ${resourceTypeLabels[content.resource.type]} can't be reached`
        : `Your ${resourceTypeLabels[content.resource.type]} can be reached again`
    case "relay.offline":
      return content.resolvedAt === null
        ? "Your Relay is offline"
        : "Your Relay is back online"
    case "relay.disk-low":
      return content.resolvedAt === null
        ? "Your Relay is low on disk space"
        : "Your Relay has enough disk space again"
    case "relay.memory-low":
      return content.resolvedAt === null
        ? "Your Relay is low on memory"
        : "Your Relay has enough memory again"
    case "kiln.unreachable":
      if (content.resolvedAt !== null) return "Kiln works again"
      return kilnOutageTitles[content.state]
    case "schedule.failed":
      return "Schedule failed"
    case "kiln.update-failed":
      return content.resource ? "Relay update failed" : "Hearth update failed"
    case "kiln.backup-failed":
      return content.target === "kiln"
        ? "Kiln backup failed"
        : "Volume backup failed"
    case "kiln.backup-cleanup-failed":
      return "Old backups can't be deleted"
    case "instance.deploy-failed":
      return `${resourceTypeLabels[content.resource.type]} deployment failed`
    case "instance.backup-failed":
      return `${resourceTypeLabels[content.resource.type]} backup failed`
    case "resource.migration": {
      const action = content.mode === "migrate" ? "move" : "copy"
      const what = migratedTitles[content.source.type]
      switch (content.outcome) {
        case "completed":
          return content.mode === "migrate"
            ? `Your ${what} was moved`
            : `Your ${what} was duplicated`
        case "failed":
          return `Your ${what} couldn't ${action}`
        case "cancelled":
          return `Your ${what} ${action} was cancelled`
      }
    }
  }
}

/** An alert, as a list of them says it: whose, what's wrong, and why. */
export function alertTitle(alert: AlertContent): {
  detail: string | null
  subject: string
  title: string
} {
  const { detail } = alert
  const subject = alertResource(alert)?.name ?? "Hearth"
  switch (alert.kind) {
    case "instance.unhealthy":
      return {
        detail,
        subject,
        title: alert.state === "down" ? "Down" : "Unhealthy",
      }
    case "instance.deploy-failed":
      return { detail, subject, title: "Deployment failed" }
    case "instance.backup-failed":
      return { detail, subject, title: "Backup failed" }
    case "instance.unreachable":
      return { detail, subject, title: "Unreachable" }
    case "relay.offline":
      return { detail, subject, title: "Offline" }
    case "relay.disk-low":
      return { detail, subject, title: "Low on disk space" }
    case "relay.memory-low":
      return { detail, subject, title: "Low on memory" }
    case "schedule.failed":
      return { detail, subject: alert.name, title: "Schedule failed" }
    case "kiln.unreachable":
      return {
        detail: `${alert.seenBy}: ${detail}`,
        subject: "Kiln",
        title: alert.state === "stopped" ? "Down" : "Unreachable",
      }
    case "kiln.update-failed":
      return {
        detail,
        subject,
        title: `Update to ${kilnReleaseLabel(alert.version)} failed`,
      }
    case "kiln.backup-failed":
      return {
        detail,
        subject: alert.target === "kiln" ? "Kiln" : alert.name,
        title: "Backup failed",
      }
    case "kiln.backup-cleanup-failed":
      return { detail, subject, title: "Backup cleanup is stuck" }
  }
}

export function notificationDetail(
  content: NotificationContent
): string | null {
  switch (content.kind) {
    case "kiln.release":
      return releaseName(content.name, content.version)
    case "kiln.updated":
      return `${releaseName(content.previousName, content.previousVersion)} to ${releaseName(content.name, content.version)} · ${updatedParts(content)}`
    case "kiln.backup-overdue":
      return content.lastAt === null
        ? "No backup could restore it on a new machine"
        : "Its last one is more than 3 days old"
    case "access.invited":
      return `${content.resource.name} - ${
        content.outcome === undefined ? "by" : "from"
      } ${content.actorName}`
    case "access.removed":
      return `${content.resource.name} - by ${content.actorName}`
    case "resource.disk-limit":
      return `${content.resource.name} - ${formatBytes(content.usedBytes)} of ${formatBytes(content.limitBytes)}`
    case "instance.image-update":
      return `${content.resource.name} - ${content.image}`
    case "instance.brick-update":
      return `${content.resource.name} · Revision ${content.revision}`
    case "app.deployed": {
      const { count = 1, failures, resource } = content
      if (failures && count > 1)
        return `${resource.name} - ${failures} of ${count} failed`
      return resource.name
    }
    case "security.report": {
      // "Up to critical in Survival and 2 more, 1 exploited".
      const { count, knownExploited, resources, severity } = content
      const label = securitySeverityLabels[severity]
      const others = resources.length - 1
      const where = `${resources[0]?.name ?? ""}${others ? ` and ${others} more` : ""}`
      const exploited = !knownExploited
        ? ""
        : count === 1
          ? ", exploited"
          : `, ${knownExploited} exploited`
      return `${count === 1 ? label : `Up to ${label.toLowerCase()}`} in ${where}${exploited}`
    }
    case "instance.unhealthy":
    case "instance.unreachable":
    case "relay.offline":
    case "relay.disk-low":
    case "relay.memory-low":
      return content.resolvedAt === null
        ? named(content)
        : `${content.resource.name} - after ${formatElapsed(content.resolvedAt - content.openedAt)}`
    case "instance.deploy-failed":
    case "instance.backup-failed":
    case "kiln.backup-cleanup-failed":
      return named(content)
    case "kiln.unreachable":
      return content.resolvedAt === null
        ? `${content.seenBy} - ${content.detail}`
        : `After ${formatElapsed(content.resolvedAt - content.openedAt)} - ${content.detail}`
    case "kiln.update-failed":
      return `${content.resource?.name ?? "Hearth"} - ${kilnReleaseLabel(content.version)}${content.detail ? `: ${content.detail}` : ""}`
    case "kiln.backup-failed":
    case "schedule.failed":
      return content.detail
        ? `${content.name} - ${content.detail}`
        : content.name
    case "resource.migration":
      return content.outcome === "failed"
        ? `${content.source.name} - ${content.error ?? "The copy stopped"}`
        : content.sourceDeleting && !content.sourceDeleted
          ? `${content.source.name} to ${content.destination.name} - the old one is deleted after its final backup`
          : `${content.source.name} to ${content.destination.name}`
  }
}
