import * as React from "react"
import { useHydrated } from "@tanstack/react-router"
import { Result } from "effect"
import { ChevronDown, CircleAlert } from "lucide-react"

import { CloudflareLogo } from "@/components/brand-logos"
import { HearthMark } from "@/components/hearth-mark"
import type { CloudflareZone } from "@/lib/domain-schemas"

interface AccountRow {
  /** null for a Kiln-provided domain whose connection is private. */
  account: CloudflareZone["account"] | null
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
  userId,
}: {
  rows: ReadonlyArray<T>
  columns: number
  hasWarning: (row: T) => boolean
  renderRow: (row: T) => React.ReactNode
  /** Only the rail remembers collapsed accounts. Editors start open. */
  userId?: string
}) {
  const groups = React.useMemo(() => {
    const byId = new Map<
      string,
      { name: string; rows: T[]; warning: boolean; fallback: boolean }
    >()
    for (const row of rows) {
      const { id, name } = accountGroup(row)
      const warning = hasWarning(row)
      let group = byId.get(id)
      if (!group) {
        group = { name, rows: [], warning: false, fallback: !row.account }
        byId.set(id, group)
      } else if (row.account?.name && !warning) {
        // A lost zone can still carry the account's old name.
        group.name = row.account.name
      }
      group.warning ||= warning
      group.rows.push(row)
    }
    return [...byId].sort(
      ([a, left], [b, right]) =>
        Number(a === "kiln") - Number(b === "kiln") ||
        Number(left.fallback) - Number(right.fallback) ||
        left.name.localeCompare(right.name)
    )
  }, [rows, hasWarning])

  return groups.map(([id, group]) => (
    <AccountRows
      key={id}
      columns={columns}
      count={group.rows.length}
      warning={group.warning}
      kiln={id === "kiln"}
      name={group.name}
      storageKey={userId && `kiln.domains.collapsed.${userId}.${id}`}
    >
      {group.rows.map(renderRow)}
    </AccountRows>
  ))
}

function AccountRows({
  children,
  columns,
  count,
  warning,
  kiln,
  name,
  storageKey,
}: {
  children: React.ReactNode
  columns: number
  count: number
  warning: boolean
  kiln: boolean
  name: string
  storageKey: string | undefined
}) {
  const hydrated = useHydrated()
  const [savedCollapsed, setCollapsed] = React.useState(() =>
    storageKey
      ? Result.getOrElse(
          Result.try(() => localStorage.getItem(storageKey) === "true"),
          () => false
        )
      : false
  )
  const collapsed = hydrated && savedCollapsed
  function toggle() {
    setCollapsed(!collapsed)
    if (!storageKey) return
    Result.try(() => {
      if (collapsed) localStorage.removeItem(storageKey)
      else localStorage.setItem(storageKey, "true")
    })
  }

  return (
    <tbody className="divide-y divide-border/60 border-t border-border/60">
      <tr>
        <th className="p-0" colSpan={columns} scope="rowgroup">
          <button
            aria-expanded={!collapsed}
            className="type-control-sm flex h-9 w-full items-center gap-2 bg-muted/40 px-3 text-left outline-none hover:bg-muted/70 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
            type="button"
            onClick={toggle}
          >
            {kiln ? (
              <HearthMark className="size-4 shrink-0" />
            ) : (
              <CloudflareLogo className="size-5 shrink-0" />
            )}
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
            <span className="type-code text-muted-foreground">{count}</span>
            <ChevronDown
              className={`size-3.5 shrink-0 text-muted-foreground ${collapsed ? "-rotate-90" : ""}`}
            />
          </button>
        </th>
      </tr>
      {!collapsed && children}
    </tbody>
  )
}
