import * as React from "react"
import { useMutation, useQueryClient } from "@tanstack/react-query"
import { useRouteContext } from "@tanstack/react-router"
import { ShieldOff, Trash2 } from "lucide-react"
import { resourceKinds, scopeType } from "@workspace/contracts/instance-kind"
import { TagField } from "@/components/tags"
import { PolicyTargetPicker, type Directory } from "./policy-target-picker"
import { policyKey } from "@/lib/security-policy-queries"
import {
  defaultTagTargets,
  policySchema,
  policyProof,
  requiresTwoFactor,
  policyActions,
  policyKeys,
  verificationLabels,
  type SecurityPolicy,
  type Verification,
} from "@/lib/security-policies"
import { updateSecurityPolicy } from "@/server/security-policies"
import { InfoHint } from "@/components/info-page"
import { AccountUsernameField } from "@/components/account-username-field"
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
        className="w-full min-w-0 text-left whitespace-nowrap"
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
// One kind of rule, under its own heading.
function Section({
  title,
  children,
}: {
  title: string
  children: React.ReactNode
}) {
  return (
    <section className="grid gap-2 border-t pt-3">
      <h3 className="type-meta font-medium text-muted-foreground">{title}</h3>
      {children}
    </section>
  )
}
export default function PolicyEditor({
  initial,
  disable = false,
  options,
  close,
}: {
  initial: SecurityPolicy
  disable?: boolean
  options?: Directory
  close: () => void
}) {
  const user = useRouteContext({
    from: "/_app",
    select: ({ user }) => ({
      email: user.email,
      isDevelopmentBypass: user.isDevelopmentBypass,
      twoFactorEnabled: user.twoFactorEnabled,
    }),
  })
  const client = useQueryClient()
  const [p, set] = React.useState(initial)
  const [remove, setRemove] = React.useState(false)
  const [proof, setProof] = React.useState("")
  const checked = policySchema.safeParse(p)
  const confirming = remove || disable
  const action = remove ? "remove" : disable ? "disable" : "save"
  const twoFactor =
    policyProof(initial, p, action, user.twoFactorEnabled) === "twoFactor"
  const needsEnrollment = twoFactor && !user.twoFactorEnabled
  const change = useMutation({
    mutationFn: () =>
      updateSecurityPolicy({
        data: {
          policy: p,
          proof,
          action,
        },
      }),
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: policyKey })
      showToast({
        type: "success",
        message: remove
          ? "Policy removed"
          : disable
            ? "Policy disabled"
            : "Policy saved",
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
            {confirming
              ? (disable ? "Disable " : "Remove ") + p.name + "?"
              : p.revision
                ? "Edit policy"
                : "New policy"}
          </DialogTitle>
          <DialogDescription>
            {confirming
              ? p.deletion
                ? "Without another matching deletion rule, only the exact name will be required."
                : p.cliHours
                  ? "Existing CLI links keep their expiration dates."
                  : p.defaultTags.length
                    ? "New instances stop getting its tags. Instances keep the tags they have, and can drop them."
                    : "Other matching policies will still apply."
              : "Only the rules you set change. Stronger matching rules still apply."}
          </DialogDescription>
        </DialogHeader>
        <form
          className="grid min-w-0 gap-4 text-sm"
          onSubmit={(event) => {
            event.preventDefault()
            if (!change.isPending && !needsEnrollment && checked.success)
              change.mutate()
          }}
        >
          {confirming ? null : (
            <>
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
                          ...(defaultTagTargets.includes(ref.target)
                            ? {}
                            : { defaultTags: [] }),
                        })
                    }}
                  />
                  <PolicyTargetPicker
                    options={options}
                    excludeFrom={p}
                    selected={p.exclude}
                    accountsOnly={p.cliHours !== null}
                    creationOnly={p.defaultTags.length > 0}
                    onChange={(exclude) => patch({ exclude })}
                  />
                </>
              ) : null}
              <Section title="Verification">
                {policyKeys(policyActions).map((action) => (
                  <div
                    key={action}
                    className="grid items-center gap-1.5 min-[370px]:grid-cols-[minmax(0,1fr)_12rem] sm:grid-cols-[minmax(0,1fr)_13rem]"
                  >
                    <span className="flex items-center gap-1">
                      {policyActions[action]}
                      {action === "deletion" &&
                      p.deletion === "password" &&
                      p.exclude.length > 0 ? (
                        <InfoHint
                          label="About delete exclusions"
                          title="Delete exclusions"
                        >
                          Anyone with delete permission on an excluded target
                          can skip the password unless another rule requires
                          verification.
                        </InfoHint>
                      ) : null}
                    </span>
                    <Choice
                      label={policyActions[action]}
                      value={p[action] ?? "inherit"}
                      items={[
                        { id: "inherit", name: "Inherit" },
                        ...policyKeys(verificationLabels)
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
                {requiresTwoFactor(p) ? (
                  <p className="text-xs text-muted-foreground">
                    People without two-factor authentication must enable it
                    first. Actions requiring a code must be completed in Hearth.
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
              </Section>
              <Section title="Deletion">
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
              </Section>
              <Section title="Tags on creation">
                {defaultTagTargets.includes(p.target) ? (
                  <>
                    <TagField
                      value={p.defaultTags}
                      kind={
                        p.target === "kind"
                          ? resourceKinds.filter(
                              (kind) => scopeType(kind) === p.subject
                            )
                          : resourceKinds
                      }
                      onChange={(defaultTags) => patch({ defaultTags })}
                    />
                    <p className="text-xs text-muted-foreground">
                      {account
                        ? "Game servers, Apps and databases these accounts create start with these tags."
                        : "New game servers, Apps and databases here start with these tags."}{" "}
                      Administrators can leave them out when creating, or remove
                      them later.
                    </p>
                  </>
                ) : (
                  <p className="text-xs text-muted-foreground">
                    Target instances, a Relay or accounts to tag what's created
                    there.
                  </p>
                )}
              </Section>
              {account ? (
                <Section title="CLI links">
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
                      Changing or enabling the limit can shorten existing write
                      links from their issue time. Read-only links stay
                      unchanged.
                    </p>
                  ) : null}
                </Section>
              ) : null}
            </>
          )}
          {needsEnrollment ? (
            <p role="alert" className="text-sm text-muted-foreground">
              Turn on two-factor authentication in your account settings first.
            </p>
          ) : !user.isDevelopmentBypass ? (
            <label className="grid gap-1.5">
              {twoFactor ? "Two-factor code" : "Account password"}
              <AccountUsernameField email={user.email} />
              <Input
                required
                type={twoFactor ? "text" : "password"}
                autoComplete={twoFactor ? "one-time-code" : "current-password"}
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
          {!checked.success &&
          p.name &&
          (p.exclude.length > 0 || p.defaultTags.length > 0) ? (
            <p role="alert" className="text-sm text-destructive">
              {checked.error.issues[0]?.message}
            </p>
          ) : null}
          <DialogFooter>
            {initial.revision && !confirming ? (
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
              disabled={change.isPending || needsEnrollment || !checked.success}
              variant={confirming ? "destructive" : "default"}
              type="submit"
            >
              {remove
                ? "Remove policy"
                : disable
                  ? "Disable policy"
                  : "Save policy"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
