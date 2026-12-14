import * as React from "react"
import { useQuery, useQueryClient, useMutation } from "@tanstack/react-query"
import { instanceAliasSchema, suggestedAlias } from "@workspace/contracts"
import { Input } from "@workspace/ui/components/input"
import { Button } from "@workspace/ui/components/button"
import { notALoginField } from "@/lib/not-a-login-field"
import { library, sharedValuesKey, fail } from "@/components/value-source"
import { saveInstanceAlias } from "@/server/shared-values"

export function AliasInput({
  value,
  onChange,
  name,
  instanceId,
  disabled,
}: {
  value: string
  onChange: (value: string) => void
  name: string
  instanceId?: string
  disabled?: boolean
}) {
  const { data } = useQuery(library)
  const proposed = value || suggestedAlias(name)
  const conflict = data?.sources.some(
    (s) => s.alias === proposed && s.id !== instanceId
  )
  const result = instanceAliasSchema.safeParse(proposed)
  return (
    <label className="block min-w-0 flex-1 space-y-1.5 text-xs font-medium text-muted-foreground">
      <span>Instance alias</span>
      <Input
        {...notALoginField}
        maxLength={32}
        className="font-mono"
        disabled={disabled}
        value={value}
        placeholder={suggestedAlias(name)}
        onChange={(event) => onChange(event.target.value)}
        aria-invalid={!result.success}
      />
      <span className="block truncate font-normal" aria-live="polite">
        {!result.success
          ? result.error.issues[0]?.message
          : conflict
            ? "Alias already used. You can choose the instance when connecting."
            : "Reference as {{ " + proposed + ".id }}"}
      </span>
    </label>
  )
}

export function EditAlias({ id, initial }: { id: string; initial: string }) {
  const client = useQueryClient()
  const [alias, set] = React.useState(initial)
  const save = useMutation({
    mutationFn: () => saveInstanceAlias({ data: { id, alias } }),
    onSuccess: () => client.invalidateQueries({ queryKey: sharedValuesKey }),
    onError: fail,
  })
  return (
    <form
      className="flex items-center gap-2 border-b px-5 py-3"
      onSubmit={(e) => {
        e.preventDefault()
        if (alias !== initial && instanceAliasSchema.safeParse(alias).success)
          save.mutate()
      }}
    >
      <AliasInput
        value={alias}
        name={initial}
        onChange={set}
        instanceId={id}
        disabled={save.isPending}
      />
      <Button
        type="submit"
        size="sm"
        variant="outline"
        disabled={
          alias === initial ||
          save.isPending ||
          !instanceAliasSchema.safeParse(alias).success
        }
      >
        Save
      </Button>
    </form>
  )
}
