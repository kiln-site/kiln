import * as React from "react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { useRouteContext } from "@tanstack/react-router"
import { Pencil, Plus, ShieldCheck, ShieldOff, Trash2 } from "lucide-react"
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
  type PolicyTarget,
  type Verification,
} from "@/lib/security-policies"
import { instancePolicyOptions, policyKey } from "@/lib/security-policy-queries"
import {
  getSecurityPolicies,
  updateSecurityPolicy,
} from "@/server/security-policies"

type Directory = Awaited<ReturnType<typeof getSecurityPolicies>>["options"]
const actions = { deletion: "Delete", move: "Move", access: "Change access" }
const keys = <T extends object>(value: T) =>
  Object.keys(value) as Array<keyof T>

function newPolicy(id?: string): SecurityPolicy {
  return {
    id: crypto.randomUUID(),
    name: "",
    revision: 0,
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
    ...(p.cliHours ? ["CLI writes · " + p.cliHours + "h max"] : []),
  ].join("   /   ")
}

export function SecurityPoliciesPage() {
  const { data, error } = useQuery({
    queryKey: [...policyKey, "directory"],
    queryFn: () => getSecurityPolicies(),
  })
  const [draft, edit] = React.useState<SecurityPolicy | null>(null)
  return (
    <div className="min-h-0 flex-1 overflow-y-auto px-3 py-5 sm:px-5">
      <div className="mb-5 flex flex-wrap items-start justify-between gap-3">
        <div className="grid gap-1">
          <h2 className="text-base font-semibold">Security policies</h2>
          <p className="text-sm text-muted-foreground">
            The strictest matching rule applies. Tags follow current membership.
          </p>
        </div>
        <Button size="sm" disabled={!data} onClick={() => edit(newPolicy())}>
          <Plus />
          New policy
        </Button>
      </div>
      {error ? (
        <p role="alert" className="text-destructive">
          {error.message}
        </p>
      ) : !data ? (
        <p>Loading policies…</p>
      ) : data.policies.length ? (
        <div className="divide-y border bg-background/40">
          {data.policies.map((p) => {
            const item = data.options[p.target].find(
              (option) => option.id === p.subject
            )
            return (
              <button
                key={p.id}
                className="grid w-full grid-cols-[minmax(0,1fr)_auto] items-center gap-2 px-4 py-4 text-left text-sm hover:bg-muted/50 sm:grid-cols-[minmax(0,1fr)_minmax(0,1.8fr)_auto] sm:gap-5"
                onClick={() => edit(p)}
              >
                <span className="grid min-w-0 gap-1">
                  <span className="truncate font-medium">{p.name}</span>
                  <span className="truncate text-xs text-muted-foreground">
                    {targetLabels[p.target]}
                    {p.subject ? " · " + (item?.name ?? "Target removed") : ""}
                  </span>
                </span>
                <span className="col-start-1 text-muted-foreground sm:col-start-auto">
                  {describe(p)}
                </span>
                <Pencil className="col-start-2 row-start-1 size-4 text-muted-foreground sm:col-start-auto sm:row-start-auto" />
              </button>
            )
          })}
        </div>
      ) : (
        <div className="grid justify-items-center gap-2 border border-dashed px-5 py-12 text-center">
          <ShieldCheck className="mb-1 size-6 text-muted-foreground" />
          <h3 className="text-sm font-medium">Kiln defaults are active</h3>
          <p className="max-w-md text-sm text-muted-foreground">
            Deletion asks for a password. Final backups are optional. Create a
            policy to change these defaults for selected instances or users.
          </p>
        </div>
      )}
      {draft && data ? (
        <PolicyEditor
          initial={draft}
          options={data.options}
          close={() => edit(null)}
        />
      ) : null}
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
            : "Kiln defaults"}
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
              ? "Remaining rules and Kiln defaults will apply immediately."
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
                <div className="grid gap-1.5">
                  Applies to
                  <div className="grid gap-2 sm:grid-cols-[10rem_minmax(0,1fr)]">
                    <Choice
                      label="Target type"
                      value={p.target}
                      items={keys(targetLabels).map((id) => ({
                        id,
                        name: targetLabels[id],
                      }))}
                      onChange={(value) =>
                        patch({
                          target: value as PolicyTarget,
                          subject: "",
                          cliHours: null,
                        })
                      }
                    />
                    {p.target !== "all" && p.target !== "accounts" ? (
                      <Choice
                        label="Target"
                        value={p.subject}
                        items={options[p.target]}
                        onChange={(subject) => patch({ subject })}
                      />
                    ) : null}
                  </div>
                  <p className="text-xs text-muted-foreground">
                    {account
                      ? "Applies to actions performed by these users."
                      : p.target === "relay"
                        ? "Includes instances on this Relay."
                        : "Covers game servers, Apps and databases."}
                  </p>
                </div>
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
                {p.deletion === "creator" ? (
                  <p className="text-xs text-muted-foreground">
                    Only the CLI link that created the instance can skip the
                    password. Other links and the browser still require it.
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
