import * as React from "react"
import { useHydrated } from "@tanstack/react-router"
import { Result } from "effect"
import { ChevronDown } from "lucide-react"

import { CloudflareLogo } from "@/components/brand-logos"
import { HearthMark } from "@/components/hearth-mark"
import type { CloudflareZone } from "@/lib/domain-schemas"

interface AccountRow {
  /** null for a Kiln-provided domain whose connection is private. */
  account: CloudflareZone["account"] | null
}

export function DomainAccountRows<T extends AccountRow>({
  rows,
  columns,
  renderRow,
  userId,
}: {
  rows: ReadonlyArray<T>
  columns: number
  renderRow: (row: T) => React.ReactNode
  /** Only the rail remembers collapsed accounts. Editors start open. */
  userId?: string
}) {
  const groups = React.useMemo(() => {
    const byId = new Map<string, { name: string; rows: T[] }>()
    for (const row of rows) {
      const { account } = row
      const id = account === null ? "kiln" : (account?.id ?? "unknown")
      let group = byId.get(id)
      if (!group) {
        group = {
          name:
            account === null
              ? "Kiln provided"
              : (account?.name ?? "Account unavailable"),
          rows: [],
        }
        byId.set(id, group)
      }
      group.rows.push(row)
    }
    return [...byId].sort(
      ([a, left], [b, right]) =>
        Number(a === "kiln") - Number(b === "kiln") ||
        Number(a === "unknown") - Number(b === "unknown") ||
        left.name.localeCompare(right.name)
    )
  }, [rows])

  return groups.map(([id, group]) => (
    <AccountRows
      key={id}
      columns={columns}
      count={group.rows.length}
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
  kiln,
  name,
  storageKey,
}: {
  children: React.ReactNode
  columns: number
  count: number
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
