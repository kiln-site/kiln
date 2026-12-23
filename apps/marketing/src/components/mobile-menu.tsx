import * as React from "react"
import { Menu } from "lucide-react"

import { Button } from "@workspace/ui/components/button"

import { OnDemand } from "~/components/on-demand"
import { withStyles } from "~/lib/styles-ready"

const loadDrawer = () =>
  withStyles(() => import("~/components/mobile-menu-drawer"))
const MobileMenuDrawer = React.lazy(loadDrawer)

// The site's menu on a phone. It opens over the page from the bottom, so the
// page never moves.
export function MobileMenu() {
  const [open, setOpen] = React.useState(false)
  const triggerRef = React.useRef<HTMLButtonElement>(null)

  return (
    <>
      <Button
        ref={triggerRef}
        variant="ghost"
        size="icon-lg"
        className="md:hidden"
        aria-label="Open menu"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen(true)}
        onPointerEnter={() => void loadDrawer()}
        onFocus={() => void loadDrawer()}
      >
        <Menu />
      </Button>
      <OnDemand open={open}>
        <MobileMenuDrawer
          open={open}
          onOpenChange={setOpen}
          trigger={triggerRef}
        />
      </OnDemand>
    </>
  )
}
