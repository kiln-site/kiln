import * as React from "react"
import { useNavigate } from "@tanstack/react-router"
import { ListTodo, UserRoundCog } from "lucide-react"

import {
  Command,
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandSeparator,
} from "@workspace/ui/components/command"
import { Kbd } from "@workspace/ui/components/kbd"

import { BackupIcon } from "@/components/backup-icon"
import { filterRoutes } from "@/components/route-command-filter"
import { useSidebarServerNavigation } from "@/lib/use-server-navigation"
import type { SidebarInstance } from "@/lib/relay-selectors"
import {
  accessibleDestinationsForServer,
  accessibleInfrastructureDestinations,
  automationDestinations,
  kilnDestinations,
  accessibleHomeDestinations,
  canAccessActivity,
  canAccessAutomations,
  canAccessBackups,
  monitoringDestinations,
  serverDestinationHref,
  shownSettingsDestinations,
  type NavigationAccessCapabilities,
  type NavigationDestination,
} from "@/lib/navigation-destinations"

const managementRoutes: Array<NavigationDestination> = [
  {
    icon: BackupIcon,
    keywords: ["manage", "restore", "snapshots"],
    label: "Backups",
    to: "/backups/runs",
  },
  {
    icon: ListTodo,
    keywords: ["manage", "audit", "events"],
    label: "Activity",
    to: "/activity",
  },
]

const accessRoute: NavigationDestination = {
  icon: UserRoundCog,
  keywords: ["manage", "users", "permissions"],
  label: "Access",
  to: "/access",
}

function serverRoutes(
  instance: SidebarInstance,
  capabilities: NavigationAccessCapabilities
) {
  const serverKeywords = [
    "server",
    "game server",
    instance.name,
    instance.implementation,
  ]
  return accessibleDestinationsForServer(instance, capabilities).map(
    (destination) => ({
      icon: destination.icon,
      keywords: [...serverKeywords, ...destination.keywords],
      label: destination.label,
      to: serverDestinationHref(destination, instance.id),
    })
  ) satisfies Array<NavigationDestination>
}

/** The dialog RouteCommandMenuProvider opens, which loads after the page. */
export function RouteCommandDialog({
  capabilities,
  initialSelectedInstance,
  open,
  relayConfigured,
  setOpen,
}: {
  capabilities: NavigationAccessCapabilities
  initialSelectedInstance: string | null
  open: boolean
  relayConfigured: boolean
  setOpen: (open: boolean) => void
}) {
  const navigate = useNavigate()
  const { data: navigation } = useSidebarServerNavigation(
    initialSelectedInstance,
    relayConfigured
  )
  const selectedInstance = navigation?.instance ?? null
  const selectedServerRoutes = React.useMemo(
    () =>
      selectedInstance ? serverRoutes(selectedInstance, capabilities) : [],
    [capabilities, selectedInstance]
  )
  const infrastructureRoutes =
    accessibleInfrastructureDestinations(capabilities)
  // Monitoring by its own pages.
  const kilnRoutes = accessibleHomeDestinations(capabilities).flatMap(
    (page): ReadonlyArray<NavigationDestination> =>
      page.to === "/monitoring"
        ? monitoringDestinations.map((section) => ({
            ...section,
            keywords: ["monitoring", ...page.keywords],
          }))
        : [page]
  )
  const manageRoutes = [
    ...(canAccessAutomations(capabilities) ? automationDestinations : []),
    ...(canAccessBackups(capabilities) ? [managementRoutes[0]!] : []),
    ...(canAccessActivity(capabilities) ? [managementRoutes[1]!] : []),
    ...(capabilities.canManageAccess ? [accessRoute] : []),
  ]

  // Following a route moves focus to the new page; returning it to the search
  // button would pop the button's tooltip over that page.
  const navigatedRef = React.useRef(false)
  const navigateToRoute = React.useCallback(
    (to: string) => {
      navigatedRef.current = true
      setOpen(false)
      void navigate({ href: to })
    },
    [navigate, setOpen]
  )
  const finalFocus = React.useCallback(() => {
    const returnFocus = !navigatedRef.current
    navigatedRef.current = false
    return returnFocus
  }, [])

  return (
    <CommandDialog
      className="max-w-xl gap-0 border-accent-border/25 bg-popover shadow-2xl shadow-black/55 sm:max-w-xl"
      description="Search Kiln routes and navigate to a page."
      open={open}
      finalFocus={finalFocus}
      title="Navigate Kiln"
      onOpenChange={setOpen}
    >
      <Command className="rounded-xl! bg-transparent p-0" filter={filterRoutes}>
        <CommandInput placeholder="Search routes..." />
        <CommandList className="max-h-[min(28rem,60dvh)] p-1">
          <CommandEmpty>No matching routes.</CommandEmpty>
          <RouteGroup
            heading="Kiln"
            routes={kilnRoutes}
            onSelect={navigateToRoute}
          />
          <CommandSeparator />
          {selectedServerRoutes.length > 0 ? (
            <>
              <RouteGroup
                heading="Game Server"
                routes={selectedServerRoutes}
                onSelect={navigateToRoute}
              />
              <CommandSeparator />
            </>
          ) : null}
          {manageRoutes.length > 0 ? (
            <>
              <RouteGroup
                heading="Manage"
                routes={manageRoutes}
                onSelect={navigateToRoute}
              />
              <CommandSeparator />
            </>
          ) : null}
          <RouteGroup
            heading="Settings"
            routes={shownSettingsDestinations(capabilities)}
            onSelect={navigateToRoute}
          />
          {infrastructureRoutes.length > 0 ? (
            <>
              <CommandSeparator />
              <RouteGroup
                heading="Infrastructure"
                routes={infrastructureRoutes}
                onSelect={navigateToRoute}
              />
            </>
          ) : null}
          {capabilities.canAdministerKiln ? (
            <>
              <CommandSeparator />
              <RouteGroup
                heading="Platform admin"
                routes={kilnDestinations}
                onSelect={navigateToRoute}
              />
            </>
          ) : null}
        </CommandList>
        <div className="type-meta flex items-center justify-between border-t border-border/70 bg-background/35 px-3 py-2 text-muted-foreground">
          <span>Navigate Kiln</span>
          <span className="flex items-center gap-3">
            <span className="flex items-center gap-1">
              <Kbd className="border-0 bg-transparent p-0 text-foreground shadow-none">
                ↑↓
              </Kbd>
              Select
            </span>
            <span className="flex items-center gap-1">
              <Kbd className="border-0 bg-transparent p-0 text-foreground shadow-none">
                Esc
              </Kbd>
              Close
            </span>
          </span>
        </div>
      </Command>
    </CommandDialog>
  )
}

function RouteGroup({
  heading,
  routes,
  onSelect,
}: {
  heading: string
  routes: ReadonlyArray<NavigationDestination>
  onSelect: (to: string) => void
}) {
  return (
    <CommandGroup heading={heading}>
      <RouteItems routes={routes} onSelect={onSelect} />
    </CommandGroup>
  )
}

function RouteItems({
  routes,
  onSelect,
}: {
  routes: ReadonlyArray<NavigationDestination>
  onSelect: (to: string) => void
}) {
  return routes.map((route) => (
    <RouteItem key={route.to} route={route} onSelect={onSelect} />
  ))
}

function RouteItem({
  route,
  onSelect,
}: {
  route: NavigationDestination
  onSelect: (to: string) => void
}) {
  return (
    <CommandItem
      keywords={[route.label, ...route.keywords]}
      value={route.to}
      onSelect={onSelect}
    >
      <route.icon className="text-muted-foreground" />
      <span>{route.label}</span>
    </CommandItem>
  )
}
