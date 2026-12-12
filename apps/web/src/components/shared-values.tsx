import { recoverPromise } from "@/effect/promise"
import * as React from "react"
import { useQuery, useQueryClient, useMutation } from "@tanstack/react-query"
import {
  appEnvironmentVariables,
  fileRootOwner,
  type DatabaseConnectionMember,
} from "@workspace/contracts"
import {
  ArrowLeft,
  Check,
  ClipboardPaste,
  KeyRound,
  Plus,
  RefreshCw,
  LoaderCircle,
  Trash2,
  Variable,
  X,
} from "lucide-react"
import { Button } from "@workspace/ui/components/button"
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
import type { SyntaxCodeEditorHandle } from "@/components/syntax-code-editor"
import {
  fail,
  library,
  none,
  sharedValuesKey,
  SourceCard,
  sourceItem,
  type Library,
} from "@/components/value-source"
import {
  fieldLabels,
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
  disabled?: boolean
}
type Mode = "paste" | "deploy" | "add"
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
  target,
  open,
  close,
}: Editor & { open: boolean; close: (paste: boolean) => void }) {
  const query = useQuery(library)
  const environment = draft !== undefined
  const [mode, setMode] = React.useState<Mode>("paste")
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
      for (const name of appEnvironmentVariables(draft).keys()) names.add(name)
    return names
  }, [links, draft])
  const owner = environment ? target.id : fileRootOwner(target.id).id
  const items = React.useMemo(
    () =>
      query.data?.sources
        .filter((s) =>
          s.scope?.kind === "app"
            ? mode === "paste" && s.scope?.id === owner
            : mode === "paste" || s.kind !== "personal"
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
      {environment ? (
        <div className="grid shrink-0 grid-cols-2 border-b border-border/70 p-1.5">
          {(["paste", "deploy"] as const).map((m) => (
            <button
              key={m}
              type="button"
              disabled={paste.isPending}
              className="type-control-sm flex h-8 items-center justify-center gap-1.5 rounded-md text-muted-foreground hover:bg-popover-accent aria-pressed:bg-muted aria-pressed:text-foreground"
              aria-pressed={m === "paste" ? mode === "paste" : mode !== "paste"}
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
                  Every deploy{" "}
                  <span className="w-4 tabular-nums">
                    {query.data ? links.length : "…"}
                  </span>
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
      ) : mode === "deploy" ? (
        <DeploymentVariables
          target={target}
          data={query.data}
          links={links}
          add={() => setMode("add")}
        />
      ) : (
        <>
          <div
            ref={list}
            className={cn(
              "flex min-h-0 flex-1 flex-col [&_[role=listbox]]:max-h-none [&_[role=listbox]]:flex-1",
              choice && "hidden"
            )}
          >
            {mode === "add" ? (
              <Back
                onClick={() => setMode("deploy")}
                label="Back to environment"
              >
                <span className="type-control-sm">
                  Choose a variable or instance
                </span>
              </Back>
            ) : null}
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
              target={target}
              environment={environment}
              taken={taken}
              mode={mode}
              pending={paste.isPending}
              back={() => choose(undefined)}
              paste={(field) => paste.mutate({ id: choice.id, field })}
              done={() => {
                choose(undefined)
                setMode("deploy")
              }}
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
}: {
  mode: "add" | "paste"
  issue?: string
}) {
  return (
    <p
      aria-live="polite"
      className={cn(
        "type-meta flex h-11 shrink-0 items-center border-t border-border/70 px-3",
        issue ? "text-destructive" : "text-muted-foreground"
      )}
    >
      {issue ??
        (mode === "add"
          ? "Kiln supplies the latest value on each deploy."
          : "Inserts plain text at the cursor. Anyone with file access can read it.")}
    </p>
  )
}

function Back({
  onClick,
  children,
  label = "Back to sources",
}: {
  label?: string
  onClick: () => void
  children: React.ReactNode
}) {
  return (
    <div className="flex h-14 shrink-0 items-center gap-2 border-b border-border/70 px-2">
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        aria-label={label}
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

function useChangeLink(target: Target, done: () => void) {
  const client = useQueryClient()
  return useMutation({
    mutationFn: ({
      name,
      source,
    }: {
      name: string
      source: ValueReference | null
    }) =>
      saveValueLink({
        data: { name, source, appId: target.id, relayId: target.relayId },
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
  const issue = taken.has(name)
    ? "This name is already in use. Choose another name."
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
          className="flex shrink-0 items-center gap-2 border-t p-2"
          onSubmit={(e) => {
            e.preventDefault()
            e.stopPropagation()
            if (!disabled && !issue)
              change.mutate({ name, source: { id: source.id, field } })
          }}
        >
          <Input
            className="h-8 min-w-0 font-mono text-xs"
            aria-label="Environment name"
            aria-invalid={!!issue}
            value={name}
            onChange={(e) => setAlias(e.target.value)}
          />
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
      {mode === "add" ? <PickerHint mode={mode} issue={issue} /> : null}
    </>
  )
}

function DeploymentVariables({
  data,
  links,
  target,
  add,
}: {
  add: () => void
  data: Library
  links: Library["links"]
  target: Target
}) {
  const [remove, setRemove] = React.useState("")
  const change = useChangeLink(target, () => setRemove(""))
  return (
    <>
      <div className="shrink-0 border-b p-2">
        <Button
          size="sm"
          className="w-full"
          variant="outline"
          type="button"
          onClick={add}
        >
          <Plus />
          Add from variable or instance
        </Button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto p-1.5">
        {!links.length ? (
          <p className="type-support p-4 text-center text-muted-foreground">
            No variables added for deployment yet.
          </p>
        ) : null}
        {links.map((l) => {
          const source = data.sources.find((s) => s.id === l.sourceId)
          return (
            <div
              key={l.name}
              className="flex h-14 items-center gap-2 border-b border-border/50 px-2 last:border-0"
            >
              <div className="min-w-0 flex-1">
                <code className="type-control-sm block truncate">{l.name}</code>
                <div
                  className="type-meta truncate text-muted-foreground"
                  title={source?.context}
                >
                  {source?.scope
                    ? source.label === l.name
                      ? source.context
                      : source.context + " · " + source.label
                    : (source?.label ?? "Unavailable") +
                      " · " +
                      fieldLabels[l.field]}
                </div>
              </div>
              {l.pending ? (
                <span className="type-meta text-primary-ink">Redeploy</span>
              ) : null}
              {l.installed || source?.scope?.kind === "app" ? (
                <span className="type-meta text-muted-foreground">
                  {l.installed ? "Recipe" : "App variable"}
                </span>
              ) : (
                <div className="flex w-[6.25rem] shrink-0 justify-end">
                  {remove === l.name ? (
                    <div className="flex items-center">
                      <Button
                        type="button"
                        variant="destructive"
                        size="sm"
                        disabled={change.isPending}
                        onClick={() =>
                          change.mutate({ name: l.name, source: null })
                        }
                      >
                        Remove
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-sm"
                        aria-label="Cancel removal"
                        onClick={() => setRemove("")}
                      >
                        <X />
                      </Button>
                    </div>
                  ) : (
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      aria-label={"Remove " + l.name}
                      onClick={() => setRemove(l.name)}
                    >
                      <Trash2 />
                    </Button>
                  )}
                </div>
              )}
            </div>
          )
        })}
      </div>
      <p className="type-meta flex h-12 shrink-0 items-center border-t px-3 text-muted-foreground">
        Kiln sets these environment variables at deploy time. Your file stays
        unchanged.
      </p>
    </>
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
  const names = [
    ...new Set(
      query.data?.links
        .filter(
          (l) =>
            l.sourceId === id &&
            (l.field === "connection" || l.field === "password")
        )
        .map((l) => l.appName)
    ),
  ]

  return (
    <p className="type-support h-12 overflow-y-auto text-muted-foreground">
      {query.isPending ? (
        "Checking Apps…"
      ) : query.isError ? (
        "Couldn’t check Apps."
      ) : names.length ? (
        <>
          Redeploy these Apps after rotation.{" "}
          <strong>{names.join(", ")}</strong>
        </>
      ) : (
        "No Apps you manage use this password."
      )}
    </p>
  )
}

export function InitialVariables({
  links,
  onChange,
}: {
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
            {links.length} added
          </span>
        </Button>
      </DrawerPopoverTrigger>
      <DrawerPopoverContent
        title="Environment variables"
        className={frame}
        align="start"
      >
        <InitialPicker links={links} onChange={onChange} />
      </DrawerPopoverContent>
    </DrawerPopover>
  )
}
function InitialPicker({
  links,
  onChange,
}: {
  links: InitialLink[]
  onChange: (links: InitialLink[]) => void
}) {
  const query = useQuery(library)
  const [source, setSource] = React.useState<ValueSource>()
  const [name, rename] = React.useState("")
  const items = React.useMemo(
    () =>
      query.data?.sources
        .filter((s) => s.kind === "group" || s.kind === "relay")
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
            This repository gets the current value on each deploy. Use{" "}
            <code>{"{{ env." + name + " }}"}</code> in a template.
          </p>
        </>
      ) : (
        <>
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
                    : "No group or Relay variables available."
              }
              selectedKeys={new Set(links.map((l) => l.sourceId))}
              onSelect={(item) => {
                setSource(item.source)
                rename(item.name)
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
