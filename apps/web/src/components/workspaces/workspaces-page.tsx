import * as React from "react"
import { useQuery, useSuspenseQuery } from "@tanstack/react-query"
import { getRouteApi, useRouteContext } from "@tanstack/react-router"
import { Building2, LoaderCircle, Plus, Trash2 } from "lucide-react"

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
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@workspace/ui/components/tooltip"

import { Field } from "@/components/network/fields"
import { ConfirmDialog } from "@/components/network/network-page"
import { PersonalViewNotice } from "@/components/personal-view-recovery"
import { RedactedText } from "@/components/redacted-text"
import { RenameButton } from "@/components/rename-dialog"
import {
  SettingsEmptyState,
  SettingsPage,
  SettingsPanel,
} from "@/components/settings-panel"
import {
  InviteMemberButton,
  WorkspaceMembers,
} from "@/components/workspaces/workspace-members"
import {
  FormError,
  ManageAllowance,
  WorkspaceStatusBadge,
  WorkspaceUsage,
  allowanceDetail,
  allowanceName,
  useWorkspaceChange,
} from "@/components/workspaces/workspace-parts"
import {
  accessCapabilitiesQueryOptions,
  myWorkspacesQueryOptions,
} from "@/lib/query-options"
import {
  workspaceRoleLabels,
  type WorkspaceInvitationView,
  type WorkspaceView,
} from "@/lib/workspaces"
import {
  answerInvitation,
  removeWorkspace,
  saveWorkspaceName,
  startWorkspace,
} from "@/server/workspaces"

const workspacesRoute = getRouteApi("/_app/workspaces")

/** The viewer's workspaces: what each uses, and who is in it. */
export const WorkspacesPage = React.memo(function WorkspacesPage() {
  const {
    data: { canCreate, invitations, workspaces },
  } = useSuspenseQuery(myWorkspacesQueryOptions())
  // Who may add Relays without being in one.
  const { data: canAddRelays } = useQuery({
    ...accessCapabilitiesQueryOptions(),
    select: (capabilities) => capabilities.canAddRelays,
  })
  const [creating, setCreating] = React.useState(false)
  const create = canCreate ? (
    <Button size="sm" type="button" onClick={() => setCreating(true)}>
      <Plus />
      New workspace
    </Button>
  ) : null
  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <SettingsPage>
        <PersonalViewNotice>
          Personal view shows only workspaces you're in.
        </PersonalViewNotice>
        <WorkspaceInvitations />
        {workspaces.map((workspace) => (
          <WorkspacePanel key={workspace.id} workspace={workspace} />
        ))}
        {workspaces.length ? (
          create && <div className="flex">{create}</div>
        ) : invitations.length ? null : (
          <SettingsPanel icon={<Building2 />} title="Workspaces">
            <SettingsEmptyState icon={<Building2 />}>
              <p className="max-w-[52ch]">
                {canAddRelays
                  ? "You aren't in a workspace, and don't need one to add Relays."
                  : "You aren't in a workspace. You need one to add Relays of your own; what others have shared with you works without one."}
              </p>
              {create}
            </SettingsEmptyState>
          </SettingsPanel>
        )}
        {creating ? (
          <StartWorkspaceDialog onClose={() => setCreating(false)} />
        ) : null}
      </SettingsPage>
    </div>
  )
})

/** The viewer's invitations to answer, and what became of a link's. */
export function WorkspaceInvitations() {
  const {
    data: { invitations, workspaces },
  } = useSuspenseQuery(myWorkspacesQueryOptions())
  // The invitation a link was for, which another account may hold. One that
  // was here to answer isn't missing once it's declined.
  const asked = workspacesRoute.useSearch({
    select: ({ invitation }) => invitation,
  })
  const missing =
    asked !== undefined &&
    ![
      ...invitations.map(({ workspaceId }) => workspaceId),
      ...workspaces.map(({ id }) => id),
    ].includes(asked)
  const [cameWithout] = React.useState(missing)
  return (
    <>
      {missing && cameWithout ? <MissingInvitation /> : null}
      {invitations.map((invitation) => (
        <Invitation key={invitation.workspaceId} invitation={invitation} />
      ))}
    </>
  )
}

// Says nothing of whom it's for: whoever has the link may be anyone.
function MissingInvitation() {
  const { user } = useRouteContext({ from: "/_app" })
  return (
    <section className="rounded-xl border border-amber-400/25 bg-amber-400/8 px-4 py-3 text-amber-200 light:text-amber-800">
      <p className="text-sm font-semibold">
        This invitation isn't open for the account you're signed in as
      </p>
      <p className="text-xs">
        You're {user.name},{" "}
        <RedactedText label="email address" value={user.email} />. If it was
        sent to another address, sign in with that one.
      </p>
    </section>
  )
}

function Invitation({ invitation }: { invitation: WorkspaceInvitationView }) {
  const answer = useWorkspaceChange((accept: boolean) =>
    answerInvitation({ data: { accept, workspaceId: invitation.workspaceId } })
  )
  return (
    <section className="flex flex-wrap items-center gap-3 rounded-xl border border-primary/25 bg-primary/[0.045] px-4 py-3">
      <div className="min-w-0 flex-1 basis-56">
        <p className="truncate text-sm font-semibold">{invitation.name}</p>
        <p className="text-xs text-muted-foreground">
          {invitation.inviter
            ? `${invitation.inviter} invited you`
            : "You're invited"}{" "}
          as {workspaceRoleLabels[invitation.role].toLowerCase()}
        </p>
      </div>
      <Button
        disabled={answer.isPending}
        size="sm"
        type="button"
        variant="ghost"
        onClick={() => answer.mutate(false)}
      >
        Decline
      </Button>
      <Button
        disabled={answer.isPending}
        size="sm"
        type="button"
        onClick={() => answer.mutate(true)}
      >
        Join
      </Button>
    </section>
  )
}

const statusNotices = {
  locked:
    "This workspace is locked. Its Relays keep running, but nobody in it can use them here until whoever runs this Kiln unlocks it.",
  read_only:
    "This workspace has more Relays than it may, so it's read-only. Everything keeps running. Remove a Relay or get a larger plan to change things again.",
} as const

const WorkspacePanel = React.memo(function WorkspacePanel({
  workspace,
}: {
  workspace: WorkspaceView
}) {
  const [deleting, setDeleting] = React.useState(false)
  const rename = useWorkspaceChange(
    (name: string) =>
      saveWorkspaceName({ data: { name, workspaceId: workspace.id } }),
    { quiet: true }
  )
  const { status } = workspace
  return (
    <SettingsPanel
      icon={<Building2 />}
      title={workspace.name}
      action={
        <div className="flex shrink-0 items-center gap-1.5">
          <WorkspaceStatusBadge status={status} />
          {workspace.canManage ? (
            <RenameButton
              compact
              id={workspace.id}
              maxLength={80}
              name={workspace.name}
              noun="workspace"
              rename={rename.mutateAsync}
            />
          ) : null}
          {workspace.canOwn && !workspace.installation ? (
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  aria-label="Delete workspace"
                  className="text-muted-foreground"
                  size="icon-xs"
                  type="button"
                  variant="ghost"
                  onClick={() => setDeleting(true)}
                >
                  <Trash2 />
                </Button>
              </TooltipTrigger>
              <TooltipContent side="bottom">Delete</TooltipContent>
            </Tooltip>
          ) : null}
          <InviteMemberButton workspace={workspace} />
        </div>
      }
    >
      {status === "active" ? null : (
        <p className="border-b bg-amber-400/8 px-4 py-2.5 text-xs text-amber-200 light:text-amber-800">
          {statusNotices[status]}
        </p>
      )}
      <WorkspaceUsage workspace={workspace} />
      {workspace.installation ? null : <Plans workspace={workspace} />}
      <WorkspaceMembers workspace={workspace} />
      {deleting ? (
        <DeleteWorkspaceDialog
          workspace={workspace}
          onClose={() => setDeleting(false)}
        />
      ) : null}
    </SettingsPanel>
  )
})

/** What gives it its limits, and where each is paid for. */
function Plans({ workspace }: { workspace: WorkspaceView }) {
  if (!workspace.allowances.length)
    return (
      <p className="border-b px-4 py-3 text-xs text-muted-foreground">
        No plan yet, so it can't take any Relays.
      </p>
    )
  return (
    <ul className="divide-y border-b">
      {workspace.allowances.map((allowance) => (
        <li
          key={allowance.id}
          className="flex min-h-11 items-center gap-3 px-4 py-2 text-xs"
        >
          <span className="font-medium">{allowanceName(allowance)}</span>
          <span className="min-w-0 flex-1 truncate text-muted-foreground">
            {allowanceDetail(allowance)}
          </span>
          <ManageAllowance allowance={allowance} />
        </li>
      ))}
    </ul>
  )
}

export function DeleteWorkspaceDialog({
  workspace,
  onClose,
  onDeleted,
}: {
  workspace: WorkspaceView
  onClose: () => void
  onDeleted?: () => void
}) {
  const remove = useWorkspaceChange(
    () => removeWorkspace({ data: { workspaceId: workspace.id } }),
    {
      message: "Workspace deleted",
      onDone: () => {
        onClose()
        onDeleted?.()
      },
      quiet: true,
    }
  )
  return (
    <ConfirmDialog
      action="Delete workspace"
      error={remove.error?.message ?? null}
      pending={remove.isPending}
      title={`Delete ${workspace.name}?`}
      onConfirm={() => remove.mutate()}
      onOpenChange={(open) => {
        if (!open && !remove.isPending) onClose()
      }}
    >
      Everyone in it leaves it. Its Relays have to be removed first.
    </ConfirmDialog>
  )
}

function StartWorkspaceDialog({ onClose }: { onClose: () => void }) {
  const [name, setName] = React.useState("")
  const start = useWorkspaceChange(
    () => startWorkspace({ data: { name: name.trim() } }),
    { message: "Workspace created", onDone: onClose, quiet: true }
  )
  return (
    <Dialog
      open
      onOpenChange={(open) => !open && !start.isPending && onClose()}
    >
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>New workspace</DialogTitle>
          <DialogDescription>
            It holds your Relays, and the people you share them with.
          </DialogDescription>
        </DialogHeader>
        <form
          className="grid gap-4"
          method="post"
          onSubmit={(event) => {
            event.preventDefault()
            if (!start.isPending) start.mutate()
          }}
        >
          <Field label="Name">
            <Input
              required
              autoFocus
              disabled={start.isPending}
              maxLength={80}
              value={name}
              onChange={(event) => setName(event.currentTarget.value)}
            />
          </Field>
          <FormError error={start.error} />
          <DialogFooter>
            <Button
              disabled={start.isPending}
              type="button"
              variant="ghost"
              onClick={onClose}
            >
              Cancel
            </Button>
            <Button disabled={start.isPending || !name.trim()} type="submit">
              {start.isPending ? (
                <LoaderCircle className="animate-spin" />
              ) : null}
              Create
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
