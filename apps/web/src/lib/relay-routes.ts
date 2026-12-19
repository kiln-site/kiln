import { relayConnectionSettingsSchema } from "@workspace/contracts"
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
