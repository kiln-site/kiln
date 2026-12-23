import { createServerFn } from "@tanstack/react-start"
import {
  appIdSchema,
  databaseIdSchema,
  instanceIdSchema,
  relayIdSchema,
  relayInstanceWebRouteIdSchema,
  relayInstanceWebRouteInputSchema,
  relayInstanceWebRouteNameSchema,
  relaySubject,
  relayWebRouteRedirectSchema,
  relayWebRouteWwwSchema,
} from "@workspace/contracts"
import { z } from "zod"

import {
  domainBlacklistPatternsSchema,
  domainNameSchema,
  vanityLabelSchema,
} from "@/lib/domain-schemas"
import { runOperationPromise } from "@/operations/operation"
import { requireEligibleResourceUser } from "@/server/auth"
import {
  createInstanceDomainHandler,
  getInstanceDomainHandler,
  removeInstanceDomainHandler,
  updateInstanceDomainHandler,
} from "@/server/addresses.server"
import {
  addManualDomainHandler,
  deleteDomainConnectionHandler,
  discoverCloudflareDomainsHandler,
  getDomainSettingsHandler,
  getRouteDomainSuffixesHandler,
  getManualWebHostnamesHandler,
  manualDomainInputSchema,
  refreshCloudflareDomainsHandler,
  removeManualDomainHandler,
  removeManualDomainInputSchema,
  resyncDomainAssignmentsHandler,
  saveDomainConnectionHandler,
} from "@/server/domain-settings.server"
import {
  adoptWebHostnameRecordHandler,
  checkWebCertificateHandler,
  getResourceWebHostnamesHandler,
  releaseWebHostnameHandler,
} from "@/server/web-hostname-access.server"
import {
  addWebRoute,
  getWebRoutesHandler,
  removeWebRoute,
  setPrimaryWebRoute,
  setWebRoutesCompression,
  updateWebRoute,
} from "@/server/web-routes.server"

const apiTokenSchema = z.string().trim().min(20).max(512)
const zoneIdSchema = z.string().regex(/^[a-f0-9]{32}$/u)
const domainIdSchema = z.uuid()
const connectionIdSchema = z.string().regex(/^[a-z0-9]{1,32}$/u)

const saveDomainConnectionInputSchema = z.object({
  /** Reconnect identical, unmarked copies in the transfers shown at save. */
  reconnectZoneIds: z.array(zoneIdSchema).optional(),
  apiToken: apiTokenSchema.optional(),
  /** A shared connection's reserved names; omitted to keep them. */
  blacklistPatterns: domainBlacklistPatternsSchema.optional(),
  /** Omitted when none of this connection's domains is the default. */
  defaultDomain: domainNameSchema.optional(),
  /** Its vanity domains; empty to only manage web route records. */
  domains: z
    .array(z.object({ domain: domainNameSchema, zoneId: zoneIdSchema }))
    .max(50),
  /** Omitted for a new connection. */
  id: connectionIdSchema.optional(),
  name: z.string().trim().min(1, "Name this connection").max(64),
  /** A new shared connection, by a platform administrator. */
  platform: z.boolean().default(false),
})

const deleteDomainConnectionInputSchema = z.object({ id: connectionIdSchema })

const discoverDomainsInputSchema = z.object({
  apiToken: apiTokenSchema.optional(),
  /** A saved connection whose token to use when none is pasted. */
  connectionId: connectionIdSchema.optional(),
})

const instanceDomainInputSchema = z.object({
  instanceId: instanceIdSchema,
  relayId: relayIdSchema,
})

const createInstanceDomainInputSchema = instanceDomainInputSchema.extend({
  domain: domainNameSchema,
  primary: z.boolean(),
  /** Omitted to let Kiln generate an available name. */
  vanityLabel: vanityLabelSchema.optional(),
})

// A change names only what changes: a name or a domain left out keeps the
// address's own, as it stands once its game server's DNS is held.
const updateInstanceDomainInputSchema = z.object({
  domain: domainNameSchema.optional(),
  id: domainIdSchema,
  primary: z.boolean(),
  vanityLabel: vanityLabelSchema.optional(),
})

const removeInstanceDomainInputSchema = z.object({ id: domainIdSchema })

const resourceWebHostnamesInputSchema = z.discriminatedUnion("resourceType", [
  z.object({
    relayId: relayIdSchema,
    resourceId: instanceIdSchema,
    resourceType: z.literal("instance"),
  }),
  z.object({
    relayId: relayIdSchema,
    resourceId: appIdSchema,
    resourceType: z.literal("app"),
  }),
  z.object({
    relayId: relayIdSchema,
    resourceId: databaseIdSchema,
    resourceType: z.literal("database"),
  }),
])

// A game server or an App, whose web routes change one at a time.
const webRoutesResourceSchema = z.object({
  relayId: relayIdSchema,
  resourceId: instanceIdSchema,
  resourceType: z.enum(["app", "instance"]),
})

// A route as the Domain form makes one. Which routes are a Kiln file's is
// only the file's to say, never a request's.
const createWebRouteInputSchema = webRoutesResourceSchema.extend({
  /** Where Undo puts a removed route back among its routes. */
  position: z.number().int().min(0).max(1024).optional(),
  /** The dialog's switch, when the person switched it. */
  proxied: z.boolean().optional(),
  /** Whether the route Undo puts back went through Cloudflare's proxy. */
  wasProxied: z.boolean().optional(),
  route: relayInstanceWebRouteInputSchema.omit({ kilnFile: true }),
})

const routeShape = relayInstanceWebRouteInputSchema.shape

// What an edit changes of one route: the rest stays as the route is saved.
const saveWebRouteInputSchema = webRoutesResourceSchema.extend({
  change: z
    .object({
      hostname: routeShape.hostname.optional(),
      httpsRedirect: z.boolean().optional(),
      compress: z.boolean().optional(),
      name: relayInstanceWebRouteNameSchema.optional(),
      path: routeShape.path.optional(),
      proxied: z.boolean().optional(),
      redirect: z
        .object({
          permanent: z.boolean().optional(),
          preservePath: z.boolean().optional(),
          to: relayWebRouteRedirectSchema.shape.to.optional(),
        })
        .strict()
        .nullable()
        .optional(),
      service: routeShape.service,
      stripPrefix: z.boolean().optional(),
      targetPort: routeShape.targetPort.unwrap().optional(),
      www: relayWebRouteWwwSchema.optional(),
    })
    .strict(),
  id: relayInstanceWebRouteIdSchema,
})

const compressWebRoutesInputSchema = webRoutesResourceSchema.extend({
  compress: z.boolean(),
})

const deleteWebRouteInputSchema = webRoutesResourceSchema.extend({
  id: relayInstanceWebRouteIdSchema,
})

const releaseWebHostnameInputSchema = z.object({ id: domainIdSchema })

const adoptWebHostnameRecordInputSchema = z.object({
  id: domainIdSchema,
  /** The record as the person saw it and agreed to hand it over. */
  record: z.object({
    content: z.string().max(255),
    id: z.string().regex(/^[a-f0-9]{32}$/u),
    proxied: z.boolean(),
    type: z.enum(["A", "AAAA", "CNAME"]),
  }),
})

const checkWebCertificateInputSchema = resourceWebHostnamesInputSchema.and(
  z.object({
    action: z.enum(["check", "retry", "force", "restart"]),
    hostname: z.string().trim().toLowerCase().min(1).max(253),
  })
)

export type SaveDomainConnectionInput = z.infer<
  typeof saveDomainConnectionInputSchema
>
export type DeleteDomainConnectionInput = z.infer<
  typeof deleteDomainConnectionInputSchema
>
export type DiscoverDomainsInput = z.infer<typeof discoverDomainsInputSchema>
export type InstanceDomainInput = z.infer<typeof instanceDomainInputSchema>
export type CreateInstanceDomainInput = z.infer<
  typeof createInstanceDomainInputSchema
>
export type UpdateInstanceDomainInput = z.infer<
  typeof updateInstanceDomainInputSchema
>
export type RemoveInstanceDomainInput = z.infer<
  typeof removeInstanceDomainInputSchema
>
export type ResourceWebHostnamesInput = z.infer<
  typeof resourceWebHostnamesInputSchema
>
export type CreateWebRouteInput = z.infer<typeof createWebRouteInputSchema>
export type SaveWebRouteInput = z.infer<typeof saveWebRouteInputSchema>
export type ReleaseWebHostnameInput = z.infer<
  typeof releaseWebHostnameInputSchema
>
export type AdoptWebHostnameRecordInput = z.infer<
  typeof adoptWebHostnameRecordInputSchema
>
export type CheckWebCertificateInput = z.infer<
  typeof checkWebCertificateInputSchema
>

export interface InstanceDomainOverview {
  address: string
  directAddress: string
  domain: string
  lastError: string | null
  srvActive: boolean
  status: "active" | "error" | "pending" | "removing"
  supportsSrv: boolean
  vanityLabel: string
}

export interface ManagedDomainOverview {
  address: string
  /** Whether the person may rename or delete it. */
  canManage: boolean
  domain: string
  /** How many domains point at this row's game server. */
  domainCount: number
  id: string
  instanceId: string
  lastError: string | null
  port: number
  /** The game server's connect address; one per game server. */
  primary: boolean
  relayId: string
  relayName: string
  server: {
    brickId: string | undefined
    game: string | undefined
    implementation: string | undefined
    name: string
  }
  srvActive: boolean
  status: "active" | "error" | "pending" | "removing"
  supportsSrv: boolean
  vanityLabel: string
  /** The Cloudflare zone, for its dashboard link. */
  zoneName: string | null
}

/** A web route hostname, and the DNS record Kiln keeps for it, if any. */
export interface WebHostnameOverview {
  /**
   * Whether the person may have Kiln take over its existing record: they
   * may change its routes and own its Cloudflare connection.
   */
  canAdopt: boolean
  /** Whether the person may release it. */
  canManage: boolean
  /** The connection's name, when it's one the person sees. */
  connectionName: string | null
  /**
   * While `external`, the one address record Cloudflare already had, as
   * Kiln last saw it; null when it had none, or several.
   */
  existingRecord: {
    content: string
    id: string
    proxied: boolean
    type: "A" | "AAAA" | "CNAME"
  } | null
  /** Kiln's generated address for an app. */
  generated: boolean
  hostname: string
  id: string
  lastError: string | null
  /** Through Cloudflare's proxy; null when Kiln doesn't know. */
  proxied: boolean | null
  /** Used by a web route, so it goes with the route. */
  routed: boolean
  relayId: string
  relayName: string
  resource:
    | {
        id: string
        kind: "app"
        name: string
      }
    | {
        id: string
        kind: "database"
        name: string
      }
    | {
        brickId: string | undefined
        id: string
        implementation: string | undefined
        kind: "server"
        name: string
      }
  /** What its certificate waits for; null once it has one. */
  certificate: WebHostnameCertificate | null
  /** `manual`: on no connected domain, so its owner points it by hand. */
  status: "active" | "error" | "external" | "manual" | "pending" | "removing"
  /** The Relay address its record points at. */
  target: string | null
  /** Named under a vanity domain. */
  vanity: boolean
  /** The Cloudflare zone, for its dashboard link. */
  zoneName: string | null
}

/**
 * What a web route hostname's certificate waits for, as its Relay's bundled
 * Traefik last said. None waits on a Relay behind another proxy, which
 * keeps its own certificates.
 */
export interface WebHostnameCertificate {
  /**
   * Let's Encrypt refused its Relay's Traefik's account, so a check restarts
   * that Traefik, which registers a new one.
   */
  accountRefused: boolean
  checkedAt: number | null
  dns: "ready" | "missing" | "elsewhere" | "propagating" | "unknown" | null
  deferred: boolean
  retryAt: number | null
  /** Why its Relay's Traefik last failed to get it; null when it didn't say. */
  error: string | null
  /** A check or a request already failed, so the Relay is retrying. */
  failed: boolean
  /** `dns`: its name doesn't resolve yet. */
  waitingFor: "certificate" | "dns"
}

/** What checking a hostname's certificate now found. */
export interface WebCertificateCheck {
  canRestart: boolean
  /** Whether its Relay had Traefik ask Let's Encrypt; its limits may not allow. */
  asked: boolean
  /** What it still waits for; null once it has a certificate. */
  certificate: WebHostnameCertificate | null
  /** Whether its Relay restarted Traefik to ask, for a refused account. */
  restarted: boolean
}

/** A game server's or app's web hostnames, for its network page. */
export interface ResourceWebHostnames {
  /** Whether the person may change its routes. */
  canChange: boolean
  /** Its web route hostnames still waiting on a certificate. */
  certificates: Array<WebHostnameCertificate & { hostname: string }>
  /** The DNS records Kiln keeps for them. */
  hostnames: Array<ResourceWebHostname>
}

/** A web hostname as a game server's or app's network page shows it. */
export interface ResourceWebHostname {
  /** Its existing record can be handed to Kiln by this person. */
  canAdopt: boolean
  canRelease: boolean
  /** The record `canAdopt` would hand over. */
  existingRecord: WebHostnameOverview["existingRecord"]
  generated: boolean
  hostname: string
  id: string
  lastError: string | null
  /** The record `canAdopt` would hand over already points at the Relay. */
  pointsAtRelay: boolean
  /** Through Cloudflare's proxy; null when Kiln doesn't know. */
  proxied: boolean | null
  /** `manual`: under a domain managed elsewhere, so Kiln keeps no record. */
  status: WebHostnameOverview["status"]
}

/** A domain its owner manages elsewhere, as the Domains page lists it. */
export interface ManualDomainOverview {
  domain: string
  /** How many names Kiln holds under it. */
  names: number
  /** Kiln's, which administrators manage. */
  platform: boolean
}

export const refreshCloudflareDomains = createServerFn({
  method: "POST",
}).handler(() => refreshCloudflareDomainsHandler())

export const getRouteDomainSuffixes = createServerFn({ method: "GET" }).handler(
  () => getRouteDomainSuffixesHandler()
)

export const getDomainSettings = createServerFn({ method: "GET" }).handler(() =>
  getDomainSettingsHandler()
)

export const getManualWebHostnames = createServerFn({ method: "GET" }).handler(
  () => getManualWebHostnamesHandler()
)

// POST, so a pasted token travels in the body rather than a URL.
export const discoverCloudflareDomains = createServerFn({ method: "POST" })
  .validator(discoverDomainsInputSchema)
  .handler(({ data }) => discoverCloudflareDomainsHandler(data))

export const saveDomainConnection = createServerFn({ method: "POST" })
  .validator(saveDomainConnectionInputSchema)
  .handler(({ data }) => saveDomainConnectionHandler(data))

export const deleteDomainConnection = createServerFn({ method: "POST" })
  .validator(deleteDomainConnectionInputSchema)
  .handler(({ data }) => deleteDomainConnectionHandler(data))

/**
 * Adds a domain managed elsewhere, and holds the names Relays already route
 * under it for the instances that route them.
 */
export const addManualDomain = createServerFn({ method: "POST" })
  .validator(manualDomainInputSchema)
  .handler(({ data }) => addManualDomainHandler(data))

/** Removes a domain managed elsewhere that no name is under. */
export const removeManualDomain = createServerFn({ method: "POST" })
  .validator(removeManualDomainInputSchema)
  .handler(({ data }) => removeManualDomainHandler(data))

export const resyncDomainAssignments = createServerFn({
  method: "POST",
}).handler(() => resyncDomainAssignmentsHandler())

export const getInstanceDomain = createServerFn({ method: "GET" })
  .validator(instanceDomainInputSchema)
  .handler(({ data }) => getInstanceDomainHandler(data))

export const createInstanceDomain = createServerFn({ method: "POST" })
  .validator(createInstanceDomainInputSchema)
  .handler(({ data }) => createInstanceDomainHandler(data))

export const updateInstanceDomain = createServerFn({ method: "POST" })
  .validator(updateInstanceDomainInputSchema)
  .handler(({ data }) => updateInstanceDomainHandler(data))

export const removeInstanceDomain = createServerFn({ method: "POST" })
  .validator(removeInstanceDomainInputSchema)
  .handler(({ data }) => removeInstanceDomainHandler(data))

/** An instance's web routes, and whether its Relay's proxy serves them. */
export const getWebRoutes = createServerFn({ method: "GET" })
  .validator(resourceWebHostnamesInputSchema)
  .handler(async ({ data }) => {
    const user = await requireEligibleResourceUser()
    return getWebRoutesHandler(
      { person: user, subject: relaySubject({ user }) },
      data
    )
  })

/**
 * Adds one web route to a game server or an App, beside the routes it has
 * once its DNS is held. Answers with its routes and primary address.
 */
export const createWebRoute = createServerFn({ method: "POST" })
  .validator(createWebRouteInputSchema)
  .handler(async ({ data }) =>
    runOperationPromise(addWebRoute, data, {
      user: await requireEligibleResourceUser(),
    })
  )

/** Changes one web route, by its ID, as its edit asks. */
export const saveWebRoute = createServerFn({ method: "POST" })
  .validator(saveWebRouteInputSchema)
  .handler(async ({ data: { id, ...change } }) =>
    runOperationPromise(
      updateWebRoute,
      { ...change, route: { id } },
      { user: await requireEligibleResourceUser() }
    )
  )

/** Turns compression on or off for every web route an instance serves. */
export const compressWebRoutes = createServerFn({ method: "POST" })
  .validator(compressWebRoutesInputSchema)
  .handler(async ({ data }) =>
    runOperationPromise(setWebRoutesCompression, data, {
      user: await requireEligibleResourceUser(),
    })
  )

/** Removes one web route, by its ID. */
export const deleteWebRoute = createServerFn({ method: "POST" })
  .validator(deleteWebRouteInputSchema)
  .handler(async ({ data: { id, ...resource } }) =>
    runOperationPromise(
      removeWebRoute,
      { ...resource, route: { id } },
      { user: await requireEligibleResourceUser() }
    )
  )

/** Makes one of an App's web routes its primary address. */
export const updatePrimaryWebRoute = createServerFn({ method: "POST" })
  .validator(
    z.object({
      appId: appIdSchema,
      relayId: relayIdSchema,
      routeId: relayInstanceWebRouteIdSchema,
    })
  )
  .handler(async ({ data: { routeId, ...app } }) =>
    runOperationPromise(
      setPrimaryWebRoute,
      { ...app, route: { id: routeId } },
      { user: await requireEligibleResourceUser() }
    )
  )

export const getResourceWebHostnames = createServerFn({ method: "GET" })
  .validator(resourceWebHostnamesInputSchema)
  .handler(({ data }) => getResourceWebHostnamesHandler(data))

/** Has the hostname's Relay check its name and certificate again now. */
export const checkWebCertificate = createServerFn({ method: "POST" })
  .validator(checkWebCertificateInputSchema)
  .handler(({ data }) => checkWebCertificateHandler(data))

export const releaseWebHostname = createServerFn({ method: "POST" })
  .validator(releaseWebHostnameInputSchema)
  .handler(({ data }) => releaseWebHostnameHandler(data))

/** Has Kiln take over the record Cloudflare already had for a hostname. */
export const adoptWebHostnameRecord = createServerFn({ method: "POST" })
  .validator(adoptWebHostnameRecordInputSchema)
  .handler(({ data }) => adoptWebHostnameRecordHandler(data))
