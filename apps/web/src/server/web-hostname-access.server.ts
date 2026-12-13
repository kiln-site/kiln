import {
  relayCertificateCheckResultSchema,
  instanceKind,
} from "@workspace/contracts"
import { Effect } from "effect"

import { DomainConfigurationError, HostnameInUseError } from "@/effect/errors"
import { promiseEffect, recoverPromise } from "@/effect/promise"
import { runAppEffect } from "@/effect/runtime"
import {
  listResourceWebHostnamesEffect,
  loadWebHostnameEffect,
  markResourceAddressesRemovingEffect,
  webHostnameProxied,
  type WebHostnameResource,
} from "@/effect/addresses"
import { requireRelayPermission } from "@/lib/access-control"
import type { AuthenticatedUser } from "@/lib/auth-session"
import { dnsKey } from "@/lib/dns-operations"
import { relayRpc } from "@/lib/relay-connection"
import { activeRelay } from "@/lib/relay-registry"
import { exclusive, resourceKey, shared } from "@/operations/lanes"
import {
  asking,
  operation,
  runOperationPromise,
  signedIn,
} from "@/operations/operation"
import { requireEligibleResourceUser } from "@/server/auth"
import {
  databasePublicLocks,
  publishDatabasePublicChange,
  saveDatabaseNamesEffect,
} from "@/server/database-public.server"
import { domainActor } from "@/server/domain-access.server"
import { explainHostnameInUseEffect } from "@/server/domain-resource-access.server"
import type {
  AdoptWebHostnameRecordInput,
  CheckWebCertificateInput,
  ReleaseWebHostnameInput,
  ResourceWebHostnames,
  ResourceWebHostnamesInput,
  WebCertificateCheck,
} from "@/server/domains"
import {
  certificateState,
  pendingWebCertificates,
} from "@/server/web-certificates.server"
import {
  adoptableWebHostnamesEffect,
  adoptExistingWebRecordEffect,
  deleteResourceAddressesEffect,
  generateAppHostnameEffect,
  publishWebHostnameChange,
  reconcileResourceAddressesEffect,
  releaseWebHostnameEffect,
  saveWebRouteHostnamesEffect,
  type WebHostnameProxyChange,
} from "@/server/addresses.server"

// Changing web routes and their hostnames takes one permission, whatever
// kind of instance they belong to. Reading a game server's goes with its
// network; where an App is served is read with the App itself.
function permissionFor(
  resource: Pick<WebHostnameResource, "resourceType">,
  change: boolean
) {
  // A database's one name is its public address.
  if (resource.resourceType === "database") {
    return change
      ? ("database.network.public-port.write" as const)
      : ("database.network.read" as const)
  }
  if (change) return "instance.network.write" as const
  return resource.resourceType === "app"
    ? ("app.read" as const)
    : ("instance.network.read" as const)
}

/**
 * Refuses someone who may not read, or change, an instance's web routes
 * and their hostnames.
 */
export function requireResourcePermission(
  user: AuthenticatedUser,
  resource: WebHostnameResource,
  change: boolean
) {
  return requireRelayPermission({
    ...(resource.resourceType === "app"
      ? { appId: resource.resourceId }
      : resource.resourceType === "database"
        ? { databaseId: resource.resourceId }
        : { instanceId: resource.resourceId }),
    permission: permissionFor(resource, change),
    relayId: resource.relayId,
    user,
  })
}

/** A game server's or app's web hostnames, for its network page. */
export async function getResourceWebHostnamesHandler(
  data: ResourceWebHostnamesInput
): Promise<ResourceWebHostnames> {
  const user = await requireEligibleResourceUser()
  await requireResourcePermission(user, data, false)
  const canChange = await recoverPromise(
    () => requireResourcePermission(user, data, true).then(() => true),
    () => false
  )
  const rows = await runAppEffect(
    "webHostnames.resource",
    listResourceWebHostnamesEffect(data)
  )
  const adoptable = canChange
    ? await runAppEffect(
        "webHostnames.adoptable",
        adoptableWebHostnamesEffect(rows, domainActor(user))
      )
    : new Map<string, boolean>()
  return {
    canChange,
    certificates: pendingWebCertificates(data),
    hostnames: rows.map((row) => ({
      canAdopt: adoptable.has(row.id),
      // An app's generated address no route uses, and any of a database's
      // names: they're its Domains table's alone.
      canRelease:
        canChange &&
        (row.resourceType === "database" || (row.generated && !row.routed)),
      // Only to someone who can take it over: what's at the name otherwise
      // isn't this page's to show.
      existingRecord: adoptable.has(row.id) ? row.existingRecord : null,
      generated: row.generated,
      hostname: row.hostname,
      id: row.id,
      lastError: row.lastError,
      pointsAtRelay: adoptable.get(row.id) ?? false,
      // A name managed elsewhere has no record of Kiln's, proxied or not.
      proxied: row.connectionId === null ? null : webHostnameProxied(row),
      status:
        row.connectionId === null && row.status !== "removing"
          ? "manual"
          : row.status,
    })),
  }
}

// The Relay orders it; holding the resource shared lets a deletion turn it away.
export const checkCertificate = operation<CheckWebCertificateInput>()({
  name: "webHostname.certificate.check",
  doing: "Checking its certificate",
  authorize: ({ input, user }) =>
    signedIn(user).pipe(
      Effect.flatMap((person) =>
        promiseEffect(async () => {
          await requireResourcePermission(person, input, true)
          if (input.action === "restart")
            await requireRelayPermission({
              user: person,
              relayId: input.relayId,
              permission: "relay.configure",
            })
        })
      )
    ),
  locks: ({ input }) => [
    shared(resourceKey(input.resourceType, input.relayId, input.resourceId)),
  ],
  run: ({ input, user, subject }) =>
    promiseEffect(async (): Promise<WebCertificateCheck> => {
      const { asked, pending, restarted } =
        relayCertificateCheckResultSchema.parse(
          await relayRpc(
            await activeRelay(input.relayId),
            "relay.certificates.check",
            {
              action: input.action,
              hostname: input.hostname,
              // The Relay refuses a hostname this resource's routes don't serve.
              owner: {
                id: input.resourceId,
                kind: instanceKind(input.resourceType),
              },
            },
            // Room for Docker to restart Traefik, for a refused account.
            90_000,
            subject
          )
        )
      const canRestart =
        pending?.accountRefused && user
          ? await recoverPromise(
              () =>
                requireRelayPermission({
                  user,
                  relayId: input.relayId,
                  permission: "relay.configure",
                }).then(() => true),
              () => false
            )
          : false
      return {
        asked,
        canRestart,
        certificate: pending ? certificateState(pending) : null,
        restarted,
      }
    }),
})

/** Has the hostname's Relay check it now and ask for its certificate again. */
export async function checkWebCertificateHandler(
  data: CheckWebCertificateInput
): Promise<WebCertificateCheck> {
  return runOperationPromise(checkCertificate, data, {
    user: await requireEligibleResourceUser(),
  })
}

// Releasing a hostname changes its game server's or App's DNS, so it holds
// that `#dns`; one already gone changes nothing.
export const releaseHostname = operation<ReleaseWebHostnameInput>()({
  name: "webHostname.release",
  doing: "Changing its DNS records",
  authorize: ({ input, user }) =>
    signedIn(user).pipe(
      Effect.flatMap((person) =>
        promiseEffect(async () => {
          const row = await runAppEffect(
            "webHostnames.load",
            loadWebHostnameEffect(input.id)
          )
          if (row) await requireResourcePermission(person, row, true)
          return row
        })
      )
    ),
  // A database's name is one of the names its Relay may have, which change
  // as its Domains table changes them.
  locks: ({ context: row }) =>
    !row
      ? []
      : row.resourceType === "database"
        ? databasePublicLocks({
            databaseId: row.resourceId,
            relayId: row.relayId,
          })
        : [exclusive(dnsKey(row))],
  run: ({ context: row, subject, user }) =>
    Effect.gen(function* () {
      if (!row) return
      if (row.resourceType === "database") {
        const scope = { databaseId: row.resourceId, relayId: row.relayId }
        const rest = (yield* listResourceWebHostnamesEffect(row))
          .filter((name) => name.status !== "removing" && name.id !== row.id)
          .map((name) => name.hostname)
        yield* saveDatabaseNamesEffect(
          scope,
          { hostnames: rest },
          yield* asking({ subject, user })
        )
        yield* publishDatabasePublicChange(scope)
        return
      }
      yield* releaseWebHostnameEffect(row)
      publishWebHostnameChange([row.relayId])
    }),
  audit: ({ context: row }) =>
    row
      ? {
          id: row.resourceId,
          kind: row.resourceType,
          relayId: row.relayId,
        }
      : null,
})

/** Deletes a hostname's record, such as an app's generated address. */
export async function releaseWebHostnameHandler(data: ReleaseWebHostnameInput) {
  // Signed in before the lookup, so an ID's existence isn't revealed.
  return runOperationPromise(releaseHostname, data, {
    user: await requireEligibleResourceUser(),
  })
}

// Taking over a record changes its game server's or App's DNS, so it holds
// that `#dns`. It also takes owning the domain's Cloudflare connection,
// which the change checks.
const adoptRecord = operation<AdoptWebHostnameRecordInput>()({
  name: "webHostname.adopt",
  doing: "Taking over its DNS record",
  authorize: ({ input, user }) =>
    signedIn(user).pipe(
      Effect.flatMap((person) =>
        Effect.gen(function* () {
          const row = yield* loadWebHostnameEffect(input.id)
          if (!row) {
            return yield* DomainConfigurationError.make({
              message: "This hostname no longer exists",
            })
          }
          yield* promiseEffect(() =>
            requireResourcePermission(person, row, true)
          )
          return { actor: domainActor(person), row }
        })
      )
    ),
  locks: ({ context: { row } }) => [exclusive(dnsKey(row))],
  run: ({ context: { actor, row }, input }) =>
    adoptExistingWebRecordEffect(row, {
      actor,
      record: input.record,
    }).pipe(
      Effect.map((after) => ({
        lastError: after?.lastError ?? null,
        status: after?.status ?? null,
      }))
    ),
  audit: ({ context: { row } }) => ({
    id: row.resourceId,
    kind: row.resourceType,
    relayId: row.relayId,
  }),
})

/**
 * Lets Kiln manage the record Cloudflare already had under a hostname: it
 * points it at the Relay, and deletes it with the route.
 */
export async function adoptWebHostnameRecordHandler(
  data: AdoptWebHostnameRecordInput
) {
  // Signed in before the lookup, so an ID's existence isn't revealed.
  return runOperationPromise(adoptRecord, data, {
    user: await requireEligibleResourceUser(),
  })
}

/**
 * Saves a resource's web routes with `save`, holding the hostnames they use
 * first so no other game server or app takes them meanwhile. Refuses
 * hostnames the resource may not take, naming the game server or app that
 * holds one when the person can see it, and lets go of its claims if the
 * save fails. Hostnames the routes stop using are marked for removal.
 */
export async function saveClaimingWebRouteHostnames<T>(
  user: AuthenticatedUser,
  resource: WebHostnameResource,
  hostnames: ReadonlyArray<string>,
  save: () => Promise<T>,
  proxy: ReadonlyArray<WebHostnameProxyChange> = [],
  proxyKeptOnly: ReadonlyArray<string> = []
): Promise<T> {
  return runAppEffect(
    "webHostnames.claimAndSave",
    saveWebRouteHostnamesEffect(
      { actor: domainActor(user), hostnames, proxy, proxyKeptOnly, resource },
      promiseEffect(save)
    ).pipe(
      // The save's own failure passes through as it was thrown.
      Effect.catchIf(
        (error): error is HostnameInUseError =>
          error instanceof HostnameInUseError,
        (error) => explainHostnameInUseEffect(user, error)
      )
    )
  )
}

/**
 * Brings a resource's DNS records in line with the web routes just saved.
 * Never fails the save: a hostname Kiln can't manage shows why on its row,
 * and the DNS worker retries it.
 */
export async function syncWebRouteHostnames(
  resource: WebHostnameResource
): Promise<void> {
  const changed = await runAppEffect(
    "webHostnames.sync",
    reconcileResourceAddressesEffect(resource).pipe(
      Effect.catch((cause) =>
        Effect.sync(() => {
          console.warn(
            `[Kiln Domains] Web routes for ${resource.resourceType} ${resource.resourceId} were saved, but their DNS records could not be synced yet:`,
            cause
          )
          return true
        })
      )
    )
  )
  if (changed) publishWebHostnameChange([resource.relayId])
}

/** Gives a new app its address, when a vanity domain applies. */
export async function generateAppHostnameBestEffort(
  resource: WebHostnameResource
): Promise<void> {
  const hostname = await runAppEffect(
    "webHostnames.generate",
    generateAppHostnameEffect(resource).pipe(
      Effect.catch((cause) =>
        Effect.sync(() => {
          console.warn(
            `[Kiln Domains] App ${resource.resourceId} was created, but its address could not be generated:`,
            cause
          )
          return null
        })
      )
    )
  )
  if (hostname) publishWebHostnameChange([resource.relayId])
}

/** Deletes the records a deleted App or game server had. */
export async function deleteResourceAddressesBestEffort(
  resource: WebHostnameResource
): Promise<void> {
  // Marked for certain first: a delete that fails after, or is turned away
  // before it starts, is the DNS worker's to finish, not lost with the
  // resource.
  await runAppEffect(
    "addresses.markResourceRemoving",
    markResourceAddressesRemovingEffect(resource)
  )
  const removed = await runAppEffect(
    "addresses.deleteResource",
    deleteResourceAddressesEffect(resource).pipe(
      Effect.catch((cause) =>
        Effect.sync(() => {
          console.warn(
            `[Kiln Domains] Could not delete every DNS record for ${resource.resourceType} ${resource.resourceId}:`,
            cause
          )
          return 1
        })
      )
    )
  )
  if (removed > 0) publishWebHostnameChange([resource.relayId])
}
