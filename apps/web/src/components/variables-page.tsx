import * as React from "react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { Link } from "@tanstack/react-router"
import {
  Tag,
  UserRound,
  Eye,
  EyeOff,
  EllipsisVertical,
  KeyRound,
  AppWindow,
  LoaderCircle,
  Pencil,
  Plus,
  Shuffle,
  StickyNote,
  Trash2,
  Variable,
} from "lucide-react"
import { Button } from "@workspace/ui/components/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from "@workspace/ui/components/dialog"
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
} from "@workspace/ui/components/dropdown-menu"
import { Input } from "@workspace/ui/components/input"
import { Textarea } from "@workspace/ui/components/textarea"
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@workspace/ui/components/tooltip"
import { showToast } from "@workspace/ui/components/sonner"
import { VariableValue } from "@/components/variable-value"
import { DataTableEmptyState } from "@/components/data-table"
import { DataTable } from "@/components/data-table-view"
import {
  DataTableToolbar,
  DataTableWorkspace,
} from "@/components/data-table-workspace"
import {
  DrawerPopover,
  DrawerPopoverTrigger,
  DrawerPopoverContent,
} from "@/components/drawer-popover"
import { InstancePickerContent } from "@/components/instance-picker"
import { InstancePickerField } from "@/components/instance-picker-field"
import {
  createDataTableColumnHelper,
  dataTableColumnMeta,
  defineDataTable,
} from "@/lib/data-table"
import { createDataTableSearchStore } from "@/lib/data-table-search"
import type { DataTableSource } from "@/lib/data-table-source"
import type { AnyPickerItem } from "@/lib/instance-picker-filters"
import {
  variableName,
  variableNotesLimit,
  type ValueSource,
} from "@/lib/shared-values"
import { InstanceTableLink } from "@/components/instance-table-link"
import { GroupName } from "@/components/instance-groups/group-name"
import { IdentityName } from "@/components/identity-name"
import { notALoginField } from "@/lib/not-a-login-field"
import {
  queryKeys,
  variableTableQueryOptions,
  variableScopesQueryOptions,
} from "@/lib/query-options"
import { saveVariable } from "@/server/shared-values"
import {
  fail,
  sharedValuesKey,
  SourceCard,
  ScopeCard,
  type Scope,
  type Library,
} from "@/components/value-source"

type Edit =
  | { action: "create" }
  | { action: "replace" | "delete"; source: ValueSource }

type Row = {
  variable: ValueSource
  scope: Scope
  links: Library["links"]
}
const helper = createDataTableColumnHelper<Row>()
const searchFields = [
  (r: Row) =>
    [
      r.variable.label,
      r.variable.notes,
      r.scope.kind,
      r.scope.label,
      r.scope.id,
      ...r.links.map((l) => l.appName + " " + l.name),
    ].join(" "),
]
function rowsOf(data: Pick<Library, "links" | "sources" | "scopes">) {
  const scopes = new Map(data.scopes.map((s) => [s.kind + "/" + s.id, s]))
  const uses = new Map<string, Library["links"]>()
  for (const link of data.links) {
    const links = uses.get(link.sourceId)
    if (links) links.push(link)
    else uses.set(link.sourceId, [link])
  }
  const rows: Row[] = []
  for (const variable of data.sources) {
    if (!variable.scope) continue
    const scope = scopes.get(variable.scope.kind + "/" + variable.scope.id)
    if (!scope) continue
    const links = uses.get(variable.id) ?? []
    rows.push({ variable, scope, links })
  }
  return rows
}

export function VariablesPage() {
  const queryClient = useQueryClient()
  const prepareScopes = () =>
    void queryClient.prefetchQuery(variableScopesQueryOptions)
  const [searchStore] = React.useState(() => createDataTableSearchStore())
  const [edit, setEdit] = React.useState<Edit>()
  const { data, error, isPending, refetch } = useQuery(
    variableTableQueryOptions
  )
  const source = React.useMemo<DataTableSource<Row>>(
    () => ({
      rows: data ? rowsOf(data) : [],
      refreshing: false,
      body: data
        ? { kind: "ready" }
        : isPending
          ? { kind: "loading" }
          : error
            ? { kind: "error", error, retry: () => void refetch() }
            : { kind: "ready" },
    }),
    [data, error, isPending, refetch]
  )
  const definition = React.useMemo(
    () =>
      defineDataTable({
        ariaLabel: "Variables",
        getRowId: (r) => r.variable.id,
        search: { fields: searchFields },
        virtualization: true,
        columns: helper.columns([
          helper.accessor((r) => r.variable.label, {
            id: "name",
            header: "Variable",
            sortFn: "text",
            meta: dataTableColumnMeta({ width: "minmax(0,1.35fr)" }),
            cell: ({ row }) => (
              <VariableRow source={row.original.variable} edit={setEdit} />
            ),
          }),
          helper.accessor((r) => r.scope.label, {
            id: "scope",
            header: "Scope",
            sortFn: "text",
            meta: dataTableColumnMeta(
              { width: "minmax(0,1fr)", hideBelow: "sm" },
              { cellClassName: "px-0" }
            ),
            cell: ({ row }) => <ScopeName scope={row.original.scope} />,
          }),
          helper.display({
            id: "used",
            header: "Used by",
            enableSorting: false,
            meta: dataTableColumnMeta({
              width: "minmax(0,1fr)",
              hideBelow: "md",
            }),
            cell: ({ row }) => <Uses row={row.original} />,
          }),
        ]),
      }),
    []
  )
  return (
    <div className="flex min-h-0 w-full flex-1 flex-col px-3 pt-3 pb-3 sm:px-5 sm:pb-5">
      <DataTableWorkspace
        toolbar={
          <DataTableToolbar
            search={{
              ariaLabel: "Search variables",
              placeholder: "Search variables, scopes or notes",
              store: searchStore,
            }}
            actions={
              <Button
                aria-label="Add Variable"
                disabled={!data}
                onPointerEnter={prepareScopes}
                onFocus={prepareScopes}
                onClick={() => setEdit({ action: "create" })}
              >
                <Plus />
                <span className="hidden sm:inline">Add Variable</span>
              </Button>
            }
          />
        }
      >
        <DataTable
          definition={definition}
          searchStore={searchStore}
          source={source}
          emptyState={({ searchActive }) => (
            <DataTableEmptyState
              icon={<Variable className="size-6 text-muted-foreground" />}
              title={
                searchActive ? "No matching variables" : "No saved variables"
              }
              description={
                searchActive
                  ? "Try a variable name, scope or App."
                  : "Save a value to reuse in files or App environments."
              }
            />
          )}
        />
      </DataTableWorkspace>
      {data && edit ? (
        <ChangeVariable
          edit={edit}
          scopes={data.scopes}
          close={() => setEdit(undefined)}
        />
      ) : null}
    </div>
  )
}

function ScopeName({ scope }: { scope: Scope }) {
  const { label, id, kind } = scope
  if (kind === "tag")
    return (
      <IdentityName
        className="px-3"
        icon={<Tag className="size-4" />}
        name={label}
        meta="Tagged Apps"
      />
    )
  if (kind === "personal")
    return (
      <IdentityName
        className="px-3"
        icon={<UserRound className="size-4" />}
        name={label}
        meta="Only you and Apps you choose"
      />
    )
  if (kind === "group")
    return <GroupName group={{ id: scope.id, name: label }} />
  const relayId = scope.relayId ?? id
  return <InstanceTableLink instance={{ id, kind, relayId }} name={label} />
}

function VariableRow({
  source,
  edit,
}: {
  source: ValueSource
  edit: (action: Edit) => void
}) {
  const label = source.label
  return (
    <div className="relative z-10 flex w-full min-w-0 items-center gap-1">
      <VariableValue
        key={source.id}
        mobileScope={source.context}
        reference={{ id: source.id, field: "value" }}
        label={label}
      >
        {(hide) => (
          <>
            {source.notes ? (
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    aria-label={"Notes for " + label}
                    onClick={() => {
                      hide()
                      edit({ action: "replace", source })
                    }}
                  >
                    <StickyNote />
                  </Button>
                </TooltipTrigger>
                <TooltipContent>
                  <span className="line-clamp-5 wrap-anywhere whitespace-pre-wrap">
                    {source.notes}
                  </span>
                </TooltipContent>
              </Tooltip>
            ) : null}
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label={"Actions for " + label}
                >
                  <EllipsisVertical />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem
                  onSelect={() => {
                    hide()
                    edit({ action: "replace", source })
                  }}
                >
                  <Pencil />
                  Edit variable
                </DropdownMenuItem>
                <DropdownMenuItem
                  variant="destructive"
                  onSelect={() => {
                    hide()
                    edit({ action: "delete", source })
                  }}
                >
                  <Trash2 />
                  Delete variable
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </>
        )}
      </VariableValue>
    </div>
  )
}

function Uses({ row }: { row: Row }) {
  const [open, setOpen] = React.useState(false)
  if (!row.links.length)
    return <span className="type-meta text-muted-foreground">—</span>
  if (row.links.length === 1) {
    const link = row.links[0]!
    return (
      <InstanceTableLink
        instance={{ id: link.appId, kind: "app", relayId: link.relayId }}
        name={link.appName}
        meta={
          link.name +
          (link.updateOnDeploy ? "" : " · Fixed") +
          (link.pending ? " · Redeploy" : "")
        }
      />
    )
  }
  const count = new Set(row.links.map((l) => l.appId)).size
  return (
    <DrawerPopover open={open} onOpenChange={setOpen}>
      <DrawerPopoverTrigger asChild>
        <button
          type="button"
          className="type-control-sm flex items-center gap-1.5 hover:underline"
        >
          <AppWindow className="size-3.5 text-muted-foreground" />
          {count} {count === 1 ? "App" : "Apps"}
        </button>
      </DrawerPopoverTrigger>
      <DrawerPopoverContent
        title="Apps using this variable"
        className="w-80 overflow-hidden p-0"
        align="end"
      >
        <div className="max-h-72 overflow-y-auto p-1.5">
          {row.links.map((l) => (
            <Link
              key={l.appId + l.name}
              to="/app/$appId/info"
              params={{ appId: l.appId }}
              className="flex h-12 items-center gap-2 rounded-md px-2 hover:bg-popover-accent"
            >
              <div className="min-w-0 flex-1">
                <p className="type-control-sm truncate">{l.appName}</p>
                <p className="type-meta truncate text-muted-foreground">
                  <code>{l.name}</code>
                  {l.updateOnDeploy ? null : " · Fixed"}
                </p>
              </div>
              {l.pending ? (
                <span className="type-meta text-primary-ink">Redeploy</span>
              ) : null}
            </Link>
          ))}
        </div>
        <p className="type-meta border-t px-3 py-2 text-muted-foreground">
          Pasted copies aren’t tracked.
        </p>
      </DrawerPopoverContent>
    </DrawerPopover>
  )
}

export function ChangeVariable({
  edit,
  scopes: initialScopes,
  close,
}: {
  edit: Edit
  scopes: Library["scopes"]
  close: () => void
}) {
  // The table already has the personal default and every scope it shows.
  // Only creation offers other choices.
  const choices = useQuery({
    ...variableScopesQueryOptions,
    enabled: edit.action === "create",
  })
  const scopes =
    edit.action === "create" && choices.data ? choices.data : initialScopes
  const [name, setName] = React.useState("")
  const [value, setValue] = React.useState("")
  const existingNotes =
    edit.action === "create" ? "" : (edit.source.notes ?? "")
  const [notes, setNotes] = React.useState(existingNotes)
  const notesChanged = notes.trim() !== existingNotes
  const notesOnly = edit.action === "replace" && !value
  const [shown, setShown] = React.useState(false)
  const [scope, setScope] = React.useState<Scope | undefined>(
    edit.action === "create"
      ? scopes[0]
      : scopes.find(
          (s) =>
            s.kind === edit.source.scope?.kind && s.id === edit.source.scope.id
        )
  )
  const client = useQueryClient()
  const save = useMutation({
    mutationFn: async () => {
      if (edit.action === "create") {
        if (!scope) throw new Error("Choose a scope.")
        return saveVariable({
          data: {
            action: "create",
            name,
            value,
            notes,
            scope: { id: scope.id, kind: scope.kind },
          },
        })
      }
      return saveVariable({
        data:
          edit.action === "delete"
            ? { action: "delete", id: edit.source.id }
            : notesOnly
              ? { action: "notes", id: edit.source.id, notes }
              : {
                  action: "replace",
                  id: edit.source.id,
                  value,
                  ...(notesChanged ? { notes } : {}),
                },
      })
    },
    onError: fail,
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: sharedValuesKey })
      // Tags, with what each sets off: a tag's variables are one.
      void client.invalidateQueries({ queryKey: queryKeys.instanceTags })
      if (!notesOnly && scope?.kind === "app" && scope.relayId)
        void client.invalidateQueries({
          queryKey: queryKeys.apps.config(scope.relayId, scope.id),
        })
      showToast({
        type: "success",
        message:
          (edit.action === "delete" ? "Variable deleted" : "Variable saved") +
          (!notesOnly && scope?.kind === "app" ? ". Deploy to apply." : ""),
      })
      close()
    },
  })
  const items = React.useMemo(
    () =>
      scopes.map(
        (s) =>
          ({
            key: s.kind + s.id,
            identity: {
              kind:
                s.kind === "personal" || s.kind === "tag"
                  ? ("variable" as const)
                  : s.kind,
              id: s.id,
              relayId: s.relayId ?? s.id,
            },
            name: s.label,
            meta: s.kind + " " + s.id,
            card: <ScopeCard scope={s} />,
            scope: s,
          }) satisfies AnyPickerItem & { scope: Scope }
      ),
    [scopes]
  )
  const title =
    edit.action === "create"
      ? "Add Variable"
      : edit.action === "replace"
        ? "Edit variable"
        : "Delete variable"
  const valid =
    edit.action === "delete" ||
    (notesOnly && notesChanged) ||
    (!!value &&
      (edit.action === "replace" ||
        (!!scope && variableName.safeParse(name).success)))
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !save.isPending) close()
      }}
    >
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>
            {edit.action === "create"
              ? "Choose where this variable belongs."
              : edit.action === "replace"
                ? "Apps receive the new value on their next deploy. Pasted copies stay unchanged."
                : "This permanently deletes the variable. Pasted copies stay unchanged."}
          </DialogDescription>
        </DialogHeader>
        <form
          className="grid min-w-0 gap-4"
          onSubmit={(e) => {
            e.preventDefault()
            if (valid && !save.isPending) save.mutate()
          }}
        >
          {edit.action === "create" ? (
            <>
              <label className="grid gap-2 text-xs font-medium">
                Name
                <Input
                  {...notALoginField}
                  name="variable-key"
                  autoCapitalize="none"
                  spellCheck={false}
                  autoFocus
                  placeholder="API_KEY"
                  maxLength={128}
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  className="font-mono"
                />
              </label>
              {choices.isError ? (
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => void choices.refetch()}
                >
                  Retry loading scopes
                </Button>
              ) : null}
              <InstancePickerField
                label={
                  choices.isPending
                    ? "Loading scopes…"
                    : choices.isError && !choices.data
                      ? "Scope (limited choices)"
                      : "Scope"
                }
                disabled={choices.isPending}
                title="Choose a scope"
                value={scope ? <ScopeCard scope={scope} /> : null}
              >
                {(dismiss) => (
                  <div className="flex h-64 max-h-[min(50dvh,var(--radix-popover-content-available-height,50dvh))] min-h-0 flex-col">
                    <InstancePickerContent
                      items={items}
                      selectedKeys={
                        new Set(scope ? [scope.kind + scope.id] : [])
                      }
                      filters="none"
                      ariaLabel="scopes"
                      favoritesFilter={false}
                      filterBar={false}
                      onSelect={(item) => {
                        setScope(item.scope)
                        dismiss()
                      }}
                    />
                  </div>
                )}
              </InstancePickerField>
              <p className="type-meta -mt-2 flex min-h-10 items-start text-muted-foreground">
                {scope?.kind === "tag"
                  ? "Available to Apps with this tag."
                  : scope?.kind === "app"
                    ? "Set on every deploy of this App."
                    : scope?.kind === "personal"
                      ? "Paste it anywhere or grant it to Apps you own."
                      : "Use in files or App environments."}
              </p>
            </>
          ) : (
            <SourceCard source={edit.source} />
          )}
          {edit.action !== "delete" ? (
            <div className="grid gap-2">
              <label htmlFor="saved-value" className="text-xs font-medium">
                Value
              </label>
              <div className="flex items-center gap-2">
                <div className="relative min-w-0 flex-1">
                  <Input
                    id="saved-value"
                    placeholder={
                      edit.action === "replace"
                        ? "Leave blank to keep the value"
                        : undefined
                    }
                    className="pr-10 font-mono"
                    type={shown ? "text" : "password"}
                    {...notALoginField}
                    maxLength={8192}
                    value={value}
                    onChange={(e) => setValue(e.target.value)}
                  />
                  <Button
                    aria-label={shown ? "Hide value" : "Reveal value"}
                    aria-pressed={shown}
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    className="absolute inset-y-0 right-1 my-auto active:not-aria-[haspopup]:translate-y-0"
                    onClick={() => setShown((v) => !v)}
                  >
                    {shown ? <EyeOff /> : <Eye />}
                  </Button>
                </div>
                <Button
                  type="button"
                  variant="outline"
                  onClick={() =>
                    setValue(crypto.randomUUID().replaceAll("-", ""))
                  }
                >
                  <Shuffle />
                  Generate
                </Button>
              </div>
            </div>
          ) : null}
          {edit.action !== "delete" ? (
            <label className="grid gap-2 text-xs font-medium">
              Notes (optional)
              <Textarea
                {...notALoginField}
                placeholder="What is this variable used for?"
                className="field-sizing-fixed h-20 resize-none font-normal"
                maxLength={variableNotesLimit}
                value={notes}
                onChange={(event) => setNotes(event.target.value)}
              />
              <span className="type-meta font-normal text-muted-foreground">
                Visible in the CLI. Keep secrets in Value.
              </span>
            </label>
          ) : null}
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={save.isPending}
              onClick={close}
            >
              Cancel
            </Button>
            <Button
              type="submit"
              variant={edit.action === "delete" ? "destructive" : "default"}
              disabled={save.isPending || !valid}
            >
              {save.isPending ? (
                <LoaderCircle className="animate-spin" />
              ) : edit.action === "delete" ? (
                <Trash2 />
              ) : (
                <KeyRound />
              )}
              {edit.action === "delete" ? title : "Save variable"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
