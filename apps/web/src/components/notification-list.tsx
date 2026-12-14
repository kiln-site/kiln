import * as React from "react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import type { QueryClient } from "@tanstack/react-query"
import { useNavigate } from "@tanstack/react-router"
import {
  ArrowRightLeft,
  ChevronDown,
  CloudUpload,
  DatabaseBackup,
  HardDrive,
  PackageCheck,
  PackagePlus,
  Rocket,
  ShieldAlert,
  UserMinus,
  UserPlus,
  X,
} from "lucide-react"

import { Button } from "@workspace/ui/components/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@workspace/ui/components/dropdown-menu"
import { showToast } from "@workspace/ui/components/sonner"
import { cn } from "@workspace/ui/lib/utils"

import { RelativeTime } from "@/components/relative-time"
import {
  notificationGroupKey,
  notificationGroups,
  updateSummary,
  type UpdateKind,
} from "@/lib/notification-groups"
import { ServerDeleteDialog } from "@/components/server-delete-dialog"
import {
  notificationCommands,
  type NotificationCommand,
} from "@/components/notification-commands"
import {
  clearNotificationsMutationOptions,
  dismissNotificationMutationOptions,
  markCachedNotificationRead,
} from "@/lib/collections/notifications"
import {
  notificationDestination,
  notificationResourceHref,
} from "@/lib/notification-links"
import type {
  KilnNotification,
  NotificationContent,
  NotificationResource,
} from "@/lib/notifications"
import {
  notificationDetail,
  notificationTitle,
  resourceTypeLabels,
} from "@/lib/notification-text"
import { accessCapabilitiesQueryOptions } from "@/lib/query-options"

export type NotificationListItem =
  | { key: string; kind: "group"; label: string }
  | { key: string; kind: "updates"; rows: KilnNotification[]; open: boolean }
  | {
      key: string
      kind: "notification"
      notification: KilnNotification
      showAll?: { count: number; focus: string }
      nested: boolean
    }

/**
 * Notifications, newest first, under Today, Yesterday, and Older labels. Empty
 * groups are left out.
 */
export function useNotificationList(
  notifications: ReadonlyArray<KilnNotification>,
  {
    limit,
    focusId,
    review,
  }: { limit?: number; focusId?: string | null; review?: UpdateKind } = {}
) {
  // Keep expansion above the virtualized rows so it survives scrolling.
  const [expanded, setExpanded] = React.useState(new Map<string, boolean>())
  const toggle = React.useCallback(
    (key: string, open: boolean) =>
      setExpanded((previous) => new Map(previous).set(key, !open)),
    []
  )
  const items = React.useMemo(() => {
    const today = new Date()
    today.setHours(0, 0, 0, 0)
    const todayStart = today.getTime()
    const yesterdayStart = todayStart - 86_400_000
    const items: Array<NotificationListItem> = []
    let label: string | null = null
    for (const rows of notificationGroups(notifications).slice(0, limit)) {
      const notification = rows[0]
      if (!notification) continue
      const nextLabel =
        notification.createdAt >= todayStart
          ? "Today"
          : notification.createdAt >= yesterdayStart
            ? "Yesterday"
            : "Older"
      if (nextLabel !== label) {
        label = nextLabel
        items.push({ key: `group:${label}`, kind: "group", label })
      }
      const nested = rows.length > 1
      if (nested) {
        const key = notificationGroupKey(notification)
        const open =
          expanded.get(key) ??
          (notification.content.kind === review ||
            rows.some((row) => row.id === focusId))
        items.push({ kind: "updates", key, rows, open })
        if (!open) continue
      }
      // The page virtualizes members. The popover mounts just the first
      // few and links to the full group in the page.
      for (const [index, row] of rows.entries()) {
        const showAll =
          limit && index + 1 === limit && rows.length > limit
            ? { count: rows.length, focus: notification.id }
            : undefined
        items.push({
          showAll,
          key: row.id,
          kind: "notification",
          notification: row,
          nested,
        })
        if (showAll) break
      }
    }
    return items
  }, [notifications, limit, focusId, review, expanded])
  return { items, toggle }
}

export const UpdateGroupRow = React.memo(function UpdateGroupRow({
  item,
  highlighted,
  toggle,
}: {
  item: Extract<NotificationListItem, { kind: "updates" }>
  highlighted: ReadonlySet<string>
  toggle: (key: string, open: boolean) => void
}) {
  const { rows, open, key } = item
  const { title, detail } = updateSummary(rows)
  const unread = rows.some(
    (row) => highlighted.has(row.id) || row.readAt === null
  )
  return (
    <button
      type="button"
      aria-expanded={open}
      onClick={() => toggle(key, open)}
      className={cn(
        "flex w-full items-center gap-3 border-b border-border/60 px-4 py-2.5 text-left hover:bg-accent/50 focus-visible:bg-accent/50",
        unread && "bg-primary/[0.04]"
      )}
    >
      <span
        className={cn(
          "grid size-8 shrink-0 place-items-center rounded-md border bg-muted/40 text-muted-foreground",
          unread && "border-primary/30 bg-primary/10 text-primary-ink"
        )}
      >
        <PackagePlus className="size-4" aria-hidden />
      </span>
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="truncate text-sm font-medium">{title}</span>
        <span className="truncate text-xs text-muted-foreground">{detail}</span>
      </span>
      <ChevronDown
        className={cn(
          "size-4 shrink-0 text-muted-foreground",
          open && "rotate-180"
        )}
        aria-hidden
      />
    </button>
  )
})

export const NotificationGroupLabel = React.memo(
  function NotificationGroupLabel({
    className,
    label,
  }: {
    className?: string
    label: string
  }) {
    return (
      <h3
        className={cn(
          "type-technical-label border-b border-border/60 bg-muted/85 px-4 py-1.5 text-muted-foreground backdrop-blur-sm",
          className
        )}
      >
        {label}
      </h3>
    )
  }
)

/**
 * One notification in two lines: what happened, then when plus one detail.
 * Actions sit beside it, so a row never grows taller for them. The row opens
 * what it's about, or the page at itself if it's about nothing that can be
 * opened. The page has room for a second line of title, and marks the
 * notification it was opened at.
 */
export const NotificationRow = React.memo(function NotificationRow({
  className,
  focused = false,
  nested = false,
  highlighted,
  notification,
  onDismiss,
  onNavigate,
  variant,
}: {
  className?: string
  focused?: boolean
  nested?: boolean
  highlighted: boolean
  notification: KilnNotification
  onDismiss: (id: string) => void
  onNavigate?: () => void
  variant: "page" | "popover"
}) {
  const { content } = notification
  const Icon = notificationIcons[content.kind]
  const title =
    nested && "resource" in content
      ? content.resource.name
      : notificationTitle(content)
  const detail = nested
    ? content.kind === "instance.image-update"
      ? content.image
      : null
    : notificationDetail(content)
  const platformAdmin = usePlatformAdmin()
  const queryClient = useQueryClient()
  const navigate = useNavigate()
  const destination = notificationDestination(notification, platformAdmin)

  return (
    <article
      aria-label={title}
      className={cn(
        "group/row relative flex items-center gap-3 py-2.5 pr-2 pl-4 transition-colors hover:bg-accent/50 has-[:focus-visible]:bg-accent/50",
        highlighted && "bg-primary/[0.04]",
        focused &&
          "bg-accent/40 before:absolute before:inset-y-0 before:left-0 before:w-0.5 before:bg-primary",
        className
      )}
    >
      {/* Covers the row; the actions and time sit above it. A new tab goes
          through the route that reads it, and this one reads it here, since
          a row can arrive while the list is open. */}
      <a
        href={`/notifications/${notification.id}`}
        aria-label={title}
        title={title}
        className="absolute inset-0 focus-visible:outline-none"
        onClick={(event) => {
          if (event.metaKey || event.ctrlKey || event.shiftKey) return
          event.preventDefault()
          markOpened(queryClient, notification)
          onNavigate?.()
          void navigate({ href: destination })
        }}
      />
      {nested ? (
        <span className="ml-3 h-7 border-l border-border" aria-hidden />
      ) : (
        <span
          className={cn(
            "grid size-8 shrink-0 place-items-center rounded-md border border-border/70 bg-muted/40 text-muted-foreground",
            highlighted && "border-primary/30 bg-primary/10 text-primary-ink"
          )}
        >
          <Icon className="size-4" aria-hidden />
        </span>
      )}
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <p
          className={cn(
            "text-sm leading-snug font-medium",
            variant === "page" ? "wrap-anywhere" : "truncate"
          )}
          title={variant === "page" ? title : undefined}
        >
          {title}
        </p>
        <p className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
          {highlighted ? (
            <span
              aria-label="Unread"
              className="size-1.5 shrink-0 rounded-full bg-primary"
            />
          ) : null}
          <RelativeTime
            className="relative shrink-0"
            timestamp={notification.createdAt}
          />
          {detail ? (
            <>
              <span aria-hidden className="opacity-60">
                ·
              </span>
              <span
                className={variant === "page" ? "wrap-anywhere" : "truncate"}
              >
                {detail}
              </span>
            </>
          ) : null}
        </p>
      </div>
      <NotificationActions
        notification={notification}
        onNavigate={onNavigate}
      />
      {/* Always here, so every row's actions end at the same place. */}
      <Button
        variant="ghost"
        size="icon-xs"
        className="relative -ml-1.5 shrink-0 text-muted-foreground opacity-0 transition-opacity group-focus-within/row:opacity-100 group-hover/row:opacity-100 hover:text-foreground focus-visible:opacity-100 [@media(hover:none)]:opacity-100"
        aria-label={`Clear "${title}"`}
        onClick={() => onDismiss(notification.id)}
      >
        <X />
      </Button>
    </article>
  )
})

// Acting on a notification is reading it, this one alone.
function markOpened(queryClient: QueryClient, notification: KilnNotification) {
  if (notification.readAt === null)
    markCachedNotificationRead(queryClient, notification.id)
}

function usePlatformAdmin() {
  const { data = false } = useQuery({
    ...accessCapabilitiesQueryOptions(),
    select: selectPlatformAdmin,
  })
  return data
}

function NotificationActions({
  notification,
  onNavigate,
}: {
  notification: KilnNotification
  onNavigate?: () => void
}) {
  const queryClient = useQueryClient()
  const routerNavigate = useNavigate()
  const platformAdmin = usePlatformAdmin()
  const { content } = notification
  const commands = notificationCommands(
    {
      navigate: (href) => {
        onNavigate?.()
        void routerNavigate({ href })
      },
      platformAdmin,
      queryClient,
    },
    notification
  )
  const { isPending, mutate, variables } = useMutation({
    mutationFn: async (command: NotificationCommand) => {
      markOpened(queryClient, notification)
      return command.run()
    },
    onError: showNotificationFailure("do that"),
  })
  const reportedResources =
    content.kind === "security.report" && !commands.length
      ? content.resources
      : null
  // A moved game server is deleted from here. Any other kind's old one is
  // opened and deleted where it is.
  const movedServer =
    content.kind === "resource.migration" &&
    content.outcome === "completed" &&
    content.mode === "migrate" &&
    content.source.type === "instance" &&
    !content.sourceDeleted &&
    !content.sourceDeleting
      ? { ...content.source, type: content.source.type }
      : null
  if (!commands.length && !reportedResources) return null
  return (
    <div className="relative flex shrink-0 items-center gap-1.5">
      {movedServer ? <DeleteMovedServerButton server={movedServer} /> : null}
      {reportedResources ? (
        <OpenResourceMenu
          resources={reportedResources}
          onNavigate={() => {
            markOpened(queryClient, notification)
            onNavigate?.()
          }}
        />
      ) : null}
      {commands.map((command) => (
        <Button
          key={command.key}
          variant={
            command.primary && commands.length > 1 ? "default" : "outline"
          }
          size="xs"
          disabled={isPending}
          onClick={() => mutate(command)}
        >
          {isPending && variables.key === command.key
            ? (command.pendingLabel ?? command.label)
            : command.label}
        </Button>
      ))}
    </div>
  )
}

// A finished move leaves the old server stopped where it was; deleting it
// is up to the person, and permanent, as the dialog says.
function DeleteMovedServerButton({ server }: { server: NotificationResource }) {
  const [open, setOpen] = React.useState(false)
  return (
    <>
      <Button variant="destructive" size="xs" onClick={() => setOpen(true)}>
        Delete old server
      </Button>
      {open ? (
        <ServerDeleteDialog
          open
          target={{
            backupAvailable: true,
            id: server.id,
            name: server.name,
            relayId: server.relayId,
          }}
          onOpenChange={setOpen}
        />
      ) : null}
    </>
  )
}

// Each resource a report names, for people the Security page isn't open to.
function OpenResourceMenu({
  onNavigate,
  resources,
}: {
  onNavigate?: () => void
  resources: ReadonlyArray<NotificationResource>
}) {
  const navigate = useNavigate()
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="outline" size="xs" className="relative shrink-0">
          Open
          <ChevronDown aria-hidden />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {resources.map((resource) => (
          <DropdownMenuItem
            key={`${resource.type}:${resource.relayId}:${resource.id}`}
            onSelect={() => {
              onNavigate?.()
              void navigate({ href: notificationResourceHref(resource) })
            }}
          >
            {resource.name}
            <span className="ml-auto pl-3 text-xs text-muted-foreground">
              {resourceTypeLabels[resource.type]}
            </span>
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

function selectPlatformAdmin(capabilities: { isPlatformAdmin: boolean }) {
  return capabilities.isPlatformAdmin
}

function showNotificationFailure(action: string) {
  return (error: Error) =>
    showToast({
      message: `Could not ${action}: ${error.message}`,
      type: "error",
    })
}

/** Clearing one notification, or everything up to the newest one shown. */
export function useNotificationClearing() {
  const queryClient = useQueryClient()
  const { mutate: dismiss } = useMutation(
    dismissNotificationMutationOptions(
      queryClient,
      showNotificationFailure("clear the notification")
    )
  )
  const { mutate: clearThrough } = useMutation(
    clearNotificationsMutationOptions(
      queryClient,
      showNotificationFailure("clear notifications")
    )
  )
  return { clearThrough, dismiss }
}

const notificationIcons = {
  "access.invited": UserPlus,
  "access.removed": UserMinus,
  "kiln.release": Rocket,
  "kiln.updated": PackageCheck,
  "kiln.backup-overdue": DatabaseBackup,
  "resource.disk-limit": HardDrive,
  "instance.image-update": PackagePlus,
  "instance.brick-update": PackagePlus,
  "app.deployed": CloudUpload,
  "security.report": ShieldAlert,
  "resource.migration": ArrowRightLeft,
} satisfies Record<
  NotificationContent["kind"],
  React.ComponentType<{ className?: string }>
>
