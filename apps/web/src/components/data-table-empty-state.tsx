import type * as React from "react"

import { tableTimingAttributes } from "@/lib/table-timing"

// Apart from the table, so pages that only show an empty state, such as the
// sidebar's favorites, don't load the table and its virtualizer at startup.
export function DataTableEmptyState({
  action,
  description,
  icon,
  title,
}: {
  action?: React.ReactNode
  description: React.ReactNode
  icon?: React.ReactNode
  title: React.ReactNode
}) {
  return (
    <div className="px-6 py-12 text-center">
      {icon ? <div className="flex justify-center">{icon}</div> : null}
      <p {...tableTimingAttributes} className="mt-3 text-sm font-semibold">
        {title}
      </p>
      <div className="type-support mt-1 text-muted-foreground">
        {description}
      </div>
      {action ? <div className="mt-4 flex justify-center">{action}</div> : null}
    </div>
  )
}
