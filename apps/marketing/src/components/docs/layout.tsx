import { useState, type ReactNode } from "react"
import { PanelLeft } from "lucide-react"
import {
  Sheet,
  SheetContent,
  SheetTitle,
  SheetTrigger,
} from "@workspace/ui/components/sheet"
import { DocsNav } from "./docs-nav"
import { SearchButton, SearchProvider } from "./search"

export function DocsLayout({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState(false)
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
          <Sheet open={open} onOpenChange={setOpen}>
            <SheetTrigger className="inline-flex items-center gap-2 text-sm font-medium">
              <PanelLeft className="size-4" />
              Guides
            </SheetTrigger>
            <SheetContent
              side="left"
              aria-describedby={undefined}
              className="p-5"
            >
              <SheetTitle>Documentation</SheetTitle>
              <DocsNav
                className="overflow-y-auto overscroll-contain"
                onNavigate={() => setOpen(false)}
              />
            </SheetContent>
          </Sheet>
          <SearchButton />
        </div>
        {children}
      </div>
    </SearchProvider>
  )
}
