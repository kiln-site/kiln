import * as React from "react"
import { Link } from "@tanstack/react-router"

import { SectionNavigation } from "@/components/section-navigation"
import { monitoringDestinations } from "@/lib/navigation-destinations"

export const MonitoringShell = React.memo(function MonitoringShell({
  children,
}: {
  children: React.ReactNode
}) {
  return (
    <div className="mx-auto w-full max-w-[90rem] px-3 pt-3 pb-8 sm:px-5">
      <SectionNavigation
        className="mb-6"
        label="Monitoring sections"
        sections={monitoringDestinations}
        title="Monitoring"
        renderLink={(tab, props) => (
          <Link
            to={tab.to}
            activeOptions={{ includeSearch: false }}
            {...props}
          />
        )}
      />
      {children}
    </div>
  )
})
