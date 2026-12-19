import { createFileRoute, Link } from "@tanstack/react-router"
import { ChevronRight } from "lucide-react"
import {
  kilnPresentation,
  useKilnHost,
} from "@/components/kiln/kiln-presentation"
import { StatusIndicator } from "@/components/status-indicator"
import { adminPages, systemDestination } from "@/lib/navigation-destinations"
import { pageTitle } from "@/lib/page-title"

export const Route = createFileRoute("/_app/kiln/")({
  head: () => ({ meta: [{ title: pageTitle("Platform admin") }] }),
  component: PlatformAdmin,
})

function PlatformAdmin() {
  const host = useKilnHost()
  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto w-full max-w-3xl px-4 py-6 sm:px-8 sm:py-10">
        <h2 className="type-card-title mb-3">Manage Kiln</h2>
        <div className="divide-y rounded-xl border bg-background/40">
          {adminPages.map((item) => (
            <Link
              key={item.to}
              to={item.to}
              preload="intent"
              className="group flex items-center gap-4 p-4 hover:bg-accent/40"
            >
              <item.icon className="size-5 shrink-0 text-muted-foreground group-hover:text-primary-ink" />
              <div className="min-w-0 flex-1">
                <div className="text-sm font-medium">{item.label}</div>
                <div className="type-meta mt-0.5 text-muted-foreground">
                  {item.description}
                </div>
              </div>
              <ChevronRight className="size-4 shrink-0 text-muted-foreground" />
            </Link>
          ))}
        </div>
        <h2 className="type-card-title mt-8 mb-3">Installation</h2>
        <Link
          to={systemDestination.to}
          preload="intent"
          className="group flex items-center gap-4 rounded-xl border bg-background/40 p-4 hover:bg-accent/40"
        >
          <systemDestination.icon className="size-5 shrink-0 text-muted-foreground group-hover:text-primary-ink" />
          <div className="min-w-0 flex-1">
            <div className="text-sm font-medium">System</div>
            <div className="type-meta mt-0.5 text-muted-foreground">
              Services, logs, backups and maintenance
            </div>
          </div>
          <StatusIndicator status={kilnPresentation(host)} />
          <ChevronRight className="size-4 shrink-0 text-muted-foreground" />
        </Link>
      </div>
    </div>
  )
}
