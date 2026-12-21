import * as React from "react"
import { isNull, useLiveQuery } from "@tanstack/react-db"
import { hashKey, useQuery, useQueryClient } from "@tanstack/react-query"
import type { QueryClient } from "@tanstack/react-query"
import { Link, useRouter } from "@tanstack/react-router"
import { Bell, Settings2 } from "lucide-react"
import { Predicate } from "effect"

import { Button } from "@workspace/ui/components/button"
import {
  dismissToast,
  showToast,
  visibleToastLimit,
  type AppToastType,
} from "@workspace/ui/components/sonner"
import { Popover, PopoverAnchor } from "@workspace/ui/components/popover"
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@workspace/ui/components/tooltip"
import { cn } from "@workspace/ui/lib/utils"

import {
  DrawerPopover,
  DrawerPopoverContent,
  DrawerPopoverTrigger,
  useDrawerPopoverIsDrawer,
} from "@/components/drawer-popover"
import {
  NotificationGroupLabel,
  NotificationRow,
  useNotificationList,
  UpdateGroupRow,
  useNotificationClearing,
} from "@/components/notification-list"
import { notificationCommands } from "@/components/notification-commands"
import { forkPromise } from "@/effect/promise"
import {
  markCachedNotificationRead,
  markCachedNotificationsRead,
  notificationPreferencesQueryOptions,
  notificationsCollectionOptions,
  notificationsPopoverLimit,
  notificationsQueryOptions,
} from "@/lib/collections/notifications"
import { createUpdateToasts } from "@/lib/update-toasts"
import {
  isUpdate,
  notificationGroups,
  updateReviewHref,
  updateKinds,
  updateSummary,
} from "@/lib/notification-groups"
import { notificationDestination } from "@/lib/notification-links"
import { notificationDetail, notificationTitle } from "@/lib/notification-text"
import type { KilnNotification, NotificationContent } from "@/lib/notifications"
import { accessCapabilitiesQueryOptions } from "@/lib/query-options"
import { isUserActive, startUserActivityTracking } from "@/lib/user-activity"
import { acknowledgeNotificationsSeen } from "@/server/notifications"

interface NotificationsPopoverStore {
  close: () => void
  getHighlighted: () => ReadonlySet<string>
  getServerSnapshot: () => boolean
  getSnapshot: () => boolean
  open: () => void
  setOpen: (open: boolean) => void
  subscribe: (listener: () => void) => () => void
}

const noHighlights: ReadonlySet<string> = new Set()

// Opening the popover is the moment the user looks, so it marks the inbox
// read right there in the event, and remembers what was new to highlight it.
function createNotificationsPopoverStore(
  queryClient: QueryClient
): NotificationsPopoverStore {
  let open = false
  let highlighted = noHighlights
  const listeners = new Set<() => void>()
  const setOpen = (next: boolean) => {
    if (open === next) return
    if (next) highlighted = markCachedNotificationsRead(queryClient)
    open = next
    for (const listener of listeners) listener()
  }
  return {
    close: () => setOpen(false),
    getHighlighted: () => highlighted,
    getServerSnapshot: () => false,
    getSnapshot: () => open,
    open: () => setOpen(true),
    setOpen,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
}

const NotificationsPopoverContext =
  React.createContext<NotificationsPopoverStore | null>(null)

function useNotificationsPopoverStore(): NotificationsPopoverStore {
  const store = React.useContext(NotificationsPopoverContext)
  if (!store) {
    throw new Error(
      "useNotificationsPopoverStore must be used inside NotificationsProvider"
    )
  }
  return store
}

function useNotificationsPopoverOpen(store: NotificationsPopoverStore) {
  return React.useSyncExternalStore(
    store.subscribe,
    store.getSnapshot,
    store.getServerSnapshot
  )
}

// The bell and the collapsed account menu share one open state, so either can
// open the popover. Opening it re-renders the popover's owner alone, never the
// rest of the sidebar.
export const NotificationsProvider = React.memo(function NotificationsProvider({
  children,
}: {
  children: React.ReactNode
}) {
  const queryClient = useQueryClient()
  const [store] = React.useState(() =>
    createNotificationsPopoverStore(queryClient)
  )
  useArrivingNotificationToasts(queryClient)
  return (
    <NotificationsPopoverContext.Provider value={store}>
      {children}
    </NotificationsPopoverContext.Provider>
  )
})

function useUnreadNotifications() {
  const { data } = useLiveQuery((query) =>
    query
      .from({ notification: notificationsCollectionOptions })
      .where(({ notification }) => isNull(notification.readAt))
  )
  return data
}

function useUnreadNotificationCount(): number {
  const unread = useUnreadNotifications()
  return React.useMemo(() => notificationGroups(unread).length, [unread])
}

function unreadLabel(count: number) {
  return count === 0
    ? "Notifications"
    : `Notifications, ${count > 9 ? "more than 9" : count} unread`
}

/** The unread total in the accent color, shortened to 9+. */
function UnreadCountBadge({
  className,
  count,
}: {
  className?: string
  count: number
}) {
  return (
    <span
      aria-hidden
      className={cn(
        "grid h-4 min-w-4 place-items-center rounded-full bg-primary px-1 text-[0.625rem] leading-none font-semibold text-primary-foreground tabular-nums",
        className
      )}
    >
      {count > 9 ? "9+" : count}
    </span>
  )
}

// How long a notification's toast stays, long enough to read it.
const notificationToastDurationMs = 8_000

function notificationToastType(content: NotificationContent): AppToastType {
  switch (content.kind) {
    case "kiln.backup-overdue":
    case "resource.disk-limit":
    case "security.report":
      return "warning"
    case "app.deployed":
      return content.status === "failed" ? "error" : "success"
    case "kiln.updated":
      return "success"
    case "resource.migration":
      return content.outcome === "completed"
        ? "success"
        : content.outcome === "failed"
          ? "error"
          : "info"
    default:
      return "info"
  }
}

// What merges shows in one toast, so another deployment changes the toast
// already there rather than stacking a new one on it.
function notificationToastId(content: NotificationContent, id: string) {
  switch (content.kind) {
    case "app.deployed":
      return `${content.kind}:${content.resource.relayId}:${content.resource.id}`
    case "kiln.updated":
      return content.kind
    default:
      return id
  }
}

// One action fits beside the text. Using it reads that
// notification alone; the rest stay unread. The toaster sits outside the app,
// so these can't be components that read it.
function notificationToastButtons(
  queryClient: QueryClient,
  router: { navigate: (options: { href: string }) => Promise<void> },
  notification: KilnNotification
) {
  const navigate = (href: string) => void router.navigate({ href })
  const platformAdmin =
    queryClient.getQueryData(accessCapabilitiesQueryOptions().queryKey)
      ?.isPlatformAdmin ?? false
  const commands = notificationCommands(
    { navigate, platformAdmin, queryClient },
    notification
  )
  const destination = notificationDestination(notification, platformAdmin)
  // Keep decisions like deploying or accepting an invite in the inbox,
  // where both choices and the full resource name are visible.
  const { content, id } = notification
  const primary =
    content.kind === "app.deployed" && content.status === "failed"
      ? { label: "View logs", run: () => navigate(destination) }
      : commands.length > 1 && commands.some((command) => !command.link)
        ? { label: "Review", run: () => navigate(`/notifications?focus=${id}`) }
        : (commands.find((command) => command.primary) ??
          commands[0] ?? {
            label: "Open",
            run: () => navigate(destination),
          })
  return {
    action: {
      label: primary.label,
      onClick: () => {
        markCachedNotificationRead(queryClient, notification.id)
        forkPromise(
          async () => primary.run(),
          (error) =>
            showToast({
              message:
                error instanceof Error ? error.message : "Could not do that",
              type: "error",
            })
        )
      },
    },
  }
}

// Notification tags Hearth's pushes use: the notification's ID.
const notificationTagPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * Shows a toast for each notification that arrives while the tab is open,
 * and, when the user is using the tab, tells Hearth they saw it, so it isn't
 * pushed to their devices too. It also closes the device notifications the
 * user has since read or cleared. It watches the inbox's cache, so it
 * renders nothing and re-renders nothing. The inbox's first load sets what
 * counts as already there.
 */
function useArrivingNotificationToasts(queryClient: QueryClient) {
  const router = useRouter()
  // A closed mobile sidebar has no bell observing the collection. Keep
  // realtime invalidations fetching the inbox without rendering the frame.
  useQuery({ ...notificationsQueryOptions(), notifyOnChangeProps: [] })
  React.useEffect(() => {
    startUserActivityTracking()
    const { queryKey } = notificationsQueryOptions()
    const hash = hashKey(queryKey)
    let seen: Set<string> | null = null
    // Notification toasts on screen, until they close, and the toast each
    // one shows in.
    const showing = new Map<string, string>()
    const updates = createUpdateToasts((kind, id, rows, closed, added) => {
      const first = rows[0]
      if (!first) return
      const summary = rows.length > 1 ? updateSummary(rows) : null
      const action = summary
        ? {
            label: "Review",
            onClick: () =>
              void router.navigate({ href: updateReviewHref(kind) }),
          }
        : notificationToastButtons(queryClient, router, first).action
      showToast({
        id,
        type: "info",
        duration: notificationToastDurationMs,
        message: summary?.title ?? notificationTitle(first.content),
        description:
          summary?.detail ?? notificationDetail(first.content) ?? undefined,
        action: {
          label: action.label,
          onClick: () => {
            closed()
            action.onClick()
          },
        },
        onAutoClose: closed,
        onDismiss: closed,
      })
      if (added.length) acknowledgeIfActive(queryClient, added)
    }, dismissToast)
    let reconciledAt = 0
    let reload: ReturnType<typeof setTimeout> | undefined
    // Loads the inbox again once the margin has passed, so a notification
    // shown just before a load is settled by one after it.
    const reloadLater = () => {
      clearTimeout(reload)
      reload = setTimeout(
        () => void queryClient.invalidateQueries({ queryKey }),
        loadMarginMs + 1_000
      )
    }
    const reconcile = () => {
      const state = queryClient.getQueryState(queryKey)
      if (state?.data)
        closeSettledDeviceNotifications(
          state.data,
          state.dataUpdatedAt,
          reloadLater
        )
    }
    const check = () => {
      const state = queryClient.getQueryState(queryKey)
      const inbox = state?.data
      if (!inbox) return
      if (state.dataUpdatedAt !== reconciledAt) {
        reconciledAt = state.dataUpdatedAt
        reconcile()
      }
      if (seen === null) {
        seen = new Set(inbox.map((notification) => notification.id))
        return
      }
      const unread = new Map<string, KilnNotification>()
      const arrived: Array<KilnNotification> = []
      const offers: KilnNotification[] = []
      for (const notification of inbox) {
        if (notification.readAt === null)
          unread.set(notification.id, notification)
        if (seen.has(notification.id)) continue
        seen.add(notification.id)
        if (notification.readAt !== null) continue
        if (isUpdate(notification.content)) offers.push(notification)
        else arrived.push(notification)
      }
      updates.refresh(offers, unread)
      const replacing = new Set(
        arrived.map(({ content, id }) => notificationToastId(content, id))
      )
      // Read or cleared elsewhere, so its toast has nothing left to say,
      // unless the one replacing it is about to say something new there.
      for (const [id, toastId] of showing) {
        if (unread.has(id)) continue
        showing.delete(id)
        if (!replacing.has(toastId)) dismissToast(toastId)
      }
      if (!arrived.length) return
      // The toaster shows the newest few on top, so of these, the newest
      // that fit are seen; older ones wait out of view. The inbox is newest
      // first. Toasts already showing were acknowledged when they arrived.
      const shown = arrived
        .slice(0, visibleToastLimit)
        .map((notification) => notification.id)
      for (const notification of [...arrived].reverse()) {
        const { content, id } = notification
        const toastId = notificationToastId(content, id)
        showing.set(id, toastId)
        const closed = () => showing.delete(id)
        showToast({
          ...notificationToastButtons(queryClient, router, notification),
          description: notificationDetail(content) ?? undefined,
          duration: notificationToastDurationMs,
          id: toastId,
          message: notificationTitle(content),
          onAutoClose: closed,
          onDismiss: closed,
          type: notificationToastType(content),
        })
      }
      if (shown.length) acknowledgeIfActive(queryClient, shown)
    }
    check()
    const unsubscribe = queryClient.getQueryCache().subscribe((event) => {
      if (event.query.queryHash === hash) check()
    })
    // A phone that was away may still show notifications read meanwhile.
    const onVisible = () => {
      if (document.visibilityState === "visible") reconcile()
    }
    document.addEventListener("visibilitychange", onVisible)
    return () => {
      unsubscribe()
      updates.dispose()
      clearTimeout(reload)
      document.removeEventListener("visibilitychange", onVisible)
    }
  }, [queryClient, router])
}

// Tells Hearth the user saw these here, if they're using this tab and want
// pushes skipped meanwhile. A tab left open while they're away says
// nothing, so their phone still buzzes.
function acknowledgeIfActive(queryClient: QueryClient, ids: Array<string>) {
  forkPromise(async () => {
    const preferences = await queryClient.ensureQueryData(
      notificationPreferencesQueryOptions()
    )
    if (
      !preferences.skipPushWhileActive ||
      !isUserActive(preferences.idleMinutes * 60_000)
    )
      return
    await acknowledgeNotificationsSeen({ data: { ids } })
  })
}

// An inbox request can start before a notification arrives and finish after
// it's shown; one shown this close to the load may just be missing from it.
const loadMarginMs = 10_000

// Closes this device's notifications the user read or cleared, here or
// elsewhere. One missing from an inbox loaded well after it was shown was
// cleared.
function closeSettledDeviceNotifications(
  inbox: ReadonlyArray<KilnNotification>,
  loadedAt: number,
  onUnsettled: () => void
) {
  if (!("serviceWorker" in navigator)) return
  forkPromise(async () => {
    const registration = await navigator.serviceWorker.getRegistration()
    if (!registration) return
    const byId = new Map(
      inbox.map((notification) => [notification.id, notification])
    )
    let unsettled = false
    for (const shown of await registration.getNotifications()) {
      const kind = updateKinds.find((kind) => shown.tag.startsWith(kind + ":"))
      if (kind) {
        if (
          inbox.some((row) => row.content.kind === kind && row.readAt === null)
        )
          continue
      } else if (!notificationTagPattern.test(shown.tag)) continue
      const current = byId.get(shown.tag)
      if (current) {
        if (current.readAt !== null) shown.close()
        continue
      }
      const shownAt: unknown = Predicate.hasProperty(shown.data, "shownAt")
        ? shown.data.shownAt
        : null
      if (!Predicate.isNumber(shownAt)) continue
      if (shownAt < loadedAt - loadMarginMs) shown.close()
      else unsettled = true
    }
    // Missing from a load too close to tell; a later load settles it.
    if (unsettled) onUnsettled()
  })
}

/**
 * The bell beside the Kiln name in the expanded sidebar. On phones its
 * popover opens as a bottom drawer.
 */
export const NotificationsBell = React.memo(function NotificationsBell({
  className,
  tooltipHidden,
}: {
  className?: string
  tooltipHidden: boolean
}) {
  const store = useNotificationsPopoverStore()
  const open = useNotificationsPopoverOpen(store)
  // Collapsing the sidebar or crossing the phone breakpoint unmounts the bell;
  // closing then keeps the popover from reopening wherever it mounts next.
  React.useEffect(() => store.close, [store])
  return (
    <DrawerPopover open={open} onOpenChange={store.setOpen}>
      <Tooltip>
        <TooltipTrigger asChild>
          <DrawerPopoverTrigger asChild>
            <NotificationsBellButton className={className} />
          </DrawerPopoverTrigger>
        </TooltipTrigger>
        <TooltipContent
          side="bottom"
          sideOffset={6}
          align="center"
          hidden={tooltipHidden || open}
        >
          Notifications
        </TooltipContent>
      </Tooltip>
      <NotificationsPopoverContent align="start" />
    </DrawerPopover>
  )
})

// The bell's button follows the unread count by itself, so arriving
// notifications leave the popover and tooltip around it alone.
function NotificationsBellButton({
  className,
  ...props
}: React.ComponentProps<"button">) {
  const unread = useUnreadNotificationCount()
  return (
    <button
      type="button"
      {...props}
      className={cn(
        "relative grid size-8 shrink-0 place-items-center text-sidebar-foreground/55 transition-colors hover:bg-sidebar-accent hover:text-sidebar-accent-foreground focus-visible:ring-2 focus-visible:ring-sidebar-ring/45 focus-visible:outline-none data-[state=open]:bg-sidebar-accent data-[state=open]:text-sidebar-accent-foreground light:text-sidebar-foreground/78",
        className
      )}
      aria-label={unreadLabel(unread)}
    >
      <Bell className={cn("size-4", unread > 0 && "text-primary-ink")} />
      {unread > 0 ? (
        <UnreadCountBadge
          count={unread}
          className="absolute -top-1 -right-1.5 ring-2 ring-sidebar"
        />
      ) : null}
    </button>
  )
}

/**
 * Anchors the popover to the collapsed sidebar's account avatar, where the
 * account menu's Notifications item opens it.
 */
export const CollapsedNotificationsAnchor = React.memo(
  function CollapsedNotificationsAnchor({
    children,
  }: {
    children: React.ReactNode
  }) {
    const store = useNotificationsPopoverStore()
    const open = useNotificationsPopoverOpen(store)
    return (
      <Popover open={open} onOpenChange={store.setOpen}>
        <PopoverAnchor className="grid">{children}</PopoverAnchor>
        <NotificationsPopoverContent align="end" />
      </Popover>
    )
  }
)

/** The Notifications entry in the collapsed sidebar's account menu. */
export const NotificationsMenuItem = React.memo(function NotificationsMenuItem({
  onSelect,
}: {
  onSelect: () => void
}) {
  const store = useNotificationsPopoverStore()
  const unread = useUnreadNotificationCount()
  return (
    <button
      type="button"
      className="flex h-9 w-full items-center gap-2 px-2 text-left text-sm transition-colors hover:bg-accent hover:text-accent-foreground focus-visible:ring-2 focus-visible:ring-ring/45 focus-visible:outline-none"
      aria-label={unreadLabel(unread)}
      onClick={() => {
        onSelect()
        store.open()
      }}
    >
      <Bell className="size-4" />
      <span className="flex-1">Notifications</span>
      {unread > 0 ? <UnreadCountBadge count={unread} /> : null}
    </button>
  )
})

/** The unread total on the collapsed sidebar's account avatar. */
export const UnreadNotificationsIndicator = React.memo(
  function UnreadNotificationsIndicator() {
    const unread = useUnreadNotificationCount()
    return unread > 0 ? (
      <UnreadCountBadge
        count={unread}
        className="pointer-events-none absolute -top-1 -right-1.5 ring-2 ring-sidebar"
      />
    ) : null
  }
)

function NotificationsPopoverContent({ align }: { align: "start" | "end" }) {
  const store = useNotificationsPopoverStore()
  // Following a link moves focus to the new page; returning it to the bell
  // would pop the bell's tooltip over that page.
  const navigatedRef = React.useRef(false)
  const navigate = React.useCallback(() => {
    navigatedRef.current = true
    store.close()
  }, [store])
  const handleCloseAutoFocus = React.useCallback((event: Event) => {
    if (navigatedRef.current) event.preventDefault()
    navigatedRef.current = false
  }, [])
  return (
    <DrawerPopoverContent
      aria-label="Notifications"
      title="Notifications"
      side="right"
      align={align}
      sideOffset={10}
      collisionPadding={8}
      className="flex w-[min(30rem,calc(100vw-1rem))] flex-col p-0"
      onCloseAutoFocus={handleCloseAutoFocus}
    >
      <NotificationsPopoverPanel onNavigate={navigate} />
    </DrawerPopoverContent>
  )
}

// Mounted only while the popover is open, so a closed popover never renders
// the list.
function NotificationsPopoverPanel({ onNavigate }: { onNavigate: () => void }) {
  const store = useNotificationsPopoverStore()
  const highlighted = React.useSyncExternalStore(
    store.subscribe,
    store.getHighlighted,
    store.getHighlighted
  )
  const { data: notifications, isLoading } = useLiveQuery((query) =>
    query
      .from({ notification: notificationsCollectionOptions })
      .orderBy(({ notification }) => notification.createdAt, "desc")
      .orderBy(({ notification }) => notification.id, "desc")
  )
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
          <NotificationsEmptyState />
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

export function NotificationsEmptyState() {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-2 px-4 text-center">
      <Bell
        className="size-5 text-muted-foreground/70 light:text-muted-foreground/85"
        aria-hidden
      />
      <p className="text-sm font-medium">You're all caught up</p>
    </div>
  )
}
