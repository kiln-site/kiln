import {
  DataTableActionGroup,
  DataTableTextCell,
  DataTableEmptyState,
} from "@/components/data-table"
import { DataTable } from "@/components/data-table-view"
import {
  DataTableToolbar,
  DataTableWorkspace,
} from "@/components/data-table-workspace"
import { useLiveDataTableSource } from "@/lib/data-table-source"
import { createDataTableSearchStore } from "@/lib/data-table-search"
import {
  createDataTableColumnHelper,
  dataTableColumnMeta,
  defineDataTable,
} from "@/lib/data-table"
import {
  PolicyTargetPicker,
  policyTargetName,
  type Directory,
} from "./policy-target-picker"
import * as React from "react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { useRouteContext } from "@tanstack/react-router"
import { X, Pencil, Plus, ShieldCheck, ShieldOff, Trash2 } from "lucide-react"
import { Button } from "@workspace/ui/components/button"
import { Input } from "@workspace/ui/components/input"
import { Switch } from "@workspace/ui/components/switch"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@workspace/ui/components/dialog"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@workspace/ui/components/select"
import { showToast } from "@workspace/ui/components/sonner"
import { InfoSection } from "@/components/info-page"
import { AccountUsernameField } from "@/components/account-username-field"
import {
  policySchema,
  targetLabels,
  verificationLabels,
  type SecurityPolicy,
  type Verification,
} from "@/lib/security-policies"
import { instancePolicyOptions, policyKey } from "@/lib/security-policy-queries"
import {
  getSecurityPolicies,
  updateSecurityPolicy,
} from "@/server/security-policies"

const actions = { deletion: "Delete", move: "Move", access: "Change access" }
const keys = <T extends object>(value: T) =>
  Object.keys(value) as Array<keyof T>

function newPolicy(id?: string): SecurityPolicy {
  return {
    id: crypto.randomUUID(),
    name: "",
    revision: 0,
    exclude: [],
    target: id ? "resource" : "all",
    subject: id ?? "",
    deletion: null,
    access: null,
    move: null,
    preventDelete: false,
    finalBackup: false,
    cliHours: null,
  }
}

function describe(
  p: Pick<
    SecurityPolicy,
    | "deletion"
    | "move"
    | "access"
    | "finalBackup"
    | "preventDelete"
    | "cliHours"
  >
) {
  return [
    ...keys(actions).flatMap((action) => {
      const value = p[action]
      return value === null || (action === "deletion" && p.preventDelete)
        ? []
        : [actions[action] + " · " + verificationLabels[value]]
    }),
    ...(p.preventDelete ? ["Deletion blocked"] : []),
    ...(p.finalBackup ? ["Final backup required"] : []),
    ...(p.cliHours
      ? [
          "CLI writes · " +
            (p.cliHours % 24 === 0
              ? p.cliHours === 24
                ? "1 day"
                : p.cliHours / 24 + " days"
              : p.cliHours + "h") +
            " max",
        ]
      : []),
  ].join("   /   ")
}

type PolicyRow = {
  policy: SecurityPolicy
  target: string
  excluded: string
  rules: string
}
const helper = createDataTableColumnHelper<PolicyRow>()
export function SecurityPoliciesPage() {
  const userId = useRouteContext({
    from: "/_app",
    select: ({ user }) => user.id,
  })
  const [draft, edit] = React.useState<SecurityPolicy | null>(null)
  const [searchStore] = React.useState(createDataTableSearchStore)
  const { data, isPending, error, refetch, isRefetching } = useQuery({
    queryKey: [...policyKey, "directory"],
    queryFn: () => getSecurityPolicies(),
  })
  const rows = React.useMemo(
    () =>
      data?.policies.map((policy) => ({
        policy,
        target: policyTargetName(policy, data.options, userId),
        excluded: policy.exclude
          .map((r) => policyTargetName(r, data.options, userId))
          .join(", "),
        rules: describe(policy),
      })),
    [data, userId]
  )
  const source = useLiveDataTableSource({
    data: rows,
    error,
    isError: !!error,
    isLoading: isPending,
    refreshing: isRefetching,
    retry: refetch,
  })
  const definition = React.useMemo(
    () =>
      defineDataTable<PolicyRow>({
        ariaLabel: "Security policies",
        columns: helper.columns([
          helper.accessor((r) => r.policy.name, {
            id: "policy",
            header: "Policy",
            sortFn: "text",
            cell: ({ row: { original: r } }) => (
              <button
                type="button"
                onClick={() => edit(r.policy)}
                className="grid min-w-0 text-left after:absolute after:inset-0"
              >
                <DataTableTextCell
                  className="font-medium"
                  value={r.policy.name}
                />
                <DataTableTextCell
                  className="text-muted-foreground md:hidden"
                  value={
                    r.target + (r.excluded ? " · Except " + r.excluded : "")
                  }
                />
              </button>
            ),
            meta: dataTableColumnMeta({ width: "minmax(0,1.25fr)" }),
          }),
          helper.accessor("target", {
            header: "Target",
            sortFn: "text",
            cell: ({ row }) => (
              <DataTableTextCell value={row.original.target} />
            ),
            meta: dataTableColumnMeta({
              hideBelow: "md",
              width: "minmax(0,1fr)",
            }),
          }),
          helper.accessor("excluded", {
            header: "Excluded targets",
            sortFn: "text",
            cell: ({ row }) => (
              <DataTableTextCell value={row.original.excluded || "—"} />
            ),
            meta: dataTableColumnMeta({
              hideBelow: "md",
              width: "minmax(0,1fr)",
            }),
          }),
          helper.accessor("rules", {
            header: "Rules",
            sortFn: "text",
            cell: ({ row }) => <DataTableTextCell value={row.original.rules} />,
            meta: dataTableColumnMeta({ width: "minmax(0,1fr)" }),
          }),
          helper.display({
            id: "actions",
            header: () => <span className="sr-only">Actions</span>,
            enableSorting: false,
            cell: ({ row }) => (
              <DataTableActionGroup>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label={"Edit " + row.original.policy.name}
                  onClick={() => edit(row.original.policy)}
                >
                  <Pencil />
                </Button>
              </DataTableActionGroup>
            ),
            meta: dataTableColumnMeta(
              { width: "3.25rem" },
              { cellClassName: "relative z-10 px-2" }
            ),
          }),
        ]),
        getRowId: (r) => r.policy.id,
        getRowClassName: () => "relative cursor-pointer",
        model: { initialState: { sorting: [{ id: "policy", desc: false }] } },
        search: {
          fields: [
            (r: PolicyRow) => r.policy.name,
            (r: PolicyRow) => r.target,
            (r: PolicyRow) => r.excluded,
            (r: PolicyRow) => r.rules,
          ],
        },
        virtualization: true,
      }),
    []
  )
  return (
    <div className="flex min-h-0 w-full flex-1 flex-col px-3 pt-3 pb-3 sm:px-5 sm:pb-5">
      <DataTableWorkspace
        toolbar={
          <DataTableToolbar
            search={{
              ariaLabel: "Search policies",
              placeholder: "Search policies",
              store: searchStore,
            }}
            actions={
              <Button
                disabled={!data}
                aria-label="New policy"
                onClick={() => edit(newPolicy())}
              >
                <Plus />
                <span className="hidden sm:inline">New policy</span>
              </Button>
            }
          />
        }
      >
        <DataTable
          definition={definition}
          source={source}
          searchStore={searchStore}
          emptyState={
            <DataTableEmptyState
              icon={<ShieldCheck className="size-6 text-muted-foreground/45" />}
              title={
                rows?.length ? "No policies match your search" : "No policies"
              }
              description={
                rows?.length
                  ? "Try a policy name, target or rule."
                  : "Create a policy to protect instances or accounts."
              }
            />
          }
        />
        {draft && data ? (
          <PolicyEditor
            initial={draft}
            options={data.options}
            close={() => edit(null)}
          />
        ) : null}
      </DataTableWorkspace>
    </div>
  )
}

export function EffectivePolicies({ id }: { id: string }) {
  const { data, error } = useQuery(instancePolicyOptions(id))
  const [draft, edit] = React.useState<SecurityPolicy | null>(null)
  if (error)
    return (
      <p className="text-sm text-destructive">
        Could not load policies. {error.message}
      </p>
    )
  if (!data || (!data.matches.length && !data.canManage)) return null
  return (
    <InfoSection
      title="Effective policies"
      icon={<ShieldCheck />}
      content
      action={
        data.canManage ? (
          <Button
            variant="outline"
            size="sm"
            onClick={() => edit(newPolicy(id))}
          >
            <Plus />
            Add policy
          </Button>
        ) : null
      }
    >
      <div className="grid gap-2 text-sm">
        <p>{describe({ ...data.rules, cliHours: null })}</p>
        <p className="text-muted-foreground">
          {data.matches.length
            ? data.matches
                .map((p) => p.name + " (" + targetLabels[p.target] + ")")
                .join(", ")
            : "No matching rules"}
        </p>
        {data.editable.map((policy) => (
          <Button
            key={policy.id}
            variant="outline"
            size="sm"
            className="w-fit"
            onClick={() => edit(policy)}
          >
            <Pencil />
            {policy.name}
          </Button>
        ))}
      </div>
      {draft ? <PolicyEditor initial={draft} close={() => edit(null)} /> : null}
    </InfoSection>
  )
}

function Choice({
  label,
  value,
  items,
  onChange,
}: {
  label: string
  value: string
  items: readonly { id: string; name: string }[]
  onChange: (value: string) => void
}) {
  return (
    <Select value={value} onValueChange={onChange}>
      <SelectTrigger
        className="w-full min-w-0 bg-background"
        aria-label={label}
      >
        <SelectValue
          placeholder={items.length ? "Choose…" : "No targets available"}
        />
      </SelectTrigger>
      <SelectContent>
        {items.map((item) => (
          <SelectItem key={item.id} value={item.id}>
            {item.name}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}
function PolicyEditor({
  initial,
  options,
  close,
}: {
  initial: SecurityPolicy
  options?: Directory
  close: () => void
}) {
  const user = useRouteContext({ from: "/_app", select: ({ user }) => user })
  const client = useQueryClient()
  const [p, set] = React.useState(initial)
  const [remove, setRemove] = React.useState(false)
  const [proof, setProof] = React.useState("")
  const checked = policySchema.safeParse(p)
  const change = useMutation({
    mutationFn: () =>
      updateSecurityPolicy({ data: { policy: p, proof, remove } }),
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: policyKey })
      showToast({
        type: "success",
        message: remove ? "Policy removed" : "Policy saved",
      })
      close()
    },
    onError: () => setProof(""),
  })
  const account = p.target === "user" || p.target === "accounts"
  const patch = (values: Partial<SecurityPolicy>) =>
    set((previous) => ({ ...previous, ...values }))
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !change.isPending) close()
      }}
    >
      <DialogContent className="max-h-[92dvh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>
            {remove
              ? "Remove " + p.name + "?"
              : p.revision
                ? "Edit policy"
                : "New policy"}
          </DialogTitle>
          <DialogDescription>
            {remove
              ? "Remaining rules apply immediately. Without a matching deletion rule, only the exact name is required."
              : "Only the rules you set change. Stronger matching rules still apply."}
          </DialogDescription>
        </DialogHeader>
        <form
          className="grid min-w-0 gap-4 text-sm"
          onSubmit={(event) => {
            event.preventDefault()
            if (!change.isPending && checked.success) change.mutate()
          }}
        >
          {remove ? null : (
            <>
              {!initial.revision ? (
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-xs text-muted-foreground">
                    Start with
                  </span>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() =>
                      set({
                        ...initial,
                        target:
                          options && p.target === "all" ? "tag" : p.target,
                        subject: p.subject,
                        name: "Agent cleanup",
                        deletion: "creator",
                      })
                    }
                  >
                    Agent cleanup
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() =>
                      set({
                        ...initial,
                        target: p.target,
                        subject: p.subject,
                        name: "Protected",
                        deletion: "twoFactor",
                        access: "twoFactor",
                        move: "twoFactor",
                        finalBackup: true,
                      })
                    }
                  >
                    Protected
                  </Button>
                </div>
              ) : null}
              <label className="grid gap-1.5">
                Policy name
                <Input
                  required
                  value={p.name}
                  maxLength={80}
                  placeholder="Production safeguards"
                  onChange={(e) => patch({ name: e.target.value })}
                />
              </label>
              {options ? (
                <>
                  <PolicyTargetPicker
                    options={options}
                    selected={
                      p.subject ||
                      ["all", "accounts", "relays"].includes(p.target)
                        ? [p]
                        : []
                    }
                    onChange={([ref]) => {
                      if (
                        ref &&
                        (ref.target !== p.target || ref.subject !== p.subject)
                      )
                        patch({
                          ...ref,
                          exclude: p.exclude.filter(
                            (e) =>
                              e.target !== ref.target ||
                              e.subject !== ref.subject
                          ),
                          cliHours:
                            ref.target === "user" || ref.target === "accounts"
                              ? p.cliHours
                              : null,
                        })
                    }}
                  />
                  <PolicyTargetPicker
                    options={options}
                    excludeFrom={p}
                    selected={p.exclude}
                    accountsOnly={p.cliHours !== null}
                    onChange={(exclude) => patch({ exclude })}
                  />
                  {p.exclude.length ? (
                    <div className="flex flex-wrap gap-1">
                      {p.exclude.map((ref) => (
                        <Button
                          type="button"
                          key={ref.target + ref.subject}
                          variant="secondary"
                          size="sm"
                          onClick={() =>
                            patch({
                              exclude: p.exclude.filter(
                                (other) => ref !== other
                              ),
                            })
                          }
                        >
                          {policyTargetName(ref, options, user.id)}
                          <X />
                        </Button>
                      ))}
                    </div>
                  ) : null}
                </>
              ) : null}
              <div className="grid gap-2 border-y py-3">
                {keys(actions).map((action) => (
                  <div
                    key={action}
                    className="grid grid-cols-[minmax(0,1fr)_10rem] items-center gap-2"
                  >
                    <span>{actions[action]}</span>
                    <Choice
                      label={actions[action]}
                      value={p[action] ?? "inherit"}
                      items={[
                        { id: "inherit", name: "Inherit" },
                        ...keys(verificationLabels)
                          .filter(
                            (id) =>
                              action === "deletion" ||
                              (id !== "none" && id !== "creator")
                          )
                          .map((id) => ({ id, name: verificationLabels[id] })),
                      ]}
                      onChange={(value) =>
                        patch({
                          [action]:
                            value === "inherit"
                              ? null
                              : (value as Verification),
                        })
                      }
                    />
                  </div>
                ))}
                <label className="flex items-center justify-between gap-2 py-1">
                  Prevent deletion
                  <Switch
                    checked={p.preventDelete}
                    onCheckedChange={(preventDelete) =>
                      patch({ preventDelete })
                    }
                  />
                </label>
                <label className="flex items-center justify-between gap-2 py-1">
                  Require a final backup
                  <Switch
                    checked={p.finalBackup}
                    onCheckedChange={(finalBackup) => patch({ finalBackup })}
                  />
                </label>
                {p.finalBackup ? (
                  <p className="text-xs text-muted-foreground">
                    Blocks deletion when backups are unavailable, including
                    Apps.
                  </p>
                ) : null}
                {[p.deletion, p.move, p.access].includes("twoFactor") ? (
                  <p className="text-xs text-muted-foreground">
                    People without two-factor authentication must enable it
                    first. Actions requiring a code must be completed in Hearth.
                  </p>
                ) : null}
                {p.exclude.length && p.deletion === "password" ? (
                  <p className="text-xs text-muted-foreground">
                    Anyone with delete permission on an excluded target can skip
                    the password unless another rule requires verification.
                  </p>
                ) : null}
                {p.deletion === "creator" ? (
                  <p className="text-xs text-muted-foreground">
                    Only the CLI link that created the instance can skip the
                    password. Other links and the browser still require it.
                    Exclude this target from any broader password rule first.
                  </p>
                ) : null}
                {p.deletion === "none" ? (
                  <p className="flex gap-2 text-xs text-amber-600 dark:text-amber-400">
                    <ShieldOff className="size-4 shrink-0" />
                    Anyone in scope with delete permission can skip
                    verification. The exact name is still required.
                  </p>
                ) : null}
                {account ? (
                  <>
                    <label className="flex items-center justify-between gap-2">
                      Maximum CLI write hours
                      <Input
                        type="number"
                        className="w-28"
                        min={1}
                        max={8760}
                        placeholder="Inherit"
                        value={p.cliHours ?? ""}
                        onChange={(e) =>
                          patch({
                            cliHours: e.target.value
                              ? Number(e.target.value)
                              : null,
                          })
                        }
                      />
                    </label>
                    {p.cliHours ? (
                      <p className="text-xs text-muted-foreground">
                        Shortens existing write links from their issue time.
                        Read-only links stay unchanged.
                      </p>
                    ) : null}
                  </>
                ) : null}
              </div>
            </>
          )}
          {!user.isDevelopmentBypass ? (
            <label className="grid gap-1.5">
              {user.twoFactorEnabled ? "Two-factor code" : "Account password"}
              <AccountUsernameField email={user.email} />
              <Input
                required
                type={user.twoFactorEnabled ? "text" : "password"}
                autoComplete={
                  user.twoFactorEnabled ? "one-time-code" : "current-password"
                }
                value={proof}
                onChange={(e) => setProof(e.target.value)}
              />
            </label>
          ) : null}
          {change.error ? (
            <p role="alert" className="text-destructive">
              {change.error.message}
            </p>
          ) : null}
          {!checked.success && p.name && p.exclude.length > 0 ? (
            <p role="alert" className="text-sm text-destructive">
              {checked.error.issues[0]?.message}
            </p>
          ) : null}
          <DialogFooter>
            {initial.revision && !remove ? (
              <Button
                disabled={change.isPending}
                type="button"
                variant="ghost"
                className="mr-auto text-destructive"
                onClick={() => {
                  setRemove(true)
                  set(initial)
                  setProof("")
                }}
              >
                <Trash2 />
                Remove
              </Button>
            ) : null}
            <Button
              disabled={change.isPending}
              type="button"
              variant="ghost"
              onClick={close}
            >
              Cancel
            </Button>
            <Button
              disabled={change.isPending || !checked.success}
              variant={remove ? "destructive" : "default"}
              type="submit"
            >
              {remove ? "Remove policy" : "Save policy"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
