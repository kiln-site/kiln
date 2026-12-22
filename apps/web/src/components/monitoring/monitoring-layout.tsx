import { Link, Outlet } from "@tanstack/react-router"

import { SectionNavigation } from "@/components/section-navigation"
import { monitoringDestinations } from "@/lib/navigation-destinations"

/** Monitoring's sections, in Kiln's workspace. */
export function MonitoringPage() {
  return (
    <>
      <SectionNavigation
        className="mx-3 mt-2 sm:mx-5"
        label="Monitoring sections"
        sections={monitoringDestinations}
        title="Monitoring"
        renderLink={(tab, props) => (
          <Link
            to={tab.to}
            preload="intent"
            activeOptions={{ includeSearch: false }}
            {...props}
          />
        )}
      />
      <div className="min-h-0 min-w-0 flex-1 overflow-y-auto">
        <div className="mx-auto w-full max-w-[90rem] px-3 pt-4 pb-8 sm:px-5">
          <Outlet />
        </div>
      </div>
    </>
  )
}
