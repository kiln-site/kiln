import {
  projectRelayInstanceOverview,
  relayDirectoryPageSchema,
  relayFileContentSchema,
  relaySnapshotSchema,
} from "@workspace/contracts"
import { Effect } from "effect"

import { ResourceNotFoundError } from "@/effect/errors"
import { forkAppEffect, runAppEffect, traceAppPromise } from "@/effect/runtime"
import {
  allowedInstanceIdsForUser,
  canReadRelayNode,
  isPlatformAdmin,
  listUserGrants,
  requireFileRootPermission,
  visibleRelaysForUser,
  type AccessGrant,
} from "@/lib/access-control"
import type { AuthenticatedUser } from "@/lib/auth-session"
import { grantHasPermission } from "@/lib/permissions"
import {
  cachedRelayFallbackJsonEffect,
  cachedRelayJsonEffect,
  relayCachePolicy,
  relayFetchEffect,
  relayJsonEffect,
  writeRelayCache,
  type RelayEndpoint,
} from "@/lib/relay-client"
import {
  isRelayUpdating,
  relayConnectionFailing,
  relayConnectionNode,
  relayConnectionSnapshot,
  relayConnectionState,
} from "@/lib/relay-connection"
import { relayConsoleTransport } from "@/lib/relay-console-route"
import type { RelayFleetSnapshot, RelayReachability } from "@/lib/relay-fleet"
import {
  activeRelay,
  listPersistedRelays,
  type PersistedRelay,
} from "@/lib/relay-registry"
import {
  applyManagedDomainAddressesEffect,
  reportedWebDnsTarget,
} from "@/server/addresses.server"

// The Relays and game servers a person can see, from what each Relay last
// pushed Hearth or Hearth holds of it, and the file roots they may read:
// the reads Hearth's pages and the CLI share, each taking the person rather
// than reading a session.

const relayWarningIntervalMs = 60_000
const relayWarningAt = new Map<string, number>()

// Reading pushed snapshots skips the read-through cache, which also keeps a
// Relay's last-known snapshot for while it is offline. Keep that current, at
// most every few seconds per Relay.
const lastKnownSnapshotIntervalMs = 15_000
const lastKnownSnapshotWrites = new Map<string, number>()

function rememberPushedSnapshot(
  relayId: string,
  snapshot: NonNullable<ReturnType<typeof relayConnectionSnapshot>>
) {
  const now = Date.now()
  const last = lastKnownSnapshotWrites.get(relayId)
  if (last !== undefined && now - last < lastKnownSnapshotIntervalMs) return
  lastKnownSnapshotWrites.set(relayId, now)
  forkAppEffect(
    "relay.snapshot.remember",
    writeRelayCache(relayCachePolicy.snapshot(relayId), snapshot)
  )
}

/**
 * One game server's page: the server and its node, in the fleet snapshot's
 * shape, and its Relay's connection, found by the server's instance ID among
 * every game server the reader can see. Connected Relays answer from the
 * state they push to Hearth, without a Relay round trip.
 */
export async function readServerWorkspace(
  user: AuthenticatedUser,
  serverId: string
) {
  const { grants, relays: visibleRelays } = await authorizedRelays(
    user,
    await listPersistedRelays()
  )
  const entries = await Promise.all(
    visibleRelays
      .filter((relay) => relay.enabled)
      .map(async (relay) => {
        const pushed = relayConnectionSnapshot(relay.id)
        if (pushed) rememberPushedSnapshot(relay.id, pushed)
        return pushed
          ? {
              relay,
              snapshot: authorizeRelaySnapshot(pushed, relay, user, grants),
              status: "connected" as const,
            }
          : authorizedRelayEntry(relay, user, grants, {
              fallbackOnError: true,
              warnOnUnavailable: false,
            })
      })
  )
  // An instance ID is unique across every Relay, so it names one server.
  const entry = entries.find(({ snapshot }) =>
    snapshot?.instances.some((instance) => instance.id === serverId)
  )
  if (!entry?.snapshot) return { status: "not-found" as const }
  const snapshot = await mergeRelaySnapshots([
    {
      ...entry,
      snapshot: {
        ...entry.snapshot,
        instances: entry.snapshot.instances.filter(
          (candidate) => candidate.id === serverId
        ),
      },
    },
  ])
  return {
    status: "found" as const,
    relay: publicRelayState(entry),
    snapshot,
  }
}

function warnRelayUnavailable(relayId: string, cause: unknown) {
  const now = Date.now()
  const lastWarning = relayWarningAt.get(relayId) ?? 0
  if (now - lastWarning < relayWarningIntervalMs) return
  relayWarningAt.set(relayId, now)
  console.warn(`[Kiln Relay] Could not reach Relay ${relayId}:`, cause)
}

async function relayRequestRaw(
  relay: RelayEndpoint,
  path: string,
  init?: RequestInit,
  timeoutMs?: number,
  subject?: string
): Promise<unknown> {
  return runAppEffect(
    "relay.json",
    relayJsonEffect(relay, path, (input) => input, init, timeoutMs, subject)
  )
}

async function relaySnapshot(relay: RelayEndpoint) {
  return runAppEffect(
    "relay.snapshot",
    cachedRelayJsonEffect({
      decode: relaySnapshotSchema.parse,
      path: "/v1/snapshot",
      policy: relayCachePolicy.snapshot(relay.id),
      relay,
    })
  )
}

export async function freshRelaySnapshot(relay: RelayEndpoint) {
  return relaySnapshotSchema.parse(await relayRequestRaw(relay, "/v1/snapshot"))
}

async function relayFallbackSnapshot(relay: RelayEndpoint) {
  return runAppEffect(
    "relay.snapshotFallback",
    cachedRelayFallbackJsonEffect({
      decode: relaySnapshotSchema.parse,
      policy: relayCachePolicy.snapshot(relay.id),
    })
  )
}

function authorizeRelaySnapshot(
  snapshot: Awaited<ReturnType<typeof relaySnapshot>>,
  relay: RelayEndpoint,
  user: AuthenticatedUser,
  grants: ReadonlyArray<AccessGrant>
) {
  const allowed = allowedInstanceIdsForUser(
    user,
    relay.id,
    snapshot.instances.map((instance) => instance.id),
    grants
  )
  const instances = snapshot.instances.flatMap((item) =>
    allowed.has(item.id) ? [projectRelayInstanceOverview(item)] : []
  )
  return {
    ...snapshot,
    node: canReadRelayNode(user, relay.id, grants) ? snapshot.node : null,
    instances,
  }
}

export async function authorizedRelayEntry(
  relay: PersistedRelay,
  user: AuthenticatedUser,
  grants: ReadonlyArray<AccessGrant>,
  options: {
    fallbackOnError: boolean
    fresh?: boolean
    warnOnUnavailable: boolean
  }
) {
  const fallback = Effect.tryPromise({
    try: () => relayFallbackSnapshot(relay),
    catch: (fallbackCause) => fallbackCause,
  }).pipe(
    Effect.option,
    Effect.map((snapshot) => ({
      snapshot: snapshot._tag === "Some" ? snapshot.value : null,
      status: "unreachable" as const,
    }))
  )
  const live = Effect.tryPromise({
    try: () =>
      options.fresh ? freshRelaySnapshot(relay) : relaySnapshot(relay),
    catch: (cause) => cause,
  }).pipe(
    Effect.map((snapshot) => ({
      snapshot,
      status: "connected" as const,
    })),
    Effect.catch((cause) => {
      if (!options.fallbackOnError) return Effect.fail(cause)
      if (options.warnOnUnavailable) {
        warnRelayUnavailable(relay.id, cause)
      }
      return fallback
    })
  )
  // A read through a Relay this process has failed to reach waits for a
  // reconnect attempt, up to the request timeout, which holds page loads for
  // seconds. Connections are retried in the background and push a fresh
  // snapshot when they return, so serve the last one Hearth holds instead.
  // A first connection after startup is allowed to finish.
  const failing =
    options.fallbackOnError &&
    !options.fresh &&
    relayConnectionFailing(relay.id)
  return Effect.runPromise(
    (failing ? fallback : live).pipe(
      Effect.map(({ snapshot, status }) => ({
        relay,
        snapshot: snapshot
          ? authorizeRelaySnapshot(snapshot, relay, user, grants)
          : null,
        status,
      }))
    )
  )
}

export async function relayFetch(
  relay: RelayEndpoint,
  path: string,
  init?: RequestInit,
  timeoutMs?: number,
  subject?: string
): Promise<Response> {
  return runAppEffect(
    "relay.fetch",
    relayFetchEffect(relay, path, init, timeoutMs, subject)
  )
}

export function instanceRelay(relayId: string) {
  return activeRelay(relayId, () =>
    ResourceNotFoundError.make({
      resource: "relay",
      message: "No Relay owns this instance",
    })
  )
}

/**
 * One grant load covers the whole fleet: relay visibility, per-relay instance
 * filtering, and node readability all read the same resolved set.
 */
export async function authorizedRelays(
  user: AuthenticatedUser,
  relays: Array<PersistedRelay>
): Promise<{ grants: Array<AccessGrant>; relays: Array<PersistedRelay> }> {
  const grants = isPlatformAdmin(user) ? [] : await listUserGrants(user.id)
  return { grants, relays: visibleRelaysForUser(user, relays, grants) }
}

export async function mergeRelaySnapshots(
  entries: Array<{
    relay: PersistedRelay
    snapshot: Awaited<ReturnType<typeof authorizeRelaySnapshot>> | null
    status: RelayReachability
  }>
): Promise<RelayFleetSnapshot> {
  const instances = entries.flatMap(({ relay, snapshot, status }) =>
    (snapshot?.instances ?? []).map((instance) => ({
      ...instance,
      relayId: relay.id,
      relayName: relay.name,
      relayStatus: status,
      relayUpdating: isRelayUpdating(relay.id),
    }))
  )
  const managedInstances = await runAppEffect(
    "domains.assignments.apply",
    applyManagedDomainAddressesEffect(instances)
  )
  return {
    nodes: entries.flatMap(({ relay, snapshot, status }) =>
      snapshot?.node
        ? [
            {
              ...snapshot.node,
              relayId: relay.id,
              relayName: relay.name,
              relayStatus: status,
              relayUpdating: isRelayUpdating(relay.id),
            },
          ]
        : []
    ),
    instances: managedInstances,
  }
}

export function publicRelayState<
  TStatus extends RelayReachability | "paused",
>(entry: {
  relay: PersistedRelay
  snapshot?: Awaited<ReturnType<typeof authorizeRelaySnapshot>> | null
  status: TStatus
}) {
  const proxyMode = entry.snapshot?.relay?.proxyMode
  return {
    browserOrigin:
      entry.snapshot?.relay?.browserOrigin ?? entry.relay.browserOrigin,
    consoleTransport: relayConsoleTransport(proxyMode),
    id: entry.relay.id,
    name: entry.relay.name,
    status: entry.status,
    updating: entry.status !== "paused" && isRelayUpdating(entry.relay.id),
  }
}

/**
 * Each Relay a person manages or reads and what Hearth holds of it, without
 * a round trip to it: paused, or whether this process holds its live
 * connection, and the node that connection last pushed (kept current by node
 * resource deltas), which is null while there is none. Another Hearth
 * process's sockets are not consulted.
 */
export async function readRelayOverviews(
  user: AuthenticatedUser,
  relayId?: string
) {
  return (await managedRelays(user, relayId)).map((relay) => ({
    relay,
    status: !relay.enabled
      ? ("paused" as const)
      : relayConnectionState(relay.id).status === "authenticated"
        ? ("connected" as const)
        : ("unreachable" as const),
    node: relay.enabled ? relayConnectionNode(relay.id) : null,
  }))
}

/**
 * For a Relay the caller may read. The Relay advertises its own host
 * through SFTP and can report a different public host for web DNS.
 */
export function relayAddressDetails(relay: PersistedRelay) {
  if (!relay.enabled) return { advertisedHost: null, webDnsTarget: null }
  const snapshot = relayConnectionSnapshot(relay.id)
  return {
    advertisedHost: snapshot?.relay?.sftp.host ?? null,
    webDnsTarget: reportedWebDnsTarget(snapshot) ?? {
      host: relay.hostname,
      source: "connection" as const,
    },
  }
}

/**
 * Live node usage for the overview map and the Relay Info page, from each
 * Relay's overview. A Relay shows no reading while this process has no
 * connection to it.
 */
export async function readRelayNodeReadings(user: AuthenticatedUser) {
  return (await readRelayOverviews(user)).flatMap(({ node, relay }) =>
    node
      ? [
          {
            cpu: node.cpu,
            memory: node.memory,
            relayId: relay.id,
            storage: node.storage,
          },
        ]
      : []
  )
}

/** One page of a folder in a file root, for a person who may read it. */
export async function readRelayDirectoryPage(
  person: AuthenticatedUser,
  data: {
    readonly cursor?: string | undefined
    readonly instanceId: string
    readonly path: string
    readonly relayId: string
  }
) {
  const relay = await instanceRelay(data.relayId)
  await requireFileRootPermission(person, relay.id, data.instanceId, "read")
  const search = new URLSearchParams({ path: data.path })
  if (data.cursor) search.set("cursor", data.cursor)
  return runAppEffect(
    "relay.directory",
    relayJsonEffect(
      relay,
      `/v1/instances/${encodeURIComponent(data.instanceId)}/directory?${search.toString()}`,
      relayDirectoryPageSchema.parse
    )
  )
}

/** A file in a file root, for a person who may read it. */
export async function readRelayFile(
  person: AuthenticatedUser,
  data: {
    readonly instanceId: string
    readonly path: string
    readonly relayId: string
  }
) {
  const relay = await instanceRelay(data.relayId)
  await requireFileRootPermission(person, relay.id, data.instanceId, "read")
  return traceAppPromise("relay.file", async () => {
    const response = await relayFetch(
      relay,
      `/v1/instances/${encodeURIComponent(data.instanceId)}/file?path=${encodeURIComponent(data.path)}`
    )
    return relayFileContentSchema.parse(await response.json())
  })
}

/**
 * The Relays a person manages or reads, paused ones included: all of them
 * for a platform administrator, otherwise those a grant on the Relay lets
 * them read.
 */
export async function managedRelays(
  user: AuthenticatedUser,
  relayId?: string
): Promise<Array<PersistedRelay>> {
  const relays = await listPersistedRelays()
  if (isPlatformAdmin(user)) {
    return relayId ? relays.filter((relay) => relay.id === relayId) : relays
  }
  const grants = await listUserGrants(user.id, relayId)
  return relays.filter(
    (relay) =>
      (!relayId || relay.id === relayId) &&
      grants.some(
        (grant) =>
          grant.relayId === relay.id &&
          grant.resourceType === "relay" &&
          grantHasPermission(grant, "relay.read")
      )
  )
}
