import * as React from "react"

// Mounts a lazy panel the first time it opens and keeps it, so it can close
// with its animation and the page's first load doesn't carry its code.
export function OnDemand({
  children,
  open,
}: {
  children: React.ReactNode
  open: boolean
}) {
  const [opened, setOpened] = React.useState(open)
  if (open && !opened) setOpened(true)
  return opened ? (
    <React.Suspense fallback={null}>{children}</React.Suspense>
  ) : null
}
