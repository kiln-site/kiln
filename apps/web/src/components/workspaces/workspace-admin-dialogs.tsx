import * as React from "react"
import {
  LoaderCircle,
  Lock,
  LockOpen,
  Pencil,
  Plus,
  Trash2,
  X,
} from "lucide-react"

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
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@workspace/ui/components/select"
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@workspace/ui/components/tooltip"

import { InfoSecretValue } from "@/components/info-page"
import { Field, Toggle } from "@/components/network/fields"
import { ConfirmDialog } from "@/components/network/network-page"
import { RelativeTime } from "@/components/relative-time"
import { RenameButton } from "@/components/rename-dialog"
import {
  InviteMemberButton,
  WorkspaceLinkDialog,
  WorkspaceMembers,
} from "@/components/workspaces/workspace-members"
import {
  FormError,
  ManageAllowance,
  WorkspaceStatusBadge,
  WorkspaceUsage,
  allowanceDetail,
  allowanceName,
  backupsCountInFull,
  limitsLabel,
  readEmail,
  useWorkspaceChange,
} from "@/components/workspaces/workspace-parts"
import { DeleteWorkspaceDialog } from "@/components/workspaces/workspaces-page"
import { notALoginField } from "@/lib/not-a-login-field"
import type {
  ProvisioningTokenView,
  WorkspaceAllowanceView,
  WorkspaceLimits,
  WorkspacePlanView,
  WorkspaceView,
} from "@/lib/workspaces"
import {
  addProvisioningToken,
  giveWorkspaceAllowance,
  removeProvisioningToken,
  removeWorkspacePlan,
  saveWorkspaceName,
  saveWorkspacePlan,
  setWorkspaceLocked,
  startWorkspace,
  takeWorkspaceAllowance,
} from "@/server/workspaces"

const GIB = 1024 ** 3
/** A choice in place of a plan's ID. */
const NO_PLAN = "none"

const sectionClassName = "overflow-hidden rounded-lg border bg-background/35"

/** Limits as they're typed, where nothing means no limit. */
interface LimitDraft {
  readonly relays: string
  readonly storage: string
}

// Bytes are whole, so gibibytes typed with decimals come back a hair off.
const limitDraft = (limits?: WorkspaceLimits): LimitDraft => ({
  relays: limits?.relays?.toString() ?? "",
  storage:
    limits?.backupStorageBytes == null
      ? ""
      : String(Number((limits.backupStorageBytes / GIB).toFixed(6))),
})

const readLimits = ({ relays, storage }: LimitDraft): WorkspaceLimits => ({
  backupStorageBytes: storage.trim() ? Math.round(Number(storage) * GIB) : null,
  relays: relays.trim() ? Number(relays) : null,
})

function LimitFields({
  disabled,
  note,
  value,
  onChange,
}: {
  disabled: boolean
  /** What leaving one empty does here, where that needs saying. */
  note?: string
  value: LimitDraft
  onChange: (value: LimitDraft) => void
}) {
  return (
    <div className="grid grid-cols-2 gap-x-3 gap-y-2">
      <Field label="Relays">
        <Input
          disabled={disabled}
          max={100_000}
          min={0}
          placeholder="No limit"
          step={1}
          type="number"
          value={value.relays}
          onChange={(event) =>
            onChange({ ...value, relays: event.currentTarget.value })
          }
        />
      </Field>
      <Field label="Backup storage, in GiB">
        <Input
          disabled={disabled}
          max={1024 * 1024}
          min={0}
          placeholder="No limit"
          step="any"
          type="number"
          value={value.storage}
          onChange={(event) =>
            onChange({ ...value, storage: event.currentTarget.value })
          }
        />
      </Field>
      <p className="col-span-2 text-xs text-muted-foreground">
        {note} {backupsCountInFull}
      </p>
    </div>
  )
}

/** An icon button with a tooltip: what it does, or why it's blocked. */
function IconAction({
  blocked,
  children,
  label,
  tooltip,
  onClick,
}: {
  /** Why it can't be used, while it can't. */
  blocked?: string
  children: React.ReactNode
  /** For screen readers, with what it acts on. */
  label: string
  tooltip: string
  onClick: () => void
}) {
  const button = (
    <Button
      aria-label={label}
      className="text-muted-foreground"
      disabled={blocked !== undefined}
      size="icon-sm"
      type="button"
      variant="ghost"
      onClick={onClick}
    >
      {children}
    </Button>
  )
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        {blocked === undefined ? (
          button
        ) : (
          // A disabled button gets no pointer events, so the tooltip hangs on its wrapper.
          <span className="inline-flex" tabIndex={0}>
            {button}
          </span>
        )}
      </TooltipTrigger>
      <TooltipContent>{blocked ?? tooltip}</TooltipContent>
    </Tooltip>
  )
}

function PlanSelect({
  disabled,
  none,
  plans,
  value,
  onChange,
}: {
  disabled: boolean
  /** What choosing no plan is called. */
  none: string
  plans: ReadonlyArray<WorkspacePlanView>
  value: string
  onChange: (value: string) => void
}) {
  const plan = plans.find(({ id }) => id === value)
  return (
    <div className="grid gap-1.5">
      <p className="type-label">Plan</p>
      <Select disabled={disabled} value={value} onValueChange={onChange}>
        <SelectTrigger
          aria-label="Plan"
          className="w-full [&_[data-slot=select-value]]:min-w-0 [&_[data-slot=select-value]]:truncate"
        >
          <SelectValue>{plan?.name ?? none}</SelectValue>
        </SelectTrigger>
        <SelectContent>
          {plans.map(({ id, name }) => (
            <SelectItem key={id} value={id}>
              {name}
            </SelectItem>
          ))}
          <SelectItem value={NO_PLAN}>{none}</SelectItem>
        </SelectContent>
      </Select>
      {plan ? (
        <p className="text-xs text-muted-foreground">{limitsLabel(plan)}</p>
      ) : null}
    </div>
  )
}

function FormFooter({
  action,
  pending,
  ready = true,
  onCancel,
}: {
  action: string
  pending: boolean
  ready?: boolean
  onCancel: () => void
}) {
  return (
    <DialogFooter>
      <Button
        disabled={pending}
        type="button"
        variant="ghost"
        onClick={onCancel}
      >
        Cancel
      </Button>
      <Button disabled={pending || !ready} type="submit">
        {pending ? <LoaderCircle className="animate-spin" /> : null}
        {action}
      </Button>
    </DialogFooter>
  )
}

/** Sets a workspace up for someone, on a plan or without limits. */
export function CreateWorkspaceDialog({
  plans,
  onClose,
}: {
  plans: ReadonlyArray<WorkspacePlanView>
  onClose: () => void
}) {
  const [name, setName] = React.useState("")
  const [email, setEmail] = React.useState("")
  const [plan, setPlan] = React.useState(plans[0]?.id ?? NO_PLAN)
  const create = useWorkspaceChange(
    async () =>
      startWorkspace({
        data: {
          name: name.trim(),
          provision: {
            ownerEmail: readEmail(email),
            planId: plan === NO_PLAN ? null : plan,
          },
        },
      }),
    {
      onDone: ({ url }) => {
        if (url) return
        showToast({ message: "Workspace created", type: "success" })
        onClose()
      },
      quiet: true,
    }
  )
  const pending = create.isPending
  if (create.data?.url)
    return (
      <WorkspaceLinkDialog
        title={`Created ${name.trim()}`}
        url={create.data.url}
        onClose={onClose}
      />
    )
  return (
    <Dialog open onOpenChange={(open) => !open && !pending && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>New workspace</DialogTitle>
          <DialogDescription>
            Its owner adds Relays to it, and people to share them with.
          </DialogDescription>
        </DialogHeader>
        <form
          className="grid gap-4"
          method="post"
          onSubmit={(event) => {
            event.preventDefault()
            if (!pending) create.mutate()
          }}
        >
          <Field label="Name">
            <Input
              {...notALoginField}
              required
              autoFocus
              disabled={pending}
              maxLength={80}
              value={name}
              onChange={(event) => setName(event.currentTarget.value)}
            />
          </Field>
          <Field label="Owner's email">
            <Input
              {...notALoginField}
              required
              disabled={pending}
              type="email"
              value={email}
              onChange={(event) => setEmail(event.currentTarget.value)}
            />
          </Field>
          <PlanSelect
            disabled={pending}
            none="No limits"
            plans={plans}
            value={plan}
            onChange={setPlan}
          />
          <FormError error={create.error} />
          <FormFooter
            action="Create"
            pending={pending}
            ready={Boolean(name.trim() && email.trim())}
            onCancel={onClose}
          />
        </form>
      </DialogContent>
    </Dialog>
  )
}

export function ManageWorkspaceDialog({
  plans,
  workspace,
  onClose,
}: {
  plans: ReadonlyArray<WorkspacePlanView>
  workspace: WorkspaceView
  onClose: () => void
}) {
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
      <AddAllowanceDialog
        plans={plans}
        workspace={workspace}
        onClose={() => setStep(null)}
      />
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
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-h-[min(92dvh,52rem)] overflow-y-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle className="flex min-w-0 items-center gap-2">
            <span className="min-w-0 truncate">{workspace.name}</span>
            <RenameButton
              compact
              id={workspace.id}
              maxLength={80}
              name={workspace.name}
              noun="workspace"
              rename={rename.mutateAsync}
            />
            <WorkspaceStatusBadge status={workspace.status} />
          </DialogTitle>
          <DialogDescription>
            <code className="font-mono text-xs">{workspace.id}</code>
          </DialogDescription>
        </DialogHeader>
        <div className={`${sectionClassName} [&>div]:border-b-0`}>
          <WorkspaceUsage workspace={workspace} />
        </div>
        {workspace.installation ? null : (
          <Section
            title="Limits"
            action={
              <Button
                size="sm"
                type="button"
                variant="outline"
                onClick={() => setStep("limits")}
              >
                <Plus />
                Add
              </Button>
            }
          >
            <Allowances workspace={workspace} />
          </Section>
        )}
        <Section
          title="People"
          action={<InviteMemberButton workspace={workspace} />}
        >
          <WorkspaceMembers workspace={workspace} />
        </Section>
        {workspace.installation ? null : (
          <div className="flex flex-wrap items-center justify-between gap-3">
            <Button
              className="text-destructive"
              type="button"
              variant="ghost"
              onClick={() => setStep("delete")}
            >
              <Trash2 />
              Delete
            </Button>
            <div className="flex items-center gap-3">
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
          </div>
        )}
      </DialogContent>
    </Dialog>
  )
}

function Section({
  action,
  children,
  title,
}: {
  action: React.ReactNode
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

function Allowances({ workspace }: { workspace: WorkspaceView }) {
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
        It may use nothing until you add a plan or limits.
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
            {allowance.managed ? (
              <>
                <span className="text-muted-foreground">
                  Kept by a connector
                </span>
                <ManageAllowance allowance={allowance} />
              </>
            ) : (
              <IconAction
                label={`Remove ${allowanceName(allowance)}`}
                tooltip="Remove"
                onClick={() => setRemoving(allowance)}
              >
                <X />
              </IconAction>
            )}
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

function AddAllowanceDialog({
  plans,
  workspace,
  onClose,
}: {
  plans: ReadonlyArray<WorkspacePlanView>
  workspace: WorkspaceView
  onClose: () => void
}) {
  const [plan, setPlan] = React.useState(plans[0]?.id ?? NO_PLAN)
  const [quantity, setQuantity] = React.useState("1")
  const [limits, setLimits] = React.useState(limitDraft)
  const give = useWorkspaceChange(
    () =>
      giveWorkspaceAllowance({
        data: {
          grant:
            plan === NO_PLAN
              ? { kind: "custom", ...readLimits(limits) }
              : { kind: "plan", planId: plan, quantity: Number(quantity) },
          workspaceId: workspace.id,
        },
      }),
    { onDone: onClose, quiet: true }
  )
  const pending = give.isPending
  return (
    <Dialog open onOpenChange={(open) => !open && !pending && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Add to {workspace.name}</DialogTitle>
          <DialogDescription>
            This adds to what it already has.
          </DialogDescription>
        </DialogHeader>
        <form
          className="grid gap-4"
          method="post"
          onSubmit={(event) => {
            event.preventDefault()
            if (!pending) give.mutate()
          }}
        >
          <PlanSelect
            disabled={pending}
            none="Limits of its own"
            plans={plans}
            value={plan}
            onChange={setPlan}
          />
          {plan === NO_PLAN ? (
            <LimitFields
              disabled={pending}
              note="An empty limit is no limit for the whole workspace. Enter 0 to add none."
              value={limits}
              onChange={setLimits}
            />
          ) : (
            <Field label="How many">
              <Input
                required
                disabled={pending}
                max={1_000}
                min={1}
                step={1}
                type="number"
                value={quantity}
                onChange={(event) => setQuantity(event.currentTarget.value)}
              />
            </Field>
          )}
          <FormError error={give.error} />
          <FormFooter action="Add" pending={pending} onCancel={onClose} />
        </form>
      </DialogContent>
    </Dialog>
  )
}

/** The plans workspaces and connectors choose from. */
export function PlansDialog({
  plans,
  onClose,
}: {
  plans: ReadonlyArray<WorkspacePlanView>
  onClose: () => void
}) {
  const [editing, setEditing] = React.useState<
    WorkspacePlanView | "new" | null
  >(null)
  const [deleting, setDeleting] = React.useState<WorkspacePlanView | null>(null)
  const remove = useWorkspaceChange(
    (id: string) => removeWorkspacePlan({ data: { id } }),
    { message: "Plan deleted", onDone: () => setDeleting(null), quiet: true }
  )
  if (deleting)
    return (
      <ConfirmDialog
        action="Delete plan"
        error={remove.error?.message ?? null}
        pending={remove.isPending}
        title={`Delete ${deleting.name}?`}
        onConfirm={() => remove.mutate(deleting.id)}
        onOpenChange={(open) => {
          if (open || remove.isPending) return
          remove.reset()
          setDeleting(null)
        }}
      >
        No workspace is on it. A connector that asks for it by its key,{" "}
        <code className="font-mono">{deleting.key}</code>, is refused until a
        plan has that key again.
      </ConfirmDialog>
    )
  if (editing)
    return (
      <PlanDialog
        plan={editing === "new" ? null : editing}
        onClose={() => setEditing(null)}
      />
    )
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-h-[min(92dvh,52rem)] overflow-y-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>Plans</DialogTitle>
          <DialogDescription>
            Named limits for workspaces. Changing one changes every workspace on
            it.
          </DialogDescription>
        </DialogHeader>
        <div className={sectionClassName}>
          {plans.length ? (
            <ul className="divide-y">
              {plans.map((plan) => (
                <li
                  key={plan.id}
                  className="flex min-h-14 items-center gap-2 px-4 py-2"
                >
                  <div className="min-w-0 flex-1">
                    <p className="flex min-w-0 items-baseline gap-2 text-[0.8125rem] font-medium">
                      <span className="truncate">{plan.name}</span>
                      <code className="truncate font-mono text-xs font-normal text-muted-foreground">
                        {plan.key}
                      </code>
                    </p>
                    <p className="truncate text-xs text-muted-foreground">
                      {limitsLabel(plan)}
                      {plan.selfServe ? " · anyone can start on it" : null}
                      {plan.inUse ? ` · ${plan.inUse} in use` : null}
                    </p>
                  </div>
                  <IconAction
                    label={`Edit ${plan.name}`}
                    tooltip="Edit"
                    onClick={() => setEditing(plan)}
                  >
                    <Pencil />
                  </IconAction>
                  <IconAction
                    blocked={plan.inUse ? "Workspaces are on it" : undefined}
                    label={`Delete ${plan.name}`}
                    tooltip="Delete"
                    onClick={() => setDeleting(plan)}
                  >
                    <Trash2 />
                  </IconAction>
                </li>
              ))}
            </ul>
          ) : (
            <p className="px-4 py-6 text-center text-xs text-muted-foreground">
              No plans. You can still give a workspace limits of its own.
            </p>
          )}
        </div>
        <DialogFooter>
          <Button type="button" onClick={() => setEditing("new")}>
            <Plus />
            New plan
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

const keyFrom = (name: string) =>
  name
    .toLowerCase()
    .replace(/[^a-z\d]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 63)

function PlanDialog({
  plan,
  onClose,
}: {
  plan: WorkspacePlanView | null
  onClose: () => void
}) {
  const [name, setName] = React.useState(plan?.name ?? "")
  const [typedKey, setKey] = React.useState<string | null>(plan?.key ?? null)
  const [limits, setLimits] = React.useState(() =>
    limitDraft(plan ?? undefined)
  )
  const [selfServe, setSelfServe] = React.useState(plan?.selfServe ?? false)
  const key = typedKey ?? keyFrom(name)
  const save = useWorkspaceChange(
    () =>
      saveWorkspacePlan({
        data: {
          ...readLimits(limits),
          id: plan?.id ?? null,
          key,
          name: name.trim(),
          selfServe,
        },
      }),
    { message: "Plan saved", onDone: onClose, quiet: true }
  )
  const pending = save.isPending
  return (
    <Dialog open onOpenChange={(open) => !open && !pending && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{plan ? `Edit ${plan.name}` : "New plan"}</DialogTitle>
          <DialogDescription>
            {plan?.inUse
              ? "Workspaces on it get its new limits right away. One left with too many Relays becomes read-only."
              : "An empty limit is no limit."}
          </DialogDescription>
        </DialogHeader>
        <form
          className="grid gap-4"
          method="post"
          onSubmit={(event) => {
            event.preventDefault()
            if (!pending) save.mutate()
          }}
        >
          <div className="grid grid-cols-2 gap-3">
            <Field label="Name">
              <Input
                {...notALoginField}
                required
                autoFocus
                disabled={pending}
                maxLength={80}
                value={name}
                onChange={(event) => setName(event.currentTarget.value)}
              />
            </Field>
            <Field label="Key">
              <Input
                {...notALoginField}
                required
                className="font-mono"
                disabled={pending || plan !== null}
                maxLength={63}
                pattern="[a-z0-9][a-z0-9\-]*"
                spellCheck={false}
                title="Lowercase letters, numbers and -"
                value={key}
                onChange={(event) => setKey(event.currentTarget.value)}
              />
            </Field>
          </div>
          <p className="-mt-2 text-xs text-muted-foreground">
            Connectors name the plan by its key, which never changes.
          </p>
          <LimitFields disabled={pending} value={limits} onChange={setLimits} />
          <div className="grid gap-1">
            <Toggle
              checked={selfServe}
              disabled={pending}
              label="Anyone can start a workspace on it"
              onCheckedChange={setSelfServe}
            />
            <p className="text-xs text-muted-foreground">
              Each person can start one. Only one plan can offer this.
            </p>
          </div>
          <FormError error={save.error} />
          <FormFooter
            action="Save"
            pending={pending}
            ready={Boolean(name.trim() && key)}
            onCancel={onClose}
          />
        </form>
      </DialogContent>
    </Dialog>
  )
}

/** The tokens connectors set workspaces up with. */
export function TokensDialog({
  tokens,
  onClose,
}: {
  tokens: ReadonlyArray<ProvisioningTokenView>
  onClose: () => void
}) {
  const [name, setName] = React.useState("")
  const add = useWorkspaceChange(
    () => addProvisioningToken({ data: { name: name.trim() } }),
    { onDone: () => setName("") }
  )
  const [deleting, setDeleting] = React.useState<ProvisioningTokenView | null>(
    null
  )
  const remove = useWorkspaceChange(
    (id: string) => removeProvisioningToken({ data: { id } }),
    {
      message: "Token deleted",
      onDone: () => {
        // It's no longer one to copy.
        if (add.data?.id === deleting?.id) add.reset()
        setDeleting(null)
      },
      quiet: true,
    }
  )
  if (deleting)
    return (
      <ConfirmDialog
        action="Delete token"
        error={remove.error?.message ?? null}
        pending={remove.isPending}
        title={`Delete ${deleting.name}?`}
        onConfirm={() => remove.mutate(deleting.id)}
        onOpenChange={(open) => {
          if (open || remove.isPending) return
          remove.reset()
          setDeleting(null)
        }}
      >
        Whatever uses it can no longer set up or change workspaces. Those it set
        up stay as they are.
      </ConfirmDialog>
    )
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-h-[min(92dvh,52rem)] overflow-y-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>Provisioning tokens</DialogTitle>
          <DialogDescription>
            A billing service or site of yours sets up workspaces and their
            plans with one. It can't open anything else.
          </DialogDescription>
        </DialogHeader>
        {add.data ? (
          <div className="grid gap-1.5">
            <p className="type-label">
              Copy your new token now. It's shown only once.
            </p>
            <div className="flex h-9 min-w-0 items-center gap-1 border border-primary/30 bg-primary/[0.045] pr-1.5 pl-3 [&>span:first-child]:flex-1">
              <InfoSecretValue
                label="token"
                masked={"•".repeat(32)}
                value={add.data.token}
              />
            </div>
          </div>
        ) : null}
        <div className={sectionClassName}>
          {tokens.length ? (
            <ul className="divide-y">
              {tokens.map((token) => (
                <li
                  key={token.id}
                  className="flex min-h-12 items-center gap-3 px-4 py-2"
                >
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-[0.8125rem] font-medium">
                      {token.name}
                    </p>
                    <p className="text-xs text-muted-foreground">
                      {token.lastUsedAt === null ? (
                        "Never used"
                      ) : (
                        <>
                          Used <RelativeTime timestamp={token.lastUsedAt} />
                        </>
                      )}
                    </p>
                  </div>
                  <IconAction
                    label={`Delete ${token.name}`}
                    tooltip="Delete"
                    onClick={() => setDeleting(token)}
                  >
                    <Trash2 />
                  </IconAction>
                </li>
              ))}
            </ul>
          ) : (
            <p className="px-4 py-6 text-center text-xs text-muted-foreground">
              No tokens.
            </p>
          )}
        </div>
        <form
          className="flex items-end gap-2"
          method="post"
          onSubmit={(event) => {
            event.preventDefault()
            if (!add.isPending) add.mutate()
          }}
        >
          <Field className="flex-1" label="New token">
            <Input
              {...notALoginField}
              required
              disabled={add.isPending}
              maxLength={80}
              placeholder="What uses it, such as Billing"
              value={name}
              onChange={(event) => setName(event.currentTarget.value)}
            />
          </Field>
          <Button disabled={add.isPending || !name.trim()} type="submit">
            {add.isPending ? <LoaderCircle className="animate-spin" /> : null}
            Create
          </Button>
        </form>
      </DialogContent>
    </Dialog>
  )
}
