import {
  DataTableActionGroup,
  DataTableTextCell,
  DataTableEmptyState,
} from "@/components/data-table"
import { DataTable } from "@/components/data-table-view"
import {
  DataTableToolbar,
  DataTableWorkspace,
} from "@/components/data-table-workspace"
import { useLiveDataTableSource } from "@/lib/data-table-source"
import { createDataTableSearchStore } from "@/lib/data-table-search"
import {
  createDataTableColumnHelper,
  dataTableColumnMeta,
  defineDataTable,
} from "@/lib/data-table"
import {
  policyTargetSummary,
  PolicyTargetsCell,
  type TargetSummary,
} from "./policy-target-picker"
import { useTagTargets } from "./target-counts-popover"
import * as React from "react"
import { useQuery } from "@tanstack/react-query"
import { useRouteContext } from "@tanstack/react-router"
import { Pencil, Plus, ShieldCheck } from "lucide-react"
import { Button } from "@workspace/ui/components/button"
import { policyDirectoryOptions } from "@/lib/security-policy-queries"
import type { SecurityPolicy } from "@/lib/security-policies"
import {
  PolicyEditor,
  PolicySwitch,
  describePolicy,
  newPolicy,
} from "./effective-policies"

type PolicyRow = {
  policy: SecurityPolicy
  target: TargetSummary
  excluded: TargetSummary
  rules: string
}
const helper = createDataTableColumnHelper<PolicyRow>()
export function SecurityPoliciesPage() {
  const userId = useRouteContext({
    from: "/_app",
    select: ({ user }) => user.id,
  })
  const [draft, edit] = React.useState<SecurityPolicy | null>(null)
  const [searchStore] = React.useState(createDataTableSearchStore)
  const { data, isPending, error, refetch, isRefetching } = useQuery(
    policyDirectoryOptions()
  )
  const tag = useTagTargets()
  const options = React.useMemo(
    () => (data ? { ...data.options, tag } : undefined),
    [data, tag]
  )
  const rows = React.useMemo(() => {
    if (!data || !options) return undefined
    const summarize = policyTargetSummary(options, userId)
    const tagNames = new Map(options.tag.map((t) => [t.id, t.name]))
    const tagName = (id: string) => tagNames.get(id) ?? "Unavailable tag"
    return data.policies.map((policy) => ({
      policy,
      target: summarize([policy]),
      excluded: summarize(policy.exclude),
      rules: describePolicy(policy, tagName),
    }))
  }, [data, userId, options])
  const source = useLiveDataTableSource({
    data: rows,
    error,
    isError: !!error,
    isLoading: isPending,
    refreshing: isRefetching,
    retry: refetch,
  })
  const definition = React.useMemo(
    () =>
      defineDataTable<PolicyRow>({
        ariaLabel: "Security policies",
        columns: helper.columns([
          helper.accessor((r) => r.policy.name, {
            id: "policy",
            header: "Policy",
            sortFn: "text",
            cell: ({ row: { original: r } }) => (
              <div className="grid min-w-0">
                <button
                  type="button"
                  onClick={() => edit(r.policy)}
                  className="min-w-0 text-left after:absolute after:inset-0"
                >
                  <DataTableTextCell
                    className="font-medium"
                    value={r.policy.name}
                  />
                </button>
                <div className="flex min-w-0 items-center gap-1.5 md:hidden">
                  <PolicyTargetsCell
                    summary={r.target}
                    name={r.policy.name}
                    compact
                  />
                  {r.excluded.label && (
                    <PolicyTargetsCell
                      summary={r.excluded}
                      name={r.policy.name}
                      excluded
                      compact
                    />
                  )}
                </div>
              </div>
            ),
            meta: dataTableColumnMeta({ width: "minmax(0,1.25fr)" }),
          }),
          helper.accessor((r) => r.target.label, {
            id: "target",
            header: "Target",
            sortFn: "text",
            cell: ({ row }) => (
              <PolicyTargetsCell
                summary={row.original.target}
                name={row.original.policy.name}
              />
            ),
            meta: dataTableColumnMeta({
              hideBelow: "md",
              width: "minmax(0,1fr)",
            }),
          }),
          helper.accessor((r) => r.excluded.label, {
            id: "excluded",
            header: "Excluded",
            sortFn: "text",
            cell: ({ row }) => (
              <PolicyTargetsCell
                summary={row.original.excluded}
                name={row.original.policy.name}
                excluded
              />
            ),
            meta: dataTableColumnMeta({
              hideBelow: "md",
              width: "minmax(0,1fr)",
            }),
          }),
          helper.accessor("rules", {
            header: "Rules",
            sortFn: "text",
            cell: ({ row }) => <DataTableTextCell value={row.original.rules} />,
            meta: dataTableColumnMeta({
              hideBelow: "xl",
              width: "minmax(0,1.15fr)",
            }),
          }),
          helper.accessor((r) => r.policy.enabled, {
            id: "enabled",
            header: () => (
              <>
                <span className="lg:hidden">On</span>
                <span className="hidden lg:inline">Enabled</span>
              </>
            ),
            cell: ({ row }) => <PolicySwitch policy={row.original.policy} />,
            meta: dataTableColumnMeta(
              { width: { base: "5.75rem", lg: "7.25rem" } },
              { cellClassName: "relative z-10 px-4" }
            ),
          }),
          helper.display({
            id: "actions",
            header: () => <span className="sr-only">Actions</span>,
            enableSorting: false,
            cell: ({ row }) => (
              <DataTableActionGroup>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label={"Edit " + row.original.policy.name}
                  onClick={() => edit(row.original.policy)}
                >
                  <Pencil />
                </Button>
              </DataTableActionGroup>
            ),
            meta: dataTableColumnMeta(
              { width: { base: "2.75rem", lg: "3.25rem" } },
              { cellClassName: "relative z-10 px-2" }
            ),
          }),
        ]),
        getRowId: (r) => r.policy.id,
        getRowClassName: () => "relative cursor-pointer",
        model: {
          initialState: {
            sorting: [{ id: "policy", desc: false }],
          },
        },
        search: {
          fields: [
            (r: PolicyRow) => r.policy.name,
            (r: PolicyRow) => r.target.label,
            (r: PolicyRow) => r.excluded.label,
            (r: PolicyRow) => r.rules,
          ],
        },
        virtualization: true,
      }),
    []
  )
  return (
    <div className="flex min-h-0 w-full flex-1 flex-col px-3 pt-3 pb-3 sm:px-5 sm:pb-5">
      <DataTableWorkspace
        toolbar={
          <DataTableToolbar
            search={{
              ariaLabel: "Search policies",
              placeholder: "Search policies",
              store: searchStore,
            }}
            actions={
              <Button
                disabled={!data}
                aria-label="New policy"
                onClick={() => edit(newPolicy())}
              >
                <Plus />
                <span className="hidden sm:inline">New policy</span>
              </Button>
            }
          />
        }
      >
        <DataTable
          definition={definition}
          source={source}
          searchStore={searchStore}
          emptyState={
            <DataTableEmptyState
              icon={<ShieldCheck className="size-6 text-muted-foreground/45" />}
              title={
                rows?.length ? "No policies match your search" : "No policies"
              }
              description={
                rows?.length
                  ? "Try a policy name, target or rule."
                  : "Create a policy to protect instances or accounts."
              }
            />
          }
        />
        {draft && options ? (
          <PolicyEditor
            initial={draft}
            options={options}
            close={() => edit(null)}
          />
        ) : null}
      </DataTableWorkspace>
    </div>
  )
}
