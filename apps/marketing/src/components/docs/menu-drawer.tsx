import type { RefObject } from "react"

import { Sheet, SheetContent, SheetTitle } from "@workspace/ui/components/sheet"

import { DocsNav } from "./docs-nav"

// The guides' menu on a phone, loaded with the first tap (layout.tsx).
export default function DocsMenuDrawer({
  onOpenChange,
  open,
  trigger,
}: {
  onOpenChange: (open: boolean) => void
  open: boolean
  trigger: RefObject<HTMLButtonElement | null>
}) {
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        side="left"
        aria-describedby={undefined}
        className="p-5"
        onCloseAutoFocus={(event) => {
          event.preventDefault()
          trigger.current?.focus()
        }}
      >
        <SheetTitle>Documentation</SheetTitle>
        <DocsNav
          className="overflow-y-auto overscroll-contain"
          onNavigate={() => onOpenChange(false)}
        />
      </SheetContent>
    </Sheet>
  )
}
