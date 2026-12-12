import * as React from "react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { Link } from "@tanstack/react-router"
import {
  Eye,
  EyeOff,
  Copy,
  EllipsisVertical,
  KeyRound,
  AppWindow,
  LoaderCircle,
  Pencil,
  Plus,
  Shuffle,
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
import { showToast } from "@workspace/ui/components/sonner"
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@workspace/ui/components/tooltip"
import {
  DataTableActionGroup,
  DataTableEmptyState,
} from "@/components/data-table"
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
  fieldLabels,
  variableName,
  type ValueSource,
  type ValueReference,
} from "@/lib/shared-values"
import { queryKeys } from "@/lib/query-options"
import { getValueForPaste, saveVariable } from "@/server/shared-values"
import {
  library,
  fail,
  sharedValuesKey,
  SourceCard,
  ScopeCard,
  type Scope,
  type Library,
} from "@/components/value-source"

type Edit =
  | { action: "create"; scope?: Scope }
  | { action: "replace" | "delete"; source: ValueSource }

type Field = {
  source: ValueSource
  field: ValueReference["field"]
  label: string
}
type Row = {
  key: string
  label: string
  type: string
  instance?: ValueSource
  scope?: Scope
  fields: Field[]
  links: Library["links"]
}
const helper = createDataTableColumnHelper<Row>()
const kinds = {
  personal: "Personal",
  relay: "Relay",
  group: "Group",
  database: "Database",
  node: "Relay",
  app: "App",
  server: "Game server",
}
const searchFields = [
  (r: Row) =>
    [
      r.label,
      r.type,
      r.instance?.context,
      r.instance?.id,
      ...r.fields.map((f) => f.label),
      ...r.links.map((l) => l.appName + " " + l.name),
    ].join(" "),
]
function rowsOf(data: Library) {
  const rows = new Map<string, Row>()
  const bySource = new Map<string, Row>()
  for (const scope of data.scopes) {
    const key = scope.kind + "/" + scope.id
    rows.set(key, {
      key,
      label: scope.label,
      type: kinds[scope.kind],
      scope,
      fields: [],
      links: [],
    })
  }
  for (const source of data.sources) {
    const key = source.scope
      ? source.scope.kind + "/" + source.scope.id
      : (source.kind === "node" ? "relay" : source.kind) + "/" + source.id
    const row: Row = rows.get(key) ?? {
      key,
      label: source.label,
      type: kinds[source.kind],
      fields: [],
      links: [],
    }
    if (!source.scope) row.instance = source
    for (const field of source.fields) {
      const entry = {
        source,
        field,
        label: field === "value" ? source.label : fieldLabels[field],
      }
      row.fields.push(entry)
    }
    rows.set(key, row)
    bySource.set(source.id, row)
  }
  for (const link of data.links) bySource.get(link.sourceId)?.links.push(link)
  // Put user-defined names ahead of built-in instance fields.
  for (const row of rows.values())
    row.fields.sort(
      (a, b) => Number(!!b.source.scope) - Number(!!a.source.scope)
    )
  return Array.from(rows.values())
}

export function VariablesPage() {
  const [searchStore] = React.useState(() => createDataTableSearchStore())
  const [view, setView] = React.useState<string>()
  const [edit, setEdit] = React.useState<Edit>()
  const { data, error, isPending, refetch } = useQuery(library)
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
  const selected = source.rows.find((r) => r.key === view)
  const definition = React.useMemo(
    () =>
      defineDataTable({
        ariaLabel: "Variables",
        getRowId: (r) => r.key,
        search: { fields: searchFields },
        virtualization: true,
        columns: helper.columns([
          helper.accessor((r) => r.label, {
            id: "name",
            header: "Source",
            sortFn: "text",
            meta: dataTableColumnMeta({ width: "minmax(0,1.4fr)" }),
            cell: ({ row }) => <SourceName row={row.original} view={setView} />,
          }),
          helper.accessor((r) => r.type, {
            id: "kind",
            header: "Type",
            sortFn: "text",
            meta: dataTableColumnMeta({ width: "8rem", hideBelow: "md" }),
            cell: ({ getValue }) => (
              <span className="type-control-sm">{getValue()}</span>
            ),
          }),
          helper.accessor((r) => r.fields.length, {
            id: "variables",
            header: "Variables",
            meta: dataTableColumnMeta({
              width: "minmax(0,1fr)",
              hideBelow: "sm",
            }),
            cell: ({ row }) => (
              <button
                type="button"
                onClick={() => setView(row.original.key)}
                className="type-control-sm flex max-w-full min-w-0 items-center gap-1.5 hover:underline"
              >
                <span className="truncate">
                  {row.original.fields
                    .slice(0, 2)
                    .map((f) => f.label)
                    .join(", ") || "None"}
                </span>
                {row.original.fields.length > 2 ? (
                  <span className="type-meta shrink-0 text-muted-foreground">
                    +{row.original.fields.length - 2}
                  </span>
                ) : null}
              </button>
            ),
          }),
          helper.display({
            id: "used",
            header: "Used by",
            enableSorting: false,
            meta: dataTableColumnMeta({ width: "7rem", hideBelow: "md" }),
            cell: ({ row }) => <Uses row={row.original} />,
          }),
          helper.display({
            id: "actions",
            header: () => <span className="sr-only">Actions</span>,
            enableSorting: false,
            meta: dataTableColumnMeta(
              { width: "9rem" },
              { cellClassName: "px-2" }
            ),
            cell: ({ row }) => (
              <DataTableActionGroup>
                <Button
                  size="sm"
                  variant="outline"
                  aria-label={"View variables for " + row.original.label}
                  onClick={() => setView(row.original.key)}
                >
                  <Variable />
                  Variables{" "}
                  <span className="text-muted-foreground tabular-nums">
                    {row.original.fields.length}
                  </span>
                </Button>
              </DataTableActionGroup>
            ),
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
              placeholder: "Search variables and instances",
              store: searchStore,
            }}
            actions={
              <Button
                aria-label="Add Variable"
                disabled={!data}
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
              title={searchActive ? "No matching variables" : "No values yet"}
              description={
                searchActive
                  ? "Try a name, field or Relay."
                  : "Add a variable or an instance to get started."
              }
            />
          )}
        />
      </DataTableWorkspace>
      {selected ? (
        <ViewVariables
          row={selected}
          close={() => setView(undefined)}
          edit={setEdit}
        />
      ) : null}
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

function SourceName({ row, view }: { row: Row; view: (key: string) => void }) {
  const card = row.instance ? (
    <SourceCard source={row.instance} />
  ) : row.scope ? (
    <ScopeCard scope={row.scope} />
  ) : null
  const className =
    "flex w-full min-w-0 items-center rounded-md text-left hover:underline focus-visible:ring-2 focus-visible:ring-ring/40"
  const id = row.instance?.id ?? row.scope?.id
  if (!id) return card
  switch (row.instance?.kind ?? row.scope?.kind) {
    case "node":
    case "relay":
      return (
        <Link
          className={className}
          to="/relay/$relayId"
          params={{ relayId: id }}
        >
          {card}
        </Link>
      )
    case "app":
      return (
        <Link
          className={className}
          to="/app/$appId/info"
          params={{ appId: id }}
        >
          {card}
        </Link>
      )
    case "group":
      return (
        <Link
          className={className}
          to="/infra/groups/$groupId"
          params={{ groupId: id }}
        >
          {card}
        </Link>
      )
    case "database":
      return (
        <Link
          className={className}
          to="/db/$databaseId"
          params={{ databaseId: id }}
        >
          {card}
        </Link>
      )
    case "server":
      return (
        <Link
          className={className}
          to="/server/$serverId/console"
          params={{ serverId: id }}
        >
          {card}
        </Link>
      )
    default:
      return (
        <button
          type="button"
          className={className}
          onClick={() => view(row.key)}
        >
          {card}
        </button>
      )
  }
}

function ViewVariables({
  row,
  close,
  edit,
}: {
  row: Row
  close: () => void
  edit: (action: Edit) => void
}) {
  const heading = React.useRef<HTMLHeadingElement>(null)
  const [visibleRows] = React.useState(() =>
    Math.max(3, Math.min(6, row.fields.length))
  )
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close()
      }}
    >
      <DialogContent
        initialFocus={heading}
        className="gap-0 overflow-hidden p-0 sm:max-w-lg"
      >
        <DialogHeader className="border-b px-5 py-4 pr-10">
          <DialogTitle ref={heading} tabIndex={-1} className="outline-none">
            Variables
          </DialogTitle>
          <DialogDescription className="truncate">
            {row.label}
            {row.instance ? " · " + row.instance.id : ""}
          </DialogDescription>
        </DialogHeader>
        <div
          style={{ height: visibleRows * 4 + "rem" }}
          className="max-h-[55dvh] min-w-0 divide-y overflow-y-auto"
        >
          {!row.fields.length ? (
            <p className="type-support p-6 text-center text-muted-foreground">
              No variables yet.
            </p>
          ) : null}
          {row.fields.map((item) => (
            <VariableRow
              key={item.source.id + item.field}
              item={item}
              edit={edit}
            />
          ))}
        </div>
        {row.scope ? (
          <DialogFooter className="m-0 border-t p-3">
            <Button
              type="button"
              size="sm"
              onClick={() => edit({ action: "create", scope: row.scope })}
            >
              <Plus />
              Add Variable
            </Button>
          </DialogFooter>
        ) : null}
      </DialogContent>
    </Dialog>
  )
}

function VariableRow({
  item: { source, field, label },
  edit,
}: {
  item: Field
  edit: (action: Edit) => void
}) {
  const [value, setValue] = React.useState<string>()
  const read = useMutation({
    mutationFn: async (action: "copy" | "reveal") => {
      const text = await getValueForPaste({ data: { id: source.id, field } })
      if (action === "copy") {
        await navigator.clipboard.writeText(text)
        showToast({ type: "success", message: "Value copied" })
      } else setValue(text)
    },
    onError: fail,
  })
  const metadata =
    field === "id" ? source.id : field === "title" ? source.label : undefined
  const shown = value !== undefined
  const reveal = (shown ? "Hide " : "Reveal ") + label
  return (
    <div className="flex h-16 min-w-0 items-center gap-1 px-4">
      <div className="min-w-0 flex-1">
        <div className="type-control-sm truncate" title={label}>
          {label}
        </div>
        <div className="type-meta overflow-x-auto font-mono whitespace-pre text-muted-foreground">
          {metadata ?? value ?? "••••••••••••"}
        </div>
      </div>
      {metadata === undefined ? (
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label={reveal}
              aria-pressed={shown}
              disabled={read.isPending}
              onClick={() =>
                shown ? setValue(undefined) : read.mutate("reveal")
              }
            >
              {read.isPending && read.variables === "reveal" ? (
                <LoaderCircle className="animate-spin" />
              ) : shown ? (
                <EyeOff />
              ) : (
                <Eye />
              )}
            </Button>
          </TooltipTrigger>
          <TooltipContent>{reveal}</TooltipContent>
        </Tooltip>
      ) : null}
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={"Copy " + label}
            disabled={read.isPending}
            onClick={() => read.mutate("copy")}
          >
            <Copy />
          </Button>
        </TooltipTrigger>
        <TooltipContent>Copy value</TooltipContent>
      </Tooltip>
      {source.scope ? (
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
                setValue(undefined)
                edit({ action: "replace", source })
              }}
            >
              <Pencil />
              Edit variable
            </DropdownMenuItem>
            <DropdownMenuItem
              variant="destructive"
              onSelect={() => {
                setValue(undefined)
                edit({ action: "delete", source })
              }}
            >
              <Trash2 />
              Delete variable
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      ) : null}
    </div>
  )
}

function Uses({ row }: { row: Row }) {
  const [open, setOpen] = React.useState(false)
  if (!row.links.length)
    return <span className="type-meta text-muted-foreground">—</span>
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
        title="Apps using these variables"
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
                  {
                    row.fields.find(
                      (f) => f.source.id === l.sourceId && f.field === l.field
                    )?.label
                  }{" "}
                  → <code>{l.name}</code>
                </p>
              </div>
              {l.pending ? (
                <span className="type-meta text-primary-ink">Redeploy</span>
              ) : null}
            </Link>
          ))}
        </div>
        <p className="type-meta border-t px-3 py-2 text-muted-foreground">
          Only Apps you manage are shown. Pasted copies aren’t tracked.
        </p>
      </DrawerPopoverContent>
    </DrawerPopover>
  )
}

function ChangeVariable({
  edit,
  scopes,
  close,
}: {
  edit: Edit
  scopes: Library["scopes"]
  close: () => void
}) {
  const [name, setName] = React.useState("")
  const [value, setValue] = React.useState("")
  const [shown, setShown] = React.useState(false)
  const [scope, setScope] = React.useState<Scope | undefined>(
    edit.action === "create"
      ? (edit.scope ?? scopes[0])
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
            scope: { id: scope.id, kind: scope.kind },
          },
        })
      }
      return saveVariable({
        data:
          edit.action === "delete"
            ? { action: "delete", id: edit.source.id }
            : { action: "replace", id: edit.source.id, value },
      })
    },
    onError: fail,
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: sharedValuesKey })
      if (scope?.kind === "app" && scope.relayId)
        void client.invalidateQueries({
          queryKey: queryKeys.apps.config(scope.relayId, scope.id),
        })
      showToast({
        type: "success",
        message:
          (edit.action === "delete" ? "Variable deleted" : "Variable saved") +
          (scope?.kind === "app" ? ". Deploy to apply." : ""),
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
              kind: s.kind === "personal" ? ("variable" as const) : s.kind,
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
                  autoFocus
                  placeholder="API_KEY"
                  maxLength={128}
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  className="font-mono"
                />
              </label>
              <InstancePickerField
                label="Scope"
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
                {scope?.kind === "app"
                  ? "Added to this App’s environment on every deploy."
                  : scope?.kind === "personal"
                    ? "Only you can copy or paste this variable."
                    : "Available to paste into files or use in an App’s environment."}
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
                        ? "Enter a new value"
                        : undefined
                    }
                    className="pr-10 font-mono"
                    type={shown ? "text" : "password"}
                    autoComplete="new-password"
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
                    className="absolute top-1/2 right-1 -translate-y-1/2"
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
              {edit.action === "create" ? "Save variable" : title}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
