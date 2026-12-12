import * as React from "react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { Link } from "@tanstack/react-router"
import {
  ChevronDown,
  Copy,
  EllipsisVertical,
  KeyRound,
  Link2,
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
import { getValueForPaste, saveVariable } from "@/server/shared-values"
import {
  library,
  fail,
  saved,
  sharedValuesKey,
  SourceCard,
  ScopeCard,
  type Scope,
  type Library,
} from "@/components/value-source"

type Edit =
  | { action: "create" }
  | { action: "replace" | "delete"; source: ValueSource }
type Row = { source: ValueSource; links: Library["links"] }
const helper = createDataTableColumnHelper<Row>()
const kinds = {
  personal: "Saved value",
  relay: "Saved value",
  group: "Saved value",
  database: "Database",
  node: "Relay",
  app: "App",
  server: "Game server",
}
const searchFields = [
  (r: Row) =>
    [
      r.source.label,
      r.source.context,
      r.source.id,
      kinds[r.source.kind],
      ...r.source.fields.map((f) => fieldLabels[f]),
      ...r.links.map((l) => l.appName + " " + l.name),
    ].join(" "),
]
function rowsOf(data: Library) {
  const bySource = new Map<string, Library["links"]>()
  for (const link of data.links) {
    const list = bySource.get(link.sourceId)
    if (list) list.push(link)
    else bySource.set(link.sourceId, [link])
  }
  return data.sources
    .map((source) => ({ source, links: bySource.get(source.id) ?? [] }))
    .sort((a, b) => Number(saved(b.source)) - Number(saved(a.source)))
}

export function VariablesPage() {
  const [searchStore] = React.useState(() => createDataTableSearchStore())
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
  const definition = React.useMemo(
    () =>
      defineDataTable({
        ariaLabel: "Variables",
        getRowId: (r) => r.source.id,
        search: { fields: searchFields },
        virtualization: true,
        columns: helper.columns([
          helper.accessor((r) => r.source.label, {
            id: "name",
            header: "Source",
            sortFn: "text",
            meta: dataTableColumnMeta({ width: "minmax(0,1.4fr)" }),
            cell: ({ row }) => (
              <SourceButton source={row.original.source} edit={setEdit} />
            ),
          }),
          helper.accessor((r) => kinds[r.source.kind], {
            id: "kind",
            header: "Type",
            sortFn: "text",
            meta: dataTableColumnMeta({ width: "8rem", hideBelow: "md" }),
            cell: ({ getValue }) => (
              <span className="type-control-sm">{getValue()}</span>
            ),
          }),
          helper.display({
            id: "values",
            header: "Values",
            enableSorting: false,
            meta: dataTableColumnMeta({
              width: "minmax(0,1fr)",
              hideBelow: "sm",
            }),
            cell: ({ row }) => <FieldSummary source={row.original.source} />,
          }),
          helper.display({
            id: "used",
            header: "Used by",
            enableSorting: false,
            meta: dataTableColumnMeta({ width: { base: "5rem", sm: "8rem" } }),
            cell: ({ row }) => <Uses row={row.original} />,
          }),
          helper.display({
            id: "actions",
            header: () => <span className="sr-only">Actions</span>,
            enableSorting: false,
            meta: dataTableColumnMeta(
              { width: "5.5rem" },
              { cellClassName: "px-2" }
            ),
            cell: ({ row }) => (
              <Actions source={row.original.source} edit={setEdit} />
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
                aria-label="Add saved value"
                disabled={!data}
                onClick={() => setEdit({ action: "create" })}
              >
                <Plus />
                <span className="hidden sm:inline">Add saved value</span>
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
                  : "Save a value or add an instance to see its fields here."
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

function SourceButton({
  source,
  edit,
}: {
  source: ValueSource
  edit: (value: Edit) => void
}) {
  const card = <SourceCard source={source} />
  const className =
    "flex w-full min-w-0 items-center gap-1 rounded-md text-left outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring/40"
  if (saved(source))
    return (
      <button
        type="button"
        className={className}
        onClick={() => edit({ action: "replace", source })}
      >
        {card}
      </button>
    )
  return (
    <Fields source={source}>
      <button type="button" className={className}>
        {card}
        <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" />
      </button>
    </Fields>
  )
}
function FieldSummary({ source }: { source: ValueSource }) {
  if (saved(source))
    return (
      <span
        aria-label="Hidden value"
        className="type-meta text-muted-foreground"
      >
        ••••••••
      </span>
    )
  const names = source.fields.map((f) => fieldLabels[f])
  return (
    <Fields source={source}>
      <button
        type="button"
        className="type-meta flex w-full min-w-0 items-center gap-1.5 text-muted-foreground hover:text-foreground"
      >
        <span className="truncate">{names.slice(0, 2).join(", ")}</span>
        {names.length > 2 ? (
          <span className="shrink-0 tabular-nums">+{names.length - 2}</span>
        ) : null}
      </button>
    </Fields>
  )
}

function useCopy() {
  return useMutation({
    mutationFn: async (ref: ValueReference) => {
      const value = await getValueForPaste({ data: ref })
      await navigator.clipboard.writeText(value)
    },
    onError: fail,
    onSuccess: () => showToast({ type: "success", message: "Value copied" }),
  })
}
function Fields({
  source,
  children,
}: {
  source: ValueSource
  children: React.ReactElement
}) {
  const copy = useCopy()
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>{children}</DropdownMenuTrigger>
      <DropdownMenuContent className="w-60" align="start">
        {source.fields.map((field) => (
          <DropdownMenuItem
            key={field}
            onSelect={() => copy.mutate({ id: source.id, field })}
          >
            <Copy />
            {fieldLabels[field]}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
function Actions({
  source,
  edit,
}: {
  source: ValueSource
  edit: (value: Edit) => void
}) {
  const copy = useCopy()
  if (!saved(source))
    return (
      <DataTableActionGroup>
        <Fields source={source}>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={"Copy a field from " + source.label}
          >
            <Copy />
          </Button>
        </Fields>
      </DataTableActionGroup>
    )
  return (
    <DataTableActionGroup>
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            disabled={copy.isPending}
            aria-label={"Copy " + source.label}
            onClick={() => copy.mutate({ id: source.id, field: "value" })}
          >
            {copy.isPending ? (
              <LoaderCircle className="animate-spin" />
            ) : (
              <Copy />
            )}
          </Button>
        </TooltipTrigger>
        <TooltipContent>Copy value</TooltipContent>
      </Tooltip>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={"Actions for " + source.label}
          >
            <EllipsisVertical />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuItem
            onSelect={() => edit({ action: "replace", source })}
          >
            <Pencil />
            Replace value
          </DropdownMenuItem>
          <DropdownMenuItem
            variant="destructive"
            onSelect={() => edit({ action: "delete", source })}
          >
            <Trash2 />
            Delete value
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </DataTableActionGroup>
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
          <Link2 className="size-3.5 text-muted-foreground" />
          {count} {count === 1 ? "App" : "Apps"}
        </button>
      </DrawerPopoverTrigger>
      <DrawerPopoverContent
        title="Linked Apps"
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
                  {fieldLabels[l.field]} → <code>{l.name}</code>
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
  const [scope, setScope] = React.useState<Scope | undefined>(scopes[0])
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
      showToast({
        type: "success",
        message: edit.action === "delete" ? "Value deleted" : "Value saved",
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
              relayId: s.id,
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
      ? "Add saved value"
      : edit.action === "replace"
        ? "Replace value"
        : "Delete value"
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
              ? "Save a setting or secret to paste into files. Group and Relay values can also be linked to Apps."
              : edit.action === "replace"
                ? "Linked Apps receive the new value on their next deploy. Pasted copies stay unchanged."
                : "This permanently deletes the saved value. Pasted copies stay unchanged."}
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
                <Input
                  id="saved-value"
                  type="password"
                  autoComplete="new-password"
                  maxLength={8192}
                  value={value}
                  onChange={(e) => setValue(e.target.value)}
                />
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
              {edit.action === "create" ? "Save value" : title}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
