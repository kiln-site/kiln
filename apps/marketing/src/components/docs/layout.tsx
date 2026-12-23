import { lazy, useRef, useState, type ReactNode } from "react"
import { PanelLeft } from "lucide-react"
import { OnDemand } from "~/components/on-demand"
import { withStyles } from "~/lib/styles-ready"
import { DocsNav } from "./docs-nav"
import { SearchButton, SearchProvider } from "./search"

const loadMenu = () => withStyles(() => import("./menu-drawer"))
const DocsMenuDrawer = lazy(loadMenu)

export function DocsLayout({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState(false)
  const triggerRef = useRef<HTMLButtonElement>(null)
  return (
    <SearchProvider>
      <div className="mx-auto max-w-[88rem] px-5 sm:px-8 lg:grid lg:grid-cols-[14rem_minmax(0,1fr)] lg:gap-12 xl:gap-16">
        <aside className="hidden min-w-0 border-r border-border/70 lg:block">
          <div className="sticky top-16 flex max-h-[calc(100dvh-4rem)] flex-col gap-6 pt-8">
            <SearchButton className="mr-5 shrink-0" />
            <DocsNav className="[scrollbar-width:thin] overflow-y-auto overscroll-contain pr-4 pb-12" />
          </div>
        </aside>
        <div className="flex items-center justify-between gap-5 border-b border-border py-3 lg:hidden">
          <button
            ref={triggerRef}
            type="button"
            className="inline-flex items-center gap-2 text-sm font-medium"
            aria-haspopup="dialog"
            aria-expanded={open}
            onClick={() => setOpen(true)}
            onPointerEnter={() => void loadMenu()}
            onFocus={() => void loadMenu()}
          >
            <PanelLeft className="size-4" />
            Guides
          </button>
          <OnDemand open={open}>
            <DocsMenuDrawer
              open={open}
              onOpenChange={setOpen}
              trigger={triggerRef}
            />
          </OnDemand>
          <SearchButton />
        </div>
        {children}
      </div>
    </SearchProvider>
  )
}
