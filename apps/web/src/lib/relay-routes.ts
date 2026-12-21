import { relayConnectionSettingsSchema } from "@workspace/contracts/relay-settings"
import { z } from "zod"

export type RelayControlDirection = "hearth" | "relay"

// The two built-in routes follow the current Relay and Hearth settings.
// Additional addresses are TLS listeners for the same paired identity.
const routeSchema = z
  .strictObject({
    id: z.enum(["hearth", "relay"]),
    enabled: z.boolean(),
  })
  .or(
    z.strictObject({
      id: z.uuid(),
      enabled: z.boolean(),
      hostname: relayConnectionSettingsSchema.shape.hostname.refine(
        (host) => URL.canParse(`wss://${host}/`),
        "Enter a valid hostname or IP address."
      ),
      port: relayConnectionSettingsSchema.shape.port,
    })
  )

export const maxControlRoutes = 8

export const relayRoutesSchema = z
  .array(routeSchema)
  .min(2)
  .max(maxControlRoutes)
  .refine((routes) => {
    const ids = new Set(routes.map((r) => r.id))
    return ids.size === routes.length && ids.has("hearth") && ids.has("relay")
  }, "Keep both default routes and unique route IDs.")

export type ControlRoute = z.infer<typeof routeSchema>
export type DirectionFilter = RelayControlDirection | "both"

export interface RelayControlPolicy {
  controlDial: RelayControlDirection
  controlFallback: boolean
  controlRoutes: ControlRoute[]
}

export function controlOrder(policy: RelayControlPolicy) {
  return availableRoutes(policy.controlRoutes, routeFilter(policy))
}

// A standby edit must not interrupt a live transfer, even on a fallback.
// Try a newly preferred path, and reauthenticate when the Relay needs a
// different dial target (including clearing it).
export function needsControlReconnect(
  before: RelayControlPolicy,
  next: RelayControlPolicy,
  activeId: string | undefined
): boolean {
  if (
    !activeId ||
    allowsControlDial(before, "relay") !== allowsControlDial(next, "relay")
  )
    return true
  const previous = controlOrder(before)
  const order = controlOrder(next)
  const active = previous.findIndex((r) => r.id === activeId)
  const current = order.findIndex((r) => r.id === activeId)
  if (active < 0 || current < 0) return true
  // A route ID may be reused with a different TLS endpoint.
  const sameRoute = (a: ControlRoute, b: ControlRoute) =>
    a.id === b.id &&
    (!("hostname" in a) ||
      ("hostname" in b && a.hostname === b.hostname && a.port === b.port))
  if (!sameRoute(previous[active]!, order[current]!)) return true
  const alreadyTried = previous.slice(0, active)
  return order
    .slice(0, current)
    .some((route) => !alreadyTried.some((prior) => sameRoute(prior, route)))
}

export function allowsControlDial(
  policy: RelayControlPolicy,
  opener: RelayControlDirection
): boolean {
  return controlOrder(policy).some((r) => direction(r) === opener)
}

export function defaultRoutes(first: RelayControlDirection): ControlRoute[] {
  return [
    { id: first, enabled: true },
    { id: first === "hearth" ? "relay" : "hearth", enabled: true },
  ]
}

export function direction(route: Pick<ControlRoute, "id">) {
  return route.id === "relay" ? "relay" : "hearth"
}

export function availableRoutes(
  routes: ControlRoute[],
  filter: DirectionFilter
) {
  return routes.filter(
    (route) =>
      route.enabled && (filter === "both" || direction(route) === filter)
  )
}

export function routeFilter(policy: {
  controlDial: RelayControlDirection
  controlFallback: boolean
}): DirectionFilter {
  return policy.controlFallback ? "both" : policy.controlDial
}

export function routeAddress(
  route: ControlRoute,
  dialIn: string,
  dialOut: string | null
) {
  if ("hostname" in route)
    return `wss://${route.hostname}:${route.port}/v1/socket`
  return route.id === "relay" ? dialOut : dialIn
}
