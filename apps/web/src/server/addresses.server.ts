import { randomUUID } from "node:crypto"

import type { RelayInstance, RelaySnapshot } from "@workspace/contracts"
import {
  relayInstanceSchema,
  relaySnapshotSchema,
  instanceKind,
} from "@workspace/contracts"
import { logException } from "@workspace/telemetry"
import { Clock, Effect, Result } from "effect"
import { z } from "zod"

import {
  cloudflareAddressRecord,
  cloudflareHostnameAvailableEffect,
  createCloudflareSrvRecordEffect,
  createCloudflareWebRecordEffect,
  deleteCloudflareRecordEffect,
  isCloudflareAddressRecordType,
  kilnRecordComment,
  listCloudflareRecordsEffect,
  listCloudflareZonesEffect,
  replaceCloudflareWebRecordEffect,
  updateCloudflareSrvRecordEffect,
  updateCloudflareWebRecordEffect,
  type CloudflareAddressRecordType,
} from "@/effect/cloudflare-api"
import {
  activateAddressEffect,
  addressHostnames,
  adoptWebHostnameRecordEffect,
  beginInstanceDomainRenameEffect,
  clearAddressErrorEffect,
  clearAddressRecordEffect,
  clearAddressRecordsEffect,
  clearAddressSrvEffect,
  deferAddressesEffect,
  deleteAddressEffect,
  deleteRelayAddressesEffect,
  finishInstanceDomainRenameEffect,
  insertGameAddressEffect,
  insertWebHostnameEffect,
  settleManualAddressEffect,
  listAddressesEffect,
  listDueAddressResourcesEffect,
  keptRecordProxied,
  listResourceAddressesEffect,
  listActiveGameAddressesEffect,
  loadAddressEffect,
  listInstanceGameAddressesEffect,
  loadInstanceDomainOptOutEffect,
  markAddressesRemovingEffect,
  markRelayAddressesRemovingEffect,
  markResourceAddressesRemovingEffect,
  markWebHostnameExternalEffect,
  reassignAddressesEffect,
  recordAddressErrorEffect,
  renameTakingNameEffect,
  reserveGameAddressEffect,
  reviveWebHostnamesEffect,
  saveAddressRecordEffect,
  setAddressPendingEffect,
  setInstanceDomainOptOutEffect,
  setInstanceDomainPrimaryEffect,
  setWebHostnamesProxiedEffect,
  setWebHostnamesRoutedEffect,
  stopGameAddressEffect,
  type Address,
  vanityLabelOf,
  type ExistingWebRecord,
  type GameEndpoint,
  type WebHostnameResource,
} from "@/effect/addresses"
import { Database } from "@/effect/database"
import {
  loadPrimaryTunnelNamesEffect,
  primaryIsTunnelNameEffect,
} from "@/effect/primary-addresses"
import {
  anyDomainConnectionEffect,
  listDomainConnectionsEffect,
  listManualDomainsEffect,
  tunnelDomainOverEffect,
  listUsableVanityDomainsEffect,
  loadDomainConnectionCredentialEffect,
  loadDomainConnectionEffect,
  loadManagedDomainEffect,
  type ManualDomain,
  updateDomainConnectionZonesEffect,
  type DomainConnection,
  type ManagedDomain,
} from "@/effect/domains"
import {
  DomainConfigurationError,
  ExternalServiceError,
  HostnameInUseError,
  InvalidRequestError,
  ResourceNotFoundError,
  StateConflictError,
} from "@/effect/errors"
import {
  canonicalHostname,
  loadClaimedLabelsEffect,
  loadHostnameHolderEffect,
  sameOwner,
} from "@/effect/hostname-claims"
import { promiseEffect } from "@/effect/promise"
import { runAppEffect } from "@/effect/runtime"
import { requireRelayPermission } from "@/lib/access-control"
import type { AuthenticatedUser } from "@/lib/auth-session"
import {
  invalidateCached,
  readThroughCache,
  type CachePolicy,
} from "@/lib/cache"
import { dnsKey, withDnsChange } from "@/lib/dns-operations"
import {
  domainHasActiveSrvRecord,
  hostPortAddress,
  managedDomainConnectAddress,
  managedDomainEndpointMatches,
} from "@/lib/domain-address"
import { publishDomainChange } from "@/lib/domain-realtime.server"
import { domainInZone } from "@/lib/domain-schemas"
import { publishRealtimeChange } from "@/lib/realtime-source.server"
import { relayJsonEffect } from "@/lib/relay-client"
import { relayConnectionSnapshot } from "@/lib/relay-connection"
import type { FleetRelayInstance } from "@/lib/relay-fleet"
import type { PersistedRelay } from "@/lib/relay-registry"
import { releaseWebCertificatesEffect } from "@/lib/web-certificates.server"
import { activeRelay } from "@/lib/relay-registry"
import { exclusive } from "@/operations/lanes"
import {
  operation,
  runOperationPromise,
  signedIn,
} from "@/operations/operation"
import { requireEligibleResourceUser } from "@/server/auth"
import {
  chooseVanityDomainEffect,
  domainActor,
  loadResourceOwnerIdEffect,
  ownsVanityDomain,
  vanityDomainUsable,
  type DomainActor,
} from "@/server/domain-access.server"
import { explainHostnameInUseEffect } from "@/server/domain-resource-access.server"
import type {
  CreateInstanceDomainInput,
  InstanceDomainInput,
  InstanceDomainOverview,
  RemoveInstanceDomainInput,
  UpdateInstanceDomainInput,
} from "@/server/domains"
import { vanityLabelAllowed } from "@/server/reserved-names"
import {
  generateVanityCandidates,
  managedDomainSrvConfiguration,
} from "@/server/vanity-names"

// Every hostname an instance holds is an address, and they all work the
// same way here: one row, one address record in Cloudflare, brought in line
// by one reconcile. What a name is used for is the only difference. Through
// Traefik for web routes, its record points at the Relay and may sit behind
// Cloudflare's proxy. Straight to a game server's game port, it points at
// the server's public host, never proxied, with an SRV record when the game
// looks one up. One name can be used both ways: its record is then the game
// port's, and the Relay's Traefik answers web traffic on that same host.

type DomainInstance = RelayInstance & { relayId: string }

const instanceOwner = (server: {
  readonly instanceId: string
  readonly relayId: string
}): WebHostnameResource => ({
  relayId: server.relayId,
  resourceId: server.instanceId,
  resourceType: "instance",
})

const managedDomainAddressCachePolicy: CachePolicy = {
  key: "domains:assignments:active-addresses",
  name: "Managed domain addresses",
  ttlMs: 30_000,
}
// By `<relay>:<instance>`, each game server's active domain address, and by
// `tunnel:<instance>`, the tunnel name that is its primary.
const managedDomainAddressMapSchema = z.record(
  z.string(),
  z.object({
    address: z.string(),
    publicHost: z.string().optional(),
    publicPort: z.number().int().min(1).max(65_535).optional(),
  })
)
export const invalidateManagedDomainAddressesEffect = invalidateCached(
  managedDomainAddressCachePolicy
)

export async function getInstanceDomainHandler(data: InstanceDomainInput) {
  const user = await requireEligibleResourceUser()
  await requireRelayPermission({
    instanceId: data.instanceId,
    permission: "instance.network.read",
    relayId: data.relayId,
    user,
  })
  const [assignments, { choice, vanityDomains }] = await Promise.all([
    runAppEffect(
      "domains.assignments.instance",
      listInstanceGameAddressesEffect(data.relayId, data.instanceId)
    ),
    runAppEffect(
      "domains.instance.vanityDomains",
      Effect.gen(function* () {
        const ownerId = yield* loadResourceOwnerIdEffect(instanceOwner(data))
        return {
          choice: yield* chooseVanityDomainEffect(ownerId),
          vanityDomains: yield* joinVanityDomainsEffect(data, user),
        }
      })
    ),
  ])
  const primary = assignments[0]
  return {
    assignment: primary ? assignmentOverview(primary) : null,
    managedDomain: choice?.domain ?? null,
    /** The vanity domains the person may give it an address under. */
    vanityDomains,
  }
}

/**
 * The vanity domains a person may give a game server a join address under:
 * its owner's, their own, and Kiln's, Kiln's last. The first is the one a
 * name left out goes under.
 */
export const joinVanityDomainsEffect = Effect.fn(
  "domains.instance.vanityDomains"
)(function* (
  scope: { instanceId: string; relayId: string },
  user: AuthenticatedUser
) {
  const actor = domainActor(user)
  const ownerId = yield* loadResourceOwnerIdEffect(instanceOwner(scope))
  const [owners, own] = yield* Effect.all(
    [
      listUsableVanityDomainsEffect(ownerId),
      listUsableVanityDomainsEffect(actor.id),
    ],
    { concurrency: 2 }
  )
  const usable = new Map<string, { domain: string; platform: boolean }>()
  for (const domain of [...owners, ...own]) {
    if (domain.enabled && vanityDomainUsable(domain, ownerId, actor)) {
      usable.set(domain.domain, {
        domain: domain.domain,
        platform: domain.ownerId === null,
      })
    }
  }
  return [...usable.values()].sort(
    (left, right) =>
      Number(left.platform) - Number(right.platform) ||
      left.domain.localeCompare(right.domain)
  )
})

// Changing an instance's addresses holds its DNS, so two changes to them
// never interleave, and deleting it turns them away.
const instanceDns = (scope: { instanceId: string; relayId: string }) =>
  exclusive(dnsKey(instanceOwner(scope)))
const changingDomains = "Changing this game server's domains"

/**
 * Points a new address at a game server. Its first becomes its connect
 * address; later ones do when `primary` is set. Needs the game server's
 * network, and a vanity domain it may use: its owner's, the platform's, or
 * the person's own.
 */
export const addInstanceDomain = operation<CreateInstanceDomainInput>()({
  name: "domain.add",
  doing: changingDomains,
  authorize: ({ input, user }) =>
    signedIn(user).pipe(
      Effect.flatMap((person) =>
        promiseEffect(() =>
          loadWritableInstanceFor(person, input.relayId, input.instanceId)
        )
      )
    ),
  locks: ({ input }) => [instanceDns(input)],
  run: ({ context: instance, input, user }) =>
    Effect.gen(function* () {
      const person = yield* signedIn(user)
      const created = yield* createGameAddressEffect(
        { ...instance, relayId: input.relayId },
        input,
        domainActor(person)
      ).pipe(
        Effect.catchTag("HostnameInUseError", (error) =>
          explainHostnameInUseEffect(person, error)
        )
      )
      // Adding an address undoes a removal.
      yield* setInstanceDomainOptOutEffect(
        input.relayId,
        input.instanceId,
        false
      )
      return created
    }),
  audit: ({ input }) => ({
    id: input.instanceId,
    kind: "instance",
    relayId: input.relayId,
  }),
  // A failed create still leaves a failed row behind.
  publish: ({ input }) =>
    publishDomainChange({
      instanceId: input.instanceId,
      relayId: input.relayId,
    }),
})

export async function createInstanceDomainHandler(
  data: CreateInstanceDomainInput
) {
  const user = await requireEligibleResourceUser()
  return runOperationPromise(addInstanceDomain, data, { user })
}

// The game server an address points at, once the person may change it.
const loadDomainScope = (user: AuthenticatedUser | null, id: string) =>
  Effect.gen(function* () {
    const person = yield* signedIn(user)
    const row = yield* loadAddressEffect(id)
    if (!row?.game) return null
    yield* promiseEffect(() =>
      requireRelayPermission({
        instanceId: row.resourceId,
        permission: "instance.network.write",
        relayId: row.relayId,
        user: person,
      })
    )
    return { instanceId: row.resourceId, person, relayId: row.relayId }
  })

export const renameInstanceDomain = operation<UpdateInstanceDomainInput>()({
  name: "domain.rename",
  doing: changingDomains,
  authorize: ({ input, user }) =>
    Effect.gen(function* () {
      const scope = yield* loadDomainScope(user, input.id)
      if (!scope) {
        return yield* ResourceNotFoundError.make({
          message: "Domain not found",
          resource: "domain",
        })
      }
      const instance = yield* promiseEffect(() =>
        loadWritableInstanceFor(scope.person, scope.relayId, scope.instanceId)
      )
      return { ...scope, instance }
    }),
  locks: ({ context }) => [instanceDns(context)],
  run: ({ context, input }) =>
    updateGameAddressEffect(
      { ...context.instance, relayId: context.relayId },
      input,
      domainActor(context.person)
    ).pipe(
      Effect.catchTag("HostnameInUseError", (error) =>
        explainHostnameInUseEffect(context.person, error)
      )
    ),
  audit: ({ context }) => ({
    id: context.instanceId,
    kind: "instance",
    relayId: context.relayId,
  }),
  // A failed rename can still clear leftover records.
  publish: ({ context }) => publishDomainChange(context),
})

export async function updateInstanceDomainHandler(
  data: UpdateInstanceDomainInput
) {
  // Signed in before the lookup, so an ID's existence isn't revealed.
  const user = await requireEligibleResourceUser()
  return runOperationPromise(renameInstanceDomain, data, { user })
}

/**
 * Removes one address. Removing a game server's last keeps it removed:
 * starts, port changes, and Sync skip the server until one is added again.
 */
export const removeInstanceDomain = operation<RemoveInstanceDomainInput>()({
  name: "domain.remove",
  doing: changingDomains,
  authorize: ({ input, user }) => loadDomainScope(user, input.id),
  locks: ({ context }) => (context ? [instanceDns(context)] : []),
  run: ({ context, input }) =>
    context
      ? removeInstanceDomainEffect(
          context.relayId,
          context.instanceId,
          input.id
        )
      : Effect.void,
  audit: ({ context }) =>
    context
      ? { id: context.instanceId, kind: "instance", relayId: context.relayId }
      : null,
  // A failed removal still changes the row.
  publish: ({ context }) => {
    if (context) publishDomainChange(context)
  },
})

export async function removeInstanceDomainHandler(
  data: RemoveInstanceDomainInput
) {
  // Signed in before the lookup, so an ID's existence isn't revealed.
  const user = await requireEligibleResourceUser()
  await runOperationPromise(removeInstanceDomain, data, { user })
}

export async function provisionInstanceDomainBestEffort(
  instance: RelayInstance,
  relayId: string
): Promise<void> {
  const changed = await runAppEffect(
    "domains.instance.provision",
    provisionInstanceDomainEffect({ ...instance, relayId }).pipe(
      Effect.catch((cause) =>
        Effect.sync(() => {
          console.warn(
            `[Kiln Domains] Server ${instance.id} was provisioned, but its vanity address could not be created:`,
            cause
          )
          return false
        })
      )
    )
  )
  if (changed) publishDomainChange({ instanceId: instance.id, relayId })
}

export async function provisionInstanceDomain(
  instance: RelayInstance,
  relayId: string
): Promise<void> {
  const changed = await runAppEffect(
    "domains.instance.provision",
    provisionInstanceDomainEffect({ ...instance, relayId })
  )
  if (changed) publishDomainChange({ instanceId: instance.id, relayId })
}

export const applyManagedDomainAddressesEffect = Effect.fn(
  "domains.assignments.apply"
)(function* (instances: Array<FleetRelayInstance>) {
  if (instances.length === 0) return instances
  const addresses = yield* loadManagedDomainAddressesEffect()
  return instances.map((instance) => ({
    ...instance,
    connectAddress: managedAddressForInstance(addresses, instance),
  }))
})

export const loadManagedDomainAddressesEffect = Effect.fn(
  "domains.assignments.cachedAddresses"
)(function* () {
  return yield* readThroughCache({
    decode: managedDomainAddressMapSchema.parse,
    load: Effect.all(
      [
        listActiveGameAddressesEffect(),
        loadPrimaryTunnelNamesEffect("instance"),
      ],
      { concurrency: 2 }
    ).pipe(
      Effect.map(([assignments, tunnelNames]) => {
        const addresses: z.infer<typeof managedDomainAddressMapSchema> = {}
        for (const { instanceId, name } of tunnelNames) {
          addresses[tunnelAddressKey(instanceId)] = { address: name }
        }
        // Primaries come first, so a game server advertises its primary,
        // or another active address while the primary is failing.
        for (const assignment of assignments) {
          const key = assignmentKey(assignment.relayId, assignment.resourceId)
          addresses[key] ??= {
            address: managedDomainConnectAddress(assignment),
            publicHost: assignment.target ?? "",
            publicPort: assignment.publicPort ?? 0,
          }
        }
        return addresses
      })
    ),
    policy: managedDomainAddressCachePolicy,
  })
})

// A token's zones are remembered when it's saved. A hostname in none of them
// lists them again, at most this often per connection, in case a zone was
// added to the token since.
const zoneRefreshIntervalMs = 60_000

/** What the Relay reports for web DNS, before the connection fallback. */
export function reportedWebDnsTarget(snapshot: RelaySnapshot | null) {
  const host = snapshot?.relay?.publicHost
  if (host) return { host, source: "relay" as const }
  const gameHost = snapshot?.instances.find(
    (instance) => instance.publicHost
  )?.publicHost
  return gameHost ? { host: gameHost, source: "instance" as const } : null
}

/**
 * The public address a Relay's web routes are served at, as it reports it,
 * or its game servers' address, or the address Hearth reaches it at.
 */
export const relayPublicHostEffect = Effect.fn("addresses.relayHost")(
  function* (relayId: string) {
    const reported = reportedWebDnsTarget(relayConnectionSnapshot(relayId))
    if (reported) return reported.host
    const relay = yield* promiseEffect(() => activeRelay(relayId)).pipe(
      Effect.mapError(() =>
        DomainConfigurationError.make({
          message: "The Relay hasn't reported a public address yet",
        })
      )
    )
    return relay.hostname
  }
)

/** Where a game server is reached, as its Relay reports it. */
function endpointOf(
  instance:
    | Pick<
        RelayInstance,
        | "brickPrimaryPortProtocol"
        | "brickSupportsSrv"
        | "brickType"
        | "game"
        | "publicHost"
        | "publicPort"
      >
    | null
    | undefined
): GameEndpoint | null {
  return instance?.publicHost && instance.publicPort
    ? {
        publicHost: instance.publicHost,
        publicPort: instance.publicPort,
        srv: managedDomainSrvConfiguration(instance),
      }
    : null
}

/** What reconciling a hostname is told about where its instance is. */
interface ReconcileContext {
  /**
   * Where its game server is reached now, for a game server's address;
   * null while its Relay is away, when an address keeps what Kiln recorded.
   */
  endpoint: GameEndpoint | null
  /**
   * Why its Relay serves no websites, or isn't known to; null when it may.
   * Asked for once.
   */
  cantServe: Effect.Effect<string | null>
  /** Where the Relay answers web traffic. Asked for once. */
  relayHost: Effect.Effect<string, DomainConfigurationError>
  /**
   * Asks Cloudflare about records that look in step, as Sync does, so one
   * deleted there is made again.
   */
  verify: boolean
}

const unasked = "its Relay couldn't be asked whether it can serve websites"

function contextFor(
  resource: WebHostnameResource,
  options: { endpoint?: GameEndpoint | null; verify?: boolean } = {}
): ReconcileContext {
  let host: Result.Result<string, DomainConfigurationError> | undefined
  let cant: string | null | undefined
  return {
    cantServe: Effect.suspend(() =>
      cant !== undefined
        ? Effect.succeed(cant)
        : promiseEffect(async () => {
            const { relayWebCapability } =
              await import("@/lib/relay-web.server")
            const { answered, cant } = await relayWebCapability(
              await activeRelay(resource.relayId)
            )
            return answered ? cant : unasked
          }).pipe(
            Effect.orElseSucceed(() => unasked),
            Effect.tap((found) =>
              Effect.sync(() => {
                cant = found
              })
            )
          )
    ),
    endpoint:
      options.endpoint !== undefined
        ? options.endpoint
        : resource.resourceType === "instance"
          ? endpointOf(
              relayConnectionSnapshot(resource.relayId)?.instances.find(
                (instance) => instance.id === resource.resourceId
              )
            )
          : null,
    relayHost: Effect.suspend(() =>
      host
        ? Effect.succeed(host)
        : Effect.result(relayPublicHostEffect(resource.relayId)).pipe(
            Effect.tap((found) =>
              Effect.sync(() => {
                host = found
              })
            )
          )
    ).pipe(
      Effect.flatMap((found) =>
        Result.isSuccess(found)
          ? Effect.succeed(found.success)
          : Effect.fail(found.failure)
      )
    ),
    verify: options.verify ?? false,
  }
}

/** Where a hostname's record should point, and what goes with it. */
interface Desired {
  port: number | null
  proxied: boolean
  srv: GameEndpoint["srv"]
  target: string
}

const srvOf = (row: Address): GameEndpoint["srv"] =>
  row.supportsSrv && row.srvService && row.srvProtocol
    ? { protocol: row.srvProtocol, service: row.srvService }
    : null

// In step: its records are where Kiln last put them, and that is still
// where they belong.
function inStep(row: Address, desired: Desired): boolean {
  if (
    row.status !== "active" ||
    !row.recordId ||
    row.target !== desired.target ||
    row.recordType !==
      cloudflareAddressRecord(row.hostname, desired.target).type
  ) {
    return false
  }
  if (!row.game) return row.srvRecordId === null
  const srv = srvOf(row)
  return (
    row.publicPort === desired.port &&
    (desired.srv
      ? row.srvRecordId !== null &&
        srv?.service === desired.srv.service &&
        srv.protocol === desired.srv.protocol
      : srv === null && row.srvRecordId === null)
  )
}

/**
 * Brings Cloudflare in line with one hostname, whatever it is used for.
 * One marked for removal has its records deleted and is forgotten. A rename
 * under way finishes first. Then its address record is made, or pointed
 * where it belongs: at its game server's public host for a game server's
 * address, never proxied, with the SRV record the game looks up; at the
 * Relay otherwise, proxied or not as its routes ask, with no SRV record. A
 * name Cloudflare already has someone else's record for is left alone; a
 * record Kiln made but never heard back about is taken up again. One that
 * looks in step is left alone too, unless `verify` asks Cloudflare. A
 * failure shows on its row, for the DNS worker to retry, and fails this.
 * Reports whether it had work to do.
 */
const reconcileAddressEffect = Effect.fn("addresses.reconcile")(function* (
  listed: Address,
  context: ReconcileContext
) {
  if (listed.status === "removing") {
    yield* removeAddressEffect(listed)
    return true
  }
  // A name under a domain managed elsewhere has no records of Kiln's: its
  // owner points it at the Relay, and holding it is all there is to do.
  if (listed.connectionId === null) {
    if (listed.status === "active" && !listed.lastError) return false
    yield* settleManualAddressEffect(listed.id)
    return true
  }
  let row = listed
  if (row.next) {
    yield* applyRenameEffect(row)
    const renamed = yield* loadAddressEffect(row.id)
    if (!renamed) return true
    row = renamed
  }
  const worked = row !== listed
  if (!row.game) {
    // Claimed by a save that failed: held, without a record, until a save
    // says the routes use it.
    if (!row.routed && !row.generated && !row.recordId && !row.srvRecordId) {
      return worked
    }
    // The name a rename is moving an address of its instance to: that
    // address's record is about to be there.
    if (!row.recordId && (yield* renameTakingNameEffect(row))) return worked
  }
  const desired = yield* desiredEffect(row, context)
  if (!context.verify && inStep(row, desired)) {
    // With its Relay away, what failed may be a change only its Relay can
    // tell again: its error stays until then.
    if (!row.lastError || (row.game && !context.endpoint)) return worked
    yield* clearAddressErrorEffect(row.id)
    return true
  }
  // Visitors stay where they're served: a name that moved to a Relay certain
  // not to serve it, or that can't be asked, keeps its record until that Relay
  // can, which the DNS worker looks for.
  if (
    !row.game &&
    row.recordId &&
    row.target !== null &&
    row.target !== desired.target
  ) {
    const cant = yield* context.cantServe
    if (cant) {
      yield* recordAddressErrorEffect(
        row.id,
        `Still points at ${row.target}: ${cant}`
      )
      return true
    }
  }
  yield* syncRecordsEffect(row, desired).pipe(
    Effect.tapError((error) =>
      recordAddressErrorEffect(row.id, error.message).pipe(Effect.ignore)
    )
  )
  return true
})

/** The connection that writes an address's records; none for a name managed elsewhere. */
const connectionOf = (row: Address) =>
  row.connectionId === null
    ? Effect.fail(
        domainFailure(
          `${row.hostname} is managed elsewhere: Kiln keeps no records for it`
        )
      )
    : Effect.succeed(row.connectionId)

const desiredEffect = Effect.fnUntraced(function* (
  row: Address,
  context: ReconcileContext
) {
  if (row.game) {
    const endpoint = context.endpoint
    const target = endpoint?.publicHost ?? row.target
    const port = endpoint?.publicPort ?? row.publicPort
    if (!target || !port) {
      const failure = domainFailure(
        "The Relay did not report a public endpoint"
      )
      yield* recordAddressErrorEffect(row.id, failure.message)
      return yield* Effect.fail(failure)
    }
    return {
      port,
      proxied: false,
      srv: endpoint ? endpoint.srv : srvOf(row),
      target,
    } satisfies Desired
  }
  const host = yield* Effect.result(context.relayHost)
  if (Result.isFailure(host)) {
    // Shown on one still waiting for a record, until the Relay reports in.
    if (row.status !== "active") {
      yield* recordAddressErrorEffect(row.id, host.failure.message)
    }
    return yield* Effect.fail(host.failure)
  }
  return {
    port: null,
    proxied: row.proxied,
    srv: null,
    target: host.success,
  } satisfies Desired
})

// During an approved transfer, only reconnect a unique, uncommented
// copy of a record Kiln managed. A sync against the old zone may have
// failed or be pending. Its record ID and last written target still stand.
// Leave unmarked copies being removed or renamed alone.
export const copiedAddressRecordsEffect = Effect.fn("addresses.copiedRecords")(
  function* (apiToken: string, row: Address & { destination: string }) {
    const none = { copyId: null, srvCopyId: null }
    if (
      row.status === "external" ||
      row.status === "removing" ||
      !row.recordId ||
      !row.target ||
      !row.recordType ||
      row.next
    )
      return none
    const list = (name: string) =>
      listCloudflareRecordsEffect(apiToken, row.destination, name)
    const records = yield* list(row.hostname)
    const addresses = records.filter((item) =>
      isCloudflareAddressRecordType(item.type)
    )
    const [copy] = addresses
    const copyId =
      addresses.length === 1 &&
      copy?.name === row.hostname &&
      !copy.comment &&
      copy.type === row.recordType &&
      copy.content === row.target &&
      copy.proxied === row.proxied
        ? copy.id
        : null
    // A zone import can include the SRV without the address or vice versa.
    const srv = srvOf(row)
    if (!row.srvRecordId || !srv || !row.publicPort)
      return { copyId, srvCopyId: null }
    const expected = srvRecordInput(
      row.hostname,
      row.publicPort,
      srv,
      row.recordType === "CNAME" ? row.target : row.hostname
    )
    const services = (yield* list(expected.name)).filter(
      (item) => item.type === "SRV"
    )
    const [service] = services
    const matches =
      services.length === 1 &&
      service?.name === expected.name &&
      !service.comment &&
      z
        .object({
          port: z.literal(expected.port),
          priority: z.literal(expected.priority),
          weight: z.literal(expected.weight),
          target: z.literal(expected.target),
        })
        .safeParse(service.data).success
    return { copyId, srvCopyId: matches ? service.id : null }
  }
)

const syncRecordsEffect = Effect.fnUntraced(function* (
  row: Address,
  desired: Desired
) {
  const zoneId = yield* zoneOfEffect(row)
  const { apiToken, zones } = yield* loadDomainConnectionCredentialEffect(
    yield* connectionOf(row)
  )
  const comment = recordComment(row)
  const marker = recordMarker(row)
  const record = {
    ...cloudflareAddressRecord(row.hostname, desired.target),
    proxied: desired.proxied,
  }
  // Null when the record is gone from Cloudflare.
  const pointAt = (recordId: string, recordType: string | null) =>
    recordType === record.type
      ? updateCloudflareWebRecordEffect(
          apiToken,
          zoneId,
          recordId,
          record,
          comment
        )
      : replaceCloudflareWebRecordEffect(
          apiToken,
          zoneId,
          recordId,
          record,
          comment
        )
  let addressRecordId: string | null = null
  let made = false
  if (row.recordId) {
    const updated = yield* pointAt(row.recordId, row.recordType)
    // Deleted in Cloudflare meanwhile: make it again below. Any other
    // failure keeps the record Kiln made, to retry.
    if (updated) addressRecordId = updated.id
    else yield* clearAddressRecordEffect(row.id)
  }
  if (!addressRecordId) {
    const existing = yield* listCloudflareRecordsEffect(
      apiToken,
      zoneId,
      row.hostname
    )
    // Made by an attempt that stopped before it saved the record's ID.
    const lost = existing.find((found) => found.comment?.includes(marker))
    if (lost) {
      addressRecordId = (yield* pointAt(lost.id, lost.type))?.id ?? null
    } else if (
      holdsName(
        existing,
        record.type,
        zones.some(
          (zone) =>
            zone.id === zoneId &&
            zone.name.toLowerCase() === row.hostname.toLowerCase()
        )
      )
    ) {
      // Players can't be sent to a record Kiln doesn't keep, and nothing on
      // a game server's page takes one over, so its address fails instead.
      if (row.game) {
        return yield* domainFailure(
          `Cloudflare already has a record for ${row.hostname} that Kiln didn't make`
        )
      }
      return yield* markWebHostnameExternalEffect(
        row.id,
        externalRecordMessage(row),
        existingWebRecord(existing)
      )
    }
    if (!addressRecordId) {
      addressRecordId = (yield* createCloudflareWebRecordEffect(
        apiToken,
        zoneId,
        record,
        comment
      )).id
      made = true
    }
  }
  // Its record is kept as soon as there is one, so an attempt cut short
  // finds it again. Where it points is kept only once the SRV record
  // follows: until then the address isn't in step, and is tried again.
  const kept = yield* saveAddressRecordEffect({
    id: row.id,
    recordId: addressRecordId,
    recordType: record.type,
  })
  if (!kept) {
    // Let go while Cloudflare made it, as removing its connection or Relay
    // does: nothing would delete it later.
    if (made) {
      yield* deleteCloudflareRecordEffect(apiToken, zoneId, addressRecordId)
    }
    return
  }
  let srvRecordId: string | null = null
  if (desired.srv && desired.port) {
    const srv = srvRecordInput(
      row.hostname,
      desired.port,
      desired.srv,
      record.type === "CNAME" ? desired.target : row.hostname
    )
    const update = (recordId: string) =>
      updateCloudflareSrvRecordEffect(apiToken, zoneId, recordId, srv, comment)
    let found = row.srvRecordId ? yield* update(row.srvRecordId) : null
    if (!found) {
      const lost = (yield* listCloudflareRecordsEffect(
        apiToken,
        zoneId,
        srv.name
      )).find((listed) => listed.comment?.includes(marker))
      found =
        (lost ? yield* update(lost.id) : null) ??
        (yield* createCloudflareSrvRecordEffect(apiToken, zoneId, srv, comment))
    }
    srvRecordId = found.id
  } else {
    yield* dropSrvRecordEffect(row, apiToken, zoneId)
  }
  // It resolved all along, to where it was before, so the Relay it points at
  // now held its certificate back, or was refused it. Told before the address
  // is in step, so one that couldn't be is told on the next try.
  const moved = row.target !== null && row.target !== desired.target
  if (
    !row.game &&
    (moved ||
      (desired.proxied &&
        (made || row.target === null || row.status === "pending")))
  ) {
    const release = releaseWebCertificatesEffect(
      row.relayId,
      [row.hostname],
      desired.proxied ? desired.target : null
    )
    if (moved) {
      yield* release.pipe(
        Effect.mapError(() =>
          domainFailure(
            `Points at ${desired.target}, whose Relay couldn't be told to ask for its certificate`
          )
        )
      )
    } else {
      // A new or adopted record has no move hold to release. An offline
      // Relay can miss the proxy hint without invalidating the DNS change.
      yield* release.pipe(
        Effect.catch((cause) =>
          logException(cause, {
            attributes: { "relay.id": row.relayId },
            operation: "addresses.confirmProxyTarget",
          })
        )
      )
    }
  }
  yield* activateAddressEffect({
    id: row.id,
    publicPort: desired.port,
    srv: desired.srv,
    srvRecordId,
    target: desired.target,
  })
})

/**
 * Deletes the SRV record of a hostname that shouldn't have one: a game
 * server's address whose game stopped looking one up, or a name that
 * stopped being a game server's address while web routes still use it.
 */
const dropSrvRecordEffect = Effect.fnUntraced(function* (
  row: Address,
  apiToken: string,
  zoneId: string
) {
  if (!row.srvRecordId && !row.srvService) return
  if (row.srvRecordId) {
    yield* deleteCloudflareRecordEffect(apiToken, zoneId, row.srvRecordId)
  }
  if (row.srvService && row.srvProtocol) {
    yield* deleteMarkedRecordsEffect(
      apiToken,
      zoneId,
      srvName(row.hostname, row.srvService, row.srvProtocol),
      recordMarker(row)
    )
  }
  yield* clearAddressSrvEffect(row.id)
})

/**
 * Finishes a rename: moves its records to the new name within their zone,
 * or, across zones or without records, lets them go and takes the new name,
 * for its records to be made anew there. The old name stays held until
 * then, so a rename that fails, or is cut short by a restart, is finished
 * by running it again, as the DNS worker does.
 */
const applyRenameEffect = Effect.fnUntraced(function* (row: Address) {
  const next = row.next
  if (!next) return
  const apply = Effect.gen(function* () {
    const domain = yield* configuredDomainEffect(next.vanityDomain, true)
    const { apiToken } = yield* loadDomainConnectionCredentialEffect(
      yield* connectionOf(row)
    )
    if (
      row.status === "active" &&
      row.zoneId === domain.zoneId &&
      row.connectionId === domain.connectionId &&
      (yield* renameRecordsEffect(apiToken, row, next.hostname))
    ) {
      return yield* finishInstanceDomainRenameEffect(row.id)
    }
    // Records can't move between zones, and ones Cloudflare no longer has
    // can't move at all: start over under the new name.
    yield* releaseRecordsEffect(row, apiToken)
    yield* reserveGameAddressEffect({
      connectionId: domain.connectionId,
      domain: domain.domain,
      hostname: next.hostname,
      id: row.id,
      zoneId: domain.zoneId,
    })
  })
  yield* apply.pipe(
    Effect.tapError((error) =>
      recordAddressErrorEffect(
        row.id,
        `Renaming to ${next.hostname} failed: ${error.message}`
      ).pipe(Effect.ignore)
    ),
    Effect.mapError((error) =>
      ExternalServiceError.make({
        message: `${next.hostname} isn't ready yet: ${error.message}. Kiln will keep trying.`,
        service: "Cloudflare",
      })
    ),
    Effect.ensuring(
      row.game ? invalidateManagedDomainAddressesEffect : Effect.void
    )
  )
})

/**
 * Points a hostname's records at a new name within their zone. False when
 * Cloudflare no longer has its address record.
 */
const renameRecordsEffect = Effect.fnUntraced(function* (
  apiToken: string,
  row: Address,
  hostname: string
) {
  if (!row.recordId || !row.zoneId || !row.target) return false
  const comment = recordComment(row)
  const moved = yield* updateCloudflareWebRecordEffect(
    apiToken,
    row.zoneId,
    row.recordId,
    {
      ...cloudflareAddressRecord(hostname, row.target),
      proxied: !row.game && row.proxied,
    },
    comment
  )
  if (!moved) return false
  const srv = srvOf(row)
  if (srv && row.srvRecordId && row.publicPort) {
    yield* updateCloudflareSrvRecordEffect(
      apiToken,
      row.zoneId,
      row.srvRecordId,
      srvRecordInput(
        hostname,
        row.publicPort,
        srv,
        row.recordType === "CNAME" ? row.target : hostname
      ),
      comment
    )
  }
  return true
})

// A failed attempt can leave records behind a hostname that isn't in step,
// some whose IDs Kiln never heard back. Delete them before it takes another
// name, so new records don't orphan them.
const releaseRecordsEffect = Effect.fnUntraced(function* (
  row: Address,
  apiToken: string
) {
  yield* deleteLostRecordsEffect(apiToken, row)
  const recordIds = recordIdsOf(row)
  if (recordIds.length === 0) return
  const zoneId = yield* zoneOfEffect(row)
  for (const recordId of recordIds) {
    yield* deleteCloudflareRecordEffect(apiToken, zoneId, recordId)
  }
  yield* clearAddressRecordsEffect(row.id)
})

/**
 * Deletes a hostname's records and forgets it, letting go of its names.
 * Also any record Kiln made for it but never heard back about, as when a
 * create or a replacement lost its answer: those carry its marker. One
 * Cloudflare refuses stays `removing`, with why, for the DNS worker: its
 * names stay held until its records are gone, and nothing re-creates it.
 */
const removeAddressEffect = Effect.fn("addresses.remove")(function* (
  row: Address
) {
  if (row.status !== "removing") yield* markAddressesRemovingEffect([row.id])
  const remove = Effect.gen(function* () {
    const recordIds = recordIdsOf(row)
    if (row.zoneId) {
      const zoneId = row.zoneId
      const { apiToken } = yield* loadDomainConnectionCredentialEffect(
        yield* connectionOf(row)
      )
      for (const recordId of recordIds) {
        yield* deleteCloudflareRecordEffect(apiToken, zoneId, recordId)
      }
      yield* deleteLostRecordsEffect(apiToken, row)
    } else if (recordIds.length > 0) {
      yield* zoneOfEffect(row)
    }
    yield* deleteAddressEffect(row)
  })
  yield* remove.pipe(
    Effect.tapError((error) =>
      recordAddressErrorEffect(row.id, `Delete failed: ${error.message}`).pipe(
        Effect.ignore
      )
    ),
    Effect.ensuring(
      row.game ? invalidateManagedDomainAddressesEffect : Effect.void
    )
  )
})

/**
 * Deletes records an attempt made under a hostname's names but never saved
 * the IDs of, as when Hearth stopped before Cloudflare answered: Kiln
 * marked them as this hostname's, and the names are its own.
 */
const deleteLostRecordsEffect = Effect.fnUntraced(function* (
  apiToken: string,
  row: Address
) {
  if (!row.zoneId) return
  const names = [
    row.hostname,
    ...(row.srvService && row.srvProtocol
      ? [srvName(row.hostname, row.srvService, row.srvProtocol)]
      : []),
  ]
  for (const name of names) {
    yield* deleteMarkedRecordsEffect(
      apiToken,
      row.zoneId,
      name,
      recordMarker(row)
    )
  }
})

const deleteMarkedRecordsEffect = Effect.fnUntraced(function* (
  apiToken: string,
  zoneId: string,
  name: string,
  marker: string
) {
  const records = yield* listCloudflareRecordsEffect(apiToken, zoneId, name)
  for (const record of records) {
    if (record.comment?.includes(marker)) {
      yield* deleteCloudflareRecordEffect(apiToken, zoneId, record.id)
    }
  }
})

type ReconcileFailure = Effect.Error<ReturnType<typeof reconcileAddressEffect>>

// Each hostname on its own, so one failing doesn't hold back the rest; the
// first failure is told once they've all had a turn.
const reconcileEachEffect = Effect.fnUntraced(function* (
  rows: ReadonlyArray<Address>,
  context: ReconcileContext
) {
  let changed = false
  let failure: { error: ReconcileFailure } | null = null
  for (const listed of rows) {
    // One before it may have taken it in, as a rename takes the row of a
    // route already on its new name.
    const row: Address | null = changed
      ? yield* loadAddressEffect(listed.id)
      : listed
    if (!row) continue
    const outcome: Result.Result<boolean, ReconcileFailure> =
      yield* Effect.result(reconcileAddressEffect(row, context))
    if (Result.isSuccess(outcome)) changed ||= outcome.success
    else {
      changed = true
      failure ??= { error: outcome.failure }
    }
  }
  return { changed, failure }
})

/**
 * Brings an instance's DNS records in line with what Kiln holds for it, one
 * hostname at a time. It reads them afresh under the instance's lock, so a
 * run that starts late still does what the latest change asked. Failures
 * show on their rows, and the DNS worker retries them. Reports whether any
 * needed work.
 */
export const reconcileResourceAddressesEffect = Effect.fn(
  "addresses.reconcileResource"
)(
  function* (resource: WebHostnameResource) {
    const rows = yield* listResourceAddressesEffect(resource)
    const { changed } = yield* reconcileEachEffect(rows, contextFor(resource))
    if (changed && rows.some((row) => row.game)) {
      yield* invalidateManagedDomainAddressesEffect
    }
    return changed
  },
  (effect, resource) => withDnsChange("dns.address.reconcile", resource, effect)
)

/**
 * An explicit sync holds this instance's DNS lane. Only check its managed
 * names. Leave renames, removals and new vanity addresses to their owners.
 */
export const syncManagedAddressesEffect = Effect.fn("addresses.syncManaged")(
  function* (resource: WebHostnameResource) {
    const rows = (yield* listResourceAddressesEffect(resource)).filter(
      (row) =>
        row.connectionId !== null &&
        row.status !== "external" &&
        row.status !== "removing" &&
        !row.next &&
        (row.game || row.generated || row.routed)
    )
    if (rows.length === 0) return { synced: 0 }

    // After a change of IP, never repoint records at Hearth's control
    // address or the last saved game port while the Relay is reconnecting.
    const host = relayConnectionSnapshot(resource.relayId)?.relay?.publicHost
    const context = contextFor(resource, { verify: true })
    const game = rows.some((row) => row.game)
    if (!host || (game && !context.endpoint)) {
      return yield* StateConflictError.make({
        message:
          "Wait for the Relay to report its public address and any game port before syncing DNS.",
      })
    }
    const { failure } = yield* reconcileEachEffect(rows, {
      ...context,
      relayHost: Effect.succeed(host),
    })
    if (game) yield* invalidateManagedDomainAddressesEffect

    // A web route stays at its old address when its Relay can't serve it.
    // That's recorded on the row even when Cloudflare itself didn't fail.
    const active = new Set(
      (yield* listResourceAddressesEffect(resource))
        .filter((row) => row.status === "active" && !row.lastError)
        .map((row) => row.id)
    )
    if (failure || rows.some((row) => !active.has(row.id))) {
      return yield* StateConflictError.make({
        message: `Some DNS records may have changed. Check \`kiln domains list ${resource.resourceId}\` for errors before retrying.`,
      })
    }
    return { synced: rows.length }
  }
)

/**
 * Works through instances' due DNS work: deletes to finish, renames cut
 * short, records to make, and ones that failed, once their retry is due.
 * Hostnames that still need work wait twice as long each time, up to an
 * hour. Reports how many instances it worked on.
 */
export const reconcileDueAddressesEffect = Effect.fn("addresses.reconcileDue")(
  function* (now: number) {
    const due = yield* listDueAddressResourcesEffect(now)
    for (const resource of due) {
      yield* reconcileResourceAddressesEffect(resource).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning(
            `DNS work for ${resource.resourceType} ${resource.resourceId} failed`,
            cause
          )
        )
      )
      yield* deferAddressesEffect(resource, now)
    }
    if (due.length > 0) {
      publishWebHostnameChange(due.map((resource) => resource.relayId))
    }
    return due.length
  }
)

/**
 * Brings a game server's addresses in line with where it is reached now,
 * retries failed ones, and gives a server without any its first. `verify`
 * asks Cloudflare about ones that look in step, as Sync does. Reports
 * whether anything changed.
 */
const provisionInstanceDomainEffect = Effect.fn("domains.instance.provision")(
  function* (instance: DomainInstance, verify = false) {
    return yield* withDnsChange(
      "dns.domain.provision",
      instanceOwner({ instanceId: instance.id, relayId: instance.relayId }),
      provisionEffect(instance, verify)
    )
  }
)

const provisionEffect = Effect.fnUntraced(function* (
  instance: DomainInstance,
  verify: boolean
) {
  const endpoint = endpointOf(instance)
  if (!endpoint) return false
  // Most installs never connect Cloudflare; they stop here.
  if (!(yield* anyDomainConnectionEffect())) return false
  const resource = instanceOwner({
    instanceId: instance.id,
    relayId: instance.relayId,
  })
  const rows = (yield* listResourceAddressesEffect(resource)).filter(
    (row) => row.game
  )
  if (rows.length === 0) {
    // A game server whose last address was removed doesn't get a new
    // one. Its others still follow it below, since someone kept or added
    // them, and ones being deleted are left to their delete.
    if (yield* loadInstanceDomainOptOutEffect(instance.relayId, instance.id)) {
      return false
    }
    const domain = yield* chooseVanityDomainEffect(
      yield* loadResourceOwnerIdEffect(resource)
    )
    if (!domain) return false
    const { apiToken, blacklistPatterns } =
      yield* loadDomainConnectionCredentialEffect(domain.connectionId)
    const vanityLabel = yield* availableVanityLabelEffect(
      { apiToken, blacklistPatterns },
      domain,
      generateVanityCandidates(blacklistPatterns)
    )
    yield* addGameAddressEffect(resource, endpoint, domain, {
      primary: !(yield* primaryIsTunnelNameEffect(primaryOf(resource))),
      vanityLabel,
    })
    return true
  }
  let changed = false
  if (
    !rows.some((row) => row.primary) &&
    !(yield* primaryIsTunnelNameEffect(primaryOf(resource)))
  ) {
    const first = rows.find((row) => row.status !== "removing")
    if (first) {
      yield* setInstanceDomainPrimaryEffect({ ...resource, id: first.id })
      changed = true
    }
  }
  // Ones being deleted are left to their delete, which the DNS worker
  // finishes.
  const outcome = yield* reconcileEachEffect(
    rows.filter((row) => row.status !== "removing"),
    contextFor(resource, { endpoint, verify })
  )
  changed ||= outcome.changed
  if (changed) yield* invalidateManagedDomainAddressesEffect
  if (outcome.failure) return yield* Effect.fail(outcome.failure.error)
  return changed
})

// A new address for a game server, with its records.
const addGameAddressEffect = Effect.fnUntraced(function* (
  resource: WebHostnameResource,
  endpoint: GameEndpoint,
  domain: ManagedDomain,
  named: { primary: boolean; vanityLabel: string }
) {
  const id = randomUUID()
  yield* insertGameAddressEffect({
    connectionId: domain.connectionId,
    domain: domain.domain,
    endpoint,
    hostname: `${named.vanityLabel}.${domain.domain}`,
    id,
    instanceId: resource.resourceId,
    primary: named.primary,
    relayId: resource.relayId,
    zoneId: domain.zoneId,
  })
  return yield* reconciledEffect(id, contextFor(resource, { endpoint })).pipe(
    Effect.ensuring(invalidateManagedDomainAddressesEffect)
  )
})

// A hostname once its records are in step, or why they aren't.
const reconciledEffect = Effect.fnUntraced(function* (
  id: string,
  context: ReconcileContext
) {
  const row = yield* loadAddressEffect(id)
  if (!row) return yield* domainFailure("The vanity address could not be saved")
  yield* reconcileAddressEffect(row, context)
  const after = yield* loadAddressEffect(id)
  if (!after) return yield* domainFailure("The vanity address disappeared")
  return after
})

const createGameAddressEffect = Effect.fn("domains.instance.create")(function* (
  instance: DomainInstance,
  input: Pick<CreateInstanceDomainInput, "domain" | "primary" | "vanityLabel">,
  actor: DomainActor
) {
  const endpoint = endpointOf(instance)
  if (!endpoint) {
    return yield* StateConflictError.make({
      message: "Update this Relay before assigning a vanity address",
    })
  }
  const resource = instanceOwner({
    instanceId: instance.id,
    relayId: instance.relayId,
  })
  const domain = yield* configuredDomainEffect(input.domain)
  yield* requireUsableDomainEffect(resource, domain, actor)
  const { apiToken, blacklistPatterns } =
    yield* loadDomainConnectionCredentialEffect(domain.connectionId)
  // The domain's owner may choose a reserved name; Kiln never generates one.
  const chosenPatterns = ownsVanityDomain(domain, actor)
    ? []
    : blacklistPatterns
  if (
    input.vanityLabel !== undefined &&
    !vanityLabelAllowed(input.vanityLabel, chosenPatterns)
  ) {
    return yield* InvalidRequestError.make({
      message: `${input.vanityLabel}.${domain.domain} is reserved`,
    })
  }
  const existing = (yield* listResourceAddressesEffect(resource)).filter(
    (row) => row.game
  )
  const vanityLabel = yield* input.vanityLabel === undefined
    ? availableVanityLabelEffect(
        { apiToken, blacklistPatterns },
        domain,
        generateVanityCandidates(blacklistPatterns)
      )
    : availableVanityLabelEffect(
        { apiToken, blacklistPatterns: chosenPatterns },
        domain,
        [input.vanityLabel]
      )
  // Promoted only once its records exist, so a failed create leaves the
  // current connect address alone.
  const created = yield* addGameAddressEffect(resource, endpoint, domain, {
    primary:
      existing.length === 0 &&
      !(yield* primaryIsTunnelNameEffect(primaryOf(resource))),
    vanityLabel,
  })
  if (input.primary && existing.length > 0) {
    yield* setInstanceDomainPrimaryEffect({ ...resource, id: created.id }).pipe(
      Effect.ensuring(invalidateManagedDomainAddressesEffect)
    )
  }
  return assignmentOverview(created)
})

const updateGameAddressEffect = Effect.fn("domains.instance.update")(function* (
  instance: DomainInstance,
  input: Pick<
    UpdateInstanceDomainInput,
    "domain" | "id" | "primary" | "vanityLabel"
  >,
  actor: DomainActor
) {
  const endpoint = endpointOf(instance)
  if (!endpoint) {
    return yield* StateConflictError.make({
      message: "Update this Relay before assigning a vanity address",
    })
  }
  const resource = instanceOwner({
    instanceId: instance.id,
    relayId: instance.relayId,
  })
  const row = yield* loadAddressEffect(input.id)
  if (!row?.game || !sameOwner(row, resource)) {
    return yield* ResourceNotFoundError.make({
      message: "Domain not found",
      resource: "domain",
    })
  }
  if (row.status === "removing") {
    return yield* StateConflictError.make({
      message: "Finish deleting this domain before editing it",
    })
  }
  // What the change leaves out stays as the row has it now, or as the
  // rename under way will leave it.
  const named = row.next ?? row
  const domainName = input.domain ?? named.vanityDomain
  if (domainName === null) {
    return yield* InvalidRequestError.make({
      message: "Choose the domain this address goes under",
    })
  }
  const vanityLabel =
    input.vanityLabel ?? vanityLabelOf(named.hostname, named.vanityDomain)
  // Renaming within a disabled domain is fine; moving onto one isn't.
  const domain = yield* configuredDomainEffect(
    domainName,
    domainName === row.vanityDomain
  )
  if (domainName !== row.vanityDomain) {
    yield* requireUsableDomainEffect(resource, domain, actor)
  }
  const { apiToken, blacklistPatterns } =
    yield* loadDomainConnectionCredentialEffect(domain.connectionId)
  // The domain's owner may choose a reserved name.
  const credential = {
    apiToken,
    blacklistPatterns: ownsVanityDomain(domain, actor) ? [] : blacklistPatterns,
  }
  if (!vanityLabelAllowed(vanityLabel, credential.blacklistPatterns)) {
    return yield* InvalidRequestError.make({
      message: `${vanityLabel}.${domain.domain} is reserved`,
    })
  }
  const hostname = `${vanityLabel}.${domain.domain}`.toLowerCase()
  const context = contextFor(resource, { endpoint })
  const update = Effect.gen(function* () {
    // A rename still under way finishes before another starts, so no name
    // its records may be under is let go early.
    const current = row.next ? yield* reconciledEffect(row.id, context) : row
    if (current.hostname !== hostname) {
      yield* availableVanityLabelEffect(
        credential,
        domain,
        [vanityLabel],
        current
      )
      yield* beginInstanceDomainRenameEffect({
        domain: domain.domain,
        id: current.id,
        vanityLabel,
      })
    }
    return yield* reconciledEffect(row.id, context)
  })
  const updated = yield* update.pipe(
    Effect.ensuring(invalidateManagedDomainAddressesEffect)
  )
  // A name it left stays its routes' while they answer on it, and gets its
  // own record, pointed at the Relay. A failure shows on its row, and the
  // DNS worker retries it.
  yield* reconcileEachEffect(
    (yield* listResourceAddressesEffect(resource)).filter(
      (other) => !other.game
    ),
    context
  )
  if (input.primary && !row.primary) {
    yield* setInstanceDomainPrimaryEffect({ ...resource, id: row.id }).pipe(
      Effect.ensuring(invalidateManagedDomainAddressesEffect)
    )
  }
  return assignmentOverview(updated)
})

/**
 * Stops a name being its game server's address. Its records are deleted and
 * the name let go, unless its web routes still answer on it: then the name
 * stays theirs, pointed at the Relay, without its SRV record.
 */
export const removeInstanceDomainEffect = Effect.fn("domains.instance.remove")(
  function* (relayId: string, instanceId: string, id: string) {
    const resource = instanceOwner({ instanceId, relayId })
    const rows = (yield* listResourceAddressesEffect(resource)).filter(
      (row) => row.game
    )
    const row = rows.find((item) => item.id === id)
    if (!row) return
    const remaining = rows.filter(
      (item) => item.id !== id && item.status !== "removing"
    )
    if (remaining.length === 0) {
      yield* setInstanceDomainOptOutEffect(relayId, instanceId, true)
    }
    // Another address takes over as the connect address before Cloudflare
    // is touched, so it moves even if the delete fails.
    const successor =
      remaining.find((item) => item.status === "active") ?? remaining[0]
    if (row.primary && successor) {
      yield* setInstanceDomainPrimaryEffect({ ...resource, id: successor.id })
    }
    if (row.routed && row.status !== "removing") {
      yield* stopGameAddressEffect(row)
      yield* invalidateManagedDomainAddressesEffect
      // Its record is its routes' from here: a failure shows on its row,
      // and the DNS worker retries it.
      const kept = yield* loadAddressEffect(id)
      if (kept) {
        yield* reconcileAddressEffect(kept, contextFor(resource)).pipe(
          Effect.ignore
        )
      }
      return
    }
    // Keep the removal. Cloudflare deletes are idempotent, so deleting
    // again finishes it; until then the address shows as failing to delete,
    // Hearth stops advertising it, and nothing re-creates it.
    yield* markAddressesRemovingEffect([id])
    yield* invalidateManagedDomainAddressesEffect
    yield* removeAddressEffect({ ...row, status: "removing" })
  },
  (effect, relayId, instanceId) =>
    withDnsChange(
      "dns.domain.remove",
      instanceOwner({ instanceId, relayId }),
      effect
    )
)

/**
 * The first candidate no instance holds and Cloudflare has no record for.
 * `renaming` is the address being renamed or retried, whose own names,
 * current and next, aren't taken.
 */
const availableVanityLabelEffect = Effect.fn("domains.instance.availableLabel")(
  function* (
    credential: { apiToken: string; blacklistPatterns: Array<string> },
    domain: ManagedDomain,
    candidates: Array<string>,
    renaming?: Address
  ) {
    const claimed = yield* loadClaimedLabelsEffect(domain.domain)
    const own = new Set(renaming ? addressHostnames(renaming) : [])
    const holder = (label: string) =>
      own.has(`${label}.${domain.domain}`) ? null : (claimed.get(label) ?? null)
    // A name the person chose says why it can't be had.
    const [chosen] = candidates
    if (candidates.length === 1 && chosen !== undefined) {
      const hostname = `${chosen}.${domain.domain}`
      if (!vanityLabelAllowed(chosen, credential.blacklistPatterns)) {
        return yield* InvalidRequestError.make({
          message: `${hostname} is reserved`,
        })
      }
      const held = holder(chosen)
      if (held) {
        return yield* HostnameInUseError.make({
          holder: held,
          hostname,
          message: `${hostname} is already in use`,
        })
      }
      // Its own name may already have its records, mid-rename.
      if (
        !own.has(hostname) &&
        !(yield* cloudflareHostnameAvailableEffect(
          credential.apiToken,
          domain.zoneId,
          hostname
        ))
      ) {
        return yield* HostnameInUseError.make({
          holder: null,
          hostname,
          message: `${hostname} is already in use`,
        })
      }
      return chosen
    }
    for (const candidate of candidates) {
      if (
        holder(candidate) ||
        !vanityLabelAllowed(candidate, credential.blacklistPatterns)
      ) {
        continue
      }
      const available = yield* cloudflareHostnameAvailableEffect(
        credential.apiToken,
        domain.zoneId,
        `${candidate}.${domain.domain}`
      )
      if (available) return candidate
    }
    return yield* StateConflictError.make({
      message: "Kiln could not find an available vanity address",
    })
  }
)

/**
 * A configured domain. Only enabled ones take new addresses; `existing`
 * also accepts a disabled one an address is already on.
 */
const configuredDomainEffect = Effect.fnUntraced(function* (
  name: string,
  existing = false
) {
  const domain = yield* loadManagedDomainEffect(name)
  if (!domain) {
    return yield* InvalidRequestError.make({
      message: `${name} is not a configured vanity domain`,
    })
  }
  return domain.enabled || existing
    ? domain
    : yield* InvalidRequestError.make({
        message: `${name} isn't taking new game server domains`,
      })
})

/** Refuses a vanity domain the instance's owner and the person can't use. */
const requireUsableDomainEffect = Effect.fnUntraced(function* (
  resource: WebHostnameResource,
  domain: ManagedDomain,
  actor: DomainActor
) {
  const ownerId = yield* loadResourceOwnerIdEffect(resource)
  if (!vanityDomainUsable(domain, ownerId, actor)) {
    return yield* InvalidRequestError.make({
      message: `${domain.domain} is not a configured vanity domain`,
    })
  }
})

/**
 * Where Kiln may create a hostname's record, or, under a domain managed
 * elsewhere, where it holds the name without one.
 */
type HostnameZone =
  | {
      connectionId: string
      /** The vanity domain it's a name under, when it is one. */
      vanityDomain: string | null
      zoneId: string
    }
  | {
      connectionId: null
      /** The domain managed elsewhere it's a name under. */
      vanityDomain: string
      zoneId: null
    }

/**
 * The connection and zone Kiln may make `hostname`'s record in for an
 * instance owned by `ownerId`, or null if none. A single name under a
 * vanity domain the instance may use goes there; anything else needs a zone
 * on the person's own connections, its owner's when they are the owner, or
 * the platform's when they're an administrator.
 */
const resolveHostnameZoneEffect = Effect.fn("addresses.resolve")(function* (
  hostname: string,
  ownerId: string | null,
  actor: DomainActor
) {
  const tunnel = yield* tunnelDomainOverEffect(hostname)
  if (tunnel) {
    return yield* InvalidRequestError.make({
      message: `${hostname} is under .${tunnel}, a tunnel's domain, which answers for it on its tailnet`,
    })
  }
  const dot = hostname.indexOf(".")
  const label = hostname.slice(0, dot)
  const vanity =
    dot > 0 ? yield* loadManagedDomainEffect(hostname.slice(dot + 1)) : null
  if (vanity && vanityDomainUsable(vanity, ownerId, actor)) {
    if (!vanity.enabled) {
      return yield* InvalidRequestError.make({
        message: `${vanity.domain} isn't taking new addresses`,
      })
    }
    const { blacklistPatterns } = yield* loadDomainConnectionCredentialEffect(
      vanity.connectionId
    )
    if (
      !ownsVanityDomain(vanity, actor) &&
      !vanityLabelAllowed(label, blacklistPatterns)
    ) {
      return yield* InvalidRequestError.make({
        message: `${hostname} is reserved by the domain's owner`,
      })
    }
    return {
      connectionId: vanity.connectionId,
      vanityDomain: vanity.domain,
      zoneId: vanity.zoneId,
    } satisfies HostnameZone
  }

  const owners = new Set<string | null>([actor.id])
  if (ownerId !== null && (actor.admin || ownerId === actor.id)) {
    owners.add(ownerId)
  }
  if (actor.admin) owners.add(null)
  // The most specific domain holding it wins, a zone or one managed
  // elsewhere.
  const manual = manualDomainFor(
    hostname,
    yield* listManualDomainsEffect([...owners])
  )
  const pick = (found: { name: string; zone: HostnameZone } | null) =>
    manual && (!found || manual.length > found.name.length)
      ? ({
          connectionId: null,
          vanityDomain: manual,
          zoneId: null,
        } satisfies HostnameZone)
      : (found?.zone ?? null)
  const connections = yield* listDomainConnectionsEffect([...owners])
  const found = zoneFor(hostname, connections)
  if (found) return pick(found)
  // The zone may have been added to a token since it was saved.
  const now = yield* Clock.currentTimeMillis
  const stale = connections.filter(
    (connection) =>
      !connection.lastVerifiedAt ||
      now - Date.parse(connection.lastVerifiedAt) > zoneRefreshIntervalMs
  )
  if (stale.length === 0) return pick(null)
  const refreshed = yield* Effect.forEach(
    stale,
    (connection) =>
      loadDomainConnectionCredentialEffect(connection.id).pipe(
        Effect.flatMap((credential) =>
          listCloudflareZonesEffect(credential.apiToken)
        ),
        Effect.tap((zones) =>
          updateDomainConnectionZonesEffect(connection, zones)
        ),
        Effect.map((zones) => ({ ...connection, zones })),
        // A token that stopped working keeps what it had.
        Effect.orElseSucceed(() => connection)
      ),
    { concurrency: 4 }
  )
  return pick(zoneFor(hostname, refreshed))
})

/** The most specific of these domains managed elsewhere holding `hostname`. */
function manualDomainFor(
  hostname: string,
  domains: ReadonlyArray<ManualDomain>
): string | null {
  let best: string | null = null
  for (const { domain } of domains) {
    if (!domainInZone(hostname, domain)) continue
    if (best === null || domain.length > best.length) best = domain
  }
  return best
}

/** The connection with the most specific zone holding `hostname`. */
function zoneFor(
  hostname: string,
  connections: ReadonlyArray<DomainConnection>
): { name: string; zone: HostnameZone } | null {
  let best: { name: string; zone: HostnameZone } | null = null
  for (const connection of connections) {
    for (const zone of connection.zones) {
      if (!domainInZone(hostname, zone.name)) continue
      if (best && best.name.length >= zone.name.length) continue
      best = {
        name: zone.name,
        zone: {
          connectionId: connection.id,
          vanityDomain: null,
          zoneId: zone.id,
        },
      }
    }
  }
  return best
}

interface ClaimInput {
  actor: DomainActor
  hostnames: ReadonlyArray<string>
  /** Puts some hostnames through Cloudflare's proxy, or takes them out. */
  proxy?: ReadonlyArray<WebHostnameProxyChange>
  /**
   * Names someone asked by name to put through Cloudflare's proxy: one of
   * them Kiln keeps no record of its own for is refused, since it has no
   * proxy to switch. Every other name's switch is taken where Kiln can,
   * as a page's whole save and a Kiln file's routes say it of every name.
   */
  proxyKeptOnly?: ReadonlyArray<string>
  resource: WebHostnameResource
}

/** Whether some of an instance's hostnames go through Cloudflare's proxy. */
export interface WebHostnameProxyChange {
  hostnames: ReadonlyArray<string>
  proxied: boolean
}

/**
 * Claims the hostnames an instance's web routes are about to use, before
 * they save, so two saves can't both take one. Refuses, without claiming
 * any: one another instance holds, and, under a vanity domain someone else
 * owns (such as one Kiln provides), a reserved name or one Cloudflare
 * already has a record for. Names the instance holds, a game server's
 * addresses included, pass. Returns the rows it claimed, to release if the
 * save fails.
 */
const claimHostnamesEffect = Effect.fn("addresses.claim")(function* (
  input: ClaimInput
) {
  const { actor, resource } = input
  const held = new Map(
    (yield* listResourceAddressesEffect(resource)).map((row) => [
      row.hostname,
      row,
    ])
  )
  const fresh = freshHostnames(input.hostnames, held)
  if (fresh.length === 0) return []
  const ownerId = yield* loadResourceOwnerIdEffect(resource)
  for (const hostname of fresh) {
    const holder = yield* loadHostnameHolderEffect(hostname)
    if (holder) {
      if (sameOwner(holder, resource)) continue
      return yield* HostnameInUseError.make({
        holder,
        hostname,
        message: `${hostname} is already in use`,
      })
    }
    const name = yield* vanityNameEffect(hostname)
    if (
      !name ||
      !vanityDomainUsable(name.domain, ownerId, actor) ||
      ownsVanityDomain(name.domain, actor)
    ) {
      continue
    }
    if (!name.domain.enabled) {
      return yield* InvalidRequestError.make({
        message: `${name.domain.domain} isn't taking new addresses`,
      })
    }
    const { apiToken, blacklistPatterns } =
      yield* loadDomainConnectionCredentialEffect(name.domain.connectionId)
    if (!vanityLabelAllowed(name.label, blacklistPatterns)) {
      return yield* InvalidRequestError.make({
        message: `${hostname} is reserved`,
      })
    }
    if (
      !(yield* cloudflareHostnameAvailableEffect(
        apiToken,
        name.domain.zoneId,
        hostname
      ))
    ) {
      return yield* HostnameInUseError.make({
        holder: null,
        hostname,
        message: `${hostname} is already in use`,
      })
    }
  }
  const claimed: Array<Address> = []
  for (const hostname of fresh) {
    const row = yield* claimHostnameEffect(
      resource,
      hostname,
      ownerId,
      actor,
      held
    ).pipe(Effect.tapError(() => releaseClaimsEffect(claimed)))
    if (row) {
      claimed.push(row)
      held.set(row.hostname, row)
    }
  }
  return claimed
})

/**
 * Saves an instance's web routes with `save`, the write that changes them,
 * holding the instance's lock throughout. Claims the hostnames they newly
 * use first, so nothing else takes one before the save settles. Once it
 * saves, hostnames the routes no longer use are marked for removal, keeping
 * their names until their records are gone; one that is also a game
 * server's address only stops being routed. Their DNS records follow in
 * `reconcileResourceAddressesEffect`.
 */
export function saveWebRouteHostnamesEffect<A, E, R>(
  input: ClaimInput,
  save: Effect.Effect<A, E, R>
) {
  return withDnsChange(
    "dns.webRoutes.save",
    input.resource,
    Effect.gen(function* () {
      const proxies = (input.proxy ?? []).map((change) => ({
        hostnames: [...new Set(change.hostnames.map(canonicalHostname))],
        proxied: change.proxied,
      }))
      for (const proxy of proxies) {
        if (proxy.proxied) yield* refuseProxiedGameAddressEffect(input, proxy)
      }
      // A failed save keeps its claims: the Relay may have taken the
      // routes even so. They get no record until a save says the routes
      // use them, and the next save that doesn't lets them go.
      const claimed = yield* claimHostnamesEffect(input)
      if (input.proxyKeptOnly?.length) {
        // Refused before anything is saved, so what it claimed goes.
        yield* refuseUnkeptProxyEffect(input, proxies).pipe(
          Effect.tapError(() => releaseClaimsEffect(claimed))
        )
      }
      const saved = yield* save
      const wanted = new Set(input.hostnames.map(canonicalHostname))
      const rows = yield* listResourceAddressesEffect(input.resource)
      const taken = rows.filter(
        (row) => row.status === "removing" && wanted.has(row.hostname)
      )
      yield* reviveWebHostnamesEffect(
        taken.filter((row) => !row.game).map((row) => row.id)
      )
      // A game server's address on its way out stays for the route alone.
      for (const row of taken.filter((row) => row.game)) {
        yield* reviveWebHostnamesEffect([row.id])
        yield* stopGameAddressEffect(row)
      }
      yield* markAddressesRemovingEffect(
        rows
          .filter(
            (row) =>
              !row.game &&
              // So an App's generated address outlives its routes.
              !row.generated &&
              row.status !== "removing" &&
              !wanted.has(row.hostname)
          )
          .map((row) => row.id)
      )
      yield* setWebHostnamesRoutedEffect(input.resource, [...wanted])
      for (const proxy of proxies) {
        yield* setWebHostnamesProxiedEffect(
          input.resource,
          proxy.hostnames.filter((hostname) => wanted.has(hostname)),
          proxy.proxied
        )
      }
      return saved
    })
  )
}

/**
 * Refuses to proxy a game server's own address, or the name one is being
 * renamed to: players connect to its record directly, and Cloudflare's
 * proxy only carries web traffic.
 */
const refuseProxiedGameAddressEffect = Effect.fnUntraced(function* (
  input: ClaimInput,
  proxy: WebHostnameProxyChange
) {
  const names = new Set(
    (yield* listResourceAddressesEffect(input.resource))
      .filter((row) => row.game)
      .flatMap(addressHostnames)
  )
  const hostname = proxy.hostnames.find((name) => names.has(name))
  if (hostname) {
    return yield* InvalidRequestError.make({
      message: `${hostname} is this game server's address, which players connect to directly, so it can't go through Cloudflare's proxy`,
    })
  }
})

/**
 * Refuses to put a name through Cloudflare's proxy that was asked for by
 * name when Kiln keeps no record of its own for it, now its names are
 * claimed: one under a domain managed elsewhere or in no zone Kiln has, or
 * one whose record Kiln already knows Cloudflare had. The proxy is
 * Cloudflare's, on a record Kiln writes, so nothing else has one to
 * switch. A name claimed just now, whose record Cloudflare turns out to
 * have had already, is only found once its DNS is reconciled: its route is
 * saved without the proxy, and its row says so.
 */
const refuseUnkeptProxyEffect = Effect.fnUntraced(function* (
  input: ClaimInput,
  proxies: ReadonlyArray<WebHostnameProxyChange>
) {
  const asked = proxies.filter((proxy) => proxy.proxied)
  if (asked.length === 0) return
  const rows = new Map(
    (yield* listResourceAddressesEffect(input.resource)).map((row) => [
      row.hostname,
      row,
    ])
  )
  const byName = new Set(input.proxyKeptOnly)
  const hostname = asked
    .flatMap((proxy) => proxy.hostnames)
    .filter((name) => byName.has(name))
    .find((name) => {
      const row = rows.get(name)
      return !row || keptRecordProxied(row) === null
    })
  if (hostname) {
    return yield* InvalidRequestError.make({
      message: `Kiln doesn't manage ${hostname}'s DNS record, so it can't go through Cloudflare's proxy`,
    })
  }
})

/**
 * Lets go of claims whose routes never saved: each one nothing has made a
 * record for yet, which under the instance's lock is all of them.
 */
const releaseClaimsEffect = Effect.fnUntraced(function* (
  rows: ReadonlyArray<Address>
) {
  for (const row of rows) {
    const current = yield* loadAddressEffect(row.id)
    if (current && !current.game && !current.recordId) {
      yield* deleteAddressEffect(current)
    }
  }
})

/**
 * Hostnames not yet held, lowercased, each once, names before their `www`
 * counterparts so a counterpart can follow its name.
 */
function freshHostnames(
  hostnames: ReadonlyArray<string>,
  held: ReadonlyMap<string, Address>
): Array<string> {
  return [...new Set(hostnames.map(canonicalHostname))]
    .filter((name) => !held.has(name))
    .sort(
      (left, right) =>
        Number(left.startsWith("www.")) - Number(right.startsWith("www."))
    )
}

/**
 * The vanity domain a hostname is a name under, with that name's label: a
 * single label under it, or the `www` counterpart of one.
 */
const vanityNameEffect = Effect.fnUntraced(function* (hostname: string) {
  const base = hostname.startsWith("www.") ? hostname.slice(4) : null
  for (const name of base ? [hostname, base] : [hostname]) {
    const dot = name.indexOf(".")
    if (dot <= 0) continue
    const domain = yield* loadManagedDomainEffect(name.slice(dot + 1))
    if (domain) return { domain, label: name.slice(0, dot) }
  }
  return null
})

/**
 * The zone a `www` counterpart's record goes in when its name is a vanity
 * name the instance holds.
 */
const counterpartZoneEffect = Effect.fnUntraced(function* (
  resource: WebHostnameResource,
  hostname: string,
  held: ReadonlyMap<string, Address>
) {
  if (!hostname.startsWith("www.")) return null
  const baseName = hostname.slice(4)
  const base = held.get(baseName)
  if (base) {
    return base.vanityDomain && base.zoneId && base.connectionId
      ? ({
          connectionId: base.connectionId,
          vanityDomain: null,
          zoneId: base.zoneId,
        } satisfies HostnameZone)
      : null
  }
  const holder = yield* loadHostnameHolderEffect(baseName)
  if (!holder || !sameOwner(holder, resource)) return null
  const name = yield* vanityNameEffect(baseName)
  return name
    ? ({
        connectionId: name.domain.connectionId,
        vanityDomain: null,
        zoneId: name.domain.zoneId,
      } satisfies HostnameZone)
    : null
})

/**
 * Holds a hostname for an instance, in the zone Kiln may make its record
 * in. Null when there's none; fails when another instance holds it. A `www`
 * counterpart of a vanity name the instance holds goes in that name's zone.
 * The name a rename is moving one of its addresses to is held here, in that
 * domain's zone, until the rename finishes and the two become one row.
 */
const claimHostnameEffect = Effect.fnUntraced(function* (
  resource: WebHostnameResource,
  hostname: string,
  ownerId: string | null,
  actor: DomainActor,
  held: ReadonlyMap<string, Address>
) {
  const holder = yield* loadHostnameHolderEffect(hostname)
  if (holder && !sameOwner(holder, resource)) {
    return yield* HostnameInUseError.make({
      holder,
      hostname,
      message: `${hostname} is already in use`,
    })
  }
  const own = holder ? yield* vanityNameEffect(hostname) : null
  const zone = holder
    ? own && {
        connectionId: own.domain.connectionId,
        vanityDomain: own.domain.domain,
        zoneId: own.domain.zoneId,
      }
    : ((yield* counterpartZoneEffect(resource, hostname, held)) ??
      (yield* resolveHostnameZoneEffect(hostname, ownerId, actor)))
  if (!zone) return null
  const id = randomUUID()
  yield* insertWebHostnameEffect({
    ...resource,
    connectionId: zone.connectionId,
    generated: false,
    hostname,
    id,
    vanityDomain: zone.vanityDomain,
    zoneId: zone.zoneId,
  })
  return yield* loadAddressEffect(id)
})

/** A hostname a Relay routes for an instance, as its proxy reports it. */
export interface RoutedHostname {
  hostname: string
  resource: WebHostnameResource
}

/**
 * Holds the hostnames Relays already route under a domain managed
 * elsewhere that was just added, each for the instance whose routes serve
 * it, so nobody else takes one. A name several instances route, or one
 * another instance already holds, is left as it is and returned as a
 * conflict for someone to settle.
 */
export const attachManualHostnamesEffect = Effect.fn("addresses.attachManual")(
  function* (
    domain: string,
    routed: ReadonlyArray<RoutedHostname>,
    // The hostnames an instance's routes answer on now, read again once its
    // DNS is held, so a route removed since the first read isn't taken in.
    routedNow: (
      resource: WebHostnameResource
    ) => Effect.Effect<ReadonlySet<string>, unknown>
  ) {
    const conflicts = new Set<string>()
    const holders = new Map<string, string>()
    const resourceId = ({ resource }: RoutedHostname) =>
      `${resource.relayId}:${resource.resourceType}:${resource.resourceId}`
    for (const route of routed) {
      const held = holders.get(route.hostname)
      if (held !== undefined && held !== resourceId(route)) {
        conflicts.add(route.hostname)
      }
      holders.set(route.hostname, resourceId(route))
    }
    const byResource = new Map<string, RoutedHostname[]>()
    for (const route of routed) {
      if (conflicts.has(route.hostname)) continue
      const key = resourceId(route)
      const names = byResource.get(key) ?? []
      if (!names.some((name) => name.hostname === route.hostname)) {
        names.push(route)
      }
      byResource.set(key, names)
    }
    let attached = 0
    for (const names of byResource.values()) {
      const resource = names[0]!.resource
      yield* withDnsChange(
        "dns.webRoutes.attach",
        resource,
        Effect.gen(function* () {
          const current = yield* routedNow(resource)
          yield* Effect.forEach(
            names.filter(({ hostname }) => current.has(hostname)),
            ({ hostname }) =>
              Effect.gen(function* () {
                const holder = yield* loadHostnameHolderEffect(hostname)
                // One it holds already is taken in; another's is a conflict.
                if (holder) {
                  if (!sameOwner(holder, resource)) conflicts.add(hostname)
                  return
                }
                yield* insertWebHostnameEffect({
                  ...resource,
                  connectionId: null,
                  generated: false,
                  hostname,
                  id: randomUUID(),
                  routed: true,
                  vanityDomain: domain,
                  zoneId: null,
                }).pipe(
                  Effect.tap(() => Effect.sync(() => attached++)),
                  Effect.catchTag("HostnameInUseError", () =>
                    Effect.sync(() => conflicts.add(hostname))
                  )
                )
              }),
            { discard: true }
          )
        })
      )
      yield* reconcileResourceAddressesEffect(resource)
    }
    return { attached, conflicts: [...conflicts].sort() }
  }
)

/**
 * Gives a new App an address under a vanity domain it may use, as game
 * servers get one, and points it at its Relay. Null when no vanity domain
 * applies.
 */
export const generateAppHostnameEffect = Effect.fn("addresses.generate")(
  function* (resource: WebHostnameResource) {
    const ownerId = yield* loadResourceOwnerIdEffect(resource)
    const domain = yield* chooseVanityDomainEffect(ownerId)
    if (!domain) return null
    const [{ apiToken, blacklistPatterns }, used] = yield* Effect.all(
      [
        loadDomainConnectionCredentialEffect(domain.connectionId),
        loadClaimedLabelsEffect(domain.domain),
      ],
      { concurrency: 2 }
    )
    const context = contextFor(resource)
    yield* context.relayHost
    for (const label of generateVanityCandidates(blacklistPatterns)) {
      if (used.has(label)) continue
      const hostname = `${label}.${domain.domain}`
      const available = yield* cloudflareHostnameAvailableEffect(
        apiToken,
        domain.zoneId,
        hostname
      )
      if (!available) continue
      const id = randomUUID()
      const reserved = yield* insertWebHostnameEffect({
        ...resource,
        connectionId: domain.connectionId,
        generated: true,
        hostname,
        id,
        vanityDomain: domain.domain,
        zoneId: domain.zoneId,
      }).pipe(
        Effect.as(true),
        // Taken meanwhile: try the next name.
        Effect.catchTag("HostnameInUseError", () => Effect.succeed(false))
      )
      if (!reserved) continue
      const row = yield* loadAddressEffect(id)
      if (row) yield* reconcileAddressEffect(row, context)
      return hostname
    }
    return yield* StateConflictError.make({
      message: "Kiln could not find an available address",
    })
  },
  (effect, resource) =>
    withDnsChange("dns.appAddress.generate", resource, effect)
)

function externalRecordMessage(row: Address): string {
  return `Cloudflare already has a record for ${row.hostname}. Kiln leaves records it didn't create alone until you let it manage them.`
}

/**
 * The one address record among those Cloudflare has under a name, which
 * Kiln can take over; null when it has none, or several.
 */
function existingWebRecord(
  records: ReadonlyArray<{
    content?: string
    id: string
    proxied?: boolean
    type: string
  }>
): ExistingWebRecord | null {
  const addresses = addressRecords(records)
  return addresses.length === 1 ? (addresses[0] ?? null) : null
}

// Records that don't say where a name's traffic goes: its mail and
// verification records, and which authorities may issue its certificates.
const recordTypesBesideAddress = new Set(["CAA", "MX", "TXT"])

/**
 * Whether the records Cloudflare has under a name keep Kiln from adding its
 * own `type` beside them. Kiln's record goes in beside mail, verification
 * and CAA records only; anything else, such as another address record or an
 * NS delegation, already decides where the name goes. A CNAME can't share
 * its name, except at a zone's root (`root`), where Cloudflare flattens it to
 * addresses: elsewhere Kiln adds one only to a name with no records at all.
 */
function holdsName(
  records: ReadonlyArray<{ type: string }>,
  type: CloudflareAddressRecordType,
  root: boolean
): boolean {
  return records.some(
    (found) =>
      (type === "CNAME" && !root) || !recordTypesBesideAddress.has(found.type)
  )
}

function addressRecords(
  records: ReadonlyArray<{
    content?: string
    id: string
    proxied?: boolean
    type: string
  }>
): Array<ExistingWebRecord> {
  return records.flatMap(({ content, id, proxied, type }) =>
    isCloudflareAddressRecordType(type)
      ? [{ content: content ?? "", id, proxied: proxied ?? false, type }]
      : []
  )
}

// A person's own connection, or Kiln's for administrators. Being able to
// change an instance's routes isn't enough to take a record someone made in
// a zone that isn't theirs.
function mayAdoptRecords(ownerId: string | null, actor: DomainActor) {
  return ownerId === null ? actor.admin : ownerId === actor.id
}

/**
 * The ones of `rows` whose existing record `actor` may hand to Kiln, by ID,
 * and whether that record already points at the Relay. One that doesn't
 * moves there when it's handed over, so the person needs to know.
 */
export const adoptableWebHostnamesEffect = Effect.fn("addresses.adoptable")(
  function* (rows: ReadonlyArray<Address>, actor: DomainActor) {
    const candidates = rows.filter(
      (row) => row.status === "external" && row.existingRecord !== null
    )
    const adoptable = new Map<string, boolean>()
    const targets = new Map<string, string | null>()
    for (const connectionId of new Set(
      candidates.flatMap((row) =>
        row.connectionId === null ? [] : [row.connectionId]
      )
    )) {
      const connection = yield* loadDomainConnectionEffect(connectionId)
      if (
        !connection ||
        !mayAdoptRecords(connection.connection.ownerId, actor)
      ) {
        continue
      }
      for (const row of candidates) {
        if (row.connectionId !== connectionId) continue
        let target = targets.get(row.relayId)
        if (target === undefined) {
          target = yield* relayPublicHostEffect(row.relayId).pipe(
            Effect.orElseSucceed(() => null)
          )
          targets.set(row.relayId, target)
        }
        const wanted =
          target === null ? null : cloudflareAddressRecord(row.hostname, target)
        adoptable.set(
          row.id,
          wanted?.type === row.existingRecord?.type &&
            wanted?.content === row.existingRecord?.content
        )
      }
    }
    return adoptable
  }
)

/**
 * Takes over the record Cloudflare already had under a hostname, as its
 * owner confirmed it: the one address record there, `record`, as they saw
 * it. Only the owner of the hostname's Cloudflare connection may: being
 * able to change an instance's routes isn't enough to take a record someone
 * made in a zone that isn't theirs. Kiln then points it at the Relay, marks
 * it as its own, and deletes it with the hostname, as a record it made.
 * Refuses, changing nothing in Cloudflare, when that record is gone or
 * changed, or when the name has several address records; what Kiln shows
 * for it is read again.
 */
export const adoptExistingWebRecordEffect = Effect.fn(
  "addresses.adoptExisting"
)(function* (
  row: WebHostnameResource & { id: string },
  input: { actor: DomainActor; record: ExistingWebRecord }
) {
  yield* withCurrentRow("dns.webRoutes.adopt", row, (current) =>
    Effect.gen(function* () {
      const owner = (yield* loadDomainConnectionEffect(
        yield* connectionOf(current)
      ))?.connection.ownerId
      if (owner === undefined || !mayAdoptRecords(owner, input.actor)) {
        return yield* DomainConfigurationError.make({
          message:
            "Only the owner of this domain's Cloudflare connection can allow Kiln to manage its records",
        })
      }
      if (current.status !== "external") {
        return yield* DomainConfigurationError.make({
          message: `Kiln already manages the record for ${current.hostname}`,
        })
      }
      const zoneId = yield* zoneOfEffect(current)
      const { apiToken } = yield* loadDomainConnectionCredentialEffect(
        yield* connectionOf(current)
      )
      const records = yield* listCloudflareRecordsEffect(
        apiToken,
        zoneId,
        current.hostname
      )
      const addresses = addressRecords(records)
      const found = existingWebRecord(records)
      // The same record can point elsewhere by now: anything other than
      // what they saw needs their say again.
      const confirmed = input.record
      if (
        !found ||
        found.id !== confirmed.id ||
        found.type !== confirmed.type ||
        found.content !== confirmed.content ||
        found.proxied !== confirmed.proxied
      ) {
        if (addresses.length > 0) {
          yield* markWebHostnameExternalEffect(
            current.id,
            externalRecordMessage(current),
            found
          )
        } else {
          // Gone: the next sync makes Kiln's own, beside any records that
          // can stay.
          yield* setAddressPendingEffect(current.id)
        }
        return yield* DomainConfigurationError.make({
          message:
            addresses.length === 0
              ? `The record for ${current.hostname} is gone from Cloudflare. Kiln will create its own on the next sync if nothing else under the name stops it.`
              : addresses.length > 1
                ? `Cloudflare has more than one A, AAAA, or CNAME record for ${current.hostname}. Delete the extra ones there first.`
                : `The record for ${current.hostname} changed in Cloudflare. Review it and try again.`,
        })
      }
      yield* adoptWebHostnameRecordEffect({
        id: current.id,
        proxied: found.proxied,
        recordId: found.id,
        recordType: found.type,
      })
    })
  )
  // Pointing it at the Relay can fail like any sync; the row says why and
  // the DNS worker retries it.
  yield* reconcileResourceAddressesEffect(row)
  publishWebHostnameChange([row.relayId])
  return yield* loadAddressEffect(row.id)
})

/**
 * Releases one hostname, such as an App's generated address, as it is once
 * work already on it finishes, and only while it's still the instance's.
 */
export const releaseWebHostnameEffect = Effect.fn("addresses.release")(
  function* (row: WebHostnameResource & { id: string }) {
    yield* withCurrentRow("dns.webRoutes.release", row, (current) =>
      Effect.gen(function* () {
        // A route's hostname follows its route; deleting it alone would let
        // another instance take a name the route still serves.
        if (!current.generated) {
          return yield* InvalidRequestError.make({
            message: `Remove the web route to delete ${current.hostname}`,
          })
        }
        if (current.routed) {
          return yield* StateConflictError.make({
            message: `A web route uses ${current.hostname}. Remove it from the routes first.`,
          })
        }
        yield* removeAddressEffect(current)
      })
    )
  }
)

/**
 * Deletes every record a deleted instance had and lets go of its names.
 * All are marked for removal first, so a delete that fails is finished by
 * the DNS worker. Reports how many it had; fails with the first that
 * couldn't be deleted, once each has had a turn.
 */
export const deleteResourceAddressesEffect = Effect.fn(
  "addresses.deleteResource"
)(
  function* (resource: WebHostnameResource) {
    yield* markResourceAddressesRemovingEffect(resource)
    const rows = yield* listResourceAddressesEffect(resource)
    const { failure } = yield* reconcileEachEffect(
      rows,
      contextFor(resource, { endpoint: null })
    )
    if (rows.some((row) => row.game)) {
      yield* invalidateManagedDomainAddressesEffect
    }
    if (failure) return yield* Effect.fail(failure.error)
    return rows.length
  },
  (effect, resource) => withDnsChange("dns.address.delete", resource, effect)
)

/**
 * Forgets a removed Relay's hostnames, deleting their records first when
 * asked. Reports how many it had.
 */
export const removeRelayAddressesEffect = Effect.fn("addresses.removeRelay")(
  function* (relayId: string, removeRecords: boolean) {
    const rows = yield* listAddressesEffect({ relayId })
    if (!removeRecords) {
      yield* deleteRelayAddressesEffect(relayId)
      yield* invalidateManagedDomainAddressesEffect
      return rows.length
    }
    // Marked first, so one whose delete fails, or is cut short, is finished
    // by the DNS worker; none is forgotten while Cloudflare still has it.
    // Each goes as it is under its instance's lock, still on this Relay,
    // whatever a save or a move under way did to it.
    yield* markRelayAddressesRemovingEffect(relayId)
    yield* invalidateManagedDomainAddressesEffect
    yield* Effect.forEach(
      rows,
      (row) =>
        withCurrentRow("dns.address.removeRelay", row, (current) =>
          current.relayId === relayId
            ? removeAddressEffect(current).pipe(Effect.ignore)
            : Effect.void
        ),
      { concurrency: 4, discard: true }
    )
    return rows.length
  }
)

/**
 * Runs `effect` on a hostname as it is under its instance's lock, so work
 * on it that started first, such as making its record, finishes first.
 * Skips it once it's gone, or moved to another instance.
 */
function withCurrentRow<E, R>(
  kind: string,
  row: WebHostnameResource & { id: string },
  effect: (current: Address) => Effect.Effect<unknown, E, R>
) {
  return withDnsChange(
    kind,
    row,
    Effect.gen(function* () {
      const current = yield* loadAddressEffect(row.id)
      if (current && sameOwner(current, row)) yield* effect(current)
    })
  )
}

/**
 * Hands a game server's addresses to the server that takes its place, as
 * moving a server to another Relay does, and points their records at where
 * the new server is reached. The old server keeps none and isn't given a
 * new one; the new one is given one only as the old one would have been.
 * Reports how many addresses moved.
 */
export const moveInstanceDomainsEffect = Effect.fn("domains.instance.move")(
  function* (
    from: { readonly instanceId: string; readonly relayId: string },
    to: DomainInstance
  ) {
    const source = instanceOwner(from)
    const target = instanceOwner({ instanceId: to.id, relayId: to.relayId })
    const moved = yield* withDnsChange(
      "dns.domain.move",
      [source, target],
      Effect.flatMap(Database, (database) =>
        // All at once, so a move cut short and run again finds either
        // nothing done or everything done.
        database.transaction("domains.instance.move", () =>
          Effect.gen(function* () {
            const optedOut = yield* loadInstanceDomainOptOutEffect(
              from.relayId,
              from.instanceId
            )
            const count = yield* reassignAddressesEffect(source, target, "game")
            yield* setInstanceDomainOptOutEffect(
              from.relayId,
              from.instanceId,
              true
            )
            // Run again, the old server is opted out and has nothing
            // left to move; the new one keeps what the first run gave it.
            if (count > 0 || !optedOut) {
              yield* setInstanceDomainOptOutEffect(to.relayId, to.id, optedOut)
            }
            return count
          })
        )
      )
    )
    yield* invalidateManagedDomainAddressesEffect
    // Its records still point at the old server until now, also when a run
    // cut short before this moved them and this run moved none.
    const assigned = yield* listInstanceGameAddressesEffect(to.relayId, to.id)
    if (moved > 0 || assigned.length > 0) {
      yield* provisionInstanceDomainEffect(to)
    }
    publishDomainChange({ instanceId: from.instanceId, relayId: from.relayId })
    publishDomainChange({ instanceId: to.id, relayId: to.relayId })
    return moved
  }
)

/**
 * Hands the rest of a game server's hostnames, the ones its web routes
 * answer on, to the one that takes its place, once its routes have moved,
 * and points them at the new Relay.
 */
export const moveResourceWebHostnamesEffect = Effect.fn("addresses.move")(
  function* (from: WebHostnameResource, to: WebHostnameResource) {
    const moved = yield* withDnsChange(
      "dns.webRoutes.move",
      [from, to],
      reassignAddressesEffect(from, to, "rest")
    )
    // Also when a run cut short before this moved them and this run moved
    // none: their records still point at the old Relay until now.
    yield* reconcileResourceAddressesEffect(to)
    publishWebHostnameChange([from.relayId, to.relayId])
    return moved
  }
)

/**
 * Checks every hostname against Cloudflare and brings it in line, retrying
 * failed ones, as Sync asks: a record deleted there is made again, a game
 * server's as a web route's. Game servers Kiln can reach are checked
 * against where they are reached now, and one without an address is given
 * its first; the rest go by what Kiln recorded. Reports how many web
 * hostnames it checked, the first failure among those, and the game servers
 * it couldn't bring in line.
 */
export const resyncAddressesEffect = Effect.fn("addresses.resync")(function* (
  instances: ReadonlyArray<DomainInstance>,
  include: (row: Address) => boolean
) {
  const [, serverFailures] = yield* Effect.partition(
    instances,
    (instance) => provisionInstanceDomainEffect(instance, true),
    { concurrency: 1 }
  )
  const reached = new Set(
    instances.map((instance) => assignmentKey(instance.relayId, instance.id))
  )
  // A game server's address was just checked with its server.
  const left = (row: Address) =>
    include(row) &&
    !(row.game && reached.has(assignmentKey(row.relayId, row.resourceId)))
  const rows = (yield* listAddressesEffect()).filter(include)
  const resources = new Map<string, WebHostnameResource>()
  for (const row of rows.filter(left)) {
    resources.set(`${row.resourceType}:${row.relayId}:${row.resourceId}`, {
      relayId: row.relayId,
      resourceId: row.resourceId,
      resourceType: row.resourceType,
    })
  }
  let failure: string | null = null
  for (const resource of resources.values()) {
    const outcome = yield* withDnsChange(
      "dns.address.resync",
      resource,
      Effect.gen(function* () {
        // Read again under the lock: a save or delete may have released
        // or moved them since the list was read.
        const current = (yield* listResourceAddressesEffect(resource)).filter(
          left
        )
        const checked = yield* reconcileEachEffect(
          current,
          contextFor(resource, { verify: true })
        )
        return checked.failure?.error.message ?? null
      })
    ).pipe(Effect.catch((error) => Effect.succeed(error.message)))
    failure ??= outcome
  }
  yield* invalidateManagedDomainAddressesEffect
  return {
    checked: rows.filter((row) => !row.game || row.routed).length,
    failure,
    serverFailures,
  }
})

function zoneOfEffect(
  row: Pick<Address, "hostname" | "vanityDomain" | "zoneId">
): Effect.Effect<string, ExternalServiceError> {
  return row.zoneId
    ? Effect.succeed(row.zoneId)
    : Effect.fail(
        domainFailure(
          `${row.vanityDomain ?? row.hostname} is no longer a configured vanity domain`
        )
      )
}

function recordIdsOf(row: Address): Array<string> {
  return [row.recordId, row.srvRecordId].filter(
    (recordId): recordId is string => recordId !== null
  )
}

const srvName = (hostname: string, service: string, protocol: string) =>
  `_${service}._${protocol}.${hostname}`

function srvRecordInput(
  hostname: string,
  port: number,
  srv: NonNullable<GameEndpoint["srv"]>,
  target: string
) {
  return {
    name: srvName(hostname, srv.service, srv.protocol),
    port,
    priority: 0,
    target,
    weight: 0,
  }
}

function assignmentOverview(assignment: Address): InstanceDomainOverview {
  return {
    address: managedDomainConnectAddress(assignment),
    directAddress: hostPortAddress(
      assignment.target ?? "",
      assignment.publicPort ?? 0
    ),
    domain: assignment.vanityDomain ?? "",
    lastError: assignment.lastError,
    srvActive: domainHasActiveSrvRecord(assignment),
    status: gameStatus(assignment.status),
    supportsSrv: assignment.supportsSrv,
    vanityLabel: vanityLabelOf(assignment.hostname, assignment.vanityDomain),
  }
}

// A game address is never `external` (see `address`).
function gameStatus(status: Address["status"]) {
  return status === "external" ? "error" : status
}

function assignmentKey(relayId: string, instanceId: string): string {
  return `${relayId}:${instanceId}`
}

// A game server, as its primary address is kept.
const primaryOf = (resource: WebHostnameResource) =>
  ({ id: resource.resourceId, type: "instance" }) as const

const tunnelAddressKey = (instanceId: string) => `tunnel:${instanceId}`

/**
 * The address a game server shows and advertises: a tunnel name that is its
 * primary, at the port it listens on in its container, since its tailnet
 * reaches the container itself; else its active domain address while that
 * still points at its public endpoint; else its own.
 */
export function managedAddressForInstance(
  addresses: z.infer<typeof managedDomainAddressMapSchema>,
  instance: Pick<
    FleetRelayInstance,
    | "brickPrimaryPort"
    | "connectAddress"
    | "id"
    | "publicHost"
    | "publicPort"
    | "relayId"
  >
): string {
  const tunnel = addresses[tunnelAddressKey(instance.id)]
  if (tunnel) {
    return instance.brickPrimaryPort === undefined
      ? tunnel.address
      : `${tunnel.address}:${instance.brickPrimaryPort}`
  }
  const assignment = addresses[assignmentKey(instance.relayId, instance.id)]
  const { publicHost, publicPort } = assignment ?? {}
  return assignment &&
    publicHost !== undefined &&
    publicPort !== undefined &&
    managedDomainEndpointMatches({ publicHost, publicPort }, instance)
    ? assignment.address
    : instance.connectAddress
}

async function loadWritableInstanceFor(
  user: AuthenticatedUser,
  relayId: string,
  instanceId: string
) {
  const relay = await requiredRelay(relayId)
  await requireRelayPermission({
    instanceId,
    permission: "instance.network.write",
    relayId,
    user,
  })
  const snapshot = relaySnapshotSchema.parse(
    await runAppEffect(
      "relay.snapshot.domain",
      relayJsonEffect(relay, "/v1/snapshot", (input) => input)
    )
  )
  const instance = snapshot.instances.find((item) => item.id === instanceId)
  if (!instance) {
    throw ResourceNotFoundError.make({
      message: "Game server not found",
      resource: "instance",
    })
  }
  return relayInstanceSchema.parse(instance)
}

async function requiredRelay(id: string): Promise<PersistedRelay> {
  return activeRelay(id)
}

/**
 * The note on a record Kiln makes for a hostname, naming its instance. Its
 * marker is the hostname's own ID, which stays the same when its game
 * server moves, so a record Kiln never heard back about is found again
 * either way.
 */
function recordComment(row: Address): string {
  return kilnRecordComment(
    `${instanceKind(row.resourceType)} ${row.resourceId}`,
    recordMarker(row)
  )
}

function recordMarker(row: Pick<Address, "id">): string {
  return `kiln:${row.id}`
}

function domainFailure(message: string): ExternalServiceError {
  return ExternalServiceError.make({ message, service: "Cloudflare" })
}

export function publishWebHostnameChange(relayIds: ReadonlyArray<string>) {
  publishRealtimeChange({
    audience: { kind: "relays", relayIds: [...new Set(relayIds)] },
    topics: ["domains"],
    type: "hearth.invalidate",
  })
}
