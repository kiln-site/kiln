import { z } from "zod"

import { appServiceNameSchema } from "./app-keys.js"
import {
  WEB_ROUTE_NAME_MAX_LENGTH,
  WEB_ROUTE_REDIRECT_MAX_LENGTH,
  WEB_ROUTE_WWW_MODES,
  webRouteEndpoints,
  webRouteHostnames,
  wwwCounterpart,
} from "./web-routes.js"

// The web routes a Relay keeps for an instance, as Hearth writes them.

const webRouteHostnameSchema = z
  .string()
  .trim()
  .toLowerCase()
  .min(1)
  .max(253)
  .regex(
    /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/u,
    "Enter a fully qualified hostname without a scheme or path"
  )

export const relayInstanceWebRouteShortIdSchema = z
  .string()
  .regex(
    /^[a-f0-9]{8}$/u,
    "Route ID must be 8 lowercase hexadecimal characters"
  )

export const relayInstanceWebRouteIdSchema = z.union([
  relayInstanceWebRouteShortIdSchema,
  z.uuid(),
])

// A label shown beside the hostname. Empty when the route has none.
export const relayInstanceWebRouteNameSchema = z
  .string()
  .trim()
  .max(WEB_ROUTE_NAME_MAX_LENGTH)

// Whether the hostname's www counterpart (www.example.com for example.com,
// or example.com for www.example.com) redirects to it or serves the same.
export const relayWebRouteWwwSchema = z.enum(WEB_ROUTE_WWW_MODES)

// A route that sends its visitors to another URL instead of a port.
export const relayWebRouteRedirectSchema = z
  .object({
    permanent: z.boolean().default(true),
    preservePath: z.boolean().default(true),
    to: z
      .url({
        hostname: z.regexes.domain,
        normalize: true,
        protocol: /^https?$/u,
      })
      .max(WEB_ROUTE_REDIRECT_MAX_LENGTH),
  })
  .strict()

const relayInstanceWebRouteConfigurationSchema = z
  .object({
    // Whether the Relay's Traefik compresses what it serves.
    compress: z.boolean().default(true),
    hostname: webRouteHostnameSchema,
    // Whether plain HTTP requests redirect to HTTPS, or are served as well.
    httpsRedirect: z.boolean().default(true),
    // Set by the Kiln file its App follows: the file's to change or take
    // away, and held against a change by hand. Hearth says which are; its
    // Relay only keeps the mark with the route. Never a game server's.
    kilnFile: z.literal(true).optional(),
    name: relayInstanceWebRouteNameSchema.default(""),
    path: z
      .string()
      .trim()
      .min(1)
      .max(256)
      .regex(/^\/(?!\/)(?!.*(?:^|\/)\.\.?(?:\/|$))(?:[^?#])*$/u)
      .regex(
        /^\/[A-Za-z0-9\-._~!$&'()*+,;=:@%/]*$/u,
        "Use an encoded URL path without spaces or routing metacharacters"
      )
      .nullable(),
    redirect: relayWebRouteRedirectSchema.nullable().default(null),
    // Which of an App's services it reaches. None for a game server's, which
    // is one container.
    service: appServiceNameSchema.optional(),
    stripPrefix: z.boolean().default(true),
    // The port it serves; none for a redirect.
    targetPort: z.number().int().min(1).max(65_535).nullable(),
    www: relayWebRouteWwwSchema.default("none"),
  })
  .strict()

export const relayInstanceWebRouteInputSchema =
  relayInstanceWebRouteConfigurationSchema.extend({
    id: relayInstanceWebRouteIdSchema.optional(),
  })

export const relayInstanceWebRouteSchema =
  relayInstanceWebRouteConfigurationSchema.extend({
    id: relayInstanceWebRouteIdSchema,
  })

// Whether a redirect lands back on the route it came from. With the path
// kept, the destination's path is followed by the request's, which starts
// with the route's own path.
function redirectsToItself(
  route: { readonly hostname: string; readonly path: string | null },
  target: URL,
  preservePath: boolean
): boolean {
  if (!webRouteHostnames(route).includes(target.hostname)) return false
  const prefix = route.path ?? "/"
  const landing = preservePath
    ? `${target.pathname.replace(/\/$/u, "")}${prefix}`
    : target.pathname
  return landing.startsWith(prefix)
}

function relayInstanceWebRouteArraySchema<
  Route extends z.ZodType<
    z.output<typeof relayInstanceWebRouteConfigurationSchema>
  >,
>(route: Route) {
  return z
    .array(route)
    .max(16)
    .superRefine((routes, context) => {
      const seen = new Set<string>()
      routes.forEach((item, index) => {
        const issue = (message: string, field: string) =>
          context.addIssue({ code: "custom", message, path: [index, field] })
        if (item.www !== "none" && wwwCounterpart(item.hostname) === null) {
          issue(`${item.hostname} has no www counterpart`, "www")
        }
        for (const endpoint of webRouteEndpoints(item)) {
          if (seen.has(endpoint)) {
            issue(`${endpoint} is already routed`, "hostname")
          }
          seen.add(endpoint)
        }
        if (item.redirect) {
          if (item.targetPort !== null) {
            issue("A redirect has no port", "targetPort")
          }
          const target = new URL(item.redirect.to)
          if (redirectsToItself(item, target, item.redirect.preservePath)) {
            issue("A route can't redirect to itself", "redirect")
          }
          if (item.redirect.preservePath && (target.search || target.hash)) {
            issue(
              "Remove the query from the destination, or don't keep the path",
              "redirect"
            )
          }
        } else if (item.targetPort === null) {
          issue("Enter the port the route serves", "targetPort")
        }
      })
    })
}

export const relayInstanceWebRouteInputsSchema =
  relayInstanceWebRouteArraySchema(relayInstanceWebRouteInputSchema)

export const relayInstanceWebRoutesSchema = relayInstanceWebRouteArraySchema(
  relayInstanceWebRouteSchema
)

/**
 * Web routes as one kind of instance saves them: an App's each name the
 * service they reach, and a game server's, which has none, never do. It's
 * the only difference between them.
 */
export function relayWebRouteInputsSchemaFor(kind: "app" | "instance") {
  return relayInstanceWebRouteInputsSchema.superRefine((routes, context) => {
    routes.forEach((route, index) => {
      if ((route.service !== undefined) === (kind === "app")) return
      context.addIssue({
        code: "custom",
        message:
          kind === "app"
            ? "Choose the service the route reaches"
            : "A game server's route reaches no service",
        path: [index, "service"],
      })
    })
  })
}
export type RelayInstanceWebRoute = z.infer<typeof relayInstanceWebRouteSchema>
export type RelayInstanceWebRouteInput = z.infer<
  typeof relayInstanceWebRouteInputSchema
>
export type RelayInstanceWebRoutes = z.infer<
  typeof relayInstanceWebRoutesSchema
>
