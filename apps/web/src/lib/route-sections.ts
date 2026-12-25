export type GlobalSection =
  | "access"
  | "activity"
  | "backups"
  | "infra"
  | "automations"
  | "notifications"
  | "settings"
  | null

export function globalSectionFromRouteId(
  routeId: string | undefined
): GlobalSection {
  if (routeId?.startsWith("/_app/infra")) return "infra"
  if (routeId?.startsWith("/_app/backups")) return "backups"
  if (routeId?.startsWith("/_app/automations")) return "automations"
  if (routeId === "/_app/activity") return "activity"
  if (routeId === "/_app/access") return "access"
  if (routeId === "/_app/notifications") return "notifications"
  if (routeId?.startsWith("/_app/settings")) return "settings"
  return null
}

// The signed-in home, Workspaces, Monitoring and Variables share Kiln's
// instance workspace.
// Only the routes under /kiln require platform administration.
export function isKilnRoute(routeId: string | undefined) {
  return (
    routeId === "/_app/dashboard" ||
    routeId === "/_app/variables" ||
    routeId === "/_app/workspaces" ||
    routeId?.startsWith("/_app/monitoring") === true ||
    routeId?.startsWith("/_app/kiln") === true
  )
}
