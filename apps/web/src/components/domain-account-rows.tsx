import * as React from "react"
import { ChevronDown, CircleAlert } from "lucide-react"

import { CloudflareLogo } from "@/components/brand-logos"
import { HearthMark } from "@/components/hearth-mark"
import type { CloudflareZone } from "@/lib/domain-schemas"

interface AccountRow {
  /** null for a Kiln-provided domain whose connection is private. */
  account: CloudflareZone["account"] | null
  /** The rail lists personal connections before those managed by Kiln. */
  shared?: boolean
  /** The rail can still identify the connection before its first refresh. */
  connection?: {
    id: string
    name: string
    zones: ReadonlyArray<CloudflareZone>
  } | null
}

function accountGroup({ account, connection }: AccountRow) {
  if (account === null) return { id: "kiln", name: "Kiln provided" }
  if (account)
    return {
      id: account.id,
      name: account.name || `Account …${account.id.slice(-8)}`,
    }
  if (!connection) return { id: "unknown", name: "Other domains" }
  if (!connection.zones.length) return { id: "empty", name: "No active zones" }
  return {
    id: `connection:${connection.id}`,
    name: `Connection · ${connection.name}`,
  }
}

export function DomainAccountRows<T extends AccountRow>({
  rows,
  columns,
  hasWarning,
  renderRow,
}: {
  rows: ReadonlyArray<T>
  columns: number
  hasWarning: (row: T) => boolean
  renderRow: (row: T) => React.ReactNode
}) {
  const groups = React.useMemo(() => {
    const byId = new Map<
      string,
      {
        name: string
        rows: T[]
        warning: boolean
        fallback: boolean
        kiln: boolean
      }
    >()
    for (const row of rows) {
      const { id, name } = accountGroup(row)
      const warning = hasWarning(row)
      // A personal token and a Kiln token can reach the same account.
      const kiln = row.shared === true
      const key = kiln ? `kiln:${id}` : id
      let group = byId.get(key)
      if (!group) {
        group = { name, rows: [], warning: false, fallback: !row.account, kiln }
        byId.set(key, group)
      } else if (row.account?.name && !warning) {
        // A lost zone can still carry the account's old name.
        group.name = row.account.name
      }
      group.warning ||= warning
      group.rows.push(row)
    }
    return [...byId].sort(
      ([, left], [, right]) =>
        Number(left.kiln) - Number(right.kiln) ||
        Number(left.fallback) - Number(right.fallback) ||
        left.name.localeCompare(right.name)
    )
  }, [rows, hasWarning])

  return groups.map(([id, group]) => (
    <AccountRows
      key={id}
      columns={columns}
      rows={group.rows}
      renderRow={renderRow}
      warning={group.warning}
      kiln={group.kiln}
      name={group.name}
    />
  ))
}

function AccountRows<T extends AccountRow>({
  columns,
  rows,
  renderRow,
  warning,
  kiln,
  name,
}: {
  columns: number
  rows: ReadonlyArray<T>
  renderRow: (row: T) => React.ReactNode
  warning: boolean
  kiln: boolean
  name: string
}) {
  const [collapsed, setCollapsed] = React.useState(true)

  return (
    <tbody className="divide-y divide-border/60 border-t border-border/60">
      <tr>
        <th className="p-0" colSpan={columns} scope="rowgroup">
          <button
            aria-expanded={!collapsed}
            className="type-control-sm flex h-9 w-full items-center gap-2 bg-muted/40 px-3 text-left outline-none hover:bg-muted/70 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
            type="button"
            onClick={() => setCollapsed((value) => !value)}
          >
            {kiln ? (
              <HearthMark className="size-4 shrink-0" />
            ) : (
              <CloudflareLogo className="size-5 shrink-0" />
            )}
            {kiln && rows[0]?.account !== null ? (
              <span className="sr-only">Kiln managed </span>
            ) : null}
            <span className="min-w-0 flex-1 truncate" title={name}>
              {name}
            </span>
            {collapsed && warning ? (
              <CircleAlert
                aria-label="Domains need attention"
                className="size-3.5 shrink-0 text-destructive"
                role="img"
              />
            ) : null}
            <span className="type-code text-muted-foreground">
              {rows.length}
            </span>
            <ChevronDown
              className={`size-3.5 shrink-0 text-muted-foreground ${collapsed ? "-rotate-90" : ""}`}
            />
          </button>
        </th>
      </tr>
      {!collapsed && rows.map(renderRow)}
    </tbody>
  )
}
