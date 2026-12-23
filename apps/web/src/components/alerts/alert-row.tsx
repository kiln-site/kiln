import * as React from "react"
import { Link } from "@tanstack/react-router"

import { cn } from "@workspace/ui/lib/utils"

import { notificationIcons } from "@/components/notification-icons"
import { RelativeTime } from "@/components/relative-time"
import { formatElapsed } from "@/lib/format-elapsed"
import { notificationHref } from "@/lib/notification-links"
import { alertTitle } from "@/lib/notification-text"
import type { AlertContent } from "@/lib/notifications"

/**
 * One alert: what is or was wrong with what, and since when or for how long.
 * It opens the page to deal with it on.
 */
export const AlertRow = React.memo(function AlertRow({
  alert,
  compact = false,
  platformAdmin,
}: {
  alert: AlertContent
  /** In a rail, without what's wrong in full. */
  compact?: boolean
  platformAdmin: boolean
}) {
  const Icon = notificationIcons[alert.kind]
  const open = alert.resolvedAt === null
  const { detail, subject, title } = alertTitle(alert)
  return (
    <Link
      to={notificationHref(alert, platformAdmin) ?? "/notifications"}
      className={cn(
        "group flex min-w-0 items-center gap-3 text-[0.8125rem] transition-colors hover:bg-muted/50 focus-visible:bg-muted/50",
        compact ? "h-13 px-3" : "h-15 px-4"
      )}
    >
      <span
        className={cn(
          "grid size-7 shrink-0 place-items-center rounded-md",
          open
            ? "bg-destructive/10 text-destructive"
            : "bg-muted text-muted-foreground"
        )}
      >
        <Icon className="size-4" />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate font-medium group-hover:text-primary-ink">
          {subject}
        </span>
        <span className="block truncate text-xs text-muted-foreground">
          {title}
          {detail && !compact ? ` · ${detail}` : null}
        </span>
      </span>
      {alert.resolvedAt === null || compact ? null : (
        <span className="shrink-0 text-xs text-muted-foreground tabular-nums max-sm:hidden">
          Lasted {formatElapsed(alert.resolvedAt - alert.openedAt)}
        </span>
      )}
      <RelativeTime
        timestamp={alert.openedAt}
        className="shrink-0 text-right text-xs text-muted-foreground"
      />
    </Link>
  )
})
