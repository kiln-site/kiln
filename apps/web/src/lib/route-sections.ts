export type GlobalSection =
  | "dashboard"
  | "variables"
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
  if (routeId === "/") return "dashboard"
  if (routeId === "/_app/variables") return "variables"
  if (routeId?.startsWith("/_app/infra")) return "infra"
  if (routeId?.startsWith("/_app/backups")) return "backups"
  if (routeId?.startsWith("/_app/automations")) return "automations"
  if (routeId === "/_app/activity") return "activity"
  if (routeId === "/_app/access") return "access"
  if (routeId === "/_app/notifications") return "notifications"
  if (routeId?.startsWith("/_app/settings")) return "settings"
  return null
}
