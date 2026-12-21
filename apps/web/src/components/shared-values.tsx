import { recoverPromise } from "@/effect/promise"
import * as React from "react"
import { useQuery, useQueryClient, useMutation } from "@tanstack/react-query"
import {
  appEnvironmentVariables,
  appVariableReference,
} from "@workspace/contracts/app-environment"
import { fileRootOwner } from "@workspace/contracts/app-keys"
import {
  instanceAliasSchema,
  referenceField,
} from "@workspace/contracts/instance-alias"
import type { DatabaseConnectionMember } from "@workspace/contracts"
import {
  ArrowLeft,
  ChevronDown,
  ChevronRight,
  Check,
  ClipboardPaste,
  KeyRound,
  Plus,
  Pencil,
  Pin,
  RefreshCw,
  LoaderCircle,
  Trash2,
  Variable,
} from "lucide-react"
import { Button } from "@workspace/ui/components/button"
import { Switch } from "@workspace/ui/components/switch"
import {
  availableVariable,
  completionValue,
  type ContextKey,
} from "@/lib/environment-suggestions"
import { WorkspaceCopyValueButton } from "@/components/workspace-header"
import { VariableValue } from "@/components/variable-value"
import { Input } from "@workspace/ui/components/input"
import { showToast } from "@workspace/ui/components/sonner"
import { cn } from "@workspace/ui/lib/utils"
import {
  DrawerPopover,
  DrawerPopoverContent,
  DrawerPopoverTrigger,
  useDrawerPopoverIsDrawer,
} from "@/components/drawer-popover"
import { InstancePickerContent } from "@/components/instance-picker"
import { notALoginField } from "@/lib/not-a-login-field"
import type { SyntaxCodeEditorHandle } from "@/components/syntax-code-editor"
import {
  fail,
  library,
  none,
  sharedValuesKey,
  SourceCard,
  InlineSource,
  InlineContext,
  sourceItem,
  type Library,
} from "@/components/value-source"
import {
  fieldLabels,
  sourceField,
  variableName,
  type ValueReference,
  type ValueSource,
} from "@/lib/shared-values"
import { getValueForPaste, saveValueLink } from "@/server/shared-values"
import { updateManagedDatabaseNetwork } from "@/server/databases"
import { queryKeys } from "@/lib/query-options"
import { instanceInventoryQueryOptions } from "@/lib/instance-inventory"

type Target = { id: string; relayId: string }
type Editor = {
  target: Target
  editorRef: React.RefObject<SyntaxCodeEditorHandle | null>
  environment?: string
  standard?: boolean
  disabled?: boolean
}
type Mode = "paste" | "add"
type Field = ValueReference["field"]
type InitialLink = { name: string; sourceId: string }
const rowClass =
  "type-control-sm flex h-9 md:h-8 w-full shrink-0 items-center gap-2 rounded-md px-2 text-left outline-none hover:bg-popover-accent focus-visible:bg-popover-accent disabled:opacity-50"
const frame = "z-[70] w-[23rem] max-w-[calc(100vw-1rem)] overflow-hidden p-0"
const body =
  "flex h-[25rem] min-h-0 max-h-[min(70dvh,var(--radix-popover-content-available-height,70dvh))] flex-col overflow-hidden"

export function ValuePicker({ disabled, ...props }: Editor) {
  const [open, setOpen] = React.useState(false)
  const inserted = React.useRef(false)
  return (
    <DrawerPopover open={open} onOpenChange={setOpen}>
      <DrawerPopoverTrigger asChild>
        <Button
          aria-label="Variables"
          disabled={disabled}
          type="button"
          variant="ghost"
          size="sm"
          className="shrink-0 max-sm:size-8 max-sm:p-0"
        >
          <Variable />
          <span className="hidden sm:inline">Variables</span>
        </Button>
      </DrawerPopoverTrigger>
      <DrawerPopoverContent
        title="Variables"
        align="end"
        sideOffset={6}
        className={frame}
        onCloseAutoFocus={(event) => {
          if (inserted.current) {
            event.preventDefault()
            inserted.current = false
          }
        }}
      >
        <EditorValues
          {...props}
          open={open}
          close={(paste) => {
            inserted.current = paste
            setOpen(false)
          }}
        />
      </DrawerPopoverContent>
    </DrawerPopover>
  )
}

function EditorValues({
  editorRef,
  environment: draft,
  standard,
  target,
  open,
  close,
}: Editor & { open: boolean; close: (paste: boolean) => void }) {
  const query = useQuery(library)
  const environment = draft !== undefined
  const [mode, setMode] = React.useState<Mode>(standard ? "add" : "paste")
  const [choice, choose] = React.useState<ValueSource>()
  const drawer = useDrawerPopoverIsDrawer()
  const list = React.useRef<HTMLDivElement>(null)
  // Back reveals the existing search, preserving both query and scroll position.
  React.useLayoutEffect(() => {
    if (!choice && !drawer)
      list.current
        ?.querySelector<HTMLInputElement>('[role="combobox"]')
        ?.focus({ preventScroll: true })
  }, [choice, drawer])
  const links = React.useMemo(
    () => query.data?.links.filter((l) => l.appId === target.id) ?? [],
    [query.data, target.id]
  )
  const taken = React.useMemo(() => {
    const names = new Set(links.map((l) => l.name))
    if (draft)
      for (const [name, value] of appEnvironmentVariables(draft))
        if (appVariableReference(value) !== name) names.add(name)
    return names
  }, [links, draft])
  const owner = environment ? target.id : fileRootOwner(target.id).id
  const items = React.useMemo(
    () =>
      query.data?.sources
        .filter((s) =>
          s.scope?.kind === "tag"
            ? availableVariable(s, owner)
            : s.scope?.kind === "app"
              ? mode === "paste" && s.scope?.id === owner
              : mode === "paste" ||
                !s.scope ||
                availableVariable(s, owner, query.data?.personalAppIds)
        )
        .map(sourceItem) ?? [],
    [query.data, mode, owner]
  )
  // A late credential response must never land in a different or dismissed editor.
  const request = React.useRef<AbortController | null>(null)
  React.useLayoutEffect(() => {
    if (!open) return
    const controller = new AbortController()
    request.current = controller
    return () => controller.abort()
  }, [open])
  const paste = useMutation({
    mutationFn: async (ref: ValueReference | { id: string; field: "yaml" }) => {
      const editor = editorRef.current
      const signal = request.current?.signal
      if (!editor || !signal || signal.aborted) return
      const text = await getValueForPaste({ data: ref, signal })
      if (signal.aborted || editorRef.current !== editor) return
      if (!editor.insertValue(text))
        throw new Error("Open the text editor to insert a value.")
      close(true)
    },
    onError: (error) => {
      if (!request.current?.signal.aborted) fail(error)
    },
  })
  return (
    <div className={cn(body, environment && "h-[28rem]")}>
      {environment && !standard ? (
        <div className="grid shrink-0 grid-cols-2 border-b border-border/70 p-1.5">
          {(["paste", "add"] as const).map((m) => (
            <button
              key={m}
              type="button"
              disabled={paste.isPending}
              className="type-control-sm flex h-8 items-center justify-center gap-1.5 rounded-md text-muted-foreground hover:bg-popover-accent aria-pressed:bg-muted aria-pressed:text-foreground"
              aria-pressed={m === mode}
              onClick={() => {
                if (mode !== m) {
                  choose(undefined)
                  setMode(m)
                }
              }}
            >
              {m === "paste" ? (
                <>
                  <ClipboardPaste className="size-3.5" />
                  Paste once
                </>
              ) : (
                <>
                  <RefreshCw className="size-3.5" />
                  Every deploy
                </>
              )}
            </button>
          ))}
        </div>
      ) : null}
      {!query.data ? (
        <div className="type-meta grid flex-1 place-content-center text-muted-foreground">
          {query.isError ? (
            <Button variant="ghost" onClick={() => void query.refetch()}>
              Retry loading values
            </Button>
          ) : (
            <LoaderCircle className="size-4 animate-spin" />
          )}
        </div>
      ) : (
        <>
          <div
            ref={list}
            className={cn(
              "flex min-h-0 flex-1 flex-col [&_[role=listbox]]:max-h-none [&_[role=listbox]]:flex-1",
              choice && "hidden"
            )}
          >
            <InstancePickerContent
              items={items}
              selectedKeys={none}
              filters="local"
              ariaLabel="variables and instances"
              emptyMessage="No sources available"
              filterBar={false}
              pendingKey={paste.isPending ? paste.variables.id : undefined}
              onSelect={(item) => {
                if (mode === "paste" && item.identity.kind === "variable")
                  paste.mutate({ id: item.key, field: "value" })
                else choose(item.source)
              }}
            />
          </div>
          {choice ? (
            <SourceFields
              source={choice}
              links={links}
              target={target}
              environment={environment}
              taken={taken}
              mode={mode}
              pending={paste.isPending}
              back={() => choose(undefined)}
              paste={(field) => paste.mutate({ id: choice.id, field })}
              done={() => close(false)}
            />
          ) : null}
          {choice && mode === "add" ? null : <PickerHint mode={mode} />}
        </>
      )}
    </div>
  )
}

function PickerHint({
  mode,
  issue,
  personal,
}: {
  mode: "add" | "paste"
  issue?: string
  personal?: boolean
}) {
  return (
    <p
      aria-live="polite"
      className={cn(
        "type-meta flex h-10 shrink-0 items-center border-t border-border/70 px-3",
        issue ? "text-destructive" : "text-muted-foreground"
      )}
    >
      {issue ??
        (mode === "add"
          ? personal
            ? "App managers can use this value."
            : "Uses the latest value on each deploy."
          : "Anyone with file access can read this value.")}
    </p>
  )
}

function Back({
  onClick,
  children,
}: {
  onClick: () => void
  children: React.ReactNode
}) {
  return (
    <div className="flex h-14 shrink-0 items-center gap-2 border-b border-border/70 px-2">
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        aria-label="Back to sources"
        onClick={onClick}
        autoFocus
      >
        <ArrowLeft />
      </Button>
      {children}
    </div>
  )
}

function defaultName(s: ValueSource, field: Field) {
  return field === "value"
    ? s.label
    : (s.kind === "database" ? "DB_" : "") + field.toUpperCase()
}

export function useChangeLink(target: Target, done: () => void) {
  const client = useQueryClient()
  return useMutation({
    mutationFn: ({
      name,
      source,
      alias,
    }: {
      alias?: string | undefined
      name: string
      source: ValueReference | null
    }) =>
      saveValueLink({
        data: {
          name,
          source,
          alias,
          appId: target.id,
          relayId: target.relayId,
        },
      }),
    onSuccess: (_, input) => {
      void client.invalidateQueries({ queryKey: sharedValuesKey })
      void client.invalidateQueries({
        queryKey: queryKeys.apps.config(target.relayId, target.id),
      })
      showToast({
        type: "success",
        message:
          input.name +
          (input.source ? " added." : " removed.") +
          " Deploy to apply.",
      })
      done()
    },
    onError: fail,
  })
}

function SourceFields({
  source,
  links,
  mode,
  taken,
  environment,
  target,
  paste,
  pending,
  back,
  done,
}: {
  source: ValueSource
  links: Library["links"]
  taken: ReadonlySet<string>
  mode: "add" | "paste"
  environment: boolean
  target: Target
  paste: (field: Field | "yaml") => void
  pending: boolean
  back: () => void
  done: () => void
}) {
  const [field, setField] = React.useState<Field>(source.fields[0] ?? "value")
  const [alias, setAlias] = React.useState<string>()
  const name = alias ?? defaultName(source, field)
  const [reference, setReference] = React.useState(
    () =>
      links.find((l) => l.sourceId === source.id && l.alias)?.alias ??
      source.alias
  )
  const clash =
    reference &&
    links.some((l) => l.alias === reference && l.sourceId !== source.id)
  const issue = clash
    ? "Choose a different alias for this App."
    : source.alias && !instanceAliasSchema.safeParse(reference).success
      ? "Choose a valid alias."
      : taken.has(name)
        ? "That name is already in use."
        : variableName.safeParse(name).success
          ? undefined
          : "Choose a valid environment name."
  const change = useChangeLink(target, done)
  const remote = source.kind === "database" && source.relayId !== target.relayId
  const member = environment
    ? { id: target.id, kind: "app" as const }
    : fileRootOwner(target.id)
  const disabled = remote || pending || change.isPending
  return (
    <>
      <Back onClick={back}>
        <SourceCard source={source} />
      </Back>
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain p-1.5">
        {source.fields.map((f) => (
          <button
            key={f}
            type="button"
            className={cn(
              rowClass,
              mode === "add" && f === field && "bg-primary/8 text-primary-ink"
            )}
            disabled={disabled}
            aria-pressed={mode === "add" ? f === field : undefined}
            onClick={() => (mode === "paste" ? paste(f) : setField(f))}
          >
            {f === "password" || f === "connection" || f === "value" ? (
              <KeyRound className="size-3.5 text-muted-foreground" />
            ) : (
              <Variable className="size-3.5 text-muted-foreground" />
            )}
            {fieldLabels[f]}
            {mode === "paste" ? (
              <ClipboardPaste className="ml-auto size-3.5 text-muted-foreground" />
            ) : f === field ? (
              <Check className="ml-auto size-3.5" />
            ) : null}
          </button>
        ))}
        {mode === "paste" && !environment && source.kind === "database" ? (
          <button
            type="button"
            disabled={disabled}
            className={rowClass}
            onClick={() => paste("yaml")}
          >
            <KeyRound className="size-3.5 text-muted-foreground" />
            YAML login block
            <ClipboardPaste className="ml-auto size-3.5 text-muted-foreground" />
          </button>
        ) : null}
      </div>
      {source.kind === "database" ? (
        <div className="type-meta flex h-10 shrink-0 items-center border-t border-border/70 px-3 text-muted-foreground">
          {remote ? (
            "This database is on another Relay."
          ) : member && member.kind !== "relay" ? (
            <Network
              source={source}
              member={{ id: member.id, kind: member.kind }}
              relayId={target.relayId}
            />
          ) : (
            "Private database address"
          )}
        </div>
      ) : null}
      {mode === "add" ? (
        <form
          className="flex shrink-0 items-end gap-2 border-t p-2"
          onSubmit={(e) => {
            e.preventDefault()
            e.stopPropagation()
            if (!disabled && !issue)
              change.mutate({
                name,
                alias: reference,
                source: { id: source.id, field },
              })
          }}
        >
          <label className="type-meta flex min-w-0 flex-1 flex-col gap-1 text-muted-foreground">
            Environment name
            <Input
              className="h-8 min-w-0 font-mono text-xs text-foreground"
              {...notALoginField}
              aria-label="Environment name"
              aria-invalid={!!issue}
              value={name}
              onChange={(e) => setAlias(e.target.value)}
            />
          </label>
          {source.alias ? (
            <label className="type-meta flex min-w-0 flex-1 flex-col gap-1 text-muted-foreground">
              Alias in this App
              <Input
                {...notALoginField}
                className="h-8 min-w-0 font-mono text-xs text-foreground"
                aria-label="Reference alias for this App"
                maxLength={32}
                value={reference ?? ""}
                onChange={(e) => setReference(e.target.value)}
              />
            </label>
          ) : null}
          <Button type="submit" size="sm" disabled={disabled || !!issue}>
            {change.isPending ? (
              <LoaderCircle className="animate-spin" />
            ) : (
              <Plus />
            )}
            Add
          </Button>
        </form>
      ) : null}
      {mode === "add" && reference && !issue ? (
        <p className="type-meta h-10 shrink-0 truncate border-t px-3 py-2 font-mono text-muted-foreground">
          {name + "={{ " + reference + "." + referenceField(field) + " }}"}
        </p>
      ) : mode === "add" ? (
        <PickerHint
          mode={mode}
          issue={issue}
          personal={source.kind === "personal"}
        />
      ) : null}
    </>
  )
}

type DeploymentVariable = Library["links"][number]

type ContextReference = { key: ContextKey; field: string }

function contextFieldLabel({ field }: ContextReference) {
  switch (field) {
    case "id":
      return "ID"
    case "url":
    case "domain":
      return fieldLabels[field]
    case "installation-id":
      return "Installation ID"
    default:
      return field.charAt(0).toUpperCase() + field.slice(1)
  }
}

export const DeploymentSource = React.memo(function DeploymentSource({
  target,
  name,
  link,
  source,
  context,
  loading,
  edit,
  remove,
  canManage,
}: {
  target: Target
  edit: () => void
  remove: () => void
  canManage: boolean
  name: string
  context: ContextReference | undefined
  link: DeploymentVariable | undefined
  source: ValueSource | undefined
  loading: boolean
}) {
  const [open, setOpen] = React.useState(false)
  const editing = React.useRef(false)
  const field = context
    ? contextFieldLabel(context)
    : source?.scope
      ? source.label
      : link && fieldLabels[link.field]
  const onEdit = canManage
    ? () => {
        editing.current = true
        setOpen(false)
        edit()
      }
    : undefined
  const onRemove =
    canManage && !(name === link?.name && source?.scope?.kind === "app")
      ? () => {
          setOpen(false)
          remove()
        }
      : undefined
  return (
    <DrawerPopover open={open} onOpenChange={setOpen}>
      <DrawerPopoverTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          className="h-8 min-w-0 flex-1 justify-start gap-1.5 px-2 text-left"
          disabled={!link && !context}
          aria-label={"Source for " + name}
        >
          {source || context ? (
            <>
              {source ? (
                <InlineSource source={source} />
              ) : context ? (
                <InlineContext context={context.key} />
              ) : null}
              {field ? (
                <>
                  <ChevronRight className="size-3 text-muted-foreground/70" />
                  <span
                    className={cn(
                      "type-control-sm truncate font-normal text-muted-foreground",
                      !source?.scope && "max-w-[48%]"
                    )}
                    // Keep the distinctive suffix of long variable names visible.
                    dir={source?.scope ? "rtl" : undefined}
                  >
                    <bdi dir="ltr">{field}</bdi>
                  </span>
                </>
              ) : null}
            </>
          ) : (
            <span className="type-control-sm truncate text-muted-foreground">
              {loading ? "Loading…" : "Source unavailable"}
            </span>
          )}
          {link && !link.updateOnDeploy ? (
            <span className="type-meta flex shrink-0 items-center gap-1 text-muted-foreground">
              <Pin className="size-3.5" />
              <span className="max-sm:sr-only">Fixed</span>
            </span>
          ) : null}
          <ChevronDown className="size-3.5 text-muted-foreground" />
        </Button>
      </DrawerPopoverTrigger>
      <DrawerPopoverContent
        onCloseAutoFocus={(e) => {
          if (editing.current) {
            e.preventDefault()
            editing.current = false
          }
        }}
        title={name}
        className="z-[70] w-80 overflow-hidden p-0"
        align="start"
      >
        {context && open ? (
          <>
            <ContextDetails
              key={context.key + "." + context.field}
              context={context}
              source={source}
            />
            <SourceActions edit={onEdit} remove={onRemove} />
          </>
        ) : link && open ? (
          <DeploymentSourceDetails
            key={link.sourceId + link.field}
            editable={canManage && name === link.name}
            edit={onEdit}
            remove={onRemove}
            target={target}
            link={link}
            source={source}
          />
        ) : null}
      </DrawerPopoverContent>
    </DrawerPopover>
  )
})

function ContextDetails({
  context,
  source,
}: {
  context: ContextReference
  source: ValueSource | undefined
}) {
  // Only preview fields already readable through the catalog. A future
  // deployment's commit, timestamp, etc. have no current value to freeze.
  const field = source && sourceField(source, context.field)
  return (
    <>
      {source && field ? (
        <div className="flex h-12 min-w-0 items-center gap-1 px-3">
          <VariableValue
            label="Value"
            hideLabel
            reference={{ id: source.id, field }}
          />
        </div>
      ) : null}
      <div className="type-meta flex h-11 items-center justify-between gap-2 border-t px-3 text-muted-foreground first:border-t-0">
        <WorkspaceCopyValueButton
          label="reference"
          value={completionValue(context.key + "." + context.field)}
          tooltipClassName="z-[90]"
        />
        <span className="shrink-0">On deploy</span>
      </div>
    </>
  )
}

function DeploymentSourceDetails({
  target,
  link,
  source,
  edit,
  remove,
  editable,
}: {
  editable: boolean
  target: Target
  link: DeploymentVariable
  source: ValueSource | undefined
  edit: (() => void) | undefined
  remove: (() => void) | undefined
}) {
  const client = useQueryClient()
  const reference = { id: link.sourceId, field: link.field }
  const mode = useMutation({
    mutationFn: (updateOnDeploy: boolean) =>
      saveValueLink({
        data: {
          appId: target.id,
          relayId: target.relayId,
          name: link.name,
          source: reference,
          updateOnDeploy,
        },
      }),
    onSuccess: async () => {
      await Promise.all([
        client.invalidateQueries({ queryKey: sharedValuesKey }),
        client.invalidateQueries({
          queryKey: queryKeys.apps.config(target.relayId, target.id),
        }),
      ])
    },
    onError: fail,
  })
  const updating = mode.isPending ? mode.variables : link.updateOnDeploy
  return (
    <div className="flex flex-col">
      <div className="flex h-12 min-w-0 items-center gap-1 px-3">
        <VariableValue
          key={String(link.updateOnDeploy)}
          label="Value"
          hideLabel
          reference={{
            id: target.id,
            field: "environment",
            name: link.name,
            source: reference,
          }}
          disabled={!source || mode.isPending}
        />
      </div>
      {editable ? (
        <label className="type-control-sm flex h-11 items-center justify-between gap-2 border-t px-3">
          Update on every deploy
          <Switch
            aria-label="Update on every deploy"
            disabled={!source || mode.isPending}
            checked={updating}
            onCheckedChange={(checked) => mode.mutate(checked)}
          />
        </label>
      ) : null}
      <SourceActions edit={edit} remove={remove} pending={mode.isPending} />
    </div>
  )
}

function SourceActions({
  edit,
  remove,
  pending = false,
}: {
  edit: (() => void) | undefined
  remove: (() => void) | undefined
  pending?: boolean
}) {
  if (!edit && !remove) return null
  return (
    <div className="flex h-11 items-center gap-1 border-t px-2">
      {edit ? (
        <Button size="sm" variant="ghost" disabled={pending} onClick={edit}>
          <Pencil />
          Edit
        </Button>
      ) : null}
      {remove ? (
        <Button
          className="ml-auto text-destructive hover:bg-destructive/10 hover:text-destructive"
          size="sm"
          variant="ghost"
          disabled={pending}
          onClick={remove}
        >
          <Trash2 />
          Remove
        </Button>
      ) : null}
    </div>
  )
}

function Network({
  source,
  member,
  relayId,
}: {
  source: ValueSource
  member: DatabaseConnectionMember
  relayId: string
}) {
  const state = useQuery(
    instanceInventoryQueryOptions(
      { kind: "database", relayId, id: source.id },
      "detail"
    )
  )
  const current = state.data
  const connected =
    current?.kind === "database" &&
    current.view === "detail" &&
    current.data?.members.some(
      (m) => m.kind === member.kind && m.id === member.id && m.saved
    )
  const [saving, setSaving] = React.useState(false)
  if (state.isPending) return <p>Checking private network…</p>
  if (connected)
    return (
      <p className="flex items-center gap-1">
        <Check className="size-4" />
        Private network connected
      </p>
    )
  return (
    <div className="flex w-full items-center justify-between gap-2">
      <span>
        {state.isError
          ? "Check access in Network."
          : "Private network required"}
      </span>
      <Button
        type="button"
        variant="outline"
        size="sm"
        disabled={saving || state.isError}
        onClick={() => {
          setSaving(true)
          void recoverPromise(
            () =>
              updateManagedDatabaseNetwork({
                data: {
                  connected: true,
                  databaseId: source.id,
                  member,
                  relayId,
                },
              }).then(async () => {
                showToast({ type: "success", message: "Connected to database" })
                await state.refetch()
              }),
            fail
          ).then(() => setSaving(false))
        }}
      >
        Connect
      </Button>
    </div>
  )
}

export function DatabaseValueUses({ id }: { id: string }) {
  const query = useQuery(library)
  const uses =
    query.data?.links.filter(
      (l) =>
        l.sourceId === id &&
        (l.field === "connection" || l.field === "password")
    ) ?? []
  const names = [...new Set(uses.map((l) => l.appName))]
  const fixed = uses.some((l) => !l.updateOnDeploy)

  return (
    <p className="type-support h-12 overflow-y-auto text-muted-foreground">
      {query.isPending ? (
        "Checking Apps…"
      ) : query.isError ? (
        "Couldn’t check Apps."
      ) : names.length ? (
        <>
          {fixed
            ? "Check fixed passwords before redeploying."
            : "Redeploy these Apps after rotation."}{" "}
          <strong>{names.join(", ")}</strong>
        </>
      ) : (
        "No Apps you manage use this password."
      )}
    </p>
  )
}

export function InitialVariables({
  missing,
  links,
  onChange,
}: {
  missing: string[]
  links: InitialLink[]
  onChange: (links: InitialLink[]) => void
}) {
  const [open, setOpen] = React.useState(false)
  return (
    <DrawerPopover open={open} onOpenChange={setOpen}>
      <DrawerPopoverTrigger asChild>
        <Button
          type="button"
          variant="outline"
          className="w-full justify-start"
        >
          <Variable />
          Environment variables
          <span className="ml-auto text-muted-foreground tabular-nums">
            {missing.length
              ? missing.length + " required"
              : links.length + " added"}
          </span>
        </Button>
      </DrawerPopoverTrigger>
      <DrawerPopoverContent
        title="Environment variables"
        className={frame}
        align="start"
      >
        <InitialPicker missing={missing} links={links} onChange={onChange} />
      </DrawerPopoverContent>
    </DrawerPopover>
  )
}
function InitialPicker({
  missing,
  links,
  onChange,
}: {
  missing: string[]
  links: InitialLink[]
  onChange: (links: InitialLink[]) => void
}) {
  const query = useQuery(library)
  const [source, setSource] = React.useState<ValueSource>()
  const [name, rename] = React.useState("")
  const items = React.useMemo(
    () =>
      query.data?.sources
        .filter((s) => availableVariable(s, undefined))
        .map(sourceItem) ?? [],
    [query.data]
  )
  return (
    <div className={body}>
      {source ? (
        <>
          <Back onClick={() => setSource(undefined)}>
            <SourceCard source={source} />
          </Back>
          <label className="type-control-sm grid gap-1.5 p-3">
            Environment name
            <Input
              {...notALoginField}
              className="font-mono"
              value={name}
              onChange={(e) => rename(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") e.preventDefault()
              }}
            />
          </label>
          <Button
            type="button"
            className="mx-3"
            size="sm"
            disabled={
              !variableName.safeParse(name).success ||
              links.some((l) => l.name === name)
            }
            onClick={() => {
              onChange([...links, { name, sourceId: source.id }])
              setSource(undefined)
            }}
          >
            Add variable
          </Button>
          <p className="type-meta p-3 text-muted-foreground">
            {source.kind === "personal" ? (
              "App managers can use this value."
            ) : (
              <>
                Template reference <code>{"{{ env." + name + " }}"}</code>
              </>
            )}
          </p>
        </>
      ) : (
        <>
          {missing.length ? (
            <p className="type-meta shrink-0 truncate border-b px-3 py-2">
              Choose a source for <code>{missing[0]}</code>
            </p>
          ) : null}
          <div className="flex min-h-0 flex-1 flex-col [&_[role=listbox]]:flex-1">
            <InstancePickerContent
              filters="none"
              ariaLabel="shared variables"
              favoritesFilter={false}
              filterBar={false}
              items={items}
              emptyMessage={
                query.isPending
                  ? "Loading…"
                  : query.isError
                    ? "Couldn’t load variables."
                    : "No shared variables available."
              }
              selectedKeys={new Set(links.map((l) => l.sourceId))}
              onSelect={(item) => {
                setSource(item.source)
                rename(
                  missing.includes(item.name)
                    ? item.name
                    : (missing[0] ?? item.name)
                )
              }}
            />
          </div>
          <div className="max-h-36 shrink-0 overflow-y-auto border-t p-1.5">
            {links.length ? (
              links.map((l) => (
                <div key={l.name} className="flex h-10 items-center gap-2 px-2">
                  <code className="type-control-sm min-w-0 flex-1 truncate">
                    {l.name}
                  </code>
                  <span className="type-meta truncate text-muted-foreground">
                    {items.find((s) => s.key === l.sourceId)?.name}
                  </span>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    aria-label={"Remove " + l.name}
                    onClick={() => onChange(links.filter((v) => v !== l))}
                  >
                    <Trash2 />
                  </Button>
                </div>
              ))
            ) : (
              <p className="type-meta p-2 text-muted-foreground">
                Choose a variable to use on every deploy.
              </p>
            )}
          </div>
        </>
      )}
    </div>
  )
}
