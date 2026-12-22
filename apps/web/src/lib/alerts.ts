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
 * `instance` alerts are about one game server, App or database, for whoever
 * can see it. `kiln` alerts are about Kiln itself, for those who run it.
 */
export type AlertScope = "instance" | "kiln"

export const alertScopes = {
  "instance.backup-failed": "instance",
  "instance.deploy-failed": "instance",
  "instance.unhealthy": "instance",
  "instance.unreachable": "instance",
  "kiln.backup-cleanup-failed": "kiln",
  "kiln.backup-failed": "kiln",
  "kiln.update-failed": "kiln",
  "relay.offline": "kiln",
} satisfies Record<AlertKind, AlertScope>

/**
 * The instance or Relay an alert is about. Without one it's about Hearth or
 * all of Kiln, and only platform administrators see it.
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
