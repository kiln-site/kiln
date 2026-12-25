import { Fragment, memo, useMemo, useState, type ReactNode } from "react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { Link } from "@tanstack/react-router"
import {
  Activity,
  Ban,
  Boxes,
  Copy,
  EllipsisVertical,
  KeyRound,
  Link2,
  Mail,
  MailCheck,
  MailX,
  ShieldCheck,
  SquareArrowOutUpRight,
  Trash2,
  UserCheck,
  UserMinus,
  X,
  type LucideIcon,
} from "lucide-react"
import {
  instanceKind,
  instanceNouns,
  nounLabel,
} from "@workspace/contracts/instance-kind"
import { Badge } from "@workspace/ui/components/badge"
import { Button } from "@workspace/ui/components/button"
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@workspace/ui/components/dialog"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@workspace/ui/components/dropdown-menu"
import { Input } from "@workspace/ui/components/input"
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@workspace/ui/components/popover"
import { Skeleton } from "@workspace/ui/components/skeleton"
import { showToast } from "@workspace/ui/components/sonner"
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@workspace/ui/components/tooltip"
import { cn } from "@workspace/ui/lib/utils"

import { UserAvatar } from "@/components/account-avatar"
import { copyWithToast, utcTimestamp } from "@/components/access-format"
import {
  DataTableEmptyState,
  dataTableRowMenuTriggerClassName,
} from "@/components/data-table"
import { DataTable } from "@/components/data-table-view"
import {
  DataTableToolbar,
  DataTableWorkspace,
} from "@/components/data-table-workspace"
import type { IdentityStatusPresentation } from "@/components/identity-name"
import { instanceKindIcons } from "@/components/instance-kind-icon"
import { InstanceKindCounts } from "@/components/instance-kind-counts"
import { ConfirmDialog } from "@/components/network/network-page"
import { LocalDateTime } from "@/components/local-date-time"
import { LogOutEverywhereButton } from "@/components/log-out-everywhere-button"
import { RedactedText } from "@/components/redacted-text"
import { RelativeTime } from "@/components/relative-time"
import { StatusIndicator } from "@/components/status-indicator"
import { UserAccessDialog } from "@/components/user-access-dialog"
import { WorkspaceMetaSeparator } from "@/components/workspace-header"
import {
  AcceptInvitationsDialog,
  invalidateUsers,
  RemoveUserDialog,
  SignOutSessionsDialog,
  UserStatusDialog,
} from "@/components/user-account-dialogs"
import { WorkspaceDialog } from "@/components/workspaces/workspace-dialog"
import {
  createDataTableColumnHelper,
  dataTableColumnMeta,
  defineDataTable,
} from "@/lib/data-table"
import { createDataTableSearchStore } from "@/lib/data-table-search"
import type { DataTableSource } from "@/lib/data-table-source"
import { roleLabel, stateLabel } from "@/lib/managed-user"
import { canAccessActivity } from "@/lib/navigation-destinations"
import { notificationResourceHref } from "@/lib/notification-links"
import { accessCapabilitiesQueryOptions } from "@/lib/query-options"
import { workspaceRoleLabels } from "@/lib/workspaces"
import { updateResourceAccess } from "@/server/resource-access"
import {
  getUserProfile,
  issueAccountClaim,
  manuallyVerifyUser,
  type ManagedUser,
  type UserActionAllowance,
  type UserProfile,
  type UserProfileResource,
  type UserWorkspace,
} from "@/server/users"

type Nested =
  "access" | "status" | "remove" | "accept" | "signOut" | { workspace: string }

/**
 * One person: who they are, what they reach, how they sign in, and quick
 * ways to their activity and what the viewer may change. What it offers
 * comes from the server, which decides what the viewer may do to them.
 */
export const UserDialog = memo(function UserDialog({
  userId,
  onClose,
}: {
  userId: string
  onClose: () => void
}) {
  // Keyed under "users", which the access topic invalidates, so changes made
  // here or elsewhere show without a poll.
  const profile = useQuery({
    queryKey: ["users", "profile", userId],
    queryFn: () => getUserProfile({ data: { userId } }),
  })
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
    >
      <DialogContent
        // The header holds the close button, beside the person's actions.
        showCloseButton={false}
        // The first focusable is the email, which reveals itself on focus, so
        // opening focuses the first quick link instead.
        initialFocus={() =>
          document.querySelector<HTMLElement>("[data-user-dialog-focus] > *") ??
          true
        }
        className="flex h-[min(46rem,calc(100dvh-2rem))] flex-col gap-0 overflow-hidden bg-[color-mix(in_oklab,var(--surface-overlay)_97%,transparent)] p-0 sm:max-w-3xl"
      >
        {profile.data ? (
          <ProfileContent profile={profile.data} onClose={onClose} />
        ) : (
          <>
            <DialogTitle className="sr-only">User</DialogTitle>
            <DialogDescription className="sr-only">
              Loading this person.
            </DialogDescription>
            <DialogClose
              render={
                <Button
                  variant="ghost"
                  size="icon-sm"
                  className="absolute top-3 right-3 text-muted-foreground hover:text-foreground"
                />
              }
            >
              <X />
              <span className="sr-only">Close</span>
            </DialogClose>
            {profile.error ? (
              <p role="alert" className="type-support p-5 text-destructive">
                {profile.error.message}
              </p>
            ) : (
              <ProfileSkeleton />
            )}
          </>
        )}
      </DialogContent>
    </Dialog>
  )
})

function ProfileSkeleton() {
  return (
    <div className="flex flex-1 flex-col" aria-label="Loading user">
      <div className="flex min-h-20 items-center gap-3.5 border-b px-5 py-3">
        <Skeleton className="size-10 rounded-md" />
        <div className="flex-1 space-y-2">
          <Skeleton className="h-5 w-48" />
          <Skeleton className="h-3.5 w-72 max-w-full" />
        </div>
      </div>
      <div className="flex min-h-12 items-center border-b px-5">
        <Skeleton className="h-4 w-96 max-w-full" />
      </div>
      <Skeleton className="m-5 flex-1" />
    </div>
  )
}

function ProfileContent({
  profile,
  onClose,
}: {
  profile: UserProfile
  onClose: () => void
}) {
  const { user } = profile
  const [nested, setNested] = useState<Nested | null>(null)
  const closeNested = () => setNested(null)
  return (
    <>
      <ProfileHeader profile={profile} onAction={setNested} />
      <AccountFacts profile={profile} onAction={setNested} />
      <InstancesTable profile={profile} />
      {nested === "access" ? (
        <UserAccessDialog userId={user.id} platform onClose={closeNested} />
      ) : nested === "status" ? (
        <UserStatusDialog user={user} onClose={closeNested} />
      ) : nested === "remove" ? (
        <RemoveUserDialog
          user={user}
          onClose={closeNested}
          onRemoved={onClose}
        />
      ) : nested === "accept" ? (
        <AcceptInvitationsDialog user={user} onClose={closeNested} />
      ) : nested === "signOut" ? (
        <SignOutSessionsDialog user={user} onClose={closeNested} />
      ) : nested ? (
        <WorkspaceDialog workspaceId={nested.workspace} onClose={closeNested} />
      ) : null}
    </>
  )
}

const stateStatus: Record<
  ManagedUser["state"],
  IdentityStatusPresentation["tone"]
> = {
  active: "success",
  pending: "warning",
  disabled: "danger",
}

// Laid out like an instance's workspace header: name / role, a meta line,
// and the actions on the right.
function ProfileHeader({
  profile,
  onAction,
}: {
  profile: UserProfile
  onAction: (action: Nested) => void
}) {
  const { user, actions } = profile
  const { data: capabilities } = useQuery(accessCapabilitiesQueryOptions())
  const showActivity = capabilities ? canAccessActivity(capabilities) : false
  return (
    // On phones the actions drop below the person, and close stays beside
    // their name.
    <div className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-3 border-b py-3 pr-3 pl-5 sm:min-h-20 sm:flex-nowrap sm:py-2">
      <div className="flex min-w-0 flex-1 items-center gap-3.5">
        <UserAvatar name={user.name} userId={user.id} size="lg" />
        <div className="@container min-w-0 flex-1">
          <DialogTitle className="flex min-w-0 items-baseline gap-1.5 font-heading tracking-[-0.03em]">
            <span className="min-w-0 truncate text-lg font-semibold text-foreground sm:text-xl">
              {user.name}
            </span>
            <span className="shrink-0 text-border">/</span>
            <span
              className={cn(
                "shrink-0 text-sm font-medium text-muted-foreground sm:text-base",
                user.role === "admin" && "text-primary-ink"
              )}
            >
              {roleLabel(user.role)}
            </span>
          </DialogTitle>
          <DialogDescription className="sr-only">
            Their account, what they can reach, and what you can change.
          </DialogDescription>
          <div className="type-meta mt-0.5 flex min-w-0 items-center gap-1.5 overflow-hidden whitespace-nowrap text-muted-foreground">
            <StatusIndicator
              status={{
                label: stateLabel(user),
                tone: stateStatus[user.state],
              }}
            />
            <WorkspaceMetaSeparator />
            {user.invitedRole && user.role !== "admin" ? (
              <>
                <span className="shrink-0">
                  Invited as {roleLabel(user.invitedRole)}
                </span>
                <WorkspaceMetaSeparator />
              </>
            ) : null}
            <RedactedText
              label="email address"
              value={user.email}
              className="-mx-1 -my-0.5 min-w-0 truncate px-1 py-0.5 font-mono"
            />
          </div>
        </div>
      </div>
      <nav
        aria-label={`Quick links for ${user.name}`}
        data-user-dialog-focus
        className="order-last flex w-full flex-wrap items-center gap-2 sm:order-none sm:w-auto sm:shrink-0 sm:flex-nowrap"
      >
        {showActivity ? (
          user.hasCredential ? (
            <Button asChild variant="outline" size="sm">
              <Link to="/activity" search={{ user: user.id }}>
                <Activity />
                Activity
              </Link>
            </Button>
          ) : (
            <Tooltip>
              <TooltipTrigger asChild>
                {/* A disabled button gets no pointer events, so the tooltip hangs on its wrapper. */}
                <span className="inline-flex" tabIndex={0}>
                  <Button
                    variant="outline"
                    size="sm"
                    disabled
                    aria-label="Activity: they haven't signed in yet"
                  >
                    <Activity />
                    Activity
                  </Button>
                </span>
              </TooltipTrigger>
              <TooltipContent side="bottom">
                They haven&apos;t signed in yet, so they have no activity
              </TooltipContent>
            </Tooltip>
          )
        ) : null}
        {actions.manageAccess === true ? (
          <Button
            variant="outline"
            size="sm"
            onClick={() => onAction("access")}
          >
            <KeyRound />
            Manage access
          </Button>
        ) : null}
        <MoreActions user={user} actions={actions} onAction={onAction} />
      </nav>
      <div className="flex shrink-0 items-center gap-2 sm:self-center">
        <span aria-hidden className="hidden h-5 w-px bg-border sm:block" />
        <DialogClose
          render={
            <Button
              variant="ghost"
              size="icon-sm"
              className="text-muted-foreground hover:text-foreground"
            />
          }
        >
          <X />
          <span className="sr-only">Close</span>
        </DialogClose>
      </div>
    </div>
  )
}

/**
 * Everything else the viewer may do to them, in one menu so the dialog stays
 * about the person. Blocked actions stay listed, with why.
 */
function MoreActions({
  user,
  actions,
  onAction,
}: {
  user: ManagedUser
  actions: UserProfile["actions"]
  onAction: (action: Nested) => void
}) {
  const enabled = user.status === "enabled"
  const invitations = user.access.pending + (user.invitedRole ? 1 : 0)
  return (
    <DropdownMenu>
      <Tooltip>
        <TooltipTrigger asChild>
          <DropdownMenuTrigger asChild>
            <Button
              variant="outline"
              size="icon-sm"
              aria-label={`More actions for ${user.name}`}
            >
              <EllipsisVertical />
            </Button>
          </DropdownMenuTrigger>
        </TooltipTrigger>
        <TooltipContent side="bottom">More actions</TooltipContent>
      </Tooltip>
      <DropdownMenuContent align="end" className="w-60">
        {actions.acceptInvitations ? (
          <ActionItem
            allowance={actions.acceptInvitations}
            icon={MailCheck}
            label={
              invitations === 1 ? "Accept invitation" : "Accept invitations"
            }
            onSelect={() => onAction("accept")}
          />
        ) : null}
        <DropdownMenuItem asChild>
          <a href={`mailto:${user.email}`}>
            <Mail /> Send email
          </a>
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => copyWithToast(user.email, "Email")}>
          <Copy /> Copy email
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => copyWithToast(user.id, "User ID")}>
          <Copy /> Copy user ID
        </DropdownMenuItem>
        {actions.changeStatus || actions.remove ? (
          <DropdownMenuSeparator />
        ) : null}
        {actions.changeStatus ? (
          <ActionItem
            allowance={actions.changeStatus}
            icon={enabled ? Ban : UserCheck}
            label={enabled ? "Disable account" : "Enable account"}
            onSelect={() => onAction("status")}
          />
        ) : null}
        {actions.remove ? (
          <ActionItem
            allowance={actions.remove}
            icon={Trash2}
            label="Remove from Kiln"
            destructive
            onSelect={() => onAction("remove")}
          />
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/** A menu action the server allowed, or greyed out with why it's blocked. */
function ActionItem({
  allowance,
  icon: Icon,
  label,
  destructive = false,
  onSelect,
}: {
  allowance: UserActionAllowance
  icon: LucideIcon
  label: string
  destructive?: boolean
  onSelect: () => void
}) {
  const blocked = allowance !== true
  return (
    <DropdownMenuItem
      variant={destructive ? "destructive" : "default"}
      disabled={blocked}
      className={blocked ? "items-start" : undefined}
      onSelect={onSelect}
    >
      <Icon className={blocked ? "mt-0.5" : undefined} />
      {blocked ? (
        <span className="flex min-w-0 flex-col">
          <span>{label}</span>
          <span className="type-meta text-muted-foreground">{allowance}</span>
        </span>
      ) : (
        label
      )}
    </DropdownMenuItem>
  )
}

/**
 * When they joined, when they were last online, and how they sign in, on one
 * line that always renders, so nothing below it moves. What their account
 * needs, a claim link or manual verification, sits at its end.
 */
function AccountFacts({
  profile,
  onAction,
}: {
  profile: UserProfile
  onAction: (action: Nested) => void
}) {
  const { user, actions } = profile
  return (
    <dl className="flex min-h-12 shrink-0 flex-wrap items-center gap-x-8 gap-y-2 border-b px-5 py-2">
      <Fact label="Joined">
        <LocalDateTime dateOnly timestamp={user.createdAt} />
      </Fact>
      <Fact label="Last online">
        {user.lastActiveAt ? (
          <RelativeTime timestamp={Date.parse(user.lastActiveAt)} />
        ) : user.hasCredential ? (
          "Not signed in"
        ) : (
          "Never"
        )}
      </Fact>
      <SignInFact profile={profile} />
      <WorkspacesFact
        workspaces={profile.workspaces}
        onOpen={(workspace) => onAction({ workspace })}
      />
      {actions.issueClaim === true ||
      actions.verify === true ||
      actions.signOut ? (
        <div className="ml-auto flex items-center gap-2">
          {actions.issueClaim === true ? <ClaimLinkButton user={user} /> : null}
          {actions.verify === true ? <VerifyButton user={user} /> : null}
          {actions.signOut ? (
            <SignOutButton
              allowance={actions.signOut}
              onSelect={() => onAction("signOut")}
            />
          ) : null}
        </div>
      ) : null}
    </dl>
  )
}

function Fact({
  label,
  title,
  tone,
  children,
}: {
  label: string
  /** The full story, when the value only fits its short form. */
  title?: string
  tone?: "warn" | "danger"
  children: ReactNode
}) {
  return (
    <div className="flex min-w-0 items-baseline gap-2" title={title}>
      <dt className="type-technical-label shrink-0 text-[0.6875rem] text-muted-foreground">
        {label}
      </dt>
      <dd
        className={cn(
          "type-control-sm min-w-0 truncate",
          tone === "warn" && "text-amber-700 dark:text-amber-300",
          tone === "danger" && "text-destructive"
        )}
      >
        {children}
      </dd>
    </div>
  )
}

/** The workspaces they're in, whose Relays they reach, or invited to. */
function WorkspacesFact({
  workspaces,
  onOpen,
}: {
  workspaces: ReadonlyArray<UserWorkspace>
  onOpen: (workspaceId: string) => void
}) {
  if (!workspaces.length) return null
  const partOf = ({ role, state }: UserWorkspace) =>
    `${state === "invited" ? "invited as " : ""}${workspaceRoleLabels[role].toLowerCase()}`
  return (
    <Fact
      label={workspaces.length === 1 ? "Workspace" : "Workspaces"}
      title={workspaces
        .map((workspace) => `${workspace.name} (${partOf(workspace)})`)
        .join("\n")}
    >
      {workspaces.map((workspace, index) => (
        <Fragment key={workspace.id}>
          {index ? ", " : null}
          <button
            type="button"
            aria-haspopup="dialog"
            className="rounded-sm underline-offset-2 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring/50"
            onClick={() => onOpen(workspace.id)}
          >
            {workspace.name}
          </button>{" "}
          ({partOf(workspace)})
        </Fragment>
      ))}
    </Fact>
  )
}

/** Whether they can sign in: disabled, not set up, unverified, or how they're verified. */
function SignInFact({ profile }: { profile: UserProfile }) {
  const { user } = profile
  if (user.status === "disabled") {
    const by = profile.statusChangedByName
      ? `by ${profile.statusChangedByName}`
      : null
    const until = user.statusExpiresAt
      ? `until ${utcTimestamp(user.statusExpiresAt)}`
      : null
    return (
      <Fact
        label="Disabled"
        tone="danger"
        title={[
          [
            "Disabled",
            by,
            user.statusChangedAt ? utcTimestamp(user.statusChangedAt) : null,
          ]
            .filter(Boolean)
            .join(" "),
          until,
          user.statusReason ? `“${user.statusReason}”` : null,
        ]
          .filter(Boolean)
          .join("\n")}
      >
        {user.statusReason
          ? `“${user.statusReason}”`
          : [by, until].filter(Boolean).join(", ") || "Yes"}
      </Fact>
    )
  }
  if (!user.hasCredential)
    return (
      <Fact
        label="Sign-in"
        tone="warn"
        title="They haven't set up a password or passkey yet. A claim link lets them, and verifies their account."
      >
        Not set up
      </Fact>
    )
  const ways = [
    user.emailVerifiedAt && "Email",
    user.manuallyVerifiedAt && "Manually",
    user.legacyVerificationRecordedAt && "Legacy trust",
  ].filter(Boolean)
  if (!ways.length)
    return (
      <Fact
        label="Verified"
        tone="warn"
        title="They can't use Kiln until their account is verified."
      >
        Not yet
      </Fact>
    )
  return (
    <Fact
      label="Verified"
      title={[
        user.emailVerifiedAt &&
          `Email verified ${utcTimestamp(user.emailVerifiedAt)}`,
        user.manuallyVerifiedAt &&
          `Manually verified ${utcTimestamp(user.manuallyVerifiedAt)}`,
        user.legacyVerificationRecordedAt &&
          `Legacy trust recorded ${utcTimestamp(user.legacyVerificationRecordedAt)}; original method unknown`,
      ]
        .filter(Boolean)
        .join("\n")}
    >
      {ways.join(" + ")}
    </Fact>
  )
}

/**
 * A claim link in a popover, so the page stays put. Issuing one stops any
 * earlier link from working, so opening the popover never issues one by
 * itself; the link stays to copy again until it expires or the dialog closes.
 */
function ClaimLinkButton({ user }: { user: ManagedUser }) {
  const client = useQueryClient()
  // Controlled, so opening it re-renders and checks the link's expiry.
  const [open, setOpen] = useState(false)
  const claim = useMutation({
    mutationFn: () => issueAccountClaim({ data: { userId: user.id } }),
    onSuccess: () => invalidateUsers(client),
  })
  const link =
    claim.data && Date.parse(claim.data.expiresAt) > Date.now()
      ? claim.data
      : undefined
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button variant="outline" size="sm">
          <Link2 />
          {link ? "View claim link" : "Issue claim link"}
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-96 space-y-3">
        <div className="space-y-1">
          <p className="type-card-title">Claim link</p>
          <p className="type-support text-muted-foreground">
            Opening it lets {user.name} set a password or passkey, and verifies
            their account.
          </p>
        </div>
        {link ? (
          <div className="space-y-1.5">
            <div className="flex gap-2">
              <Input
                readOnly
                aria-label={`Claim link for ${user.email}`}
                value={link.claimUrl}
                onFocus={(event) => event.currentTarget.select()}
                className="font-mono text-xs"
              />
              <Button
                variant="outline"
                onClick={() => copyWithToast(link.claimUrl, "Claim link")}
              >
                <Copy />
                Copy
              </Button>
            </div>
            <p className="type-meta text-muted-foreground">
              Works once. Expires {utcTimestamp(link.expiresAt)}.
            </p>
          </div>
        ) : (
          <div className="flex items-center gap-3">
            <p className="type-meta min-w-0 flex-1 text-muted-foreground">
              {claim.data
                ? "That link expired. A new one stops any earlier link from working."
                : "Issuing a link stops any earlier one from working."}
            </p>
            <Button
              size="sm"
              disabled={claim.isPending}
              onClick={() => claim.mutate()}
            >
              {claim.isPending ? "Issuing…" : "Issue link"}
            </Button>
          </div>
        )}
        {claim.error ? (
          <p role="alert" className="type-support text-destructive">
            {claim.error.message}
          </p>
        ) : null}
      </PopoverContent>
    </Popover>
  )
}

/** Trusts their account by hand, without the emailed check. */
function VerifyButton({ user }: { user: ManagedUser }) {
  const client = useQueryClient()
  const verify = useMutation({
    mutationFn: () => manuallyVerifyUser({ data: { userId: user.id } }),
    onSuccess: () => {
      showToast({
        type: "success",
        message: `${user.name} verified manually`,
      })
      invalidateUsers(client)
    },
    onError: (error) => showToast({ type: "error", message: error.message }),
  })
  return (
    <Button
      variant="outline"
      size="sm"
      disabled={verify.isPending}
      title="Trust their account without the emailed check"
      onClick={() => verify.mutate()}
    >
      <UserCheck />
      Verify manually
    </Button>
  )
}

/** Logs them out everywhere, or greyed out with why it can't. */
function SignOutButton({
  allowance,
  onSelect,
}: {
  allowance: UserActionAllowance
  onSelect: () => void
}) {
  if (allowance === true) return <LogOutEverywhereButton onClick={onSelect} />
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        {/* A disabled button gets no pointer events, so the tooltip hangs on its wrapper. */}
        <span className="inline-flex" tabIndex={0} aria-label={allowance}>
          <LogOutEverywhereButton disabled />
        </span>
      </TooltipTrigger>
      <TooltipContent side="bottom">{allowance}</TooltipContent>
    </Tooltip>
  )
}

const holdLabel: Record<UserProfileResource["hold"], string> = {
  owner: "In charge",
  access: "Access",
  workspace: "Workspace",
  invited: "Invited",
}

// Sorts as text, what they're in charge of first.
const holdRank: Record<UserProfileResource["hold"], string> = {
  owner: "0",
  access: "1",
  workspace: "2",
  invited: "3",
}

const holdTone: Record<UserProfileResource["hold"], string> = {
  owner: "border-primary/35 text-primary-ink",
  access: "text-muted-foreground",
  workspace: "text-muted-foreground",
  invited: "border-amber-500/35 text-amber-700 dark:text-amber-300",
}

const kindLabel = (resource: UserProfileResource) =>
  nounLabel(instanceNouns[instanceKind(resource.scope.resourceType)])

const resourceKey = (resource: UserProfileResource) =>
  `${resource.scope.resourceType}:${resource.scope.relayId}:${resource.scope.resourceId}`

const resourceColumns = createDataTableColumnHelper<UserProfileResource>()

function resourceTable(onRevoke: (resource: UserProfileResource) => void) {
  return defineDataTable({
    ariaLabel: "Instances",
    columns: resourceColumns.columns([
      resourceColumns.accessor((row) => row.name, {
        id: "name",
        header: "Name",
        sortFn: "text",
        cell: ({ row }) => <ResourceName resource={row.original} />,
        meta: dataTableColumnMeta(
          { width: "minmax(0,1fr)" },
          { cellClassName: "pl-5", headerClassName: "pl-5" }
        ),
      }),
      resourceColumns.accessor(kindLabel, {
        id: "kind",
        header: "Kind",
        sortFn: "text",
        cell: ({ getValue }) => (
          <span className="truncate text-[0.8125rem] text-muted-foreground">
            {getValue()}
          </span>
        ),
        meta: dataTableColumnMeta({ hideBelow: "sm", width: "7.5rem" }),
      }),
      resourceColumns.accessor(
        (row) =>
          instanceKind(row.scope.resourceType) === "relay" ? "" : row.relayName,
        {
          id: "relay",
          header: "Relay",
          sortFn: "text",
          cell: ({ getValue }) => (
            <span className="truncate text-[0.8125rem] text-muted-foreground">
              {getValue() || "—"}
            </span>
          ),
          meta: dataTableColumnMeta({
            hideBelow: "md",
            width: "minmax(7rem,0.7fr)",
          }),
        }
      ),
      resourceColumns.accessor((row) => holdRank[row.hold], {
        id: "hold",
        header: "Access",
        sortFn: "text",
        cell: ({ row }) => (
          <Badge variant="outline" className={holdTone[row.original.hold]}>
            {holdLabel[row.original.hold]}
          </Badge>
        ),
        meta: dataTableColumnMeta({ width: "7.5rem" }),
      }),
      resourceColumns.display({
        id: "actions",
        header: () => <span className="sr-only">Actions</span>,
        enableSorting: false,
        cell: ({ row }) => (
          <ResourceActions resource={row.original} onRevoke={onRevoke} />
        ),
        // Above the row's link, so opening the menu doesn't open the instance.
        meta: dataTableColumnMeta(
          { width: "3.25rem" },
          { cellClassName: "relative z-10 justify-end pr-3 pl-0" }
        ),
      }),
    ]),
    getRowId: resourceKey,
    search: {
      fields: [(row) => row.name, (row) => row.relayName, kindLabel],
    },
  })
}

/** What they own, reach, or are invited to, each linking to its page. */
function InstancesTable({ profile }: { profile: UserProfile }) {
  const { user, resources, workspaces } = profile
  const admin = user.role === "admin"
  const inWorkspace = workspaces.some(({ state }) => state === "active")
  const [searchStore] = useState(() => createDataTableSearchStore())
  const [revoking, setRevoking] = useState<UserProfileResource | null>(null)
  const definition = useMemo(() => resourceTable(setRevoking), [])
  const source = useMemo<DataTableSource<UserProfileResource>>(
    () => ({ body: { kind: "ready" }, refreshing: false, rows: resources }),
    [resources]
  )
  return (
    <>
      <DataTableWorkspace
        // The toolbar lines up with the rows and the facts above.
        className="min-h-64 rounded-none border-0 bg-transparent [&_[data-slot=data-table-toolbar]]:px-5"
        toolbar={
          <DataTableToolbar
            search={{
              ariaLabel: "Search instances",
              placeholder: "Search instances",
              store: searchStore,
              closeMobileWhenEmpty: true,
            }}
            controls={
              <span className="type-meta hidden items-center gap-3 text-muted-foreground sm:flex">
                <InstanceKindCounts counts={user.access} />
              </span>
            }
            actions={
              admin ? (
                <Tooltip>
                  <TooltipTrigger asChild>
                    <span
                      tabIndex={0}
                      className="type-meta inline-flex items-center gap-1.5 rounded-md text-primary-ink outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
                    >
                      <ShieldCheck aria-hidden className="size-3.5" />
                      Reaches every instance
                    </span>
                  </TooltipTrigger>
                  <TooltipContent side="bottom" className="max-w-64">
                    As a Kiln Admin, they reach every Relay, game server, App,
                    and database. Listed are the ones they're in charge of.
                  </TooltipContent>
                </Tooltip>
              ) : null
            }
          />
        }
      >
        <DataTable
          definition={definition}
          searchStore={searchStore}
          source={source}
          emptyState={({ searchActive }) => (
            <DataTableEmptyState
              icon={<Boxes className="size-6 text-muted-foreground/45" />}
              title={
                searchActive
                  ? "No instances match your search"
                  : admin
                    ? "In charge of nothing yet"
                    : inWorkspace
                      ? "Nothing in their workspaces yet"
                      : "No access yet"
              }
              description={
                searchActive
                  ? null
                  : admin
                    ? "As a Kiln Admin, they still reach every instance."
                    : inWorkspace
                      ? "They reach every Relay added there, with their role."
                      : "Manage access to invite them to a Relay, game server, or database."
              }
            />
          )}
        />
      </DataTableWorkspace>
      {revoking ? (
        <RevokeAccessDialog
          user={user}
          resource={revoking}
          onClose={() => setRevoking(null)}
        />
      ) : null}
    </>
  )
}

const ResourceActions = memo(function ResourceActions({
  resource,
  onRevoke,
}: {
  resource: UserProfileResource
  onRevoke: (resource: UserProfileResource) => void
}) {
  // As copy writes it mid-sentence: "game server", "Relay".
  const noun = instanceNouns[instanceKind(resource.scope.resourceType)]
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={`Actions for ${resource.name}`}
          className={dataTableRowMenuTriggerClassName}
        >
          <EllipsisVertical />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-48">
        <DropdownMenuItem asChild>
          <Link to={resourceHref(resource)}>
            <SquareArrowOutUpRight /> Open {noun}
          </Link>
        </DropdownMenuItem>
        <DropdownMenuItem
          onSelect={() =>
            copyWithToast(resource.scope.resourceId, `${nounLabel(noun)} ID`)
          }
        >
          <Copy /> Copy {noun} ID
        </DropdownMenuItem>
        {resource.grant ? (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              variant="destructive"
              onSelect={() => onRevoke(resource)}
            >
              {resource.hold === "invited" ? <MailX /> : <UserMinus />}
              {resource.hold === "invited"
                ? "Cancel invitation"
                : "Revoke access"}
            </DropdownMenuItem>
          </>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  )
})

/** Takes away their grant on one resource, or its unanswered invitation. */
function RevokeAccessDialog({
  user,
  resource,
  onClose,
}: {
  user: ManagedUser
  resource: UserProfileResource
  onClose: () => void
}) {
  const client = useQueryClient()
  const invited = resource.hold === "invited"
  const revoke = useMutation({
    mutationFn: () => {
      const { scope, grant } = resource
      // Apps share access through their own grants, so only these kinds
      // carry one here.
      if (!grant || scope.resourceType === "app")
        throw new Error("There's no access to revoke")
      return updateResourceAccess({
        data: {
          relayId: scope.relayId,
          resourceType: scope.resourceType,
          resourceId: scope.resourceId,
          id: grant.id,
          revision: grant.revision,
          revoke: true,
          selections: [],
          presetIds: [],
          builtinKeys: [],
        },
      })
    },
    onSuccess: () => {
      showToast({
        type: "success",
        message: invited
          ? `Invitation to ${resource.name} cancelled`
          : `Revoked ${user.name}'s grant on ${resource.name}`,
      })
      invalidateUsers(client)
      onClose()
    },
  })
  return (
    <ConfirmDialog
      title={invited ? "Cancel invitation?" : "Revoke access?"}
      action={invited ? "Cancel invitation" : "Revoke access"}
      pending={revoke.isPending}
      error={revoke.error?.message ?? null}
      onConfirm={() => revoke.mutate()}
      onOpenChange={(open) => {
        if (!open && !revoke.isPending) onClose()
      }}
    >
      {invited
        ? `${user.name} won't be able to accept their invitation to ${resource.name}.`
        : `${user.name} loses the permissions granted to them on ${resource.name}.${instanceKind(resource.scope.resourceType) === "relay" ? "" : " What a grant on its Relay gives them stays."} You can invite them again later.`}
    </ConfirmDialog>
  )
}

const resourceHref = (resource: UserProfileResource) =>
  notificationResourceHref({
    type: resource.scope.resourceType,
    id: resource.scope.resourceId,
    relayId: resource.scope.relayId,
    name: resource.name,
  })

const ResourceName = memo(function ResourceName({
  resource,
}: {
  resource: UserProfileResource
}) {
  const kind = instanceKind(resource.scope.resourceType)
  const Icon = instanceKindIcons[kind]
  return (
    <Link
      to={resourceHref(resource)}
      // Covers the row, so clicking anywhere on it opens the instance.
      className="flex min-w-0 items-center gap-3 outline-none after:absolute after:inset-0 focus-visible:after:ring-2 focus-visible:after:ring-ring/50 focus-visible:after:ring-inset"
    >
      <Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
      <span className="flex min-w-0 flex-col">
        <span className="truncate text-sm font-medium">{resource.name}</span>
        <span className="type-meta truncate text-muted-foreground md:hidden">
          {nounLabel(instanceNouns[kind])}
          {kind === "relay" ? "" : ` on ${resource.relayName}`}
        </span>
      </span>
    </Link>
  )
})
