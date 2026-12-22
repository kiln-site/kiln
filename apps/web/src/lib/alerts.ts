import type { AlertContent, AlertKind } from "@/lib/notifications"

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
} satisfies Record<AlertKind, AlertScope>

/** What an alert says before it has an ID and times of its own. */
export type AlertSubject<Content extends AlertContent = AlertContent> =
  Content extends unknown
    ? Omit<Content, "alertId" | "openedAt" | "resolvedAt">
    : never

/** How long ended alerts are kept. */
export const alertHistoryDays = 90
