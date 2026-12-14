import { Pencil, Variable } from "lucide-react"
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
import { VariableValue } from "@/components/variable-value"
import * as React from "react"
import { useQuery, useQueryClient, useMutation } from "@tanstack/react-query"
import {
  instanceAliasSchema,
  suggestedAlias,
  referenceField,
} from "@workspace/contracts"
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
    <div className="type-meta flex h-7 min-w-0 items-center gap-1.5 text-muted-foreground">
      <span className="shrink-0">Alias</span>
      {data ? (
        <>
          <InfoCopyValue
            className="text-muted-foreground"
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
          <Dialog>
            <DialogTrigger render={<Button variant="ghost" size="xs" />}>
              <Variable />
              Variables
            </DialogTrigger>
            <DialogContent className="gap-0 overflow-hidden p-0 sm:max-w-lg">
              <DialogHeader className="border-b px-5 py-4 pr-10">
                <DialogTitle>Instance variables</DialogTitle>
                <DialogDescription className="truncate">
                  {name} · {id}
                </DialogDescription>
              </DialogHeader>
              <InstanceFields id={id} alias={alias} />
            </DialogContent>
          </Dialog>
        </>
      ) : isError ? (
        "Unavailable"
      ) : (
        "…"
      )}
    </div>
  )
}

function InstanceFields({ id, alias }: { id: string; alias: string }) {
  const { data, isPending } = useQuery(library)
  const source = data?.sources.find((s) => s.id === id && !s.scope)
  return (
    <div className="h-80 max-h-[55dvh] min-w-0 divide-y overflow-y-auto">
      {source ? (
        source.fields.map((field) => (
          <div
            className="flex h-16 min-w-0 items-center gap-1 px-4"
            key={field}
          >
            <VariableValue
              reference={{ id, field }}
              label={"{{ " + alias + "." + referenceField(field) + " }}"}
              metadata={
                field === "id"
                  ? id
                  : field === "title"
                    ? source.label
                    : field === "alias"
                      ? alias
                      : undefined
              }
            />
          </div>
        ))
      ) : (
        <p className="type-support p-5 text-muted-foreground">
          {isPending ? "Loading variables…" : "No variables available."}
        </p>
      )}
    </div>
  )
}
