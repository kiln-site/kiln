import * as React from "react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { Link } from "@tanstack/react-router"
import { LoaderCircle, Lock, LockOpen, Plus, Trash2, X } from "lucide-react"

import { Button } from "@workspace/ui/components/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@workspace/ui/components/dialog"

import { RelayKindIcon } from "@/components/instance-kind-icon"
import { ConfirmDialog } from "@/components/network/network-page"
import { RenameButton } from "@/components/rename-dialog"
import {
  InviteMemberButton,
  WorkspaceMembers,
} from "@/components/workspaces/workspace-members"
import {
  FormError,
  IconAction,
  ManageAllowance,
  WorkspaceStatusBadge,
  WorkspaceUsage,
  allowanceDetail,
  allowanceName,
  allowanceSource,
  sectionClassName,
  useWorkspaceChange,
  withoutLimitsLabel,
} from "@/components/workspaces/workspace-parts"
import { DeleteWorkspaceDialog } from "@/components/workspaces/workspaces-page"
import {
  accessCapabilitiesQueryOptions,
  myWorkspacesQueryOptions,
  relaysQueryOptions,
  workspaceDirectoryQueryOptions,
  workspaceQueryOptions,
} from "@/lib/query-options"
import type { RelayDirectoryEntry } from "@/lib/relay-route"
import {
  canDeleteWorkspace,
  type WorkspaceAllowanceView,
  type WorkspaceDetail,
  type WorkspacePlanView,
  type WorkspaceView,
} from "@/lib/workspaces"
import {
  saveWorkspaceName,
  setWorkspaceLocked,
  takeWorkspaceAllowance,
} from "@/server/workspaces"

// Only those who run Kiln change limits.
const AddAllowanceDialog = React.lazy(async () => ({
  default: (await import("@/components/workspaces/workspace-admin-dialogs"))
    .AddAllowanceDialog,
}))

/**
 * One workspace: what it uses, who is in it and which Relays it owns, with
 * what the viewer may change. Opened from wherever one is shown.
 */
export function WorkspaceDialog({
  workspaceId,
  onClose,
}: {
  workspaceId: string
  onClose: () => void
}) {
  const client = useQueryClient()
  const { data, error } = useQuery({
    ...workspaceQueryOptions(workspaceId),
    // What a page listing it already has, so it opens complete.
    placeholderData: (): WorkspaceDetail | null | undefined => {
      const directory = client.getQueryData(
        workspaceDirectoryQueryOptions().queryKey
      )
      const listed = [
        ...(directory?.workspaces ?? []),
        ...(client.getQueryData(myWorkspacesQueryOptions().queryKey)
          ?.workspaces ?? []),
      ].find(({ id }) => id === workspaceId)
      return listed && { plans: directory?.plans ?? [], workspace: listed }
    },
  })
  return data ? (
    <OpenWorkspace
      plans={data.plans}
      workspace={data.workspace}
      onClose={onClose}
    />
  ) : (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>Workspace</DialogTitle>
          <DialogDescription className="sr-only">
            What it uses, who is in it and which Relays it owns.
          </DialogDescription>
        </DialogHeader>
        {data === null ? (
          <p className="py-4 text-sm text-muted-foreground">
            This workspace is gone, or you're no longer in it.
          </p>
        ) : error ? (
          <FormError error={error} />
        ) : (
          <LoaderCircle
            aria-label="Loading"
            className="reveal-delayed mx-auto my-10 size-5 animate-spin text-muted-foreground"
          />
        )}
      </DialogContent>
    </Dialog>
  )
}

function OpenWorkspace({
  plans,
  workspace,
  onClose,
}: {
  plans: ReadonlyArray<WorkspacePlanView>
  workspace: WorkspaceView
  onClose: () => void
}) {
  const { data: admin = false } = useQuery({
    ...accessCapabilitiesQueryOptions(),
    select: ({ isPlatformAdmin }) => isPlatformAdmin,
  })
  const content = React.useRef<HTMLDivElement>(null)
  const [step, setStep] = React.useState<"delete" | "limits" | "lock" | null>(
    null
  )
  const rename = useWorkspaceChange(
    (name: string) =>
      saveWorkspaceName({ data: { name, workspaceId: workspace.id } }),
    { quiet: true }
  )
  const locked = workspace.status === "locked"
  const lock = useWorkspaceChange(
    () =>
      setWorkspaceLocked({
        data: { locked: !locked, workspaceId: workspace.id },
      }),
    {
      message: locked ? "Workspace unlocked" : "Workspace locked",
      onDone: () => setStep(null),
      quiet: step === "lock",
    }
  )
  if (step === "delete")
    return (
      <DeleteWorkspaceDialog
        workspace={workspace}
        onClose={() => setStep(null)}
        onDeleted={onClose}
      />
    )
  if (step === "limits")
    return (
      <React.Suspense fallback={null}>
        <AddAllowanceDialog
          plans={plans}
          workspace={workspace}
          onClose={() => setStep(null)}
        />
      </React.Suspense>
    )
  if (step === "lock")
    return (
      <ConfirmDialog
        action="Lock workspace"
        error={lock.error?.message ?? null}
        pending={lock.isPending}
        title={`Lock ${workspace.name}?`}
        onConfirm={() => lock.mutate()}
        onOpenChange={(open) => {
          if (open || lock.isPending) return
          lock.reset()
          setStep(null)
        }}
      >
        People can't reach its Relays, however they got access, until you unlock
        it. What runs there keeps running.
      </ConfirmDialog>
    )
  // An administrator's own has no limits, and can't be locked.
  const canLock = admin && workspace.own?.role !== "admin"
  const canDelete = admin && canDeleteWorkspace(workspace)
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent
        ref={content}
        className="max-h-[min(92dvh,52rem)] overflow-y-auto sm:max-w-xl"
        // Not the first button, which is Rename, with a tooltip over the rest.
        initialFocus={content}
        tabIndex={-1}
      >
        <DialogHeader>
          <DialogTitle className="flex min-w-0 items-center gap-2">
            <span className="min-w-0 truncate">{workspace.name}</span>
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
            <WorkspaceStatusBadge status={workspace.status} />
          </DialogTitle>
          <DialogDescription>
            <code className="font-mono text-xs">{workspace.id}</code>
          </DialogDescription>
        </DialogHeader>
        <div className={`${sectionClassName} [&>div]:border-b-0`}>
          <WorkspaceUsage workspace={workspace} />
        </div>
        <Section
          title="Limits"
          action={
            admin && !workspace.own?.role ? (
              <Button
                size="sm"
                type="button"
                variant="outline"
                onClick={() => setStep("limits")}
              >
                <Plus />
                Add
              </Button>
            ) : null
          }
        >
          <Allowances admin={admin} workspace={workspace} />
        </Section>
        <WorkspaceRelays workspaceId={workspace.id} />
        <Section
          title="People"
          action={<InviteMemberButton workspace={workspace} />}
        >
          <WorkspaceMembers workspace={workspace} onLeave={onClose} />
        </Section>
        {canDelete || canLock ? (
          <div className="flex flex-wrap items-center gap-3">
            {canDelete ? (
              <Button
                className="text-destructive"
                type="button"
                variant="ghost"
                onClick={() => setStep("delete")}
              >
                <Trash2 />
                Delete
              </Button>
            ) : null}
            {canLock ? (
              <div className="ml-auto flex items-center gap-3">
                <p className="text-xs text-muted-foreground">
                  {locked
                    ? "Nobody in it can use its Relays here."
                    : "Locking stops its people, not its Relays."}
                </p>
                <Button
                  disabled={lock.isPending}
                  type="button"
                  variant="outline"
                  onClick={() => (locked ? lock.mutate() : setStep("lock"))}
                >
                  {locked ? <LockOpen /> : <Lock />}
                  {locked ? "Unlock" : "Lock"}
                </Button>
              </div>
            ) : null}
          </div>
        ) : null}
      </DialogContent>
    </Dialog>
  )
}

function Section({
  action,
  children,
  title,
}: {
  action?: React.ReactNode
  children: React.ReactNode
  title: string
}) {
  return (
    <section className="grid gap-2">
      <div className="flex min-h-8 items-center justify-between gap-3">
        <h3 className="type-label">{title}</h3>
        {action}
      </div>
      <div className={sectionClassName}>{children}</div>
    </section>
  )
}

/** Its Relays, of those the viewer can see. */
const WorkspaceRelays = React.memo(function WorkspaceRelays({
  workspaceId,
}: {
  workspaceId: string
}) {
  const select = React.useCallback(
    (relays: Array<RelayDirectoryEntry>) =>
      relays.flatMap(({ id, name, workspace }) =>
        workspace?.id === workspaceId ? [{ id, name }] : []
      ),
    [workspaceId]
  )
  const { data: relays } = useQuery({ ...relaysQueryOptions(), select })
  if (!relays?.length) return null
  return (
    <Section title="Relays">
      <ul className="max-h-44 divide-y overflow-y-auto">
        {relays.map(({ id, name }) => (
          <li key={id}>
            <Link
              className="flex min-h-10 items-center gap-2.5 px-4 text-[0.8125rem] font-medium outline-none hover:bg-muted/40 focus-visible:bg-muted/40"
              params={{ relayId: id }}
              to="/relay/$relayId/info"
            >
              <RelayKindIcon aria-hidden="true" className="size-3.5 shrink-0" />
              <span className="truncate">{name}</span>
            </Link>
          </li>
        ))}
      </ul>
    </Section>
  )
})

function Allowances({
  admin,
  workspace,
}: {
  admin: boolean
  workspace: WorkspaceView
}) {
  const [removing, setRemoving] = React.useState<WorkspaceAllowanceView | null>(
    null
  )
  const take = useWorkspaceChange(
    (allowanceId: string) =>
      takeWorkspaceAllowance({
        data: { allowanceId, workspaceId: workspace.id },
      }),
    { onDone: () => setRemoving(null), quiet: true }
  )
  if (!workspace.allowances.length)
    return (
      <p className="px-4 py-5 text-center text-xs text-muted-foreground">
        {admin && !workspace.usage.relays
          ? "It can't have Relays until you add a plan or limits."
          : withoutLimitsLabel(workspace)}
      </p>
    )
  return (
    <>
      <ul className="divide-y">
        {workspace.allowances.map((allowance) => (
          <li
            key={allowance.id}
            className="flex min-h-11 items-center gap-3 px-4 py-2 text-xs"
          >
            <span className="font-medium">{allowanceName(allowance)}</span>
            <span className="min-w-0 flex-1 truncate text-muted-foreground">
              {allowanceDetail(allowance)}
            </span>
            {allowance.keptBy ? (
              <span className="text-muted-foreground">
                {allowanceSource(allowance, workspace)}
              </span>
            ) : null}
            <ManageAllowance allowance={allowance} />
            {admin && !allowance.keptBy ? (
              <IconAction
                label={`Remove ${allowanceName(allowance)}`}
                tooltip="Remove"
                onClick={() => setRemoving(allowance)}
              >
                <X />
              </IconAction>
            ) : null}
          </li>
        ))}
      </ul>
      {removing ? (
        <ConfirmDialog
          action="Remove"
          error={take.error?.message ?? null}
          pending={take.isPending}
          title={
            removing.plan === null
              ? "Remove these limits?"
              : `Remove ${allowanceName(removing)}?`
          }
          onConfirm={() => take.mutate(removing.id)}
          onOpenChange={(open) => {
            if (open || take.isPending) return
            take.reset()
            setRemoving(null)
          }}
        >
          If that leaves {workspace.name} with more Relays than it may have, it
          becomes read-only for everyone in it. What runs there keeps running.
        </ConfirmDialog>
      ) : null}
    </>
  )
}
