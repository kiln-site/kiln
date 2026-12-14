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
import { instanceAliasSchema, suggestedAlias } from "@workspace/contracts"
import { Input } from "@workspace/ui/components/input"
import { Button } from "@workspace/ui/components/button"
import { notALoginField } from "@/lib/not-a-login-field"
import { library, sharedValuesKey, fail } from "@/components/value-source"
import { saveInstanceAlias, getInstanceAlias } from "@/server/shared-values"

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
  const proposed = instanceId ? value : value || suggestedAlias(name)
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

function EditAlias({
  id,
  initial,
  close,
}: {
  id: string
  initial: string
  close: () => void
}) {
  const client = useQueryClient()
  const [alias, set] = React.useState(initial)
  const save = useMutation({
    mutationFn: () => saveInstanceAlias({ data: { id, alias } }),
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: sharedValuesKey })
      close()
      showToast({ type: "success", message: "Alias updated" })
    },
    onError: fail,
  })
  return (
    <form
      className="flex items-center gap-2"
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

export function ProfileAlias({ id, name }: { id: string; name: string }) {
  const [editing, setEditing] = React.useState(false)
  const { data, isError } = useQuery({
    queryKey: [...sharedValuesKey, "alias", id],
    queryFn: ({ signal }) => getInstanceAlias({ data: id, signal }),
  })
  const alias = data?.alias ?? suggestedAlias(name)
  return (
    <div className="type-meta flex h-6 min-w-0 items-center gap-1.5 text-muted-foreground">
      <span className="shrink-0">Alias</span>
      {data ? (
        <>
          <InfoCopyValue
            className="text-foreground"
            label="instance alias"
            value={alias}
          />
          {data.canRename ? (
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
