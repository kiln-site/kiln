import { Pencil } from "lucide-react"
import {
  Dialog,
  DialogTrigger,
  DialogContent,
  DialogTitle,
  DialogDescription,
  DialogHeader,
} from "@workspace/ui/components/dialog"
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@workspace/ui/components/tooltip"
import { showToast } from "@workspace/ui/components/sonner"
import { InfoCopyValue } from "@/components/info-page"
import * as React from "react"
import { useQuery, useQueryClient, useMutation } from "@tanstack/react-query"
import {
  instanceAliasSchema,
  suggestedAlias,
} from "@workspace/contracts/instance-alias"
import { Input } from "@workspace/ui/components/input"
import { Button } from "@workspace/ui/components/button"
import { notALoginField } from "@/lib/not-a-login-field"
import { sharedValuesKey, fail } from "@/components/value-source"
import {
  saveInstanceAlias,
  getInstanceAlias,
  getVisibleAliases,
} from "@/server/shared-values"

export function AliasInput({
  value,
  onChange,
  name,
  instanceId,
  labelClassName,
  disabled,
}: {
  value: string
  onChange: (value: string) => void
  name: string
  instanceId?: string
  labelClassName?: string
  disabled?: boolean
}) {
  const { data } = useQuery({
    queryKey: [...sharedValuesKey, "aliases"],
    queryFn: ({ signal }) => getVisibleAliases({ signal }),
  })
  const proposed = instanceId ? value : value || suggestedAlias(name)
  const conflict = data?.some(
    (s) => s.alias === proposed && s.id !== instanceId
  )
  const result = instanceAliasSchema.safeParse(proposed)
  return (
    <label className="block min-w-0 flex-1 space-y-1.5 text-xs font-medium text-muted-foreground">
      <span className={labelClassName}>Instance alias</span>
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
          ? proposed
            ? result.error.issues[0]?.message
            : "Enter an alias."
          : conflict
            ? "Alias in use. Choose the instance when connecting."
            : "Reference as {{ " + proposed + ".id }}"}
      </span>
    </label>
  )
}

export function useInstanceAlias(id: string, name: string) {
  const { data, isError } = useQuery({
    queryKey: [...sharedValuesKey, "alias", id],
    queryFn: ({ signal }) => getInstanceAlias({ data: id, signal }),
  })
  return {
    alias: data ? (data.alias ?? suggestedAlias(name)) : undefined,
    canRename: data?.canRename ?? false,
    isError,
  }
}

export function useAliasDraft(id: string, initial: string | undefined) {
  const client = useQueryClient()
  const [draft, set] = React.useState<string>()
  const alias = draft ?? initial ?? ""
  const save = useMutation({
    mutationFn: () => saveInstanceAlias({ data: { id, alias } }),
    onSuccess: () => client.invalidateQueries({ queryKey: sharedValuesKey }),
    onError: fail,
  })
  return {
    alias,
    set,
    save,
    changed: draft !== undefined && alias !== initial,
    valid: instanceAliasSchema.safeParse(alias).success,
  }
}

function EditAlias({
  id,
  initial,
  close,
}: {
  id: string
  initial: string
  close: () => void
}) {
  const { alias, set, save, changed, valid } = useAliasDraft(id, initial)
  return (
    <form
      className="flex items-center gap-2"
      onSubmit={(e) => {
        e.preventDefault()
        if (!changed || !valid || save.isPending) return
        save.mutate(undefined, {
          onSuccess: () => {
            close()
            showToast({ type: "success", message: "Alias updated" })
          },
        })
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
        disabled={!changed || save.isPending || !valid}
      >
        Save
      </Button>
    </form>
  )
}

export function ProfileAlias({
  id,
  name,
  inline,
}: {
  id: string
  name: string
  inline: boolean
}) {
  const [editing, setEditing] = React.useState(false)
  const { alias, canRename, isError } = useInstanceAlias(id, name)
  return (
    <div className="type-meta @container flex h-6 min-w-0 items-center gap-1.5 text-muted-foreground">
      <span className="shrink-0 @max-[10rem]:sr-only">Alias</span>
      {alias !== undefined ? (
        <>
          <InfoCopyValue
            className="text-foreground"
            label="instance alias"
            value={alias}
          />
          {inline && canRename ? (
            <Dialog open={editing} onOpenChange={setEditing}>
              <Tooltip>
                <TooltipTrigger asChild>
                  <DialogTrigger
                    render={
                      <Button
                        variant="ghost"
                        size="icon-xs"
                        aria-label="Edit alias"
                      />
                    }
                  >
                    <Pencil />
                  </DialogTrigger>
                </TooltipTrigger>
                <TooltipContent sideOffset={6}>Edit alias</TooltipContent>
              </Tooltip>
              <DialogContent>
                <DialogHeader>
                  <DialogTitle>Edit alias</DialogTitle>
                  <DialogDescription>
                    Existing references to {name} will keep working.
                  </DialogDescription>
                </DialogHeader>
                <EditAlias
                  id={id}
                  initial={alias}
                  close={() => setEditing(false)}
                />
              </DialogContent>
            </Dialog>
          ) : null}
        </>
      ) : isError ? (
        "Unavailable"
      ) : (
        "…"
      )}
    </div>
  )
}
