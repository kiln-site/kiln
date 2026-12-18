import * as React from "react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { Pencil, Plus, ShieldCheck } from "lucide-react"
import { Button } from "@workspace/ui/components/button"
import { Switch } from "@workspace/ui/components/switch"
import { showToast } from "@workspace/ui/components/sonner"
import { InfoSection } from "@/components/info-page"
import {
  policyActions,
  policyKeys,
  formatCliHours,
  targetLabels,
  verificationLabels,
  type SecurityPolicy,
} from "@/lib/security-policies"
import { instancePolicyOptions, policyKey } from "@/lib/security-policy-queries"
import { updateSecurityPolicy } from "@/server/security-policies"

const Editor = React.lazy(() => import("./policy-editor"))
export function PolicyEditor(props: React.ComponentProps<typeof Editor>) {
  return (
    <React.Suspense fallback={null}>
      <Editor {...props} />
    </React.Suspense>
  )
}

export function newPolicy(id?: string): SecurityPolicy {
  return {
    id: crypto.randomUUID(),
    name: "",
    revision: 0,
    enabled: true,
    exclude: [],
    target: id ? "resource" : "all",
    subject: id ?? "",
    deletion: null,
    access: null,
    move: null,
    preventDelete: false,
    finalBackup: false,
    cliHours: null,
    defaultTags: [],
  }
}

export function describePolicy(
  p: Pick<
    SecurityPolicy,
    | "deletion"
    | "move"
    | "access"
    | "finalBackup"
    | "preventDelete"
    | "cliHours"
  > &
    Partial<Pick<SecurityPolicy, "defaultTags">>,
  tagName: (id: string) => string = () => "a tag"
) {
  return [
    ...policyKeys(policyActions).flatMap((action) => {
      const value = p[action]
      return value === null || (action === "deletion" && p.preventDelete)
        ? []
        : [
            policyActions[action] +
              " · " +
              (value === "twoFactor" ? "2FA" : verificationLabels[value]),
          ]
    }),
    ...(p.preventDelete ? ["Deletion blocked"] : []),
    ...(p.finalBackup ? ["Final backup required"] : []),
    ...(p.cliHours
      ? ["CLI writes · " + formatCliHours(p.cliHours) + " max"]
      : []),
    ...(p.defaultTags?.length
      ? ["New instances tagged · " + p.defaultTags.map(tagName).join(", ")]
      : []),
  ].join("   /   ")
}

export function PolicySwitch({ policy }: { policy: SecurityPolicy }) {
  const [confirm, setConfirm] = React.useState(false)
  const client = useQueryClient()
  const enable = useMutation({
    mutationFn: () =>
      updateSecurityPolicy({ data: { policy, action: "enable", proof: "" } }),
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: policyKey })
      showToast({ type: "success", message: "Policy enabled" })
    },
    onError: (error) => showToast({ type: "error", message: error.message }),
  })
  return (
    <>
      <Switch
        aria-label={policy.name}
        checked={policy.enabled}
        disabled={enable.isPending}
        onCheckedChange={(on) => (on ? enable.mutate() : setConfirm(true))}
      />
      {confirm ? (
        <PolicyEditor
          disable
          initial={policy}
          close={() => setConfirm(false)}
        />
      ) : null}
    </>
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
        <p>{describePolicy({ ...data.rules, cliHours: null })}</p>
        <p className="text-muted-foreground">
          {data.matches.length
            ? data.matches
                .map((p) => p.name + " (" + targetLabels[p.target] + ")")
                .join(", ")
            : "No matching rules"}
        </p>
        {data.editable.map((policy) => (
          <div key={policy.id} className="flex items-center gap-2">
            <PolicySwitch policy={policy} />
            <Button variant="outline" size="sm" onClick={() => edit(policy)}>
              <Pencil />
              {policy.name}
            </Button>
          </div>
        ))}
      </div>
      {draft ? <PolicyEditor initial={draft} close={() => edit(null)} /> : null}
    </InfoSection>
  )
}
