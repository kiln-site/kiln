import { memo, useState, type ReactNode } from "react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { Link } from "@tanstack/react-router"
import {
  Activity,
  Ban,
  ChevronRight,
  Copy,
  KeyRound,
  Link2,
  Mail,
  MailCheck,
  ShieldCheck,
  Trash2,
  UserCheck,
  type LucideIcon,
} from "lucide-react"
import { instanceKind, instanceNouns, nounLabel } from "@workspace/contracts"
import { Badge } from "@workspace/ui/components/badge"
import { Button } from "@workspace/ui/components/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@workspace/ui/components/dialog"
import { Input } from "@workspace/ui/components/input"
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
import { instanceKindIcons } from "@/components/instance-kind-icon"
import { InstanceKindCounts } from "@/components/instance-kind-counts"
import { RedactedText } from "@/components/redacted-text"
import { RelativeTime } from "@/components/relative-time"
import { UserAccessDialog } from "@/components/user-access-dialog"
import {
  AcceptInvitationsDialog,
  invalidateUsers,
  RemoveUserDialog,
  UserStatusDialog,
} from "@/components/user-account-dialogs"
import { roleLabel, stateLabel } from "@/lib/managed-user"
import { canAccessActivity } from "@/lib/navigation-destinations"
import { notificationResourceHref } from "@/lib/notification-links"
import { accessCapabilitiesQueryOptions } from "@/lib/query-options"
import {
  getUserProfile,
  issueAccountClaim,
  manuallyVerifyUser,
  type ManagedUser,
  type UserActionAllowance,
  type UserProfile,
  type UserProfileResource,
} from "@/server/users"

type Nested = "access" | "status" | "remove" | "accept"

/** Resources shown before "Show all", so a large holder opens quickly. */
const resourcePreview = 8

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
        // The first focusable is the email, which reveals itself on focus, so
        // opening focuses the first quick link instead.
        initialFocus={() =>
          document.querySelector<HTMLElement>("[data-user-dialog-focus] > *") ??
          true
        }
        className="flex max-h-[min(46rem,calc(100dvh-2rem))] flex-col gap-0 overflow-hidden bg-[color-mix(in_oklab,var(--surface-overlay)_97%,transparent)] p-0 sm:max-w-2xl"
      >
        {profile.data ? (
          <ProfileContent profile={profile.data} onClose={onClose} />
        ) : (
          <>
            <DialogTitle className="sr-only">User</DialogTitle>
            <DialogDescription className="sr-only">
              Loading this person.
            </DialogDescription>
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
    <div className="space-y-5 p-5" aria-label="Loading user">
      <div className="flex items-center gap-4">
        <Skeleton className="size-14 rounded-full" />
        <div className="flex-1 space-y-2">
          <Skeleton className="h-5 w-40" />
          <Skeleton className="h-4 w-56" />
        </div>
      </div>
      <Skeleton className="h-8 w-full" />
      <Skeleton className="h-28 w-full" />
      <Skeleton className="h-36 w-full" />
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
  const { user, actions } = profile
  const [nested, setNested] = useState<Nested | null>(null)
  const closeNested = () => setNested(null)
  return (
    <>
      <ProfileHeader
        profile={profile}
        onManageAccess={() => setNested("access")}
      />
      <div className="min-h-0 flex-1 overflow-y-auto">
        <AccessSection profile={profile} />
        <AccountSection profile={profile} />
      </div>
      <ProfileFooter
        user={user}
        actions={actions}
        onAction={setNested}
        onClose={onClose}
      />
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
      ) : null}
    </>
  )
}

const stateTone: Record<ManagedUser["state"], string> = {
  active:
    "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
  pending:
    "border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300",
  disabled: "border-destructive/30 bg-destructive/10 text-destructive",
}

const stateDot: Record<ManagedUser["state"], string> = {
  active: "bg-emerald-400",
  pending: "bg-amber-400",
  disabled: "bg-destructive",
}

function ProfileHeader({
  profile,
  onManageAccess,
}: {
  profile: UserProfile
  onManageAccess: () => void
}) {
  const { user, actions } = profile
  const { data: capabilities } = useQuery(accessCapabilitiesQueryOptions())
  const showActivity = capabilities ? canAccessActivity(capabilities) : false
  return (
    <div className="shrink-0 border-b px-5 pt-5 pr-14 pb-4">
      <div className="flex min-w-0 items-center gap-4">
        <UserAvatar
          name={user.name}
          userId={user.id}
          size="lg"
          // The avatar's own size wins over a plain class.
          className="size-14!"
          fallbackClassName="text-lg"
        />
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <DialogTitle className="truncate">{user.name}</DialogTitle>
            <span
              className={cn(
                "type-label inline-flex h-5 shrink-0 items-center gap-1.5 rounded-full border px-2",
                stateTone[user.state]
              )}
            >
              <span
                aria-hidden
                className={cn("size-1.5 rounded-full", stateDot[user.state])}
              />
              {stateLabel(user)}
            </span>
            <RoleBadge user={user} />
          </div>
          <DialogDescription className="sr-only">
            Their account, what they can reach, and what you can change.
          </DialogDescription>
          <RedactedText
            label="email address"
            value={user.email}
            className="-mx-1 -my-1 max-w-full self-start truncate px-1 py-1 font-mono text-xs text-muted-foreground"
          />
          <p className="type-meta flex min-w-0 flex-wrap items-center gap-x-1.5 text-muted-foreground">
            <span>Added</span>
            <RelativeTime timestamp={Date.parse(user.createdAt)} />
            <span aria-hidden>·</span>
            {user.lastActiveAt ? (
              <>
                <span>Active</span>
                <RelativeTime timestamp={Date.parse(user.lastActiveAt)} />
              </>
            ) : (
              <span>
                {user.hasCredential ? "Not signed in" : "Hasn't signed in yet"}
              </span>
            )}
          </p>
        </div>
      </div>
      <nav
        aria-label={`Quick links for ${user.name}`}
        data-user-dialog-focus
        className="mt-4 flex flex-wrap gap-2"
      >
        {showActivity ? (
          user.hasCredential ? (
            <Button asChild variant="outline" size="sm">
              <Link to="/activity" search={{ user: user.id }}>
                <Activity />
                Activity history
              </Link>
            </Button>
          ) : (
            <BlockedButton
              icon={Activity}
              label="Activity history"
              reason="They haven't signed in yet, so they have no activity"
            />
          )
        ) : null}
        {actions.manageAccess === true ? (
          <Button variant="outline" size="sm" onClick={onManageAccess}>
            <KeyRound />
            Manage access
          </Button>
        ) : null}
        <Button asChild variant="outline" size="sm">
          <a href={`mailto:${user.email}`}>
            <Mail />
            Email
          </a>
        </Button>
        <Button
          variant="outline"
          size="sm"
          onClick={() => copyWithToast(user.id, "User ID")}
        >
          <Copy />
          Copy ID
        </Button>
      </nav>
    </div>
  )
}

function RoleBadge({ user }: { user: ManagedUser }) {
  const admin = user.role === "admin"
  return (
    <>
      <Badge
        variant="outline"
        className={cn(
          "shrink-0",
          admin && "border-primary/40 text-primary-ink"
        )}
      >
        {roleLabel(user.role)}
      </Badge>
      {user.invitedRole && !admin ? (
        <Badge variant="outline" className="shrink-0 text-muted-foreground">
          Invited as {roleLabel(user.invitedRole)}
        </Badge>
      ) : null}
    </>
  )
}

function Section({
  title,
  aside,
  children,
}: {
  title: string
  aside?: ReactNode
  children: ReactNode
}) {
  return (
    <section className="space-y-3 border-b px-5 py-4 last:border-b-0">
      <div className="flex items-center justify-between gap-3">
        <h3 className="type-card-title">{title}</h3>
        {aside}
      </div>
      {children}
    </section>
  )
}

function AccessSection({ profile }: { profile: UserProfile }) {
  const { user, resources } = profile
  const [showAll, setShowAll] = useState(false)
  const admin = user.role === "admin"
  const shown = showAll ? resources : resources.slice(0, resourcePreview)
  const pending = user.access.pending + (user.invitedRole ? 1 : 0)
  return (
    <Section
      title="Instances"
      aside={
        <span className="type-meta flex items-center gap-3 text-muted-foreground">
          <InstanceKindCounts counts={user.access} />
        </span>
      }
    >
      {admin ? (
        <p className="type-support flex items-start gap-2 rounded-lg border border-primary/25 bg-primary/5 px-3 py-2 text-foreground">
          <ShieldCheck className="mt-0.5 size-4 shrink-0 text-primary-ink" />
          As a Kiln Admin, they reach every Relay, game server, App, and
          database.
          {resources.length ? " These are the ones they own." : ""}
        </p>
      ) : null}
      {user.access.owned || pending ? (
        <p className="type-meta text-muted-foreground">
          {[
            user.access.owned ? `Owns ${user.access.owned}` : null,
            pending
              ? `${pending} unanswered invitation${pending === 1 ? "" : "s"}`
              : null,
          ]
            .filter(Boolean)
            .join(" · ")}
        </p>
      ) : null}
      {resources.length ? (
        <ul className="-mx-2 flex flex-col">
          {shown.map((resource) => (
            <ResourceRow
              key={`${resource.scope.resourceType}:${resource.scope.relayId}:${resource.scope.resourceId}`}
              resource={resource}
            />
          ))}
        </ul>
      ) : admin ? null : (
        <p className="type-support text-muted-foreground">
          No access yet. Manage access to invite them to a Relay, game server,
          or database.
        </p>
      )}
      {resources.length > resourcePreview ? (
        <Button
          variant="ghost"
          size="sm"
          className="-ml-2"
          onClick={() => setShowAll((value) => !value)}
        >
          {showAll ? "Show fewer" : `Show all ${resources.length}`}
        </Button>
      ) : null}
    </Section>
  )
}

const holdLabel: Record<UserProfileResource["hold"], string> = {
  owner: "Owner",
  access: "Access",
  invited: "Invited",
}

const holdTone: Record<UserProfileResource["hold"], string> = {
  owner: "border-primary/35 text-primary-ink",
  access: "text-muted-foreground",
  invited: "border-amber-500/35 text-amber-700 dark:text-amber-300",
}

const ResourceRow = memo(function ResourceRow({
  resource,
}: {
  resource: UserProfileResource
}) {
  const kind = instanceKind(resource.scope.resourceType)
  const Icon = instanceKindIcons[kind]
  return (
    <li>
      <Link
        to={notificationResourceHref({
          type: resource.scope.resourceType,
          id: resource.scope.resourceId,
          relayId: resource.scope.relayId,
          name: resource.name,
        })}
        className="group flex min-w-0 items-center gap-3 rounded-md px-2 py-1.5 outline-none hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-ring/50"
      >
        <Icon className="size-4 shrink-0" aria-hidden />
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="truncate text-sm font-medium">{resource.name}</span>
          <span className="type-meta truncate text-muted-foreground">
            {nounLabel(instanceNouns[kind])}
            {kind === "relay" ? "" : ` on ${resource.relayName}`}
          </span>
        </span>
        <Badge
          variant="outline"
          className={cn("shrink-0", holdTone[resource.hold])}
        >
          {holdLabel[resource.hold]}
        </Badge>
        <ChevronRight
          aria-hidden
          className="size-4 shrink-0 text-muted-foreground/60 transition-colors group-hover:text-foreground"
        />
      </Link>
    </li>
  )
})

const signInMethodLabels: Record<string, string> = {
  credential: "Password",
  github: "GitHub",
  google: "Google",
}

function AccountSection({ profile }: { profile: UserProfile }) {
  const { user, security, actions } = profile
  const methods = [
    ...security.signInMethods.map(
      (method) => signInMethodLabels[method] ?? nounLabel(method)
    ),
    ...(security.passkeys
      ? [`${security.passkeys} passkey${security.passkeys === 1 ? "" : "s"}`]
      : []),
  ]
  return (
    <Section title="Account">
      <dl className="grid grid-cols-1 gap-x-6 gap-y-3 sm:grid-cols-2">
        <Fact label="Status">
          {user.status === "disabled" ? "Disabled" : stateLabel(user)}
          {user.statusChangedAt ? (
            <FactNote>
              {user.status === "disabled" ? "Disabled" : "Changed"}
              {profile.statusChangedByName
                ? ` by ${profile.statusChangedByName}`
                : ""}{" "}
              {utcTimestamp(user.statusChangedAt)}
            </FactNote>
          ) : null}
          {user.statusExpiresAt ? (
            <FactNote>Until {utcTimestamp(user.statusExpiresAt)}</FactNote>
          ) : null}
          {user.statusReason ? (
            <FactNote>“{user.statusReason}”</FactNote>
          ) : null}
        </Fact>
        <Fact label="Verification">
          {verificationLabel(user)}
          {user.emailVerifiedAt ? (
            <FactNote>Email {utcTimestamp(user.emailVerifiedAt)}</FactNote>
          ) : null}
          {user.manuallyVerifiedAt ? (
            <FactNote>
              Manually
              {profile.manuallyVerifiedByName
                ? ` by ${profile.manuallyVerifiedByName}`
                : ""}{" "}
              {utcTimestamp(user.manuallyVerifiedAt)}
            </FactNote>
          ) : null}
        </Fact>
        <Fact label="Signs in with">
          {methods.length ? methods.join(", ") : "Not set up yet"}
        </Fact>
        <Fact label="Two-factor">
          {security.twoFactorEnabled ? "On" : "Off"}
        </Fact>
        <Fact label="Sessions">
          {security.activeSessions
            ? `${security.activeSessions} signed in`
            : "None signed in"}
        </Fact>
        <Fact label="User ID">
          <span className="font-mono text-xs">{user.id}</span>
        </Fact>
      </dl>
      {actions.verify || actions.issueClaim ? (
        <AccountActions user={user} actions={actions} />
      ) : null}
    </Section>
  )
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="type-meta text-muted-foreground">{label}</dt>
      <dd className="mt-0.5 text-sm break-words">{children}</dd>
    </div>
  )
}

function FactNote({ children }: { children: ReactNode }) {
  return (
    <span className="type-meta block text-muted-foreground">{children}</span>
  )
}

function verificationLabel(user: ManagedUser) {
  return (
    [
      user.emailVerifiedAt && "Email",
      user.manuallyVerifiedAt && "Manual",
      user.legacyVerificationRecordedAt && "Legacy trust",
    ]
      .filter(Boolean)
      .join(" + ") || "Unverified"
  )
}

// Verifying by hand and issuing a claim link, for an account that needs them.
function AccountActions({
  user,
  actions,
}: {
  user: ManagedUser
  actions: UserProfile["actions"]
}) {
  const client = useQueryClient()
  const [claim, setClaim] = useState<{
    claimUrl: string
    expiresAt: string
  } | null>(null)
  const mutation = useMutation({
    mutationFn: async (action: "verify" | "claim") => {
      if (action === "verify")
        await manuallyVerifyUser({ data: { userId: user.id } })
      else setClaim(await issueAccountClaim({ data: { userId: user.id } }))
      return action
    },
    onSuccess: (action) => {
      showToast({
        type: "success",
        message:
          action === "claim"
            ? "Claim link created"
            : `${user.name} verified manually`,
      })
      invalidateUsers(client)
    },
    onError: (error) => showToast({ type: "error", message: error.message }),
  })
  return (
    <div className="space-y-3 rounded-lg border border-amber-500/25 bg-amber-500/5 p-3">
      <p className="type-support text-foreground">
        {user.hasCredential
          ? "They can't use Kiln until their account is verified."
          : "They haven't set up a password or passkey yet. A claim link lets them, and verifies their account."}
      </p>
      <div className="flex flex-wrap gap-2">
        {actions.verify ? (
          <ActionButton
            allowance={actions.verify}
            icon={UserCheck}
            label="Verify manually"
            disabled={mutation.isPending}
            onClick={() => mutation.mutate("verify")}
          />
        ) : null}
        {actions.issueClaim ? (
          <ActionButton
            allowance={actions.issueClaim}
            icon={Link2}
            label="Issue claim link"
            disabled={mutation.isPending}
            onClick={() => mutation.mutate("claim")}
          />
        ) : null}
      </div>
      {claim ? (
        <div className="space-y-2">
          <div className="flex gap-2">
            <Input
              readOnly
              aria-label={`Claim link for ${user.email}`}
              value={claim.claimUrl}
            />
            <Button
              variant="outline"
              onClick={() => copyWithToast(claim.claimUrl, "Claim link")}
            >
              Copy
            </Button>
          </div>
          <p className="type-meta text-muted-foreground">
            Works once. Expires {utcTimestamp(claim.expiresAt)}.
          </p>
        </div>
      ) : null}
    </div>
  )
}

function ProfileFooter({
  user,
  actions,
  onAction,
  onClose,
}: {
  user: ManagedUser
  actions: UserProfile["actions"]
  onAction: (action: Nested) => void
  onClose: () => void
}) {
  const enabled = user.status === "enabled"
  return (
    <div className="flex shrink-0 flex-wrap items-center gap-2 border-t bg-background/35 px-5 py-3">
      {actions.remove ? (
        <ActionButton
          allowance={actions.remove}
          icon={Trash2}
          label="Remove"
          variant="ghost"
          className="text-destructive/85 hover:bg-destructive/10 hover:text-destructive"
          onClick={() => onAction("remove")}
        />
      ) : null}
      {actions.changeStatus ? (
        <ActionButton
          allowance={actions.changeStatus}
          icon={enabled ? Ban : UserCheck}
          label={enabled ? "Disable account" : "Enable account"}
          variant="ghost"
          className={
            enabled
              ? "text-amber-700 hover:bg-amber-500/10 hover:text-amber-600 dark:text-amber-300"
              : "text-emerald-700 hover:bg-emerald-500/10 hover:text-emerald-600 dark:text-emerald-300"
          }
          onClick={() => onAction("status")}
        />
      ) : null}
      <div className="ml-auto flex flex-wrap gap-2">
        {actions.acceptInvitations ? (
          <ActionButton
            allowance={actions.acceptInvitations}
            icon={MailCheck}
            label="Accept invitations"
            variant="outline"
            onClick={() => onAction("accept")}
          />
        ) : null}
        <Button variant="outline" onClick={onClose}>
          Close
        </Button>
      </div>
    </div>
  )
}

/** An action the server allowed, or disabled with why it's blocked. */
function ActionButton({
  allowance,
  icon: Icon,
  label,
  variant = "outline",
  className,
  disabled = false,
  onClick,
}: {
  allowance: UserActionAllowance
  icon: LucideIcon
  label: string
  variant?: "outline" | "ghost"
  className?: string
  disabled?: boolean
  onClick: () => void
}) {
  if (allowance !== true)
    return (
      <BlockedButton
        icon={Icon}
        label={label}
        reason={allowance}
        variant={variant}
      />
    )
  return (
    <Button
      variant={variant}
      size="sm"
      className={className}
      disabled={disabled}
      onClick={onClick}
    >
      <Icon />
      {label}
    </Button>
  )
}

function BlockedButton({
  icon: Icon,
  label,
  reason,
  variant = "outline",
}: {
  icon: LucideIcon
  label: string
  reason: string
  variant?: "outline" | "ghost"
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        {/* A disabled button gets no pointer events, so the tooltip hangs on its wrapper. */}
        <span className="inline-flex" tabIndex={0}>
          <Button
            variant={variant}
            size="sm"
            disabled
            aria-label={`${label}: ${reason}`}
          >
            <Icon />
            {label}
          </Button>
        </span>
      </TooltipTrigger>
      <TooltipContent side="top">{reason}</TooltipContent>
    </Tooltip>
  )
}
