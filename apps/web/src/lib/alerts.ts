import type { AccessPermission } from "@workspace/contracts"

import type {
  AlertContent,
  AlertKind,
  NotificationResource,
} from "@/lib/notifications"

/**
 * An alert is something wrong for as long as it is: it opens when Kiln
 * notices, and resolves when it's over (docs/alerts.md). Whoever should
 * hear of one is notified, by a notification of the same kind.
 *
 * `instance` alerts are about a game server, App or database, or a schedule of
 * them, for whoever can see it. `kiln` alerts are about Kiln itself, for those
 * who run it.
 */
export type AlertScope = "instance" | "kiln"

const alertScopes = {
  "instance.backup-failed": "instance",
  "instance.deploy-failed": "instance",
  "instance.unhealthy": "instance",
  "instance.unreachable": "instance",
  "kiln.backup-cleanup-failed": "kiln",
  "kiln.backup-failed": "kiln",
  "kiln.unreachable": "kiln",
  "kiln.update-failed": "kiln",
  "relay.disk-low": "kiln",
  "relay.memory-low": "kiln",
  "relay.offline": "kiln",
  "schedule.failed": "instance",
} satisfies Record<AlertKind, AlertScope>

/**
 * `critical` is something that doesn't work now. A `warning` needs someone too,
 * but what runs goes on running.
 */
export type AlertSeverity = "critical" | "warning"

const alertSeverities = {
  "instance.backup-failed": "warning",
  "instance.deploy-failed": "warning",
  "instance.unhealthy": "critical",
  "instance.unreachable": "critical",
  "kiln.backup-cleanup-failed": "warning",
  "kiln.backup-failed": "warning",
  "kiln.unreachable": "critical",
  "kiln.update-failed": "warning",
  "relay.disk-low": "warning",
  "relay.memory-low": "warning",
  "relay.offline": "critical",
  "schedule.failed": "warning",
} satisfies Record<AlertKind, AlertSeverity>

export const alertSeverity = (kind: AlertKind): AlertSeverity =>
  alertSeverities[kind]

export function alertScope(alert: AlertContent | AlertSubject): AlertScope {
  return alert.kind === "schedule.failed" && alert.kiln
    ? "kiln"
    : alertScopes[alert.kind]
}

/**
 * The instance or Relay an alert is about. Without one it's about a schedule,
 * for whoever can see that, or about Hearth or all of Kiln, and only platform
 * administrators see it.
 */
export function alertResource(
  alert: AlertContent | AlertSubject
): NotificationResource | null {
  return ("resource" in alert ? alert.resource : null) ?? null
}

/** What an alert says before it has an ID and times of its own. */
export type AlertSubject<Content extends AlertContent = AlertContent> =
  Content extends unknown
    ? Omit<Content, "alertId" | "openedAt" | "resolvedAt">
    : never

/** How long ended alerts are kept. */
export const alertHistoryDays = 90

/** How many ended alerts a page of them holds. */
export const alertPageSize = 50

/** How many open alerts of each scope are listed. */
export const openAlertLimit = 500

/** What it takes to see an alert and hear of it, on what it's about. */
export function alertPermission(
  kind: AlertKind,
  type: NotificationResource["type"]
): AccessPermission {
  // Only whoever runs a Relay can do something about these, and why an
  // update failed is for them alone, as in its reports.
  return kind === "kiln.update-failed" || kind === "kiln.backup-cleanup-failed"
    ? "relay.update"
    : `${type}.read`
}
