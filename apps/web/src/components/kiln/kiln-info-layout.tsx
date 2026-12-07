import * as React from "react"
import { Link, Outlet } from "@tanstack/react-router"
import type { LucideIcon } from "lucide-react"

import { SectionNavigation } from "@/components/section-navigation"
import { SettingsPlaceholderPage } from "@/components/settings-placeholder-page"
import { kilnInfoSections } from "@/lib/navigation-destinations"

// Kiln's Info page: its tabs above whichever one is open, which scrolls on
// its own beneath them.
export function KilnInfoLayout() {
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-card">
      <KilnInfoNavigation />
      <Outlet />
    </div>
  )
}

const KilnInfoNavigation = React.memo(function KilnInfoNavigation() {
  return (
    <header className="shrink-0 px-3 pt-2 sm:px-5">
      <SectionNavigation
        label="Kiln sections"
        sections={kilnInfoSections}
        title="Kiln"
        renderLink={(tab, props) => (
          <Link
            to={tab.to}
            activeOptions={{ exact: true, includeSearch: false }}
            preload="intent"
            {...props}
          />
        )}
      />
    </header>
  )
})

export function KilnInfoPlaceholder(props: {
  description: string
  icon: LucideIcon
  title: string
}) {
  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <SettingsPlaceholderPage {...props} />
    </div>
  )
}
