import * as React from "react"
import { useRouteContext } from "@tanstack/react-router"
import { Check, Copy, LoaderCircle, LogOut, UserPlus, X } from "lucide-react"

import { Button } from "@workspace/ui/components/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@workspace/ui/components/dialog"
import { Input } from "@workspace/ui/components/input"
import { showToast } from "@workspace/ui/components/sonner"
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@workspace/ui/components/tooltip"

import { Field } from "@/components/network/fields"
import { ConfirmDialog } from "@/components/network/network-page"
import { RedactedText } from "@/components/redacted-text"
import { UserIdentity } from "@/components/user-identity"
import { useCopyFeedback } from "@/components/workspace-header"
import {
  FormError,
  RoleSelect,
  readEmail,
  useWorkspaceChange,
} from "@/components/workspaces/workspace-parts"
import {
  managesWorkspace,
  workspaceRoleLabels,
  workspaceRoles,
  type WorkspaceMemberView,
  type WorkspaceRole,
  type WorkspaceView,
} from "@/lib/workspaces"
import {
  changeWorkspaceMember,
  inviteWorkspaceMember,
  removeWorkspaceMember,
} from "@/server/workspaces"

const roleHints: Record<WorkspaceRole, string> = {
  administrator:
    "Everything on its Relays, adding Relays, and who else is here.",
  observer: "Sees what runs on its Relays, and changes nothing.",
  operator:
    "Runs what's on its Relays: power, consoles, files, networks and backups.",
  owner: "Everything, including who owns it and deleting it.",
}

/** Who is in a workspace, and what they do there. */
export function WorkspaceMembers({
  workspace,
  onLeave,
}: {
  workspace: WorkspaceView
  /** Once the viewer has taken themselves out. */
  onLeave?: () => void
}) {
  const viewerId = useRouteContext({
    from: "/_app",
    select: ({ user }) => user.id,
  })
  const [leaving, setLeaving] = React.useState<WorkspaceMemberView | null>(null)
  if (!workspace.members.length)
    return (
      <p className="px-4 py-5 text-center text-xs text-muted-foreground">
        Nobody is in this workspace.
      </p>
    )
  return (
    <>
      <ul className="divide-y">
        {workspace.members.map((member) => (
          <MemberRow
            key={member.id}
            member={member}
            self={member.id === viewerId}
            workspace={workspace}
            onLeave={setLeaving}
          />
        ))}
      </ul>
      {leaving ? (
        <RemoveMemberDialog
          member={leaving}
          self={leaving.id === viewerId}
          workspace={workspace}
          onClose={() => setLeaving(null)}
          onLeft={onLeave}
        />
      ) : null}
    </>
  )
}

const MemberRow = React.memo(function MemberRow({
  member,
  self,
  workspace,
  onLeave,
}: {
  member: WorkspaceMemberView
  self: boolean
  workspace: WorkspaceView
  onLeave: (member: WorkspaceMemberView) => void
}) {
  // A role that can't simply be chosen back, so it's asked about first.
  const [asking, setAsking] = React.useState<{
    readonly handsOver: boolean
    readonly role: WorkspaceRole
  } | null>(null)
  const change = useWorkspaceChange(
    (role: WorkspaceRole) =>
      changeWorkspaceMember({
        data: { member: member.id, role, workspaceId: workspace.id },
      }),
    { onDone: () => setAsking(null), quiet: asking !== null }
  )
  const canChange =
    workspace.canManage && (member.role !== "owner" || workspace.canOwn)
  const invited = member.state === "invited"
  const remove = self ? "Leave" : invited ? "Cancel invitation" : "Remove"
  return (
    <li className="flex min-h-14 items-center gap-3 px-4 py-2">
      <UserIdentity
        className="flex-1"
        // Someone invited is known only by their address, which stays hidden
        // like anyone's, and has no picture to say whose it is.
        email={invited ? member.name : member.email}
        name={invited ? "Invited" : member.name}
        openable={false}
        userId={invited ? null : member.id}
        accessory={
          self ? (
            <span className="shrink-0 text-xs text-muted-foreground">You</span>
          ) : null
        }
      />
      {canChange ? (
        <RoleSelect
          disabled={change.isPending}
          label={`Role of ${member.name}`}
          owners={workspace.canOwn}
          value={change.isPending ? change.variables : member.role}
          onChange={(role) => {
            const handsOver =
              !invited &&
              managesWorkspace(member.role) &&
              !managesWorkspace(role)
            const lower =
              workspaceRoles.indexOf(role) > workspaceRoles.indexOf(member.role)
            if (handsOver || (self && lower)) setAsking({ handsOver, role })
            else change.mutate(role)
          }}
        />
      ) : (
        <span className="text-xs text-muted-foreground">
          {workspaceRoleLabels[member.role]}
        </span>
      )}
      {canChange || self ? (
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              aria-label={
                self ? "Leave workspace" : `${remove}: ${member.name}`
              }
              className="text-muted-foreground"
              size="icon-sm"
              type="button"
              variant="ghost"
              onClick={() => onLeave(member)}
            >
              {self ? <LogOut /> : <X />}
            </Button>
          </TooltipTrigger>
          <TooltipContent>{remove}</TooltipContent>
        </Tooltip>
      ) : null}
      {asking ? (
        <ConfirmDialog
          action="Change role"
          error={change.error?.message ?? null}
          pending={change.isPending}
          title={`Make ${self ? "yourself" : member.name} an ${workspaceRoleLabels[asking.role].toLowerCase()}?`}
          onConfirm={() => change.mutate(asking.role)}
          onOpenChange={(open) => {
            if (open || change.isPending) return
            change.reset()
            setAsking(null)
          }}
        >
          {asking.handsOver
            ? `Another owner takes charge of the Relays ${self ? "you" : "they"} added here. They don't come back with the old role.`
            : null}{" "}
          {self ? "You may need someone else to change it back." : null}
        </ConfirmDialog>
      ) : null}
    </li>
  )
})

function RemoveMemberDialog({
  member,
  self,
  workspace,
  onClose,
  onLeft,
}: {
  member: WorkspaceMemberView
  self: boolean
  workspace: WorkspaceView
  onClose: () => void
  /** Once they've taken themselves out. */
  onLeft?: () => void
}) {
  const invited = member.state === "invited"
  const remove = useWorkspaceChange(
    async () => {
      await removeWorkspaceMember({
        data: { member: member.id, workspaceId: workspace.id },
      })
      // Before anything asks about the workspace again, which they can't see.
      if (self) onLeft?.()
    },
    { onDone: onClose, quiet: true }
  )
  return (
    <ConfirmDialog
      action={self ? "Leave" : invited ? "Cancel invitation" : "Remove"}
      error={remove.error?.message ?? null}
      pending={remove.isPending}
      title={
        self
          ? `Leave the workspace ${workspace.name}?`
          : invited
            ? "Cancel this invitation?"
            : `Remove ${member.name} from the workspace ${workspace.name}?`
      }
      onConfirm={() => remove.mutate()}
      onOpenChange={(open) => {
        if (!open && !remove.isPending) onClose()
      }}
    >
      {invited ? (
        <>
          It's for <RedactedText label="email address" value={member.name} />.
          They can be invited again later.
        </>
      ) : (
        `${self ? "You" : "They"} lose access to everything on its Relays. Another owner takes charge of what ${self ? "you were" : "they were"} in charge of there.`
      )}
    </ConfirmDialog>
  )
}

export function InviteMemberButton({
  workspace,
}: {
  workspace: WorkspaceView
}) {
  const [open, setOpen] = React.useState(false)
  if (!workspace.canManage) return null
  return (
    <>
      <Button
        size="sm"
        type="button"
        variant="outline"
        onClick={() => setOpen(true)}
      >
        <UserPlus />
        Invite
      </Button>
      {open ? (
        <InviteMemberDialog
          workspace={workspace}
          onClose={() => setOpen(false)}
        />
      ) : null}
    </>
  )
}

function InviteMemberDialog({
  workspace,
  onClose,
}: {
  workspace: WorkspaceView
  onClose: () => void
}) {
  const [email, setEmail] = React.useState("")
  const [role, setRole] = React.useState<WorkspaceRole>("operator")
  const invite = useWorkspaceChange(
    async () =>
      inviteWorkspaceMember({
        data: { email: readEmail(email), role, workspaceId: workspace.id },
      }),
    {
      onDone: ({ url }) => {
        if (url) return
        showToast({ message: `Invited ${email.trim()}`, type: "success" })
        onClose()
      },
      quiet: true,
    }
  )
  // Without email, whoever invites them passes the link on.
  if (invite.data?.url)
    return (
      <WorkspaceLinkDialog
        title={`Invited ${email.trim()}`}
        url={invite.data.url}
        onClose={onClose}
      />
    )
  return (
    <Dialog
      open
      onOpenChange={(open) => !open && !invite.isPending && onClose()}
    >
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Invite to the workspace {workspace.name}</DialogTitle>
          <DialogDescription>
            They get this on every Relay in it, now and later. To share a single
            game server or database, invite them from its Access page.
          </DialogDescription>
        </DialogHeader>
        <form
          className="grid gap-4"
          method="post"
          onSubmit={(event) => {
            event.preventDefault()
            if (!invite.isPending) invite.mutate()
          }}
        >
          <Field label="Email">
            <Input
              required
              autoFocus
              disabled={invite.isPending}
              type="email"
              value={email}
              onChange={(event) => setEmail(event.currentTarget.value)}
            />
          </Field>
          <div className="grid gap-1.5">
            <p className="type-label">Role</p>
            <RoleSelect
              disabled={invite.isPending}
              label="Role"
              owners={workspace.canOwn}
              value={role}
              onChange={setRole}
            />
            {/* Two lines tall whichever is chosen. */}
            <p className="min-h-9 text-xs leading-4.5 text-muted-foreground">
              {roleHints[role]}
              {managesWorkspace(role)
                ? " Invite only people you trust fully."
                : null}
            </p>
          </div>
          <FormError error={invite.error} />
          <DialogFooter>
            <Button
              disabled={invite.isPending}
              type="button"
              variant="ghost"
              onClick={onClose}
            >
              Cancel
            </Button>
            <Button disabled={invite.isPending || !email.trim()} type="submit">
              {invite.isPending ? (
                <LoaderCircle className="animate-spin" />
              ) : null}
              Invite
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

/** The link to pass on by hand when this Kiln can't email it. */
export function WorkspaceLinkDialog({
  title,
  url,
  onClose,
}: {
  title: string
  url: string
  onClose: () => void
}) {
  const { copied, copy } = useCopyFeedback(url)
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>
            This Kiln can't send email, so send them this link yourself. If
            they're new, whoever opens it first sets up their account, within
            seven days.
          </DialogDescription>
        </DialogHeader>
        <div className="flex min-w-0 items-center gap-2 border border-border/70 bg-background/35 py-1.5 pr-1.5 pl-3">
          <code className="min-w-0 flex-1 truncate font-mono text-xs">
            {url}
          </code>
          <Button
            size="sm"
            type="button"
            variant="outline"
            onClick={() => void copy()}
          >
            {copied ? <Check /> : <Copy />}
            {copied ? "Copied" : "Copy"}
          </Button>
        </div>
        <DialogFooter>
          <Button type="button" onClick={onClose}>
            Done
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
