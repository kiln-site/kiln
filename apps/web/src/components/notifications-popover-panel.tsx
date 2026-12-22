import * as React from "react"
import { Link } from "@tanstack/react-router"
import { Settings2 } from "lucide-react"

import { Button } from "@workspace/ui/components/button"
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@workspace/ui/components/tooltip"
import { cn } from "@workspace/ui/lib/utils"

import { useDrawerPopoverIsDrawer } from "@/components/drawer-popover"
import {
  NotificationGroupLabel,
  NotificationRow,
  NotificationsEmptyState,
  useNotificationList,
  UpdateGroupRow,
} from "@/components/notification-list"
import {
  UnreadCountBadge,
  useNotificationsPopoverOpen,
  useNotificationsPopoverStore,
} from "@/components/notifications"
import {
  useNotificationClearing,
  useNotificationInbox,
} from "@/components/use-notifications"
import { notificationsPopoverLimit } from "@/lib/collections/notifications"
import { notificationGroups } from "@/lib/notification-groups"

// Mounted only while the popover is open, so a closed popover never renders
// the list.
export function NotificationsPopoverPanel({
  onNavigate,
}: {
  onNavigate: () => void
}) {
  const store = useNotificationsPopoverStore()
  const highlighted = React.useSyncExternalStore(
    store.subscribe,
    store.getHighlighted,
    store.getHighlighted
  )
  const open = useNotificationsPopoverOpen(store)
  const { isLoading, notifications, retry } = useNotificationInbox()
  React.useLayoutEffect(() => {
    if (open && !isLoading && !retry) store.markSeen()
  }, [isLoading, open, retry, store])
  const { items, toggle } = useNotificationList(notifications, {
    limit: notificationsPopoverLimit,
  })
  const { clearThrough, dismiss } = useNotificationClearing()
  const drawer = useDrawerPopoverIsDrawer()
  const newest = notifications[0]
  // What was new when it opened, plus anything still unread: newer arrivals
  // and older rows below the ones shown.
  const newCount = React.useMemo(
    () =>
      notificationGroups(
        notifications.filter(
          (row) => row.readAt === null || highlighted.has(row.id)
        )
      ).length,
    [notifications, highlighted]
  )

  return (
    <>
      <div className="flex h-12 shrink-0 items-center gap-2 border-b border-border/70 pr-2 pl-4">
        <h2 className="text-sm font-semibold">Notifications</h2>
        {newCount > 0 ? <UnreadCountBadge count={newCount} /> : null}
        <span className="flex-1" />
        <Button
          variant="ghost"
          size="sm"
          className="text-muted-foreground hover:text-foreground"
          disabled={!newest}
          onClick={() => newest && clearThrough(newest.createdAt)}
        >
          Clear all
        </Button>
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              asChild
              variant="ghost"
              size="icon-sm"
              className="text-muted-foreground hover:text-foreground"
            >
              <Link
                to="/settings/notifications"
                aria-label="Notification settings"
                onClick={onNavigate}
              >
                <Settings2 />
              </Link>
            </Button>
          </TooltipTrigger>
          <TooltipContent side="bottom">Notification settings</TooltipContent>
        </Tooltip>
      </div>
      {/* A fixed height, so the popover never resizes and a cut-off row
          shows there's more: about four and a half rows, or most of a
          phone's screen in its drawer. */}
      <div
        role="feed"
        aria-label="Latest notifications"
        aria-busy={isLoading}
        className={cn(
          "overflow-y-auto overscroll-contain",
          drawer ? "h-[60dvh] min-h-0 shrink" : "h-[18rem]"
        )}
      >
        {isLoading ? (
          <p className="grid h-full place-items-center text-sm text-muted-foreground">
            Loading notifications…
          </p>
        ) : notifications.length ? (
          items.map((item) =>
            item.kind === "group" ? (
              <NotificationGroupLabel
                key={item.key}
                className="sticky top-0 z-10"
                label={item.label}
              />
            ) : item.kind === "updates" ? (
              <UpdateGroupRow
                key={item.key}
                item={item}
                highlighted={highlighted}
                toggle={toggle}
              />
            ) : (
              <React.Fragment key={item.key}>
                <NotificationRow
                  nested={item.nested}
                  variant="popover"
                  className="border-b border-border/60 last:border-b-0"
                  highlighted={
                    highlighted.has(item.notification.id) ||
                    item.notification.readAt === null
                  }
                  notification={item.notification}
                  onDismiss={dismiss}
                  onNavigate={onNavigate}
                />
                {item.showAll ? (
                  <Link
                    to="/notifications"
                    search={{ focus: item.showAll.focus }}
                    onClick={onNavigate}
                    className="block border-b px-4 py-2 text-center text-sm font-medium text-primary-ink hover:bg-accent/50"
                  >
                    Show all {item.showAll.count} in inbox
                  </Link>
                ) : null}
              </React.Fragment>
            )
          )
        ) : (
          <NotificationsEmptyState retry={retry} />
        )}
      </div>
      <Link
        to="/notifications"
        className="flex h-10 shrink-0 items-center justify-center border-t border-border/70 text-sm font-medium text-primary-ink transition-colors hover:bg-accent/50 focus-visible:bg-accent/50 focus-visible:outline-none"
        onClick={onNavigate}
      >
        View all notifications
      </Link>
    </>
  )
}
