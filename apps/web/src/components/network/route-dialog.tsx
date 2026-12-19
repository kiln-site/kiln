import * as React from "react"
import { useQuery } from "@tanstack/react-query"
import { LoaderCircle } from "lucide-react"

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
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@workspace/ui/components/select"
import { cn } from "@workspace/ui/lib/utils"

import {
  DomainKindIcon,
  PortKindIcon,
  TunnelKindIcon,
} from "@/components/instance-kind-icon"
import { Field, type DomainSuffix } from "@/components/network/fields"
import { routeDomainSuffixesQueryOptions } from "@/lib/query-options"
import { recoverPromise } from "@/effect/promise"
import { notALoginField } from "@/lib/not-a-login-field"

// The Add Route dialog, whatever kind of instance the route is for. A rail
// asks what is being added first: a port, a domain, or a name in a tunnel.
// Each kind of instance fills the pane beside it with its own form.

/** What someone adds a route as. */
export type RouteForm = "domain" | "port" | "tunnel"

const noSuffixes: ReadonlyArray<DomainSuffix> = []
function selectSuffixes(names: ReadonlyArray<string>): Array<DomainSuffix> {
  return names.map((suffix) => ({
    empty: null,
    note: "DNS by Kiln",
    suffix,
    tunnel: false,
  }))
}

// Suggestions never block opening or typing in the form.
export function useRouteDomainSuffixes(form: RouteForm) {
  const { data } = useQuery({
    ...routeDomainSuffixesQueryOptions(),
    enabled: form === "domain",
    select: selectSuffixes,
  })
  return data ?? noSuffixes
}

const forms: Record<
  RouteForm,
  { add: string; icon: React.ReactNode; label: string }
> = {
  domain: {
    add: "Add domain",
    icon: <DomainKindIcon className="size-3.5 shrink-0" />,
    label: "Domain",
  },
  port: {
    add: "Add port",
    icon: <PortKindIcon className="size-3.5 shrink-0" />,
    label: "Port",
  },
  tunnel: {
    add: "Add name",
    icon: <TunnelKindIcon className="size-3.5 shrink-0" />,
    label: "Tunnel",
  },
}

/** What the Add route button asked for, or the row being edited. */
export type RouteDialogState =
  | { mode: "add"; start?: { form: RouteForm; name: string } }
  | { id: string; mode: "edit" }

/**
 * What an instance's routes can be added as, led by the one its dialog
 * opens on.
 */
export function orderForms(
  available: ReadonlyArray<RouteForm>,
  opensOn: RouteForm
): Array<RouteForm> {
  return available.includes(opensOn)
    ? [opensOn, ...available.filter((form) => form !== opensOn)]
    : [...available]
}

export function RouteDialog({
  children,
  editing,
  form,
  forms: available,
  name,
  onForm,
  onOpenChange,
}: {
  /** The form's pane: a `RoutePane`. */
  children: React.ReactNode
  editing: boolean
  form: RouteForm
  forms: ReadonlyArray<RouteForm>
  /** The instance's name. */
  name: string
  onForm: (form: RouteForm) => void
  onOpenChange: (open: boolean) => void
}) {
  return (
    <Dialog open onOpenChange={onOpenChange}>
      {/* It hangs from the top, so its fields stay put as options come and go. */}
      <DialogContent
        className={cn(
          "gap-0 p-0 sm:top-[12vh] sm:translate-y-0",
          editing ? "sm:max-w-3xl" : "sm:max-w-4xl"
        )}
      >
        <DialogHeader className="border-b border-border/60 px-5 py-4">
          <DialogTitle>{editing ? "Edit Route" : "Add Route"}</DialogTitle>
          <DialogDescription className="sr-only">
            What {name} is reached at, and what that goes to.
          </DialogDescription>
        </DialogHeader>
        <div
          className={cn(
            "grid",
            !editing && "md:grid-cols-[9.5rem_minmax(0,1fr)]"
          )}
        >
          {/* What a route was added as stays what it is. */}
          {editing ? null : (
            <FormRail available={available} form={form} onForm={onForm} />
          )}
          {children}
        </div>
      </DialogContent>
    </Dialog>
  )
}

/** One form of the dialog: its fields, what went wrong, and its buttons. */
export function RoutePane({
  children,
  editing,
  error,
  form,
  pending,
  submitDisabled = false,
  onCancel,
  onSubmit,
}: {
  children: React.ReactNode
  editing: boolean
  error: string | null
  form: RouteForm
  pending: boolean
  submitDisabled?: boolean
  onCancel: () => void
  onSubmit: () => void
}) {
  return (
    <form
      className="grid min-w-0 content-start gap-5 p-5"
      onSubmit={(event) => {
        event.preventDefault()
        if (!pending && !submitDisabled) onSubmit()
      }}
    >
      {children}
      <DialogFooter className="items-center">
        <p
          aria-live="polite"
          className="type-meta mr-auto text-destructive"
          role={error ? "alert" : undefined}
        >
          {error}
        </p>
        <Button type="button" variant="outline" onClick={onCancel}>
          Cancel
        </Button>
        <Button
          className="min-w-28"
          disabled={pending || submitDisabled}
          type="submit"
        >
          {pending ? <LoaderCircle className="animate-spin" /> : null}
          {editing ? "Save" : forms[form].add}
        </Button>
      </DialogFooter>
    </form>
  )
}

/** What's being added, chosen before anything else is asked. */
const FormRail = React.memo(function FormRail({
  available,
  form,
  onForm,
}: {
  available: ReadonlyArray<RouteForm>
  form: RouteForm
  onForm: (form: RouteForm) => void
}) {
  return (
    <nav
      aria-label="What to add"
      className="flex gap-1 overflow-x-auto border-b border-border/60 p-2 md:flex-col md:border-r md:border-b-0"
    >
      {available.map((candidate) => {
        const active = candidate === form
        return (
          <button
            key={candidate}
            type="button"
            aria-pressed={active}
            className={cn(
              "flex shrink-0 items-center gap-2 rounded-md px-2.5 py-2 text-left text-xs transition-colors duration-150",
              active
                ? "bg-primary/12 font-medium text-foreground"
                : "text-muted-foreground hover:bg-accent/55 hover:text-foreground"
            )}
            onClick={() => onForm(candidate)}
          >
            {forms[candidate].icon}
            {forms[candidate].label}
          </button>
        )
      })}
    </nav>
  )
})

/** What a route is called, or a port's name. */
export function LabelField({
  autoFocus = false,
  label = "Label",
  placeholder = "Optional",
  value,
  onChange,
}: {
  autoFocus?: boolean
  label?: string
  placeholder?: string
  value: string
  onChange: (value: string) => void
}) {
  return (
    <Field label={label}>
      <Input
        {...notALoginField}
        autoFocus={autoFocus}
        className="h-12"
        maxLength={32}
        placeholder={placeholder}
        value={value}
        onChange={(event) => onChange(event.target.value)}
      />
    </Field>
  )
}

export function ProtocolField<Protocol extends string>({
  labels,
  protocols,
  value,
  onChange,
}: {
  labels: Record<Protocol, string>
  protocols: ReadonlyArray<Protocol>
  value: Protocol
  onChange: (protocol: Protocol) => void
}) {
  return (
    <Field label="Protocol">
      <Select
        value={value}
        onValueChange={(next) => {
          const protocol = protocols.find((candidate) => candidate === next)
          if (protocol) onChange(protocol)
        }}
      >
        <SelectTrigger aria-label="Protocol" className="h-12 w-full">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {protocols.map((candidate) => (
            <SelectItem key={candidate} value={candidate}>
              {labels[candidate]}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </Field>
  )
}

export function errorText(cause: unknown, fallback: string): string {
  return cause instanceof Error && cause.message ? cause.message : fallback
}

/** Runs a form's save, giving back what went wrong, or null if nothing did. */
export function attempt(
  run: () => PromiseLike<string | null | void>,
  fallback: string
): Promise<string | null> {
  return recoverPromise(
    async () => (await run()) ?? null,
    (cause) => errorText(cause, fallback)
  )
}
