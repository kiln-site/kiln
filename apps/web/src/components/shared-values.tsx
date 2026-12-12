import { recoverPromise } from "@/effect/promise"
import * as React from "react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import {
  fileRootOwner,
  type DatabaseConnectionMember,
} from "@workspace/contracts"
import {
  ArrowRight,
  AppWindow,
  Braces,
  Check,
  ChevronRight,
  ClipboardPaste,
  Copy,
  Database,
  Folder,
  Gamepad2,
  KeyRound,
  Link2,
  LoaderCircle,
  Plus,
  Server,
  Unlink,
  User,
  Variable,
} from "lucide-react"
import { showToast } from "@workspace/ui/components/sonner"
import { Button } from "@workspace/ui/components/button"
import { Input } from "@workspace/ui/components/input"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@workspace/ui/components/dialog"
import {
  fieldLabels,
  type ValueReference,
  type ValueSource,
  variableName,
} from "@/lib/shared-values"
import {
  getValueLibrary,
  getValueForPaste,
  saveValueLink,
  saveVariable,
} from "@/server/shared-values"
import { updateManagedDatabaseNetwork } from "@/server/databases"
import { queryKeys } from "@/lib/query-options"
import { instanceInventoryQueryOptions } from "@/lib/instance-inventory"

export const sharedValuesKey = ["shared-values"] as const
const library = {
  queryKey: sharedValuesKey,
  queryFn: ({ signal }: { signal: AbortSignal }) => getValueLibrary({ signal }),
  staleTime: 0,
}
type Library = Awaited<ReturnType<typeof getValueLibrary>>
type Target = { id: string; relayId: string; name?: string }
const icons = {
  database: Database,
  group: Folder,
  relay: Server,
  personal: User,
  node: Server,
  server: Gamepad2,
  app: AppWindow,
}
const selectClass = "h-9 w-full rounded-md border bg-background px-2 text-sm"
function fail(error: unknown) {
  showToast({
    type: "error",
    message:
      error instanceof Error
        ? error.message
        : "Could not complete the request.",
  })
}
function Identity({ source }: { source: ValueSource }) {
  const Icon = icons[source.kind]
  return (
    <span className="flex min-w-0 items-center gap-2.5 text-left">
      <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-primary/10 text-primary-ink">
        <Icon className="size-4" />
      </span>
      <span className="min-w-0">
        <span className="block truncate text-sm font-medium text-foreground">
          {source.label}
        </span>
        <span className="type-meta block truncate text-muted-foreground">
          {source.context}
        </span>
      </span>
    </span>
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
    <div className="flex flex-wrap items-center justify-between gap-2">
      <span>
        {state.isError
          ? "Check access in Network."
          : "Private network required for this host."}
      </span>
      <Button
        variant="outline"
        size="sm"
        disabled={saving}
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

function Picker({
  target,
  onPaste,
  close,
  data,
}: {
  target?: Target
  onPaste?: (text: string) => void
  close: () => void
  data: Library
}) {
  const [filter, setFilter] = React.useState("")
  const [choice, setChoice] = React.useState<string>()
  const [field, setField] = React.useState<ValueReference["field"] | "yaml">()
  const [name, setName] = React.useState("")
  const [busy, setBusy] = React.useState(false)
  const client = useQueryClient()
  const linking = target && !onPaste
  const results = data.sources.filter(
    (s) =>
      (!linking || s.kind !== "personal") &&
      [s.label, s.context, s.id, ...s.fields.map((f) => fieldLabels[f])]
        .join(" ")
        .toLowerCase()
        .includes(filter.trim().toLowerCase())
  )
  const source = results.find((s) => s.id === choice)
  const member = target
    ? linking
      ? { id: target.id, kind: "app" as const }
      : fileRootOwner(target.id)
    : null
  const different =
    source?.kind === "database" && target && source.relayId !== target.relayId
  function choose(s: ValueSource, f: ValueReference["field"]) {
    setChoice(s.id)
    setField(f)
    setName(
      s.fields[0] === "value"
        ? s.label
        : (s.kind === "database" ? "DB_" : "") + f.toUpperCase()
    )
  }
  const submit = async () => {
    if (!source || !field) return
    setBusy(true)
    if (linking) {
      if (field === "yaml") return
      const ref = { id: source.id, field }
      await saveValueLink({
        data: { appId: target.id, relayId: target.relayId, source: ref, name },
      })
      await Promise.all([
        client.invalidateQueries({ queryKey: sharedValuesKey }),
        client.invalidateQueries({
          queryKey: queryKeys.apps.config(target.relayId, target.id),
        }),
      ])
      showToast({
        type: "success",
        message: "Linked. Deploy to apply the new value.",
      })
    } else {
      const text = await getValueForPaste({ data: { id: source.id, field } })
      if (onPaste) onPaste(text)
      else {
        await navigator.clipboard.writeText(text)
        showToast({ type: "success", message: "Copied value" })
      }
    }
    close()
  }
  return (
    <>
      <Input
        value={filter}
        placeholder="Search by name, field, Relay or ID"
        aria-label="Find a source"
        onChange={(e) => setFilter(e.target.value)}
      />
      <div className="grid min-h-0 overflow-y-auto rounded-lg border sm:grid-cols-[1fr_1.05fr]">
        <div className="max-h-44 overflow-y-auto p-1.5 sm:max-h-80 sm:border-r">
          {results.map((s) => (
            <button
              key={s.id}
              className="flex w-full min-w-0 items-center justify-between gap-2 rounded-md p-2 hover:bg-muted aria-pressed:bg-primary/10"
              aria-pressed={source?.id === s.id}
              onClick={() => choose(s, s.fields[0] ?? "value")}
            >
              <Identity source={s} />
              <ChevronRight className="size-4 shrink-0 text-muted-foreground" />
            </button>
          ))}
          {!results.length ? (
            <p className="type-support p-4 text-muted-foreground">
              No matching sources.
            </p>
          ) : null}
        </div>
        <div className="min-w-0 border-t p-3 sm:border-0">
          {source ? (
            <>
              <Identity source={source} />
              <p className="type-meta my-2 font-mono break-all text-muted-foreground">
                {source.id}
              </p>
              {source.fields.map((f) => (
                <button
                  key={f}
                  className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-sm hover:bg-muted aria-pressed:bg-primary/10 aria-pressed:text-primary-ink"
                  aria-pressed={f === field}
                  onClick={() => choose(source, f)}
                >
                  {f === "password" || f === "connection" || f === "value" ? (
                    <KeyRound className="size-4" />
                  ) : (
                    <Braces className="size-4" />
                  )}
                  {fieldLabels[f]}
                  {f === field ? <Check className="ml-auto size-4" /> : null}
                </button>
              ))}
              {onPaste && source.kind === "database" ? (
                <button
                  type="button"
                  className="flex w-full items-center gap-2 rounded-md border-t px-2 py-1.5 text-sm hover:bg-muted aria-pressed:bg-primary/10"
                  aria-pressed={field === "yaml"}
                  onClick={() => setField("yaml")}
                >
                  <KeyRound className="size-4" />
                  YAML login block{" "}
                  {field === "yaml" ? (
                    <Check className="ml-auto size-4" />
                  ) : null}
                </button>
              ) : null}
            </>
          ) : (
            <p className="type-support flex h-full items-center justify-center p-4 text-muted-foreground">
              Choose a source to see its fields.
            </p>
          )}
        </div>
      </div>
      {target && source?.kind === "database" ? (
        <div className="type-support text-muted-foreground">
          {different ? (
            "This private address is on another Relay. Choose a local database."
          ) : member && member.kind !== "relay" ? (
            <Network
              key={source.id}
              source={source}
              relayId={target.relayId}
              member={{ id: member.id, kind: member.kind }}
            />
          ) : null}
        </div>
      ) : null}
      {linking ? (
        <label className="grid gap-1.5 text-sm">
          Environment name
          <Input
            value={name}
            className="font-mono"
            onChange={(e) => setName(e.target.value)}
          />
        </label>
      ) : null}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="type-meta min-w-40 flex-1 text-muted-foreground">
          {linking
            ? "Saved immediately. The App receives the current value on each deploy."
            : onPaste
              ? "Anyone who can read this file will see the raw value. Pasted values never refresh."
              : "This copies the raw value, including any secrets."}
        </p>
        <Button
          disabled={
            !source ||
            !field ||
            busy ||
            Boolean(different) ||
            Boolean(linking && !variableName.safeParse(name).success)
          }
          onClick={() =>
            void recoverPromise(submit, fail).then(() => setBusy(false))
          }
        >
          {busy ? (
            <LoaderCircle className="animate-spin" />
          ) : linking ? (
            <Link2 />
          ) : (
            <ClipboardPaste />
          )}
          {linking ? "Link variable" : onPaste ? "Paste once" : "Copy value"}
        </Button>
      </div>
    </>
  )
}

export function ValuePicker({
  target,
  onPaste,
}: {
  target?: Target
  onPaste?: (text: string) => void
}) {
  const [open, setOpen] = React.useState(false)
  const query = useQuery({ ...library, enabled: open })
  const label = onPaste
    ? "Insert value"
    : target
      ? "Link variable"
      : "Browse values"
  return (
    <>
      <Button
        variant="outline"
        type="button"
        size={onPaste ? "icon" : "sm"}
        aria-label={label}
        onClick={() => setOpen(true)}
      >
        {onPaste ? <Braces /> : target ? <Link2 /> : <Copy />}
        {!onPaste ? label : null}
      </Button>
      {open ? (
        <Dialog open onOpenChange={setOpen}>
          <DialogContent className="max-h-[92dvh] overflow-y-auto sm:max-w-2xl">
            <DialogHeader>
              <DialogTitle>{label}</DialogTitle>
              <DialogDescription>
                Choose the exact source and field to use
                {target?.name ? " in " + target.name : ""}.
              </DialogDescription>
            </DialogHeader>
            {query.data ? (
              <Picker
                data={query.data}
                {...(target ? { target } : {})}
                {...(onPaste ? { onPaste } : {})}
                close={() => setOpen(false)}
              />
            ) : (
              <p>
                {query.isError ? "Couldn’t load values." : "Loading sources…"}
              </p>
            )}
          </DialogContent>
        </Dialog>
      ) : null}
    </>
  )
}

export function LinkedEnvironment({ target }: { target: Target }) {
  const query = useQuery(library)
  const client = useQueryClient()
  const links = query.data?.links.filter((l) => l.appId === target.id) ?? []
  const [remove, setRemove] = React.useState("")
  return (
    <div className="max-h-[29dvh] overflow-y-auto">
      <div className="flex items-center justify-between gap-2 py-1">
        <span className="type-support font-medium text-foreground">
          Linked variables {links.length || ""}
        </span>
        <ValuePicker target={target} />
      </div>
      {query.isError ? <p>Couldn’t load links.</p> : null}
      {links.some((l) => l.installed) ? (
        <p className="type-meta pb-2 text-muted-foreground">
          For installed links, the saved lines below show the original values.
          Deployment uses the current source. Editing an unlocked line detaches
          its link.
        </p>
      ) : null}
      {links.map((l) => {
        const source = query.data?.sources.find((s) => s.id === l.sourceId)
        return (
          <div
            key={l.name}
            className="flex flex-wrap items-center gap-x-3 gap-y-1 border-t py-2"
          >
            <span className="min-w-36 flex-1">
              <span className="flex items-center gap-1.5 text-foreground">
                <Link2 className="size-3.5 text-primary-ink" />
                {source?.label ?? "Source unavailable"} · {fieldLabels[l.field]}
              </span>
              {source?.context} {source?.id}
            </span>
            <ArrowRight className="size-4" />
            <code className="break-all text-foreground">{l.name}</code>
            <span className={l.pending ? "text-primary-ink" : ""}>
              {l.pending ? "Deploy required" : "On deploy"}
            </span>
            {l.installed ? (
              <span>Installed</span>
            ) : remove === l.name ? (
              <>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => setRemove("")}
                >
                  Cancel
                </Button>
                <Button
                  size="sm"
                  variant="destructive"
                  onClick={() =>
                    void recoverPromise(
                      () =>
                        saveValueLink({
                          data: {
                            appId: target.id,
                            relayId: target.relayId,
                            name: l.name,
                            source: null,
                          },
                        }).then(() => {
                          setRemove("")
                          showToast({
                            type: "success",
                            message: "Unlinked. Deploy to apply.",
                          })
                          return Promise.all([
                            client.invalidateQueries({
                              queryKey: sharedValuesKey,
                            }),
                            client.invalidateQueries({
                              queryKey: queryKeys.apps.config(
                                target.relayId,
                                target.id
                              ),
                            }),
                          ])
                        }),
                      fail
                    )
                  }
                >
                  Unlink
                </Button>
              </>
            ) : (
              <Button
                variant="ghost"
                size="icon"
                aria-label={"Unlink " + l.name}
                onClick={() => setRemove(l.name)}
              >
                <Unlink />
              </Button>
            )}
          </div>
        )
      })}
    </div>
  )
}
type Editing =
  | { action: "create" }
  | { action: "replace" | "delete"; source: ValueSource }
function ChangeVariable({
  select,
  edit,
  data,
  close,
}: {
  select: (id: string) => void
  edit: Editing
  data: Library
  close: () => void
}) {
  const [name, setName] = React.useState("")
  const [value, setValue] = React.useState("")
  const [scopeIndex, setScope] = React.useState(0)
  const [busy, setBusy] = React.useState(false)
  const client = useQueryClient()
  const scope = data.scopes[scopeIndex]
  const save = async () => {
    if (!scope) return
    setBusy(true)
    const saved = await saveVariable({
      data:
        edit.action === "create"
          ? {
              action: "create",
              name,
              value,
              scope: { id: scope.id, kind: scope.kind },
            }
          : edit.action === "delete"
            ? { action: "delete", id: edit.source.id }
            : { action: "replace", id: edit.source.id, value },
    })
    await client.invalidateQueries({ queryKey: sharedValuesKey })
    showToast({
      type: "success",
      message: edit.action === "delete" ? "Variable deleted" : "Variable saved",
    })
    if (edit.action === "create") select(saved.id)
    close()
  }
  const title =
    edit.action === "create"
      ? "New variable"
      : edit.action === "delete"
        ? "Delete variable"
        : "Replace value"
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close()
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>
            {edit.action === "create"
              ? "Names can repeat across scopes. Each link remembers your choice."
              : edit.action === "replace"
                ? "Linked Apps receive this value on their next deployment. Pasted copies stay unchanged."
                : "This permanently removes the saved value. Pasted copies stay unchanged."}
          </DialogDescription>
        </DialogHeader>
        <form
          className="grid gap-4 text-sm"
          onSubmit={(e) => {
            e.preventDefault()
            void recoverPromise(save, fail).then(() => setBusy(false))
          }}
        >
          {edit.action === "create" ? (
            <>
              <label className="grid gap-1.5">
                Scope
                <select
                  className={selectClass}
                  value={scopeIndex}
                  onChange={(e) => setScope(Number(e.target.value))}
                >
                  {data.scopes.map((s, i) => (
                    <option key={s.id} value={i}>
                      {s.kind === "personal"
                        ? "Personal · paste only"
                        : (s.kind === "group" ? "Group" : "Relay") +
                          " · " +
                          s.label +
                          " · " +
                          s.id}
                    </option>
                  ))}
                </select>
              </label>
              <label className="grid gap-1.5">
                Name
                <Input
                  placeholder="NETWORK_NAME"
                  maxLength={128}
                  className="font-mono"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                />
              </label>
            </>
          ) : (
            <Identity source={edit.source} />
          )}
          {edit.action !== "delete" ? (
            <label className="grid gap-1.5">
              <span className="flex items-center justify-between">
                Value
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() =>
                    setValue(crypto.randomUUID().replaceAll("-", ""))
                  }
                >
                  Generate
                </Button>
              </span>
              <Input
                type="password"
                maxLength={8192}
                autoComplete="new-password"
                value={value}
                onChange={(e) => setValue(e.target.value)}
              />
            </label>
          ) : null}
          <div className="flex justify-end gap-2">
            <Button type="button" variant="outline" onClick={close}>
              Cancel
            </Button>
            <Button
              type="submit"
              variant={edit.action === "delete" ? "destructive" : "default"}
              disabled={
                busy ||
                (edit.action === "create" &&
                  !variableName.safeParse(name).success) ||
                (edit.action !== "delete" && !value)
              }
            >
              {edit.action === "create" ? "Create variable" : title}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  )
}
export function VariablesPage() {
  const query = useQuery(library)
  const data = query.data
  const [edit, setEdit] = React.useState<Editing>()
  const [search, setSearch] = React.useState("")
  const [selected, setSelected] = React.useState<string>()
  const sources =
    data?.sources.filter((s) =>
      [s.context, s.label, s.id]
        .join(" ")
        .toLowerCase()
        .includes(search.trim().toLowerCase())
    ) ?? []
  const current = sources.find((s) => s.id === selected) ?? sources[0]
  const links = data?.links.filter((l) => l.sourceId === current?.id) ?? []
  const custom = current?.fields[0] === "value"
  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto max-w-5xl space-y-5 px-4 py-6 sm:px-6">
        <header className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="type-page-title">Variables</h1>
            <p className="type-support mt-1 text-muted-foreground">
              Browse saved values and fields supplied by your instances.
            </p>
          </div>
          <Button
            size="sm"
            disabled={!data}
            onClick={() => setEdit({ action: "create" })}
          >
            <Plus />
            New variable
          </Button>
        </header>
        {data ? (
          <div className="grid overflow-hidden rounded-xl border bg-background md:grid-cols-[minmax(16rem,2fr)_3fr]">
            <section className="min-w-0 border-b md:border-r md:border-b-0">
              <div className="p-3">
                <Input
                  aria-label="Search sources"
                  placeholder="Find a variable or instance…"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                />
              </div>
              <div className="max-h-56 space-y-3 overflow-y-auto px-2 pb-3 md:max-h-[55dvh]">
                {[true, false].map((saved) => {
                  const items = sources.filter(
                    (s) => (s.fields[0] === "value") === saved
                  )
                  return items.length ? (
                    <div key={String(saved)}>
                      <h2 className="type-meta mb-1 px-2 text-muted-foreground">
                        {saved ? "Saved variables" : "Instances"}
                      </h2>
                      {items.map((s) => (
                        <button
                          key={s.id}
                          className="flex w-full min-w-0 items-center justify-between gap-1 rounded-lg p-2 hover:bg-muted aria-pressed:bg-primary/10"
                          aria-pressed={current?.id === s.id}
                          onClick={() => setSelected(s.id)}
                        >
                          <Identity source={s} />
                          <ChevronRight className="size-4 shrink-0 text-muted-foreground" />
                        </button>
                      ))}
                    </div>
                  ) : null
                })}
                {!sources.length ? (
                  <p className="type-support p-3 text-muted-foreground">
                    No sources found.
                  </p>
                ) : null}
              </div>
            </section>
            {current ? (
              <section className="min-w-0 space-y-5 p-4 sm:p-6">
                <div>
                  <Identity source={current} />
                  <p className="type-meta mt-2 font-mono break-all text-muted-foreground">
                    {current.id}
                  </p>
                </div>
                <div className="divide-y rounded-lg border bg-card">
                  {current.fields.map((field) => (
                    <div
                      key={field}
                      className="flex items-center justify-between gap-2 px-3 py-1.5 text-sm"
                    >
                      <span>{fieldLabels[field]}</span>
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() =>
                          void recoverPromise(
                            () =>
                              getValueForPaste({
                                data: { id: current.id, field },
                              })
                                .then((value) =>
                                  navigator.clipboard.writeText(value)
                                )
                                .then(() =>
                                  showToast({
                                    type: "success",
                                    message:
                                      "Copied " +
                                      fieldLabels[field].toLowerCase(),
                                  })
                                ),
                            fail
                          )
                        }
                      >
                        <Copy />
                        Copy
                      </Button>
                    </div>
                  ))}
                </div>
                {custom ? (
                  <div className="flex flex-wrap gap-2">
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() =>
                        setEdit({ action: "replace", source: current })
                      }
                    >
                      Replace value
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={links.length > 0}
                      onClick={() =>
                        setEdit({ action: "delete", source: current })
                      }
                    >
                      Delete
                    </Button>
                  </div>
                ) : null}
                <div className="space-y-2">
                  <h2 className="type-card-title">Used by</h2>
                  {links.map((l) => (
                    <div
                      className="flex flex-wrap items-center gap-2 text-sm"
                      key={l.appId + l.name}
                    >
                      <AppWindow className="size-4" />
                      {l.appName}
                      <ArrowRight className="size-3 text-muted-foreground" />
                      <code className="break-all">{l.name}</code>
                      {l.pending ? (
                        <span className="type-meta text-primary-ink">
                          Deploy required
                        </span>
                      ) : null}
                    </div>
                  ))}
                  <p className="type-support text-muted-foreground">
                    {current.kind === "personal"
                      ? "Personal values are available for one-time pastes in Files."
                      : links.length
                        ? "Only linked uses you can manage are listed. Pasted copies aren’t tracked."
                        : "No visible links. Open an App’s Environment to link a value, or paste it once in Files."}
                  </p>
                </div>
              </section>
            ) : (
              <div className="grid place-content-center gap-2 p-8 text-center text-muted-foreground">
                <Variable className="mx-auto" />
                <p>Create a variable or choose a source.</p>
              </div>
            )}
          </div>
        ) : (
          <p>
            {query.isError ? "Couldn’t load variables." : "Loading variables…"}
          </p>
        )}
        {edit && data ? (
          <ChangeVariable
            select={(id) => {
              setSearch("")
              setSelected(id)
            }}
            edit={edit}
            data={data}
            close={() => setEdit(undefined)}
          />
        ) : null}
      </div>
    </div>
  )
}

type InitialLink = { name: string; sourceId: string }
export function InitialVariables({
  links,
  onChange,
}: {
  links: InitialLink[]
  onChange: (links: InitialLink[]) => void
}) {
  const query = useQuery(library)
  const [choice, choose] = React.useState("")
  const [name, rename] = React.useState("")
  const available =
    query.data?.sources.filter(
      (s) => s.kind === "group" || s.kind === "relay"
    ) ?? []
  const source = available.find((s) => s.id === choice)
  if (!available.length && !links.length) return null
  return (
    <fieldset className="space-y-2 text-sm">
      <legend className="font-medium">Shared variables</legend>
      <p className="type-meta text-muted-foreground">
        Links give this repository access on every deployment. Use the
        environment name in a template like{" "}
        <code>{"{{ env.NETWORK_NAME }}"}</code>.
      </p>
      {links.map((l) => (
        <div key={l.name} className="flex items-center gap-2">
          <span className="min-w-0 flex-1 truncate">
            {available.find((s) => s.id === l.sourceId)?.label ?? "Unavailable"}
          </span>
          <ArrowRight className="size-4" />
          <code>{l.name}</code>
          <Button
            type="button"
            size="icon"
            variant="ghost"
            aria-label={"Remove " + l.name}
            onClick={() => onChange(links.filter((v) => v.name !== l.name))}
          >
            <Unlink />
          </Button>
        </div>
      ))}
      <select
        className={selectClass}
        aria-label="Shared variable"
        value={choice}
        onChange={(e) => {
          choose(e.target.value)
          rename(available.find((s) => s.id === e.target.value)?.label ?? "")
        }}
      >
        <option value="">Choose a source…</option>
        {available.map((s) => (
          <option key={s.id} value={s.id}>
            {s.label} · {s.context}
          </option>
        ))}
      </select>
      {source ? (
        <div className="flex gap-2">
          <Input
            aria-label="Environment name"
            className="font-mono"
            value={name}
            onChange={(e) => rename(e.target.value)}
          />
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={
              !variableName.safeParse(name).success ||
              links.some((l) => l.name === name)
            }
            onClick={() => {
              onChange([...links, { sourceId: source.id, name }])
              choose("")
            }}
          >
            Link variable
          </Button>
        </div>
      ) : null}
    </fieldset>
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
  if (!names.length) return null
  return (
    <p className="text-sm">
      Redeploy these linked Apps after rotation to use the new password.{" "}
      <strong>{names.join(", ")}</strong>
    </p>
  )
}
