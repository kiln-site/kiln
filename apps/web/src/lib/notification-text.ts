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

// "Shop · HTTP 502", without what isn't there.
function parts(...values: ReadonlyArray<string | null | undefined>) {
  return values.filter(Boolean).join(" · ") || null
}

// Titles say what happened, short enough for a phone's lock screen; the detail
// says to what, then why.
export function notificationTitle(content: NotificationContent): string {
  switch (content.kind) {
    case "kiln.release":
      return "Kiln update available"
    case "kiln.updated":
      return "Kiln updated"
    case "kiln.backup-overdue":
      return "Kiln backup overdue"
    case "access.invited": {
      const type = withArticle(resourceTypeLabels[content.resource.type])
      switch (content.outcome) {
        case undefined:
          return `You're invited to ${type}`
        case "accepted":
          return `You joined ${type}`
        case "declined":
          return "Invite declined"
        case "cancelled":
          return "Invite cancelled"
        case "expired":
          return "Invite expired"
      }
    }
    case "access.removed":
      return "Access removed"
    case "resource.disk-limit": {
      const type = resourceTypeLabels[content.resource.type]
      // Apps stop at their limit; databases keep running.
      return content.resource.type === "app"
        ? `${type} stopped at its disk limit`
        : `${type} over its disk limit`
    }
    case "instance.image-update":
      return "Image update available"
    case "instance.brick-update":
      return `${content.brickName} Brick update`
    case "app.deployed": {
      if (content.status === "failed") return "App deployment failed"
      const times = (content.count ?? 1) > 1 ? ` ${content.count} times` : ""
      return content.update ? `App updated${times}` : `App deployed${times}`
    }
    case "security.report":
      return content.count === 1
        ? "1 new vulnerability"
        : `${content.count} new vulnerabilities`
    case "instance.unhealthy": {
      const type = resourceTypeLabels[content.resource.type]
      if (content.resolvedAt !== null) return `${type} recovered`
      return content.state === "down" ? `${type} down` : `${type} unhealthy`
    }
    case "instance.unreachable": {
      const type = resourceTypeLabels[content.resource.type]
      return content.resolvedAt === null
        ? `${type} unreachable`
        : `${type} reachable again`
    }
    case "relay.offline":
      return content.resolvedAt === null ? "Relay offline" : "Relay back online"
    case "relay.disk-low":
      return content.resolvedAt === null
        ? "Relay low on disk space"
        : "Relay disk space recovered"
    case "relay.memory-low":
      return content.resolvedAt === null
        ? "Relay low on memory"
        : "Relay memory recovered"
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
      return "Backup cleanup stuck"
    case "instance.deploy-failed":
      return `${resourceTypeLabels[content.resource.type]} deployment failed`
    case "instance.backup-failed":
      return `${resourceTypeLabels[content.resource.type]} backup failed`
    case "resource.migration": {
      const what = migratedTitles[content.source.type]
      const moved = content.mode === "migrate"
      switch (content.outcome) {
        case "completed":
          return `${what} ${moved ? "moved" : "duplicated"}`
        case "failed":
          return `${what} ${moved ? "move" : "copy"} failed`
        case "cancelled":
          return `${what} ${moved ? "move" : "copy"} cancelled`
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
        detail: parts(kilnReleaseLabel(alert.version), detail),
        subject,
        title: "Update failed",
      }
    case "kiln.backup-failed":
      return {
        detail,
        subject: alert.target === "kiln" ? "Kiln" : alert.name,
        title: "Backup failed",
      }
    case "kiln.backup-cleanup-failed":
      return { detail, subject, title: "Backup cleanup stuck" }
  }
}

/** An alert, or that it's fixed, as one sentence that stands on its own. */
export function alertHeadline(alert: AlertContent, recovered: boolean): string {
  const { subject } = alertTitle(alert)
  switch (alert.kind) {
    case "instance.unhealthy":
      if (alert.state === "down")
        return `${subject} is ${recovered ? "back up" : "down"}`
      return `${subject} is ${recovered ? "healthy again" : "unhealthy"}`
    case "instance.unreachable":
      return `${subject} is ${recovered ? "reachable again" : "unreachable"}`
    case "instance.deploy-failed":
      return `${subject}'s deployment ${recovered ? "is fixed" : "failed"}`
    case "instance.backup-failed":
    case "kiln.backup-failed":
      return `${subject}'s backup ${recovered ? "works again" : "failed"}`
    case "relay.offline":
      return `${subject} is ${recovered ? "back online" : "offline"}`
    case "relay.disk-low":
      return recovered
        ? `${subject} has disk space again`
        : `${subject} is low on disk space`
    case "relay.memory-low":
      return recovered
        ? `${subject} has memory again`
        : `${subject} is low on memory`
    case "schedule.failed":
      return `${subject} ${recovered ? "works again" : "failed"}`
    case "kiln.unreachable":
      return recovered ? "Kiln works again" : kilnOutageTitles[alert.state]
    case "kiln.update-failed":
      return `${subject}'s update ${recovered ? "is fixed" : "failed"}`
    case "kiln.backup-cleanup-failed":
      return `${subject}'s backup cleanup ${recovered ? "works again" : "is stuck"}`
  }
}

export function notificationDetail(
  content: NotificationContent
): string | null {
  switch (content.kind) {
    case "kiln.release":
      return releaseName(content.name, content.version)
    case "kiln.updated":
      return parts(
        releaseName(content.name, content.version),
        updatedParts(content)
      )
    case "kiln.backup-overdue":
      return content.lastAt === null
        ? "None is stored off its machine"
        : "The last one is over 3 days old"
    case "access.invited":
      return parts(
        content.resource.name,
        `${content.outcome === undefined ? "by" : "from"} ${content.actorName}`
      )
    case "access.removed":
      return parts(content.resource.name, `by ${content.actorName}`)
    case "resource.disk-limit":
      return parts(
        content.resource.name,
        `${formatBytes(content.usedBytes)} of ${formatBytes(content.limitBytes)}`
      )
    case "instance.image-update":
      return parts(content.resource.name, content.image)
    case "instance.brick-update":
      return parts(content.resource.name, `Revision ${content.revision}`)
    case "app.deployed": {
      const { count = 1, failures, resource } = content
      return parts(
        resource.name,
        failures && count > 1 ? `${failures} of ${count} failed` : null
      )
    }
    case "security.report": {
      // "Up to critical · Survival and 2 more · 1 exploited".
      const { count, knownExploited, resources, severity } = content
      const label = securitySeverityLabels[severity]
      const others = resources.length - 1
      return parts(
        count === 1 ? label : `Up to ${label.toLowerCase()}`,
        `${resources[0]?.name ?? ""}${others ? ` and ${others} more` : ""}`,
        !knownExploited
          ? null
          : count === 1
            ? "exploited"
            : `${knownExploited} exploited`
      )
    }
    case "instance.unhealthy":
    case "instance.unreachable":
    case "relay.offline":
    case "relay.disk-low":
    case "relay.memory-low":
      return parts(
        content.resource.name,
        content.resolvedAt === null
          ? content.detail
          : `after ${formatElapsed(content.resolvedAt - content.openedAt)}`
      )
    case "instance.deploy-failed":
    case "instance.backup-failed":
    case "kiln.backup-cleanup-failed":
      return parts(content.resource.name, content.detail)
    case "kiln.unreachable":
      return content.resolvedAt === null
        ? parts(content.seenBy, content.detail)
        : parts(
            `after ${formatElapsed(content.resolvedAt - content.openedAt)}`,
            content.detail
          )
    case "kiln.update-failed":
      return parts(
        content.resource?.name,
        kilnReleaseLabel(content.version),
        content.detail
      )
    case "kiln.backup-failed":
      return parts(
        content.target === "kiln" ? null : content.name,
        content.detail
      )
    case "schedule.failed":
      return parts(content.name, content.detail)
    case "resource.migration": {
      const { destination, error, outcome, source } = content
      if (outcome === "failed")
        return parts(source.name, error ?? "The copy stopped")
      return parts(
        // A move usually keeps its name.
        source.name === destination.name
          ? source.name
          : `${source.name} to ${destination.name}`,
        content.sourceDeleting && !content.sourceDeleted
          ? "the old one is deleted after a backup"
          : null
      )
    }
  }
}
