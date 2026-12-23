import { getCACertificates } from "node:tls"
import { cloudflareRayAttributes } from "@workspace/telemetry"
import { randomUUID, sign, verify } from "node:crypto"
import {
  Cause,
  Effect,
  Fiber,
  Option,
  Result,
  Schema,
  Semaphore,
  Tracer,
} from "effect"
import { HttpTraceContext } from "effect/http"
import { WebSocket } from "ws"

import {
  RelayControlServerMessageSchema,
  applyRelaySnapshotDelta,
  createRelaySnapshotDelta,
  gameServerHealth,
  isAuditedRelayControlOperation,
  relayAuthenticationWindowMs,
  relayBackupFailureCodesV1Feature,
  relayAuthChallengeTranscript,
  relayAuthResponseTranscript,
  relayControlDeadlineMs,
  relayControlMaxFrameBytes,
  relayControlOperationChanges,
  relayControlOperationRefusedWhilePaused,
  RelayOperationLookupSchema,
  relayControlRequestTimeoutMs,
  relayControlProtocol,
  relayDialIssueSchema,
  relayDialIssue,
  type RelayDialIssue,
  relayDialCloseCodes,
  relayDialGraceMs,
  relaySnapshotControlDelta,
  relaySnapshotDeltaFeature,
  relaySnapshotDeltaSchema,
  relaySnapshotNodeResourcesFeature,
  relaySnapshotSchema,
  updateWaitingPhase,
} from "@workspace/contracts"
import type {
  InstanceHealth,
  RelayAuthChallenge,
  RelayControlOperation,
  RelayControlRequest,
  RelayNode,
  RelayPlatformManagement,
  RelayProxyBrowserMetadata,
  RelayProxyMode,
  RelaySnapshot,
  RelaySnapshotDelta,
  RelaySystemUpdate,
  RelayWork,
} from "@workspace/contracts"
import {
  backupRepositoryAccessRequestSchema,
  hearthTerminalOutputSchema,
} from "@workspace/contracts"
import { scheduledBucketBackupRequestSchema } from "@workspace/contracts/schedules"

import { normalizeRemoteAddress } from "@/lib/public-remote-address.server"
import {
  allowsControlDial,
  controlOrder,
  type RelayControlDirection,
} from "@/lib/relay-routes"
import {
  formatHost,
  hearthDialUrl,
  relayControlSocketUrl,
  relayControlEndpoint,
  type RelayEndpoint,
} from "@/lib/relay-control-endpoint"
import type { Database } from "@/effect/database"
import { RelayUnavailableError } from "@/effect/errors"
import { loadedKilnInstallationId } from "@/effect/installation"
import {
  forkAppEffect,
  forkAppWorker,
  forkAppEffectInTrace,
  logAppEvent,
  reportAppError,
  runAppEffect,
} from "@/effect/runtime"
import { ensuringPromise, forkPromise, promiseEffect } from "@/effect/promise"
import { hearthContainerClaim } from "@/lib/hearth-container"
import type { RelayConnectionCredentials } from "@/lib/relay-registry"
import { resolveSftpAuthorization } from "@/lib/sftp-authorization"
import { relayControlFailureError } from "@/lib/relay-control-errors"
import { publishRealtimeChange } from "@/lib/realtime-source.server"
import { CurrentOperation, outsideOperation } from "@/operations/current"
import { shownInActivity } from "@/lib/activity"
import { publishActivity } from "@/lib/activity-realtime.server"
import { relayPausedError } from "@/lib/relay-availability"
import {
  countHearthRefusal,
  recordRelayConnectionDrop,
  recordRelayConnectionRestored,
  recordRelayRequest,
  type RelayConnectionCapacity,
} from "@/lib/relay-metrics"

export { relayControlEndpoint }
export type { RelayEndpoint }

const MAX_BACKOFF_MS = 30_000
class RelayRequestTimeoutError extends Error {
  override readonly name = "RelayRequestTimeoutError"
}

export type RelayConnectionStatus =
  | "authenticated"
  | "connecting"
  | "disconnected"
  | "unreachable"

export interface RelayConnectionState {
  lastError: string | null
  status: RelayConnectionStatus
  updatedAt: number
}

interface BrowserAuthorizationReadiness {
  promise: Promise<number>
  reject: (cause: Error) => void
  resolve: (issuerGeneration: number) => void
}

interface ReportedRelayUpdates {
  // Set while the Relay is away after reporting them; when it fires, a
  // running update stops counting.
  expiry?: ReturnType<typeof setTimeout>
  expired?: true
  updates: ReadonlyArray<RelaySystemUpdate>
}

declare global {
  var kilnRelayConnections: Map<string, RelayConnection> | undefined
  var kilnRelayWork: Map<string, RelayWork> | undefined
  var kilnRelayUpdates: Map<string, ReportedRelayUpdates> | undefined
}

const connections = (globalThis.kilnRelayConnections ??= new Map())
// The updates each Relay reported in its latest snapshot. A Relay reports them
// again on every connection, so a Hearth replaced mid-update learns how they
// went from the Relays. They outlive the connection, so a Relay replacing
// itself is still shown updating while it's away, for a while.
const relayUpdates = (globalThis.kilnRelayUpdates ??= new Map())
// What each Relay said a restart of it would cut off, in its latest
// snapshot.
const relaysWork: Map<string, RelayWork> = (globalThis.kilnRelayWork ??=
  new Map())
const ABSENT_RELAY_UPDATE_MS = 15 * 60_000

/** Which journal of a Relay's changes a command is meant for. */
export interface RelayJournal {
  /** The pairing the Relay journals Hearth's changes under. */
  readonly clientId: string
  /** The journal itself, made anew when the Relay's state is rebuilt. */
  readonly journalId: string
}

/** What a command carries besides its operation and payload. */
export interface RelayRequestFrame {
  /**
   * A change's operation ID, when the caller keeps it to ask how the change
   * went (`operation.get`) after losing its answer.
   */
  readonly operationId?: string | undefined
  /**
   * The journal the caller first sent it to. Sent to any other, by another
   * pairing or after the Relay's state was rebuilt, it's refused with
   * `journal_changed` instead.
   */
  readonly journal?: RelayJournal | undefined
  /**
   * The Hearth operation it's a step of, and which step, for the Relay's
   * traces and audit. Left out, it's the operation it's sent in, if any.
   */
  readonly parent?: RelayControlRequest["parent"]
}

/**
 * Sends one request to a Relay. A change gets an operation ID, and one a
 * person or CLI credential asked for (`subject`) is recorded in Hearth's
 * audit before it's sent and given its outcome after. A paused Relay
 * (`enabled: false`) is sent no changes.
 */
export async function relayRpc(
  relay: RelayEndpoint & { readonly enabled?: boolean },
  operation: RelayControlOperation,
  payload: unknown,
  timeoutMs = operation === "instance.delete"
    ? relayControlDeadlineMs(operation)
    : 10_000,
  subject?: string,
  signal?: AbortSignal,
  frame: RelayRequestFrame = {}
): Promise<unknown> {
  const knownOperationId = frame.operationId
  const changes = relayControlOperationChanges(operation)
  if (
    relay.enabled === false &&
    relayControlOperationRefusedWhilePaused(operation)
  ) {
    throw relayPausedError()
  }
  const operationId = changes ? (knownOperationId ?? randomUUID()) : undefined
  const audit =
    operationId !== undefined && subject !== undefined
      ? auditChange((hearthAudit) =>
          hearthAudit.recordRelayChangeStarted({
            operation,
            operationId,
            payload,
            relayId: relay.id,
            subject,
          })
        )
      : null
  if (audit) await audit.started
  const result = await Effect.runPromise(
    Effect.result(
      promiseEffect(() =>
        relaySend(relay, operation, payload, timeoutMs, subject, signal, {
          ...frame,
          operationId,
        })
      )
    )
  )
  if (audit && operationId) {
    audit.finish((hearthAudit) =>
      hearthAudit.recordRelayChangeFinished({
        operationId,
        ...(Result.isSuccess(result)
          ? { outcome: "succeeded" }
          : hearthAudit.relayChangeFailure(result.failure)),
      })
    )
  }
  if (Result.isFailure(result)) throw result.failure
  return result.success
}

function connectionFor(relay: RelayEndpoint): RelayConnection {
  const effectiveRelay = relayControlEndpoint(relay)
  let connection = connections.get(relay.id)
  // Vite preserves this global registry across SSR reloads. Existing instances
  // remain usable through their own prototype; replacing them based on
  // instanceof lets old and new module generations continuously evict each
  // other while long-lived requests are still active.
  if (connection && !connection.matches(effectiveRelay)) {
    connection.close()
    // The addresses stay out: logs are exported.
    logAppEvent("warning", "Relay's address changed, so Hearth reconnects", {
      "kiln.relay.id": relay.id,
    })
    connections.delete(relay.id)
    connection = undefined
  }
  if (!connection) {
    connection = new RelayConnection(effectiveRelay)
    connections.set(relay.id, connection)
  }
  return connection
}

// Throws unless the Relay signed `challenge`. One on a socket the Relay
// opened must also be the one this Hearth asked for with `dialNonce`, for
// this client; one on a socket Hearth opened is bound by the TLS Hearth
// checked instead.
function checkRelayChallenge(
  relayId: string,
  credentials: RelayConnectionCredentials,
  challenge: RelayAuthChallenge,
  dialNonce: string | undefined
): void {
  const dial = challenge.dial
  if (
    dialNonce === undefined
      ? dial !== undefined
      : dial === undefined ||
        dial.hearthNonce !== dialNonce ||
        dial.clientId !== credentials.clientId
  ) {
    throw new Error("Relay challenge isn't for this connection")
  }
  // A Relay not yet updated to instance IDs names itself by its
  // fingerprint, and connects only so Hearth can update it.
  const named =
    challenge.relayId === relayId ||
    (credentials.relayFingerprint !== null &&
      challenge.relayId === credentials.relayFingerprint)
  if (
    !named ||
    !verify(
      null,
      Buffer.from(relayAuthChallengeTranscript(challenge)),
      credentials.relayPublicKeyPem,
      Buffer.from(challenge.signature, "base64url")
    )
  ) {
    throw new Error("Relay identity challenge could not be verified")
  }
}

/**
 * Which way a control connection the Relay opened came in, as its session's
 * logs say: through Cloudflare, the request and data centre. Addresses are
 * left out, since logs are exported.
 */
export interface RelayControlIngress {
  readonly "kiln.relay.control.cf_colo": string | null
  readonly "kiln.relay.control.cf_ray": string | null
}

// A connection Hearth opened.
const hearthOpened: RelayControlIngress = {
  "kiln.relay.control.cf_colo": null,
  "kiln.relay.control.cf_ray": null,
}

/**
 * Takes a control connection a Relay opened to this Hearth, once its
 * challenge for Hearth's `nonce` arrived, unless Hearth keeps the one it
 * has (see `RelayConnection.adopt`).
 */
export function adoptRelayControlSocket(
  relay: RelayEndpoint,
  socket: WebSocket,
  challenge: RelayAuthChallenge,
  nonce: string,
  ingress: RelayControlIngress
): Promise<void> {
  return connectionFor(relay).adopt(socket, challenge, nonce, ingress)
}

// Only outcomes of actual control attempts. In particular, never contact
// a standby or blocked endpoint for the sake of drawing a map.
interface RouteCheck {
  cloudflare: string | null
  issue: string | null
  address: string | null
}

const dialFailures: Record<NonNullable<RelayDialIssue>, string> = {
  dns: "DNS failed",
  refused: "Refused",
  timeout: "Timed out",
  tls: "TLS failed",
  unreachable: "Unreachable",
}

export function relayRouteChecks(id: string): Record<string, RouteCheck> {
  return Object.fromEntries(connections.get(id)?.routeChecks ?? [])
}

export function activeRelayRoute(id: string) {
  const connection = connections.get(id)
  return connection?.state.status === "authenticated"
    ? connection.activeRoute
    : null
}

export function relayConnectionOpener(
  relayId: string
): RelayControlDirection | null {
  const connection = connections.get(relayId)
  return connection?.state.status === "authenticated" ? connection.opener : null
}

/**
 * Tells a Relay whether this Hearth holds it paused, connecting to it if
 * need be. The connection keeps telling it, on every connect and while the
 * Relay reports otherwise, so a pause or resume it missed still arrives.
 */
/**
 * The journal a Relay keeps this Hearth's changes in, once connected: what
 * a change sent now is meant for (`RelayRequestFrame.journal`).
 */
export async function relayJournal(
  relay: RelayEndpoint
): Promise<RelayJournal | null> {
  return runAppEffect("relay.journal", connectionFor(relay).journal())
}

export async function setRelayPause(
  relay: RelayEndpoint,
  paused: boolean
): Promise<void> {
  await runAppEffect("relay.pause.set", connectionFor(relay).holdPaused(paused))
}

async function relaySend(
  relay: RelayEndpoint,
  operation: RelayControlOperation,
  payload: unknown,
  timeoutMs: number,
  subject: string | undefined,
  signal: AbortSignal | undefined,
  frame: RelayRequestFrame
): Promise<unknown> {
  const connection = connectionFor(relay)
  const { result, sentFor } = await runAppEffect(
    `relay.rpc.${operation}`,
    Effect.all({
      result: connection.request(
        operation,
        payload,
        timeoutMs,
        subject,
        frame.operationId,
        frame
      ),
      sentFor: CurrentOperation,
    }),
    { signal }
  )
  // A change Activity shows by Hearth's record of it is told of once that
  // is written, so a page never shows the request alone meanwhile.
  if (
    subject &&
    isAuditedRelayControlOperation(operation) &&
    !(sentFor && shownInActivity(sentFor.name))
  ) {
    publishActivity(relay.id)
  }
  return result
}

/**
 * Whether a Relay is being replaced by its update. One whose update still
 * waits for its deployments carries on as usual (`isRelayUpdateStarted`).
 */
export function isRelayUpdating(relayId: string): boolean {
  const reported = relayUpdates.get(relayId)
  return (
    reported?.expired === undefined &&
    reported?.updates.some(isRunningRelayUpdate) === true
  )
}

/** Whether a Relay's own update was started, waiting or not. */
export function isRelayUpdateStarted(relayId: string): boolean {
  const reported = relayUpdates.get(relayId)
  return (
    reported?.expired === undefined &&
    reported?.updates.some(
      ({ component, status }: RelaySystemUpdate) =>
        component === "relay" && status === "running"
    ) === true
  )
}

/** What a connected Relay would cut off by restarting, or null. */
export function relayWork(relayId: string): RelayWork | null {
  return relayConnected(relayId) ? (relaysWork.get(relayId) ?? null) : null
}

/**
 * Whether a Relay is about to restart, for an update or because someone
 * asked, so nothing new is deployed there until it's back.
 */
export function relayHoldsDeployments(relayId: string): boolean {
  return (
    isRelayUpdating(relayId) || (relaysWork.get(relayId)?.wait ?? null) !== null
  )
}

/** Whether a Relay reports Hearth's own update running. */
export function isHearthUpdating(): boolean {
  for (const reported of relayUpdates.values()) {
    if (
      reported.expired === undefined &&
      reported.updates.some(isRunningHearthUpdate)
    ) {
      return true
    }
  }
  return false
}

/**
 * The updates a Relay reported, running or finished, or null when it hasn't
 * reported any to this Hearth process or predates reporting them.
 */
export function relaySystemUpdates(
  relayId: string
): ReadonlyArray<RelaySystemUpdate> | null {
  return relayUpdates.get(relayId)?.updates ?? null
}

/**
 * Whether a Relay's reported updates are current: `reporting` once this
 * process has its snapshot on the current connection, `unsupported` when that
 * snapshot has none because the Relay predates reporting them, and
 * `unavailable` until then. What it reported before going away is kept, but
 * isn't current.
 */
export function relayUpdateReportState(
  relayId: string
): "reporting" | "unavailable" | "unsupported" {
  if (!connections.get(relayId)?.pushedNode) return "unavailable"
  return relayUpdates.has(relayId) ? "reporting" : "unsupported"
}

/**
 * How every instance on a Relay is, of every kind, as it last reported over
 * its current connection. Null while this process doesn't know: the Relay
 * is away, or hasn't looked at its containers yet.
 */
export function relayInstanceHealth(
  relayId: string
): ReadonlyArray<InstanceHealth> | null {
  return connections.get(relayId)?.instanceHealth ?? null
}

function rememberRelayUpdates(relayId: string, node: RelayNode): void {
  const wasUpdating = isRelayUpdating(relayId)
  const wasHearthUpdating = isHearthUpdating()
  const held = relayHoldsDeployments(relayId)
  if (node.work) relaysWork.set(relayId, node.work)
  else relaysWork.delete(relayId)
  const previous = relayUpdates.get(relayId)
  clearTimeout(previous?.expiry)
  if (node.updates) {
    relayUpdates.set(relayId, { updates: node.updates })
  } else {
    relayUpdates.delete(relayId)
  }
  if (isRelayUpdating(relayId) !== wasUpdating) publishRelayState(relayId)
  if (isHearthUpdating() !== wasHearthUpdating) publishHearthUpdateState()
  if (held && !relayHoldsDeployments(relayId)) startHeldDeployments()
}

let startingHeldDeployments = false

// Deployments wait while their Relay is away or about to restart. The sweep
// would find they can start within a minute; this has them start at once.
function startHeldDeployments(): void {
  // Every Relay connects as Hearth starts, and one pass does for all.
  if (startingHeldDeployments) return
  startingHeldDeployments = true
  outsideOperation(() =>
    forkAppEffect(
      "relay.deployments.resume",
      Effect.gen(function* () {
        // Imported here, since operations reach their Relays through this.
        const { readmitWaitingOperations } = yield* Effect.gen(function* () {
          const [durable, { lanesOpen }] = yield* Effect.promise(() =>
            Promise.all([
              import("@/operations/durable"),
              import("@/operations/lanes"),
            ])
          )
          yield* lanesOpen
          yield* Effect.sleep("100 millis")
          return durable
        }).pipe(
          // One that connects from here on needs a pass of its own.
          Effect.ensuring(
            Effect.sync(() => {
              startingHeldDeployments = false
            })
          )
        )
        yield* readmitWaitingOperations
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Held deployments weren't started", cause)
        )
      )
    )
  )
}

// A Relay that goes away mid-update, its own or Hearth's, stops counting as
// updating after a while, and that is announced then.
function noteRelayUpdatesAbsent(relayId: string): void {
  const reported = relayUpdates.get(relayId)
  if (
    !reported ||
    reported.expiry ||
    (!isRelayUpdateStarted(relayId) &&
      !reported.updates.some(isRunningHearthUpdate))
  ) {
    return
  }
  reported.expiry = setTimeout(() => {
    const wasHearthUpdating = isHearthUpdating()
    reported.expired = true
    if (relayUpdates.get(relayId) === reported) publishRelayState(relayId)
    if (isHearthUpdating() !== wasHearthUpdating) publishHearthUpdateState()
  }, ABSENT_RELAY_UPDATE_MS)
  reported.expiry.unref()
}

// Updates stay in Hearth's report cache: Hearth's own are only for platform
// administrators, and a browser has no use for a phase change. So does what
// the Relay is doing, which only those about to restart it ask for.
function withoutUpdates(node: RelayNode): RelayNode {
  const { updates: _updates, work: _work, ...rest } = node
  return rest
}

// Health names every instance on the Relay, so it stays in Hearth too:
// `relayInstanceHealth` answers for it, and browsers are told what they may
// read.
function withoutHealth<T extends { health?: unknown }>(
  value: T
): Omit<T, "health"> {
  const { health: _health, ...rest } = value
  return rest
}

function isRunningRelayUpdate(update: RelaySystemUpdate): boolean {
  return update.component === "relay" && isReplacing(update)
}

function isRunningHearthUpdate(update: RelaySystemUpdate): boolean {
  return update.component === "hearth" && isReplacing(update)
}

function isReplacing(update: RelaySystemUpdate): boolean {
  return update.status === "running" && update.phase !== updateWaitingPhase
}

function publishRelayState(relayId: string): void {
  publishRealtimeChange({
    relayId,
    status:
      relayConnectionState(relayId).status === "authenticated"
        ? "connected"
        : "unreachable",
    type: "relay.state",
    updating: isRelayUpdating(relayId),
  })
  publishRelayUpdateIndicator(relayId)
}

// The sidebar's update button follows each Relay's update, version and
// reachability, and Hearth's own update for admins.
function publishRelayUpdateIndicator(relayId: string): void {
  publishRealtimeChange({
    audience: { kind: "relays", relayIds: [relayId] },
    topics: ["updates"],
    type: "hearth.invalidate",
  })
}

function publishHearthUpdateState(): void {
  publishRealtimeChange({
    audience: { kind: "platform-admins" },
    topics: ["updates"],
    type: "hearth.invalidate",
  })
}

/**
 * Whether this process has failed to reach the Relay since it last
 * authenticated. A first connection after startup is still in progress, not
 * failing.
 */
export function relayConnectionFailing(relayId: string): boolean {
  return connections.get(relayId)?.failing ?? false
}

/** Whether this process is connected to the Relay and authenticated. */
export function relayConnected(relayId: string): boolean {
  return connections.get(relayId)?.state.status === "authenticated"
}

export function relayConnectionState(relayId: string): RelayConnectionState {
  return (
    connections.get(relayId)?.state ?? {
      lastError: null,
      status: "disconnected",
      updatedAt: Date.now(),
    }
  )
}

/**
 * The Relay node last pushed over this Hearth process's own control socket.
 * Each process keeps its own connections, so this is null until this process
 * has authenticated with the Relay. Callers must authorize the reader first.
 */
export function relayConnectionNode(relayId: string): RelayNode | null {
  return connections.get(relayId)?.pushedNode ?? null
}

/** The proxy mode from the snapshot this Relay last pushed, if any. */
export function relayConnectionProxyMode(
  relayId: string
): RelayProxyMode | null {
  return connections.get(relayId)?.pushedSnapshot?.relay?.proxyMode ?? null
}

/**
 * How Kiln's own services run on the Relay's host, from its last snapshot:
 * `relay` when the Relay installed them, `external` when it only reports
 * them. Null when they aren't there, or this process isn't connected.
 */
export function relayConnectionPlatform(
  relayId: string
): RelayPlatformManagement | null {
  return (
    connections.get(relayId)?.pushedSnapshot?.relay?.platform?.management ??
    null
  )
}

/**
 * Whether the Relay reports itself paused, by this Hearth or another, as of
 * its last snapshot here. False while this process isn't connected to it.
 */
export function relayReportsPaused(relayId: string): boolean {
  return connections.get(relayId)?.reportsPaused === true
}

/**
 * Whether the Relay has this Hearth's pause: it reports itself paused, or,
 * while away, it took the pause when last connected.
 */
export function relayConfirmsPause(relayId: string): boolean {
  return connections.get(relayId)?.confirmsPause === true
}

export function relayConnectionIds(): ReadonlyArray<string> {
  return Array.from(connections.keys())
}

/** How full each Relay connection is, for Hearth's metrics. */
export function relayConnectionsCapacity(): ReadonlyArray<RelayConnectionCapacity> {
  return Array.from(connections, ([relayId, connection]) => ({
    relayId,
    ...connection.capacity(),
  }))
}

/** What Hearth keeps in memory for its Relays, for its metrics. */
export function relayConnectionEntries(): {
  readonly connections: number
  readonly snapshotInstances: number
  readonly updates: number
} {
  let snapshotInstances = 0
  for (const connection of connections.values()) {
    snapshotInstances += connection.heldSnapshotInstances
  }
  return {
    connections: connections.size,
    snapshotInstances,
    updates: relayUpdates.size,
  }
}

export function relayConnectionInstances(
  relayId: string
): ReadonlyArray<RelaySnapshot["instances"][number]> | null {
  return connections.get(relayId)?.pushedInstances ?? null
}

/**
 * The snapshot the Relay last pushed over this Hearth process's own control
 * socket, kept current by its deltas. Null until this process has
 * authenticated with the Relay. Callers must authorize the reader first.
 */
export function relayConnectionSnapshot(relayId: string): RelaySnapshot | null {
  return connections.get(relayId)?.pushedSnapshot ?? null
}

export function relayConnectionBrowserMetadata(
  relayId: string
): RelayProxyBrowserMetadata | null {
  return connections.get(relayId)?.browserMetadata ?? null
}

/**
 * Whether this process is connected to the Relay and it takes browser
 * capabilities and authorization revisions.
 */
export function relayBrowserAuthorizationConnected(relayId: string): boolean {
  return connections.get(relayId)?.browserAuthorization ?? false
}

export function relayBrowserAuthorizationReady(
  relayId: string,
  minimumIssuerGeneration: number
): Promise<number> {
  const connection = connections.get(relayId)
  return connection
    ? connection.ensureBrowserAuthorizationReady(minimumIssuerGeneration)
    : Promise.reject(browserAuthorizationNotConnected())
}

/**
 * Whether this Hearth has sent a Relay every App's configured volumes on its
 * current connection, so the Relay can tell which volumes are in use; or is
 * retrying after a failure.
 */
export type VolumeReferencesState = "current" | "pending" | "retrying"

export function relayVolumeReferencesState(
  relayId: string
): VolumeReferencesState {
  return connections.get(relayId)?.volumeReferences ?? "pending"
}

/**
 * Reconnects to every Relay, so each counts only the App configurations
 * Hearth's database holds now, as after it's restored.
 */
export function reconnectRelayConnections(): void {
  for (const connection of connections.values()) connection.reconnect()
}

/** Reconnects to one Relay, as once it takes this Kiln's installation ID. */
export function reconnectRelayConnection(relayId: string): void {
  connections.get(relayId)?.reconnect()
}

export function closeRelayConnection(relayId: string): void {
  const connection = connections.get(relayId)
  connections.delete(relayId)
  connection?.close()
  clearTimeout(relayUpdates.get(relayId)?.expiry)
  relayUpdates.delete(relayId)
  relaysWork.delete(relayId)
}

// The trace context the Relay's work for a request continues, so it joins
// Hearth's trace and follows its sampling. Without a configured tracer Hearth
// keeps no traces, yet its spans still claim to be sampled, so it sends none
// and the Relay samples on its own.
const relayTraceparent = Effect.gen(function* () {
  if ((yield* Effect.tracer) === Tracer.nativeTracer) return undefined
  const span = yield* Effect.option(Effect.currentSpan)
  return Option.isSome(span)
    ? HttpTraceContext.toHeaders(span.value).traceparent
    : undefined
})

class RelayConnection {
  #attempt = 0
  #closed = false
  #connecting: Fiber.Fiber<void, unknown> | null = null
  #credentials: RelayConnectionCredentials | null = null
  #pending = new Map<string, PendingRequest>()
  // Changes whose connection dropped before they answered, by operation ID.
  // They're settled by asking the Relay how each went once it's back.
  #unsettled = new Map<string, UnsettledChange>()
  #settling = false
  #reverseInFlight = new Map<
    string,
    {
      controller: AbortController
      fiber: Fiber.Fiber<void, unknown> | null
    }
  >()
  #hasPushedSnapshot = false
  #pushedSnapshot: RelaySnapshot | null = null
  // Its Apps' and databases'; a game server's is read from the snapshot.
  #workloadHealth: ReadonlyArray<InstanceHealth> | null = null
  #recordedVersion: string | null = null
  #recordingVersion = false
  #eventSequence = 0
  // The journal the Relay keeps this Hearth's changes in (`auth.ready`).
  #journalId: string | null = null
  // Whether the Relay reported its browser issuer generation, and so takes
  // browser capabilities and authorization revisions.
  #browserAuthorization = false
  #browserAuthorizationAdvance: Promise<number> | null = null
  #browserAuthorizationReadiness: BrowserAuthorizationReadiness | null = null
  #browserIssuerGeneration = 0
  #relay: RelayEndpoint
  #reconnectFiber: Fiber.Fiber<void, unknown> | null = null
  #auditFiber: Fiber.Fiber<void, unknown> | null = null
  #storageFiber: Fiber.Fiber<void, never> | null = null
  // Sending the Relay every App's configured volumes, again until it takes
  // them, on each connection.
  #volumeReferencesFiber: Fiber.Fiber<void, unknown> | null = null
  #volumeReferences: VolumeReferencesState = "pending"
  #livenessFiber: Fiber.Fiber<void, unknown> | null = null
  // The socket the liveness check dropped, so its close names why.
  #unresponsiveSocket: WebSocket | null = null
  // The socket `reconnect` dropped, likewise.
  #reconnectedSocket: WebSocket | null = null
  // What the log says when the connection drops and comes back: the
  // session, named by the Relay's challenge as the Relay's log names it too,
  // and when it was last heard from.
  #sessionId: string | null = null
  #authenticatedAt: number | null = null
  #lastHeardAt: number | null = null
  #dropDetails: ConnectionLogAttributes | null = null
  #socketError: string | null = null
  #dropped: {
    readonly at: number
    readonly cause: string
    readonly opener: RelayControlDirection
    readonly sessionId: string | null
  } | null = null
  // Whether this Hearth wants the Relay paused, and what the Relay last
  // took from it, so the pause loop knows when to tell it again.
  #wantsPaused: boolean | null = null
  #toldPaused: boolean | null = null
  #pauseFiber: Fiber.Fiber<void, unknown> | null = null
  // Hands the Relay its Apps' database connections, once (see
  // lib/app-database-connections.server.ts).
  #connectionsFiber: Fiber.Fiber<void, unknown> | null = null
  // One pause write at a time, so an older one can't land after a newer.
  readonly #pauseWrites = Semaphore.makeUnsafe(1)
  #socket: WebSocket | null = null
  // Who opened the socket: Hearth, or the Relay dialing out to Hearth.
  #opener: RelayControlDirection = "hearth"
  // Which way the socket came in, when the Relay opened it.
  #ingress: RelayControlIngress = hearthOpened
  // Who opened the last session that authenticated, and which way it came
  // in, for its logs: a socket taking its place that fails before it's up
  // doesn't lend the session it ends its own.
  #session: {
    readonly ingress: RelayControlIngress
    readonly opener: RelayControlDirection
  } = { ingress: hearthOpened, opener: "hearth" }
  // Which of the two this Hearth keeps when both can connect.
  #preference: RelayControlDirection = "hearth"
  readonly routeChecks = new Map<string, RouteCheck>()
  #routeId = "hearth"
  #latency: number | null = null

  get activeRoute() {
    return {
      id: this.#routeId,
      latencyMs: this.#latency,
      cloudflare: this.#session.ingress["kiln.relay.control.cf_colo"],
      since: this.#authenticatedAt,
    }
  }
  // Set while the connection moves to another socket, which isn't the
  // Relay going away.
  #swapping = false
  #state: RelayConnectionState = {
    lastError: null,
    status: "disconnected",
    updatedAt: Date.now(),
  }

  constructor(relay: RelayEndpoint) {
    this.#relay = relay
  }

  get opener(): RelayControlDirection {
    return this.#opener
  }

  // Once per connection, the first time the Relay says where it is.
  #rememberBrowserOrigin(snapshot: RelaySnapshot): void {
    const reported = snapshot.relay?.browserOrigin
    if (!reported) return
    const relayId = this.#relay.id
    forkPromise(
      async () => {
        const { rememberRelayBrowserOrigin } =
          await import("@/lib/relay-registry")
        await rememberRelayBrowserOrigin(relayId, new URL(reported).origin)
      },
      (cause) => {
        Effect.runFork(
          Effect.logWarning("Couldn't save the Relay's browser origin", cause)
        )
      }
    )
  }

  /**
   * Takes a socket the Relay opened, whose challenge is for Hearth's
   * `nonce`, in place of the one Hearth has. It's refused (and the Relay
   * tries again later) while Hearth keeps its own: one it prefers, one
   * that's busy, or one it's still opening for the first time. Settles once
   * its challenge is checked.
   */
  adopt(
    socket: WebSocket,
    challenge: RelayAuthChallenge,
    nonce: string,
    ingress: RelayControlIngress
  ): Promise<void> {
    if (this.#closed) {
      socket.close(1001, "Hearth connection closed")
      return Promise.resolve()
    }
    // Anyone can say they're this Relay, so nothing changes until its
    // signed challenge checks out.
    return runAppEffect(
      "relay.connection.check-dialed",
      this.#credentialsEffect().pipe(
        Effect.flatMap((credentials) =>
          Effect.try({
            try: () => {
              checkRelayChallenge(this.#relay.id, credentials, challenge, nonce)
              return credentials
            },
            catch: asError,
          })
        ),
        Effect.match({
          onFailure: () => {
            socket.close(4401, "Relay challenge isn't for this connection")
          },
          onSuccess: (credentials) => {
            if (!allowsControlDial(credentials, "relay")) {
              socket.close(
                relayDialCloseCodes.duplicate,
                "Dial out is disabled"
              )
              return
            }
            if (socket.readyState === WebSocket.OPEN) {
              this.#preference = credentials.controlDial
              this.#takeDialed(socket, challenge, nonce, ingress, credentials)
            }
          },
        })
      )
    )
  }

  #takeDialed(
    socket: WebSocket,
    challenge: RelayAuthChallenge,
    nonce: string,
    ingress: RelayControlIngress,
    credentials: RelayConnectionCredentials
  ): void {
    if (this.#closed) {
      socket.close(1001, "Hearth connection closed")
      return
    }
    const order = controlOrder(credentials)
    const outgoing = order.findIndex((route) => route.id === "relay")
    const current = order.findIndex((route) => route.id === this.#routeId)
    const connected =
      this.#socket?.readyState === WebSocket.OPEN &&
      this.#state.status === "authenticated"
    const idle =
      this.#pending.size === 0 &&
      this.#reverseInFlight.size === 0 &&
      this.#unsettled.size === 0
    if (
      connected &&
      this.#opener === "hearth" &&
      (current < outgoing || !idle)
    ) {
      socket.close(
        relayDialCloseCodes.duplicate,
        "Hearth keeps its own connection to this Relay"
      )
      return
    }
    // Preferring its own connection, Hearth tries that first; the Relay
    // tries again shortly, and is taken once Hearth's try failed.
    if (!connected && this.#attempt < outgoing) {
      socket.close(
        relayDialCloseCodes.connecting,
        "Hearth is connecting to this Relay"
      )
      if (!this.#connecting) {
        forkAppEffect(
          "relay.connection.preferred",
          this.#connectEffect().pipe(Effect.ignore)
        )
      }
      return
    }
    const previous = this.#socket
    this.#swapping = connected
    this.#connecting?.interruptUnsafe()
    this.#connecting = null
    this.#reconnectFiber?.interruptUnsafe()
    this.#reconnectFiber = null
    this.#socket = null
    if (previous) {
      logAppEvent("info", "Relay replaced its control connection", {
        ...this.#logAttributes(),
        "kiln.relay.control.connected": connected,
        "kiln.relay.control.pending": this.#pending.size,
      })
      if (!idle) {
        const replaced = new Error("The Relay replaced its connection")
        this.#abortReverseRequests()
        this.#rejectPending(replaced)
      }
      previous.close(1000, "The Relay opened another connection")
    }
    this.#forkConnecting(
      "relay.connection.adopt",
      this.#adoptEffect(socket, challenge, nonce, ingress, credentials)
    )
  }

  get state(): RelayConnectionState {
    return this.#state
  }

  get failing(): boolean {
    return (
      this.#state.status !== "authenticated" &&
      (this.#attempt > 0 || this.#state.status === "unreachable")
    )
  }

  /** The node from the pushed snapshot, without consuming it for RPC reads. */
  get pushedNode(): RelayNode | null {
    return this.#state.status === "authenticated"
      ? (this.#pushedSnapshot?.node ?? null)
      : null
  }

  get instanceHealth(): ReadonlyArray<InstanceHealth> | null {
    const snapshot = this.pushedSnapshot
    if (!snapshot || !this.#workloadHealth) return null
    return [
      ...this.#workloadHealth,
      ...snapshot.instances.map(gameServerHealth),
    ]
  }

  get pushedSnapshot(): RelaySnapshot | null {
    return this.#state.status === "authenticated" ? this.#pushedSnapshot : null
  }

  get reportsPaused(): boolean {
    return this.pushedSnapshot?.relay?.paused === true
  }

  get confirmsPause(): boolean {
    return this.#state.status === "authenticated"
      ? this.reportsPaused
      : this.#toldPaused === true
  }

  /**
   * Sets whether this Hearth holds the Relay paused, and tells it now. If it
   * can't be reached, connecting tells it.
   */
  #currentJournal(): RelayJournal | undefined {
    const clientId = this.#credentials?.clientId
    return clientId && this.#journalId
      ? { clientId, journalId: this.#journalId }
      : undefined
  }

  journal(): Effect.Effect<RelayJournal | null, RelayUnavailableError> {
    return this.#connectEffect().pipe(
      Effect.map(() => {
        const clientId = this.#credentials?.clientId
        return clientId && this.#journalId
          ? { clientId, journalId: this.#journalId }
          : null
      })
    )
  }

  holdPaused(paused: boolean): Effect.Effect<void> {
    return Effect.suspend(() => {
      this.#wantsPaused = paused
      // What it took before no longer answers whether it has this.
      if (this.#toldPaused !== paused) this.#toldPaused = null
      return this.#connectEffect().pipe(
        Effect.andThen(this.#tellPause(false)),
        Effect.ignore
      )
    })
  }

  // Tells the Relay whether this Hearth holds it paused, unless it already
  // took that: a pause it reports, or a resume, since another Hearth may
  // still hold it paused.
  #tellPause(always: boolean): Effect.Effect<void> {
    return this.#pauseWrites.withPermit(
      Effect.suspend(() => {
        const paused = this.#wantsPaused
        if (paused === null || this.#state.status !== "authenticated") {
          return Effect.void
        }
        if (
          !always &&
          this.#toldPaused === paused &&
          (!paused || this.reportsPaused)
        ) {
          return Effect.void
        }
        return this.request("relay.pause.write", { paused }, 10_000).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              if (this.#wantsPaused === paused) this.#toldPaused = paused
            })
          ),
          Effect.catch((cause) =>
            Effect.sync(() => {
              // It may or may not have taken it, so tell it again next time.
              if (this.#wantsPaused === paused) this.#toldPaused = null
            }).pipe(
              Effect.andThen(
                Effect.logWarning("Relay pause sync failed", {
                  cause,
                  relayId: this.#relay.id,
                })
              )
            )
          ),
          Effect.asVoid
        )
      })
    )
  }

  // Lets browsers know when the Relay's pause changes.
  // A Relay says what it runs as it connects and with each sample, so a
  // version Hearth hasn't recorded means it was updated. One that couldn't be
  // recorded is tried again by the next sample. Imported here, since its
  // notification reads access, which reaches Relays through this module.
  #noticeVersion(version: string): void {
    if (version === this.#recordedVersion || this.#recordingVersion) return
    this.#recordingVersion = true
    const { id } = this.#relay
    forkAppEffect(
      "relay.recordVersion",
      Effect.promise(() => import("@/lib/relay-update-notifications")).pipe(
        Effect.flatMap(({ recordConnectedRelayVersionEffect }) =>
          recordConnectedRelayVersionEffect(id)
        ),
        Effect.tap((recorded) =>
          Effect.sync(() => {
            const changed = recorded !== this.#recordedVersion
            this.#recordedVersion = recorded
            if (changed) publishRelayUpdateIndicator(id)
          })
        ),
        Effect.catchCause((cause) =>
          Effect.logWarning(`Could not record Relay ${id}'s version`, cause)
        ),
        Effect.ensuring(
          Effect.sync(() => {
            this.#recordingVersion = false
          })
        )
      )
    )
  }

  #noticePause(previous: RelaySnapshot | null): void {
    const was = previous?.relay?.paused === true
    const is = this.#pushedSnapshot?.relay?.paused === true
    if (was === is && (previous || !is)) return
    publishRealtimeChange({ relayId: this.#relay.id, type: "relay.metadata" })
  }

  // Pages showing web hostnames refresh what their certificates wait for.
  #noticeCertificates(
    previous: RelaySnapshot | null,
    next: RelaySnapshot | null
  ): void {
    const was = JSON.stringify(previous?.relay?.certificates ?? [])
    const is = JSON.stringify(next?.relay?.certificates ?? [])
    if (was === is) return
    publishRealtimeChange({
      audience: { kind: "relays", relayIds: [this.#relay.id] },
      topics: ["web-certificates"],
      type: "hearth.invalidate",
    })
  }

  get pushedInstances(): ReadonlyArray<
    RelaySnapshot["instances"][number]
  > | null {
    return this.#state.status === "authenticated"
      ? (this.#pushedSnapshot?.instances ?? null)
      : null
  }

  /**
   * Instances in the snapshot Hearth holds, whether or not the connection is
   * authenticated now, for Hearth's metrics.
   */
  get heldSnapshotInstances(): number {
    return this.#pushedSnapshot?.instances.length ?? 0
  }

  get browserMetadata(): RelayProxyBrowserMetadata | null {
    if (this.#state.status !== "authenticated") return null
    const relay = this.#pushedSnapshot?.relay
    return relay?.browserOrigin && relay.proxyMode
      ? { browserOrigin: relay.browserOrigin, mode: relay.proxyMode }
      : null
  }

  get browserAuthorization(): boolean {
    return this.#state.status === "authenticated" && this.#browserAuthorization
  }

  get browserAuthorizationReadiness(): BrowserAuthorizationReadiness | null {
    return this.#state.status === "authenticated"
      ? this.#browserAuthorizationReadiness
      : null
  }

  async ensureBrowserAuthorizationReady(
    minimumIssuerGeneration: number
  ): Promise<number> {
    const readiness = this.browserAuthorizationReadiness
    if (!readiness) throw browserAuthorizationNotConnected()
    const initialGeneration = await readiness.promise
    if (
      this.browserAuthorizationReadiness !== readiness ||
      this.#socket?.readyState !== WebSocket.OPEN
    ) {
      throw new Error("Relay browser authorization connection changed")
    }
    this.#browserIssuerGeneration = Math.max(
      this.#browserIssuerGeneration,
      initialGeneration
    )
    while (this.#browserIssuerGeneration < minimumIssuerGeneration) {
      let advance = this.#browserAuthorizationAdvance
      if (!advance) {
        const requestedGeneration = minimumIssuerGeneration
        advance = import("@/lib/authorization-delivery")
          .then(({ synchronizeRelayIssuerGenerationMinimum }) =>
            synchronizeRelayIssuerGenerationMinimum(
              this.#relay.id,
              requestedGeneration
            )
          )
          .then((issuerGeneration) => {
            if (issuerGeneration === null) {
              throw new Error(
                "Relay did not synchronize its browser issuer generation"
              )
            }
            return issuerGeneration
          })
        this.#browserAuthorizationAdvance = advance
      }
      // oxlint-disable-next-line react-doctor/async-await-in-loop -- generation advances must remain serialized per control connection
      const issuerGeneration = await ensuringPromise(
        () => advance,
        () => {
          if (
            this.browserAuthorizationReadiness === readiness &&
            this.#browserAuthorizationAdvance === advance
          ) {
            this.#browserAuthorizationAdvance = null
          }
        }
      )
      if (
        this.browserAuthorizationReadiness !== readiness ||
        this.#socket?.readyState !== WebSocket.OPEN
      ) {
        throw new Error("Relay browser authorization connection changed")
      }
      this.#browserIssuerGeneration = Math.max(
        this.#browserIssuerGeneration,
        issuerGeneration
      )
    }
    return this.#browserIssuerGeneration
  }

  capacity(): Omit<RelayConnectionCapacity, "relayId"> {
    const now = Date.now()
    let oldestSentAt = now
    for (const pending of this.#pending.values()) {
      oldestSentAt = Math.min(oldestSentAt, pending.sentAt)
    }
    return {
      oldestPendingMs: now - oldestSentAt,
      pending: this.#pending.size,
      unsettled: this.#unsettled.size,
    }
  }

  matches(relay: RelayEndpoint): boolean {
    return (
      this.#relay.hostname === relay.hostname &&
      this.#relay.port === relay.port &&
      this.#relay.useTls === relay.useTls
    )
  }

  request(
    operation: RelayControlOperation,
    payload: unknown,
    timeoutMs: number,
    subject?: string,
    // Given by relayRpc for changes, so Hearth's audit can name them too.
    operationId: string | undefined = relayControlOperationChanges(operation)
      ? randomUUID()
      : undefined,
    { journal, parent }: Omit<RelayRequestFrame, "operationId"> = {}
  ) {
    return this.#connectEffect().pipe(
      Effect.andThen(Effect.all([relayTraceparent, CurrentOperation])),
      Effect.flatMap(([traceparent, running]) => {
        if (operation === "relay.snapshot" && this.#hasPushedSnapshot) {
          const snapshot = this.#pushedSnapshot
          this.#hasPushedSnapshot = false
          return Effect.succeed(snapshot)
        }
        const socket = this.#socket
        if (!socket || socket.readyState !== WebSocket.OPEN) {
          return relayConnectionFailure("Relay control socket is not connected")
        }
        // The Relay checks the journal; the pairing is this connection's.
        if (journal && journal.clientId !== this.#credentials?.clientId) {
          return Effect.fail(
            RelayUnavailableError.make({
              code: "journal_changed",
              message: "This Relay was paired again since that change was sent",
              retryable: false,
            })
          )
        }
        if (this.#pending.size >= 32) {
          return countHearthRefusal(this.#relay.id).pipe(
            Effect.andThen(
              relayConnectionFailure(
                "Relay control request limit reached; retry after pending work completes"
              )
            )
          )
        }
        // The operation run it's sent for, which the Relay's audit keeps
        // for Activity to match Hearth's record of the change by; one that
        // isn't durable is its own one step.
        const sentFor =
          parent ??
          (running
            ? {
                name: running.name,
                operationId: running.id,
                step: running.name,
              }
            : null)
        const id = randomUUID()
        const duration = Math.min(
          Math.max(timeoutMs, 1),
          relayControlDeadlineMs(operation)
        )
        // A change keeps one ID across reconnects, so its outcome can be
        // looked up if its answer is lost.
        const deadline = Date.now() + duration
        const request: RelayControlRequest = {
          deadline,
          id,
          ...(journal ? { journalId: journal.journalId } : {}),
          operation,
          ...(operationId ? { operationId } : {}),
          ...(sentFor ? { parent: sentFor } : {}),
          payload,
          ...(subject ? { subject } : {}),
          timeoutMs: duration,
          ...(traceparent ? { traceparent } : {}),
          type: "request",
          v: 1,
        }
        const sentAt = Date.now()
        return Effect.callback<unknown, RelayUnavailableError>((resume) => {
          this.#pending.set(id, {
            deadline,
            journal: journal ?? this.#currentJournal(),
            operationId,
            resume,
            sentAt,
          })
          socket.send(JSON.stringify(request), (cause) => {
            if (!cause) return
            this.#pending.delete(id)
            resume(
              relayConnectionFailure(
                cause.message || "Relay request could not be sent",
                cause
              )
            )
          })
          return Effect.sync(() => {
            if (operationId) this.#unsettled.delete(operationId)
            if (!this.#pending.delete(id)) return
            if (socket.readyState === WebSocket.OPEN) {
              socket.send(
                JSON.stringify({
                  id: randomUUID(),
                  replyTo: id,
                  type: "cancel",
                  v: 1,
                })
              )
            }
          })
        }).pipe(
          Effect.timeout(duration),
          Effect.onExit((exit) =>
            recordRelayRequest(
              this.#relay.id,
              operation,
              Date.now() - sentAt,
              exit
            )
          ),
          Effect.catchTag("TimeoutError", () =>
            operationId
              ? unknownOutcome(
                  "The Relay didn't finish this in time. It may still finish, so check the result before trying again."
                )
              : relayConnectionFailure(
                  `Relay request timed out after ${duration}ms`
                )
          )
        )
      }),
      Effect.withSpan("hearth.relay.request", {
        attributes: {
          "relay.id": this.#relay.id,
          "relay.operation": operation,
        },
      })
    )
  }

  get volumeReferences(): VolumeReferencesState {
    return this.#volumeReferences
  }

  // The Relay's volumes page says whether protection is still pending.
  #setVolumeReferences(state: VolumeReferencesState): void {
    if (this.#volumeReferences === state) return
    this.#volumeReferences = state
    publishRealtimeChange({
      audience: { kind: "relays", relayIds: [this.#relay.id] },
      scope: { relayId: this.#relay.id },
      topics: ["relay-volumes"],
      type: "hearth.invalidate",
    })
  }

  /**
   * Drops the control connection so it connects again, as after Hearth's
   * database changed under it: the Relay counts a Hearth's App
   * configurations only as the current connection sent them.
   */
  reconnect(): void {
    this.#reconnectedSocket = this.#socket
    this.#socket?.terminate()
  }

  close(): void {
    this.#closed = true
    this.#connecting?.interruptUnsafe()
    this.#connecting = null
    this.#reconnectFiber?.interruptUnsafe()
    this.#reconnectFiber = null
    this.#auditFiber?.interruptUnsafe()
    this.#auditFiber = null
    this.#volumeReferencesFiber?.interruptUnsafe()
    this.#volumeReferencesFiber = null
    this.#storageFiber?.interruptUnsafe()
    this.#storageFiber = null
    this.#volumeReferences = "pending"
    this.#livenessFiber?.interruptUnsafe()
    this.#livenessFiber = null
    this.#pauseFiber?.interruptUnsafe()
    this.#pauseFiber = null
    this.#connectionsFiber?.interruptUnsafe()
    this.#connectionsFiber = null
    this.#socket?.close(1000, "Hearth connection closed")
    this.#socket = null
    this.#journalId = null
    this.#browserAuthorizationAdvance = null
    this.#browserIssuerGeneration = 0
    this.#rejectBrowserAuthorizationReadiness(
      new Error("Relay connection closed")
    )
    this.#abortReverseRequests()
    this.#rejectPending(new Error("Relay connection closed"))
    for (const change of this.#unsettled.values()) {
      change.resume(
        unknownOutcome(
          "Hearth closed its connection to this Relay before the change finished. Check the result before trying again."
        )
      )
    }
    this.#unsettled.clear()
    this.#dropDetails = { "kiln.relay.control.close_cause": "hearth_closed" }
    this.#setState("disconnected", null)
  }

  #connectEffect(): Effect.Effect<void, RelayUnavailableError> {
    return Effect.suspend(() => {
      if (
        this.#socket?.readyState === WebSocket.OPEN &&
        this.#state.status === "authenticated"
      ) {
        return Effect.void
      }
      const connecting =
        this.#connecting ??
        this.#forkConnecting("relay.connection.open", this.#openEffect())
      return Fiber.join(connecting).pipe(
        // An attempt ends the moment it's interrupted, before what takes its
        // place has started.
        Effect.tapCause(() => Effect.yieldNow),
        Effect.catchCause((cause) => {
          // A connection the Relay opened took this attempt's place.
          if (this.#connecting !== null && this.#connecting !== connecting) {
            return this.#connectEffect()
          }
          if (
            this.#socket?.readyState === WebSocket.OPEN &&
            this.#state.status === "authenticated"
          ) {
            return Effect.void
          }
          if (Cause.hasInterruptsOnly(cause)) {
            return relayConnectionFailure("Relay connection closed")
          }
          const failure = Cause.squash(cause)
          return Effect.fail(
            failure instanceof RelayUnavailableError
              ? failure
              : RelayUnavailableError.make({
                  message: asError(failure).message,
                  cause: failure,
                })
          )
        })
      )
    })
  }

  #forkConnecting(
    name: string,
    effect: Effect.Effect<void, RelayUnavailableError>
  ): Fiber.Fiber<void, unknown> {
    let connecting: Fiber.Fiber<void, unknown>
    connecting = forkAppEffect(
      name,
      effect.pipe(
        Effect.ensuring(
          Effect.sync(() => {
            if (this.#connecting === connecting) this.#connecting = null
          })
        )
      )
    )
    this.#connecting = connecting
    return connecting
  }

  // Forgets the last socket's session before another one starts.
  #beginSocket(): void {
    this.#livenessFiber?.interruptUnsafe()
    this.#livenessFiber = null
    this.#setState("connecting", null)
    // After the change above, which can log the last socket's drop.
    this.#socketError = null
    this.#eventSequence = 0
    this.#hasPushedSnapshot = false
    this.#pushedSnapshot = null
    this.#workloadHealth = null
    this.#socket = null
    this.#browserAuthorizationAdvance = null
    this.#browserIssuerGeneration = 0
    this.#rejectBrowserAuthorizationReadiness(
      new Error("Relay connection was replaced")
    )
  }

  #credentialsEffect(): Effect.Effect<
    RelayConnectionCredentials,
    RelayUnavailableError
  > {
    return Effect.gen({ self: this }, function* () {
      const { loadRelayCredentials } = yield* Effect.tryPromise({
        try: () => import("@/lib/relay-registry"),
        catch: (cause) =>
          RelayUnavailableError.make({
            message: "Relay credentials could not be loaded",
            cause,
          }),
      })
      return yield* Effect.tryPromise({
        try: () => loadRelayCredentials(this.#relay.id),
        catch: (cause) =>
          RelayUnavailableError.make({
            message: asError(cause).message,
            cause,
          }),
      })
    })
  }

  // Serves a socket the Relay opened, from its challenge on.
  #adoptEffect(
    socket: WebSocket,
    challenge: RelayAuthChallenge,
    nonce: string,
    ingress: RelayControlIngress,
    credentials: RelayConnectionCredentials
  ): Effect.Effect<void, RelayUnavailableError> {
    return Effect.gen({ self: this }, function* () {
      this.#beginSocket()
      if (this.#closed) {
        socket.close(1001, "Hearth connection closed")
        return
      }
      this.#credentials = credentials
      this.#opener = "relay"
      this.#routeId = "relay"
      this.#ingress = ingress
      this.#socket = socket
      yield* this.#authenticateEffect(socket, { challenge, nonce }).pipe(
        Effect.timeout(relayAuthenticationWindowMs),
        Effect.catchTag("TimeoutError", () =>
          relayConnectionFailure("Relay authentication timed out")
        )
      )
    }).pipe(
      Effect.catch((cause) =>
        Effect.sync(() => {
          socket.terminate()
          const replacing = this.#swapping
          this.#swapping = false
          // Logged as the state changes, when this socket had authenticated.
          // Else the connection it replaced is gone too, though it read as
          // connected throughout, so the drop is logged here.
          const logged = this.#noteFailedSession(
            replacing ? "replacement_failed" : null
          )
          this.#setState("unreachable", cause.message)
          if (replacing && !logged) {
            // Keeping how its socket closed, when that came first.
            this.#dropDetails = {
              ...this.#sessionDetails("replacement_failed"),
              ...this.#dropDetails,
              "kiln.relay.control.close_cause": "replacement_failed",
            }
            this.#logDropped(Date.now())
          }
          this.#scheduleReconnect()
        }).pipe(Effect.andThen(Effect.fail(cause)))
      ),
      Effect.ensuring(
        Effect.sync(() => {
          this.#swapping = false
        })
      )
    )
  }

  #openEffect(): Effect.Effect<void, RelayUnavailableError> {
    let socket: WebSocket | null = null
    return Effect.gen({ self: this }, function* () {
      this.#beginSocket()
      // The caller may hold an old endpoint. Check the saved policy on every
      // attempt, including automatic retries, before opening any socket.
      const credentials = yield* this.#credentialsEffect()
      this.#preference = credentials.controlDial
      // Each unsuccessful dial advances to the next enabled address. A
      // Relay-initiated route gets a grace window at its spot in the order.
      const routes = controlOrder(credentials)
      const direct = routes.filter((route) => route.id !== "relay")
      const index = direct.length ? this.#attempt % direct.length : 0
      const outgoing = routes.findIndex((route) => route.id === "relay")
      // Give dial out one turn per outage. After reaching its slot we
      // already accept a Relay-initiated socket throughout subsequent retries.
      if (outgoing === this.#attempt || direct.length === 0) {
        yield* Effect.sleep(relayDialGraceMs)
      }
      if (this.#closed) return
      const route = direct[index]
      if (!route)
        return yield* relayConnectionFailure(
          "Waiting for the Relay to dial out"
        )
      const endpoint =
        "hostname" in route
          ? {
              ...this.#relay,
              hostname: route.hostname,
              port: route.port,
              useTls: true,
            }
          : this.#relay
      this.#routeId = route.id
      this.#credentials = credentials
      this.#opener = "hearth"
      this.#ingress = hearthOpened
      const activeSocket = yield* Effect.try({
        try: () =>
          new WebSocket(relayControlSocketUrl(endpoint), relayControlProtocol, {
            // A TLS proxy presents a publicly issued certificate. Keep
            // validating its hostname and the signed Relay identity.
            ca: credentials.caCertificatePem
              ? "hostname" in route
                ? [
                    ...getCACertificates("default"),
                    credentials.caCertificatePem,
                  ]
                : credentials.caCertificatePem
              : undefined,
            handshakeTimeout: 5_000,
            maxPayload: relayControlMaxFrameBytes,
            perMessageDeflate: false,
            rejectUnauthorized: endpoint.useTls,
          }),
        catch: (cause) =>
          RelayUnavailableError.make({
            message: asError(cause).message,
            cause,
          }),
      })
      // Observe the upgrade itself. A proxy can answer even when its
      // upstream is down. No response body or arbitrary headers are saved.
      this.routeChecks.delete(route.id)
      activeSocket.once("error", (error) => {
        if (this.#socket !== activeSocket || this.routeChecks.has(route.id))
          return
        this.routeChecks.set(route.id, {
          issue: dialFailures[relayDialIssue(error)],
          cloudflare: null,
          address: null,
        })
      })
      activeSocket.once("upgrade", (response) => {
        if (this.#socket !== activeSocket) return
        this.#ingress = cloudflareRayAttributes(response.headers["cf-ray"])
        this.routeChecks.set(route.id, {
          cloudflare: this.#ingress["kiln.relay.control.cf_colo"],
          issue: null,
          address: response.socket.remoteAddress
            ? formatHost(normalizeRemoteAddress(response.socket.remoteAddress))
            : null,
        })
      })
      activeSocket.once("unexpected-response", (_request, response) => {
        if (this.#socket === activeSocket) {
          this.routeChecks.set(route.id, {
            cloudflare: cloudflareRayAttributes(response.headers["cf-ray"])[
              "kiln.relay.control.cf_colo"
            ],
            issue: response.statusCode
              ? "HTTP " + response.statusCode
              : "Upgrade failed",
            address: null,
          })
        }
        // A listener for this event takes responsibility for ending the upgrade.
        activeSocket.terminate()
        response.destroy()
      })
      socket = activeSocket
      this.#socket = activeSocket
      yield* this.#authenticateEffect(activeSocket).pipe(
        Effect.timeout(relayAuthenticationWindowMs),
        Effect.catchTag("TimeoutError", () =>
          relayConnectionFailure("Relay authentication timed out")
        )
      )
    }).pipe(
      Effect.catch((cause) =>
        Effect.sync(() => {
          socket?.terminate()
          if (!socket) this.#attempt += 1
          this.#noteFailedSession(null)
          this.#setState("unreachable", cause.message)
          this.#scheduleReconnect()
        }).pipe(Effect.andThen(Effect.fail(cause)))
      )
    )
  }

  #authenticateEffect(
    activeSocket: WebSocket,
    // On a socket the Relay opened: its challenge, already read, and the
    // nonce Hearth asked it to carry.
    dialed?: { readonly challenge: RelayAuthChallenge; readonly nonce: string }
  ): Effect.Effect<void, RelayUnavailableError> {
    return Effect.callback<void, RelayUnavailableError>((resume) => {
      let authenticated = false
      let challengeAnswered = false
      let sessionId: string | null = null
      const answerChallenge = (message: RelayAuthChallenge) => {
        if (challengeAnswered) {
          resume(
            relayConnectionFailure(
              "Relay repeated its authentication challenge"
            )
          )
          return
        }
        const answered = Effect.runSync(
          Effect.try({
            try: () =>
              this.#answerChallenge(activeSocket, message, dialed?.nonce),
            catch: asError,
          }).pipe(
            Effect.match({
              onFailure: (cause) => Option.some(cause),
              onSuccess: () => Option.none<Error>(),
            })
          )
        )
        if (Option.isSome(answered)) {
          resume(relayConnectionFailure(answered.value.message, answered.value))
          return
        }
        challengeAnswered = true
        sessionId = message.sessionId
      }
      activeSocket.on("message", (data, binary) => {
        // A socket another one replaced says nothing more here.
        if (this.#socket !== activeSocket) return
        if (binary) {
          resume(
            relayConnectionFailure(
              "Relay sent an unsupported binary control frame"
            )
          )
          return
        }
        const decoded = decodeRelayControlMessage(data.toString())
        if (Option.isNone(decoded)) {
          resume(
            relayConnectionFailure("Relay sent an invalid control message")
          )
          return
        }
        const message = decoded.value
        if (message.type === "auth.challenge") {
          answerChallenge(message)
          return
        }
        if (message.type === "auth.ready") {
          if (
            !challengeAnswered ||
            message.clientId !== this.#credentials?.clientId
          ) {
            resume(
              relayConnectionFailure(
                "Relay authenticated the wrong Hearth identity"
              )
            )
            return
          }
          this.#attempt = 0
          this.#journalId = message.journalId ?? null
          const browserIssuerGeneration = message.browserIssuerGeneration
          this.#browserAuthorization = browserIssuerGeneration !== undefined
          this.#browserAuthorizationReadiness = browserAuthorizationReadiness()
          this.#sessionId = sessionId
          this.#session = { ingress: this.#ingress, opener: this.#opener }
          this.#authenticatedAt = Date.now()
          this.#lastHeardAt = this.#authenticatedAt
          this.#setState("authenticated", null)
          this.#watchLiveness(activeSocket)
          const synchronizeBrowserAuthorization = (generation: number) => {
            if (
              this.#socket !== activeSocket ||
              activeSocket.readyState !== WebSocket.OPEN
            ) {
              return
            }
            const readiness = this.#browserAuthorizationReadiness
            forkPromise(
              async () => {
                const {
                  synchronizeRelayIssuerGeneration,
                  wakeAuthorizationDelivery,
                } = await import("@/lib/authorization-delivery")
                const issuerGeneration = await synchronizeRelayIssuerGeneration(
                  this.#relay.id,
                  generation
                )
                if (
                  this.#socket !== activeSocket ||
                  this.#browserAuthorizationReadiness !== readiness
                ) {
                  readiness?.reject(
                    new Error("Relay browser authorization connection changed")
                  )
                  return
                }
                wakeAuthorizationDelivery(this.#relay.id)
                this.#browserIssuerGeneration = Math.max(
                  this.#browserIssuerGeneration,
                  issuerGeneration
                )
                readiness?.resolve(issuerGeneration)
              },
              (cause) => {
                reportAppError(cause, {
                  operation: "browser-authorization-sync",
                })
                // A temporary Hearth DB failure must not strand a Relay whose
                // durable authorization state rolled back. Retry only while
                // this exact authenticated control socket is still current.
                if (
                  this.#socket !== activeSocket ||
                  activeSocket.readyState !== WebSocket.OPEN ||
                  this.#browserAuthorizationReadiness !== readiness
                ) {
                  this.#rejectBrowserAuthorizationReadiness(cause, readiness)
                  return
                }
                this.#rejectBrowserAuthorizationReadiness(cause, readiness)
                this.#browserAuthorizationReadiness =
                  browserAuthorizationReadiness()
                const retry = setTimeout(
                  () => synchronizeBrowserAuthorization(generation),
                  1_000 + Math.floor(Math.random() * 2_000)
                )
                retry.unref()
              }
            )
          }
          if (browserIssuerGeneration === undefined) {
            // A Relay too old to report it takes no browser capabilities or
            // revisions, but stays connected so Hearth can update it.
            this.#browserAuthorizationReadiness.reject(
              new Error("Update this Relay to use it from the browser.")
            )
          } else {
            // The handshake wakes this worker without waiting for it. It
            // takes the authorization lane independently of a settings save.
            outsideOperation(() =>
              synchronizeBrowserAuthorization(browserIssuerGeneration)
            )
          }
          authenticated = true
          if (this.#hasPushedSnapshot) resume(Effect.void)
          return
        }
        if (!authenticated) {
          resume(
            relayConnectionFailure(
              "Relay sent a control message before authentication"
            )
          )
          activeSocket.close(4401, "Relay authentication is incomplete")
          return
        }
        if (message.type === "event") {
          if (message.seq <= this.#eventSequence) {
            resume(
              relayConnectionFailure("Relay event sequence moved backwards")
            )
            return
          }
          this.#eventSequence = message.seq
          if (message.event === "relay.dial") {
            const issue = relayDialIssueSchema.safeParse(message.payload)
            if (!issue.success) return
            if (issue.data)
              this.routeChecks.set("relay", {
                issue: dialFailures[issue.data],
                cloudflare: null,
                address: null,
              })
            else this.routeChecks.delete("relay")
            return
          }
          if (message.event === "relay.snapshot") {
            const snapshot = relaySnapshotSchema.safeParse(message.payload)
            if (!snapshot.success) {
              resume(relayConnectionFailure("Relay sent an invalid snapshot"))
              activeSocket.close(4400, "Relay snapshot is invalid")
              return
            }
            const previousSnapshot = this.#pushedSnapshot
            this.#noticeCertificates(previousSnapshot, snapshot.data)
            rememberRelayUpdates(this.#relay.id, snapshot.data.node)
            this.#workloadHealth = snapshot.data.health ?? null
            const pushed = {
              ...withoutHealth(snapshot.data),
              node: withoutUpdates(snapshot.data.node),
            }
            this.#pushedSnapshot = pushed
            this.#hasPushedSnapshot = true
            this.#noticePause(previousSnapshot)
            this.#noticeVersion(pushed.node.version)
            if (!previousSnapshot) {
              this.#rememberBrowserOrigin(pushed)
              publishRealtimeChange({
                relayId: this.#relay.id,
                type: "relay.snapshot.reset",
              })
            } else {
              const delta = createRelaySnapshotDelta(previousSnapshot, pushed)
              if (delta) {
                publishRealtimeChange({
                  delta,
                  directoryChanged: snapshotDeltaChangesDirectory(
                    previousSnapshot,
                    delta
                  ),
                  relayId: this.#relay.id,
                  type: "relay.snapshot.delta",
                })
              }
            }
            if (authenticated) resume(Effect.void)
          } else if (message.event === "relay.snapshot.delta") {
            const parsed = relaySnapshotDeltaSchema.safeParse(message.payload)
            if (!parsed.success || !this.#pushedSnapshot) {
              resume(
                relayConnectionFailure("Relay sent an invalid snapshot delta")
              )
              activeSocket.close(4400, "Relay snapshot delta is invalid")
              return
            }
            const { health, node, ...changes } = parsed.data
            if (health) this.#workloadHealth = health
            if (node) rememberRelayUpdates(this.#relay.id, node)
            const delta = {
              ...changes,
              ...(node ? { node: withoutUpdates(node) } : {}),
            }
            const previousSnapshot = this.#pushedSnapshot
            this.#pushedSnapshot = applyRelaySnapshotDelta(
              previousSnapshot,
              delta
            )
            if (node) this.#noticeVersion(node.version)
            // Most deltas are node samples; only the Relay's own part
            // carries certificates.
            if (delta.relay) {
              this.#noticeCertificates(previousSnapshot, this.#pushedSnapshot)
            }
            this.#hasPushedSnapshot = true
            this.#noticePause(previousSnapshot)
            // Resource-only node samples refresh the cached snapshot without
            // waking browsers on the fleet-wide realtime channel.
            const controlDelta = relaySnapshotControlDelta(
              previousSnapshot,
              delta
            )
            if (controlDelta) {
              publishRealtimeChange({
                delta: controlDelta,
                directoryChanged: snapshotDeltaChangesDirectory(
                  previousSnapshot,
                  controlDelta
                ),
                relayId: this.#relay.id,
                type: "relay.snapshot.delta",
              })
            }
          }
          return
        }
        this.#handleMessage(message)
      })
      activeSocket.once("error", (cause) => {
        if (this.#socket === activeSocket) this.#socketError ??= cause.message
        resume(relayConnectionFailure(cause.message, cause))
      })
      activeSocket.once("close", (code, reason) => {
        const unresponsive = this.#unresponsiveSocket === activeSocket
        const error = new Error(
          unresponsive
            ? "Relay stopped responding"
            : `Relay connection closed (${code}${reason.length ? `: ${reason.toString()}` : ""})`
        )
        // Replaced, or closed with the whole connection: nothing else to do.
        if (this.#socket !== activeSocket) {
          resume(relayConnectionFailure(error.message, error))
          return
        }
        this.#dropDetails = {
          ...this.#sessionDetails(
            unresponsive
              ? "liveness"
              : this.#reconnectedSocket === activeSocket
                ? "hearth_reconnect"
                : this.#socketError
                  ? "error"
                  : "closed"
          ),
          // Rejecting what was pending can start the next connection, and
          // the drop is logged from that, before this close sets the error.
          "kiln.relay.control.last_error": error.message,
          "websocket.close.code": code,
          "websocket.close.reason": reason.length ? reason.toString() : null,
        }
        this.#socket = null
        this.#unresponsiveSocket = null
        this.#reconnectedSocket = null
        this.#auditFiber?.interruptUnsafe()
        this.#auditFiber = null
        this.#volumeReferencesFiber?.interruptUnsafe()
        this.#volumeReferencesFiber = null
        this.#storageFiber?.interruptUnsafe()
        this.#storageFiber = null
        this.#volumeReferences = "pending"
        this.#livenessFiber?.interruptUnsafe()
        this.#livenessFiber = null
        this.#pauseFiber?.interruptUnsafe()
        this.#pauseFiber = null
        this.#connectionsFiber?.interruptUnsafe()
        this.#connectionsFiber = null
        this.#rejectBrowserAuthorizationReadiness(error)
        this.#abortReverseRequests()
        this.#rejectPending(error)
        if (this.#closed) {
          this.#setState("disconnected", null)
          resume(relayConnectionFailure(error.message, error))
          return
        }
        const check = this.routeChecks.get(this.#routeId)
        if (!authenticated && !dialed && !check?.issue) {
          this.routeChecks.set(this.#routeId, {
            issue: check ? "Auth failed" : "Unreachable",
            cloudflare: check?.cloudflare ?? null,
            address: null,
          })
        }
        this.#setState("unreachable", error.message)
        this.#attempt = authenticated ? 0 : this.#attempt + 1
        this.#scheduleReconnect()
        resume(relayConnectionFailure(error.message, error))
      })
      if (dialed) answerChallenge(dialed.challenge)
      return Effect.sync(() => {
        if (
          (this.#state.status !== "authenticated" ||
            this.#socket !== activeSocket) &&
          activeSocket.readyState !== WebSocket.CLOSED
        ) {
          activeSocket.terminate()
        }
      })
    })
  }

  // A Relay that stalls (out of memory, swapping, a frozen network path) can
  // hold its socket open without answering, which would read as connected
  // indefinitely. Anything it sends shows it's alive; past a few silent
  // intervals the socket is dropped so it reads as unreachable and
  // reconnects. Counting intervals rather than elapsed time keeps a pause in
  // Hearth itself from dropping a Relay that did answer.
  #watchLiveness(socket: WebSocket): void {
    let silentIntervals = 0
    const heard = () => {
      silentIntervals = 0
      if (this.#socket === socket) this.#lastHeardAt = Date.now()
    }
    socket.on("message", heard)
    socket.on("ping", heard)
    this.#latency = null
    // Match only our own ping on this session, without probing other routes.
    let sent = performance.now()
    const ping = () => {
      sent = performance.now()
      socket.ping(String(sent))
    }
    socket.on("pong", (payload: Buffer) => {
      heard()
      if (this.#socket === socket && payload.toString() === String(sent))
        this.#latency = Math.round((performance.now() - sent) * 10) / 10
    })
    ping()
    this.#livenessFiber?.interruptUnsafe()
    this.#livenessFiber = Effect.runFork(
      Effect.sleep(LIVENESS_INTERVAL_MS).pipe(
        Effect.andThen(
          Effect.sync(() => {
            if (socket.readyState !== WebSocket.OPEN) return
            silentIntervals += 1
            if (silentIntervals < LIVENESS_SILENT_INTERVALS) {
              ping()
              return
            }
            this.#unresponsiveSocket = socket
            socket.terminate()
          })
        ),
        Effect.forever
      )
    )
  }

  #rejectBrowserAuthorizationReadiness(
    cause: unknown,
    expected = this.#browserAuthorizationReadiness
  ): void {
    expected?.reject(asError(cause))
    if (this.#browserAuthorizationReadiness === expected) {
      this.#browserAuthorizationReadiness = null
    }
  }

  #answerChallenge(
    socket: WebSocket,
    challenge: RelayAuthChallenge,
    // Given on a socket the Relay opened: the nonce Hearth said hello with.
    dialNonce?: string
  ): void {
    const credentials = this.#credentials
    if (!credentials) throw new Error("Relay credentials are unavailable")
    checkRelayChallenge(this.#relay.id, credentials, challenge, dialNonce)
    // A Relay without an installation ID saves Hearth's, so the whole
    // installation shares it. Not to one where someone chose to keep the
    // ID it has, or before a join's choice is applied.
    const installationId = credentials.sendInstallationId
      ? loadedKilnInstallationId()
      : null
    // Likewise its name, which its telemetry carries: a Relay that kept its
    // ID belongs to another installation, which named it.
    const relayName = credentials.sendInstallationId
      ? credentials.relayName
      : null
    const hearthContainer = hearthContainerClaim(
      challenge,
      credentials.clientId
    )
    socket.send(
      JSON.stringify({
        clientId: credentials.clientId,
        // Today's Relays read none of these. Relays a release behind still
        // do: without them they'd send whole snapshots and drop backup
        // failure codes while they wait to update.
        features: [
          relaySnapshotDeltaFeature,
          relaySnapshotNodeResourcesFeature,
          relayBackupFailureCodesV1Feature,
        ],
        signature: sign(
          null,
          Buffer.from(
            relayAuthResponseTranscript(challenge, credentials.clientId)
          ),
          credentials.clientPrivateKeyPem
        ).toString("base64url"),
        type: "auth.response",
        v: 1,
        ...(installationId ? { installationId } : {}),
        ...(relayName ? { relayName } : {}),
        ...(hearthContainer ? { hearthContainer } : {}),
        dial: allowsControlDial(credentials, "relay") ? dialTarget() : null,
      })
    )
  }

  #handleMessage(message: typeof RelayControlServerMessageSchema.Type): void {
    if (message.type === "response") {
      const pending = this.#pending.get(message.replyTo)
      if (!pending) return
      this.#pending.delete(message.replyTo)
      pending.resume(Effect.succeed(message.payload))
      return
    }
    if (message.type === "error" && message.replyTo) {
      const pending = this.#pending.get(message.replyTo)
      if (!pending) return
      this.#pending.delete(message.replyTo)
      pending.resume(Effect.fail(relayControlFailureError(message)))
      return
    }
    if (message.type === "cancel") {
      const inFlight = this.#reverseInFlight.get(message.replyTo)
      inFlight?.controller.abort()
      inFlight?.fiber?.interruptUnsafe()
      return
    }
    if (message.type === "request") {
      const controller = new AbortController()
      const inFlight: {
        controller: AbortController
        fiber: Fiber.Fiber<void, unknown> | null
      } = { controller, fiber: null }
      this.#reverseInFlight.set(message.id, inFlight)
      const socket = this.#socket
      if (!socket || socket.readyState !== WebSocket.OPEN) {
        this.#reverseInFlight.delete(message.id)
        return
      }
      const handled = Effect.yieldNow.pipe(
        Effect.andThen(
          this.#handleRelayRequestEffect(message, controller, socket)
        ),
        Effect.ensuring(
          Effect.sync(() => {
            if (this.#reverseInFlight.get(message.id) === inFlight) {
              this.#reverseInFlight.delete(message.id)
            }
          })
        )
      )
      inFlight.fiber =
        message.operation === "backup.repository.access"
          ? // One for each file restic touches, so no span for each.
            forkAppWorker(handled)
          : forkAppEffect(
              `relay.reverse.${message.operation}`,
              Effect.annotateCurrentSpan({ "relay.id": this.#relay.id }).pipe(
                Effect.andThen(handled)
              )
            )
    }
  }

  #handleRelayRequestEffect(
    request: RelayControlRequest,
    controller: AbortController,
    socket: WebSocket
  ): Effect.Effect<void> {
    const duration = relayControlRequestTimeoutMs(request, Date.now())
    const operation =
      duration === null
        ? reverseRequestFailure("Relay request timeout is invalid")
        : this.#executeRelayRequestEffect(request, socket).pipe(
            Effect.onInterrupt(() =>
              Effect.sync(() => {
                controller.abort()
              })
            ),
            Effect.timeout(duration),
            Effect.catchTag("TimeoutError", () =>
              Effect.fail(
                new RelayRequestTimeoutError("Relay request timed out")
              )
            )
          )
    return operation.pipe(
      Effect.catch((cause) => {
        const error = asError(cause)
        const cancelled =
          controller.signal.aborted || error instanceof RelayRequestTimeoutError
        return Effect.sync(() => {
          if (!cancelled) {
            reportAppError(error, {
              operation: request.operation,
              attributes: { "kiln.relay_id": this.#relay.id },
            })
          }
        }).pipe(
          Effect.andThen(
            socket.readyState !== WebSocket.OPEN
              ? Effect.void
              : sendSocketEffect(socket, {
                  code: cancelled
                    ? "request_cancelled"
                    : "hearth_operation_failed",
                  id: randomUUID(),
                  message: error.message,
                  replyTo: request.id,
                  retryable: false,
                  type: "error",
                  v: 1,
                }).pipe(
                  Effect.catch((sendCause) =>
                    Effect.logWarning(
                      "Relay reverse-request response failed",
                      sendCause
                    )
                  )
                )
          )
        )
      })
    )
  }

  #executeRelayRequestEffect(
    request: RelayControlRequest,
    socket: WebSocket
  ): Effect.Effect<void, Error> {
    if (request.operation === "hearth.terminal.output") {
      return Effect.gen({ self: this }, function* () {
        const output = yield* Effect.try({
          try: () => hearthTerminalOutputSchema.parse(request.payload),
          catch: asError,
        })
        const { deliverTerminalOutput } = yield* Effect.tryPromise({
          try: () => import("@/server/terminal-hub"),
          catch: asError,
        })
        yield* sendSocketEffect(socket, {
          id: randomUUID(),
          payload: deliverTerminalOutput(this.#relay.id, output),
          replyTo: request.id,
          type: "response",
          v: 1,
        })
      })
    }
    // A schedule's backup to a bucket, whose keys only Hearth holds.
    if (request.operation === "schedule.backup.take") {
      return Effect.gen({ self: this }, function* () {
        const asked = yield* Effect.try({
          try: () => scheduledBucketBackupRequestSchema.parse(request.payload),
          catch: asError,
        })
        const { takeScheduledBucketBackups } = yield* Effect.tryPromise({
          try: () => import("@/server/scheduled-bucket-backups.server"),
          catch: asError,
        })
        const payload = yield* Effect.tryPromise({
          try: (signal) =>
            takeScheduledBucketBackups(this.#relay.id, asked, signal),
          catch: asError,
        })
        yield* sendSocketEffect(socket, {
          id: randomUUID(),
          payload,
          replyTo: request.id,
          type: "response",
          v: 1,
        })
      })
    }
    // Which Relay asks is the connection's own, never what it says.
    if (request.operation === "backup.repository.access") {
      return Effect.gen({ self: this }, function* () {
        const asked = yield* Effect.try({
          try: () => backupRepositoryAccessRequestSchema.parse(request.payload),
          catch: asError,
        })
        const { answerBackupRepositoryAccess } = yield* Effect.tryPromise({
          try: () => import("@/server/backup-repository-access.server"),
          catch: asError,
        })
        const payload = yield* Effect.tryPromise({
          try: () => answerBackupRepositoryAccess(this.#relay.id, asked),
          catch: asError,
        })
        yield* sendSocketEffect(socket, {
          id: randomUUID(),
          payload,
          replyTo: request.id,
          type: "response",
          v: 1,
        })
      })
    }
    if (request.operation !== "sftp.authorization.resolve") {
      return reverseRequestFailure(
        "Relay operation is not available from Hearth"
      )
    }
    const payload = objectRecord(request.payload)
    const username = payload.username
    const credential = payload.credential
    if (typeof username !== "string") {
      return reverseRequestFailure("SFTP username is required")
    }
    if (credential !== undefined && typeof credential !== "string") {
      return reverseRequestFailure("SFTP credential is invalid")
    }
    return Effect.tryPromise({
      try: () => resolveSftpAuthorization(this.#relay.id, username, credential),
      catch: asError,
    }).pipe(
      Effect.flatMap((authorization) =>
        sendSocketEffect(socket, {
          id: randomUUID(),
          payload: authorization,
          replyTo: request.id,
          type: "response",
          v: 1,
        })
      )
    )
  }

  // Requests can't answer once their connection is gone. Changes wait to be
  // looked up after it's back; everything else fails now.
  #rejectPending(cause: Error): void {
    for (const pending of this.#pending.values()) {
      if (pending.operationId && !this.#closed) {
        this.#unsettled.set(pending.operationId, {
          deadline: pending.deadline,
          journal: pending.journal,
          resume: pending.resume,
        })
        continue
      }
      // A change sent on a connection Hearth itself closed may have run.
      pending.resume(
        pending.operationId
          ? unknownOutcome(
              "Hearth closed its connection to this Relay before the change finished. Check the result before trying again."
            )
          : relayConnectionFailure(cause.message, cause)
      )
    }
    this.#pending.clear()
    if (this.#unsettled.size > 0) this.#watchUnsettled()
  }

  // Asks the Relay how each unsettled change went, once it's connected, until
  // each one's deadline.
  #watchUnsettled(): void {
    if (this.#settling) return
    this.#settling = true
    forkPromise(
      () =>
        ensuringPromise(
          async () => {
            while (this.#unsettled.size > 0 && !this.#closed) {
              await this.#settleUnsettled()
              if (this.#unsettled.size > 0) {
                await new Promise((resolve) =>
                  setTimeout(resolve, UNSETTLED_CHANGE_POLL_MS)
                )
              }
            }
          },
          () => {
            this.#settling = false
          }
        ),
      (cause) => {
        reportAppError(cause, { operation: "relay.connection.settle" })
      }
    )
  }

  async #settleUnsettled(): Promise<void> {
    const now = Date.now()
    for (const [operationId, change] of [...this.#unsettled]) {
      if (now >= change.deadline) {
        this.#unsettled.delete(operationId)
        change.resume(
          unknownOutcome(
            "The connection to this Relay dropped before it answered, and it hasn't reported how the change went. Check the result before trying again."
          )
        )
        continue
      }
      if (this.#state.status !== "authenticated") continue
      const lookup: Option.Option<
        | typeof RelayOperationLookupSchema.Type
        | { readonly status: "forgotten" }
      > = await runAppEffect(
        "relay.operation.lookup",
        this.request(
          "operation.get",
          { operationId },
          10_000,
          undefined,
          undefined,
          {
            journal: change.journal,
          }
        ).pipe(
          Effect.flatMap(
            Schema.decodeUnknownEffect(RelayOperationLookupSchema)
          ),
          Effect.map((outcome) => Option.some(outcome)),
          // The Relay that ran it, or might have, has forgotten it.
          Effect.catchIf(
            (error) =>
              error instanceof RelayUnavailableError &&
              error.code === "journal_changed",
            () => Effect.succeed(Option.some({ status: "forgotten" as const }))
          ),
          Effect.catch(() => Effect.succeed(Option.none<never>()))
        )
      )
      if (Option.isNone(lookup)) continue
      const outcome = lookup.value
      if (outcome.status === "running") continue
      this.#unsettled.delete(operationId)
      change.resume(
        outcome.status === "succeeded"
          ? "result" in outcome
            ? Effect.succeed(outcome.result)
            : Effect.fail(
                RelayUnavailableError.make({
                  code: "result_unavailable",
                  message:
                    "The change went through, but its result is no longer available. Refresh to see it.",
                  retryable: false,
                })
              )
          : outcome.status === "failed" &&
              outcome.code === "operation_withdrawn"
            ? relayConnectionFailure(
                "The connection to this Relay dropped before the change ran. It didn't run."
              )
            : outcome.status === "failed"
              ? Effect.fail(
                  RelayUnavailableError.make({
                    code: outcome.code,
                    message: outcome.message,
                    retryable: outcome.retryable,
                  })
                )
              : outcome.status === "unknown"
                ? relayConnectionFailure(
                    "The connection to this Relay dropped before the change reached it. It didn't run."
                  )
                : outcome.status === "forgotten"
                  ? unknownOutcome(
                      "This Relay was paired again or its state rebuilt before it reported how the change went. Check the result before trying again."
                    )
                  : unknownOutcome(
                      "This Relay restarted while running the change. Check the result before trying again."
                    )
      )
    }
  }

  // Every time the Relay stops reading as connected, which is when people see
  // it drop, with what closed it. Logs aren't sampled, so a drop that lasts
  // a moment still leaves its record; the Relay logs its side of the same
  // session.
  // What the drop's log says about the session as it ends.
  #sessionDetails(closeCause: string): ConnectionLogAttributes {
    const now = Date.now()
    return {
      "kiln.relay.control.close_cause": closeCause,
      "kiln.relay.control.error": this.#socketError,
      "kiln.relay.control.last_heard_ms":
        this.#lastHeardAt === null ? null : now - this.#lastHeardAt,
      "kiln.relay.control.pending": this.#pending.size,
      "kiln.relay.control.session_ms":
        this.#authenticatedAt === null ? null : now - this.#authenticatedAt,
    }
  }

  // A session that failed before it was fully up, such as one whose first
  // snapshot never came, reads as dropped once its state changes, before
  // its socket's close says how. Says whether that change logs the drop.
  #noteFailedSession(closeCause: string | null): boolean {
    if (this.#state.status !== "authenticated") return false
    this.#dropDetails = this.#sessionDetails(
      closeCause ?? (this.#socketError ? "error" : "failed")
    )
    return true
  }

  #logDropped(now: number): void {
    const details = this.#dropDetails ?? {}
    this.#dropDetails = null
    const cause = details["kiln.relay.control.close_cause"]
    const closeCode = details["websocket.close.code"]
    this.#dropped = {
      at: now,
      cause: typeof cause === "string" ? cause : "unknown",
      opener: this.#session.opener,
      sessionId: this.#sessionId,
    }
    // Hearth closing its own connection isn't a drop.
    if (cause !== "hearth_closed") {
      recordRelayConnectionDrop(
        this.#relay.id,
        this.#dropped.cause,
        this.#dropped.opener,
        typeof closeCode === "number" ? closeCode : null
      )
    }
    logAppEvent(
      cause === "hearth_closed" ? "info" : "warning",
      "Relay connection dropped",
      {
        ...this.#logAttributes(),
        "kiln.relay.control.close_cause": "unknown",
        "kiln.relay.control.last_error": this.#state.lastError,
        "kiln.relay.control.status": this.#state.status,
        ...details,
      }
    )
  }

  #logRestored(now: number): void {
    const dropped = this.#dropped
    this.#dropped = null
    if (!dropped) return
    if (dropped.cause !== "hearth_closed") {
      recordRelayConnectionRestored(
        this.#relay.id,
        dropped.cause,
        dropped.opener,
        now - dropped.at
      )
    }
    logAppEvent("info", "Relay connection restored", {
      ...this.#logAttributes(),
      "kiln.relay.control.close_cause": dropped.cause,
      "kiln.relay.control.downtime_ms": now - dropped.at,
      "kiln.relay.control.previous_session_id": dropped.sessionId,
    })
  }

  #logAttributes(): ConnectionLogAttributes {
    return {
      ...this.#session.ingress,
      "kiln.relay.control.opener": this.#session.opener,
      "kiln.relay.control.preference": this.#preference,
      "kiln.relay.id": this.#relay.id,
      "kiln.relay.session_id": this.#sessionId,
    }
  }

  #abortReverseRequests(): void {
    for (const { controller, fiber } of this.#reverseInFlight.values()) {
      controller.abort()
      fiber?.interruptUnsafe()
    }
    this.#reverseInFlight.clear()
  }

  #setState(status: RelayConnectionStatus, lastError: string | null): void {
    const becameAuthenticated =
      status === "authenticated" && this.#state.status !== "authenticated"
    const wasReachable = this.#state.status === "authenticated"
    const isReachable = status === "authenticated"
    const now = Date.now()
    this.#state = { lastError, status, updatedAt: now }
    // Moving to another socket isn't the Relay going away.
    if (this.#swapping && !isReachable) return
    if (wasReachable && !isReachable) this.#logDropped(now)
    if (becameAuthenticated) {
      // Left by a socket that closed before it authenticated.
      this.#dropDetails = null
      // One line for each session, so which way it came in is recorded
      // even if it never drops.
      if (this.#dropped) this.#logRestored(now)
      else {
        logAppEvent("info", "Relay connection opened", this.#logAttributes())
      }
    }
    if (
      wasReachable &&
      !isReachable &&
      connections.get(this.#relay.id) === this
    ) {
      noteRelayUpdatesAbsent(this.#relay.id)
    }
    if (
      wasReachable !== isReachable &&
      connections.get(this.#relay.id) === this
    ) {
      publishRealtimeChange({
        relayId: this.#relay.id,
        status: isReachable ? "connected" : "unreachable",
        type: "relay.state",
        updating: isRelayUpdating(this.#relay.id),
      })
      publishRelayUpdateIndicator(this.#relay.id)
      if (isReachable) startHeldDeployments()
    }
    if (becameAuthenticated) {
      // The Relay keeps its own pause. Tell it whether this Hearth holds it
      // on every connect, and again while it reports otherwise, so a pause
      // or resume it missed still arrives.
      this.#pauseFiber?.interruptUnsafe()
      this.#pauseFiber = forkAppEffect(
        "relay.pause.syncOnConnect",
        Effect.gen({ self: this }, function* () {
          // Until Hearth's database answers whether it's paused here.
          while (this.#wantsPaused === null) {
            const loaded = yield* Effect.result(
              promiseEffect(async () => {
                const { listPersistedRelays } =
                  await import("@/lib/relay-registry")
                return (await listPersistedRelays()).find(
                  (relay) => relay.id === this.#relay.id
                )
              })
            )
            if (Result.isSuccess(loaded)) {
              if (!loaded.success) return
              this.#wantsPaused ??= !loaded.success.enabled
            } else {
              yield* Effect.logWarning(
                "Relay pause sync couldn't read Hearth",
                {
                  cause: loaded.failure,
                  relayId: this.#relay.id,
                }
              )
              yield* Effect.sleep(PAUSE_RECHECK_MS)
            }
          }
          yield* this.#tellPause(true)
          while (true) {
            yield* Effect.sleep(PAUSE_RECHECK_MS)
            yield* this.#tellPause(false)
          }
        }).pipe(
          Effect.catch((cause) =>
            Effect.logWarning("Relay pause sync after connect failed", {
              cause,
              relayId: this.#relay.id,
            })
          )
        )
      )
      // A Relay is sent the installation's settings each time it joins, and
      // answers where its own stand. One Hearth holds paused is sent them
      // when it's resumed.
      forkAppEffect(
        "kiln.settings.offerOnConnect",
        promiseEffect(async () => {
          const { offerKilnSettings } =
            await import("@/server/kiln-settings.server")
          offerKilnSettings(this.#relay.id)
        }).pipe(
          Effect.catch((cause) =>
            Effect.logWarning("Kiln's settings weren't sent after connect", {
              cause,
              relayId: this.#relay.id,
            })
          )
        )
      )
      forkAppEffect(
        "logDrain.offerOnConnect",
        promiseEffect(async () => {
          const { offerLogDrain } = await import("@/server/log-drain.server")
          offerLogDrain(this.#relay.id)
        }).pipe(
          Effect.catch((cause) =>
            Effect.logWarning("The log drain wasn't sent after connect", {
              cause,
              relayId: this.#relay.id,
            })
          )
        )
      )
      forkAppEffect(
        "kilnWatch.offerOnConnect",
        promiseEffect(async () => {
          const { offerKilnWatch } = await import("@/server/kiln-watch.server")
          offerKilnWatch(this.#relay.id)
        }).pipe(
          Effect.catch((cause) =>
            Effect.logWarning("A Relay wasn't told to watch Kiln", {
              cause,
              relayId: this.#relay.id,
            })
          )
        )
      )
      // Reconcile fully once per connection, then retry only outstanding
      // changes. Repeated failures matter because a revocation may be pending.
      this.#storageFiber?.interruptUnsafe()
      this.#storageFiber = forkAppWorker(
        Effect.gen({ self: this }, function* () {
          const { reconcileRelayStorage } = yield* Effect.promise(
            () => import("@/effect/app-destinations")
          )
          let connected = false
          let failures = 0
          for (;;) {
            const result = yield* Effect.result(
              reconcileRelayStorage(this.#relay.id, connected)
            )
            if (Result.isSuccess(result)) {
              connected = true
              failures = 0
            } else if (++failures === 2 || failures % 20 === 0)
              yield* Effect.logWarning(
                "Storage gateway synchronization is pending. Retrying.",
                { relayId: this.#relay.id }
              )
            yield* Effect.sleep(30000)
          }
        })
      )
      // The Relay keeps which volumes this Hearth's Apps' configurations
      // name, to refuse deleting them, and counts only those this
      // connection sends; it gets them all on every connect, again with
      // backoff until it takes them, so one a save couldn't tell it arrives.
      // Only the first failure warns: an outdated Relay, connected only to
      // be updated, never answers.
      this.#volumeReferencesFiber?.interruptUnsafe()
      this.#volumeReferences = "pending"
      this.#volumeReferencesFiber = forkAppEffect(
        "apps.volumeReferences.reconcileOnConnect",
        Effect.gen({ self: this }, function* () {
          const { importRelayAppVolumeReferencesEffect } =
            yield* Effect.promise(() => import("@/effect/managed-apps"))
          for (let attempt = 0; ; attempt += 1) {
            const sent = yield* Effect.result(
              importRelayAppVolumeReferencesEffect(this.#relay.id)
            )
            if (Result.isSuccess(sent)) {
              this.#setVolumeReferences("current")
              return
            }
            this.#setVolumeReferences("retrying")
            yield* (attempt === 0 ? Effect.logWarning : Effect.logDebug)(
              "Sending the Relay Apps' configured volumes failed; retrying",
              { cause: sent.failure, relayId: this.#relay.id }
            )
            yield* Effect.sleep(
              Math.min(MAX_BACKOFF_MS, 1_000 * 2 ** Math.min(attempt, 5))
            )
          }
        })
      )
      forkAppEffect(
        "backups.reconcileOnConnect",
        Effect.tryPromise({
          try: async () => {
            const { reconcileBackupsAfterRelayConnect } =
              await import("@/lib/backup-reconciliation")
            await reconcileBackupsAfterRelayConnect(this.#relay.id)
          },
          catch: (cause) => cause,
        }).pipe(
          Effect.catch((cause) =>
            Effect.logWarning(
              "Backup reconciliation after Relay connect failed",
              { cause, relayId: this.#relay.id }
            )
          )
        )
      )
      forkAppEffect(
        "addresses.attachManualOnConnect",
        Effect.tryPromise({
          try: async () => {
            const { attachManualRoutesOfRelay } =
              await import("@/server/domain-settings.server")
            await attachManualRoutesOfRelay(this.#relay.id)
          },
          catch: (cause) => cause,
        }).pipe(
          Effect.catch((cause) =>
            Effect.logWarning(
              "Taking in the Relay's names under domains managed elsewhere failed",
              { cause, relayId: this.#relay.id }
            )
          )
        )
      )
      forkAppEffect(
        "primaryAddresses.adoptOnConnect",
        Effect.tryPromise({
          try: async () => {
            const { adoptCarriedPrimaryRoutes } =
              await import("@/lib/primary-addresses.server")
            await adoptCarriedPrimaryRoutes(this.#relay.id)
          },
          catch: (cause) => cause,
        }).pipe(
          Effect.catch((cause) =>
            Effect.logWarning(
              "Taking the Relay's primary routes after it connected failed",
              { cause, relayId: this.#relay.id }
            )
          )
        )
      )
      // Until the Relay has its Apps' database connections: tried now, and
      // again while it fails or the Relay is paused.
      this.#connectionsFiber?.interruptUnsafe()
      this.#connectionsFiber = forkAppEffect(
        "apps.databaseConnections.importOnConnect",
        Effect.gen({ self: this }, function* () {
          while (this.#state.status === "authenticated") {
            const imported = yield* Effect.result(
              promiseEffect(async () => {
                const { importAppDatabaseConnectionsOnConnect } =
                  await import("@/lib/app-database-connections.server")
                return importAppDatabaseConnectionsOnConnect(this.#relay.id)
              })
            )
            if (Result.isSuccess(imported) && imported.success === "done") {
              return
            }
            if (Result.isFailure(imported)) {
              yield* Effect.logWarning(
                "Handing Apps' database connections to the Relay failed",
                { cause: imported.failure, relayId: this.#relay.id }
              )
            }
            yield* Effect.sleep(PAUSE_RECHECK_MS)
          }
        })
      )
      // Settles audited changes a Hearth restart left pending: now, once
      // more after the longest change this process could still be awaiting,
      // and again while some are still running on the Relay.
      this.#auditFiber?.interruptUnsafe()
      this.#auditFiber = forkAppEffect(
        "audit.reconcileOnConnect",
        Effect.gen({ self: this }, function* () {
          yield* this.#reconcileAudit()
          for (let pass = 1; pass < AUDIT_RECONCILE_PASSES; pass += 1) {
            yield* Effect.sleep(AUDIT_IN_FLIGHT_MS)
            if ((yield* this.#reconcileAudit()) === 0) return
          }
        })
      )
    }
  }

  // How many pending changes it couldn't settle yet. One Effect throughout,
  // so interrupting it stops the scan and its lookups.
  #reconcileAudit(): Effect.Effect<number, never, Database> {
    return promiseEffect(() => import("@/lib/hearth-audit.server")).pipe(
      Effect.flatMap(({ reconcilePendingRelayChanges }) =>
        this.#state.status === "authenticated"
          ? reconcilePendingRelayChanges(
              this.#relay.id,
              Date.now() - AUDIT_IN_FLIGHT_MS,
              (operationId) =>
                this.request("operation.get", { operationId }, 10_000).pipe(
                  Effect.flatMap(
                    Schema.decodeUnknownEffect(RelayOperationLookupSchema)
                  )
                )
            )
          : Effect.succeed(0)
      ),
      Effect.withSpan("audit.reconcile"),
      Effect.catch((cause) =>
        Effect.logWarning("Audit reconciliation after Relay connect failed", {
          cause,
          relayId: this.#relay.id,
        }).pipe(Effect.as(0))
      )
    )
  }

  #scheduleReconnect(): void {
    if (this.#closed || this.#reconnectFiber) return
    const maximum = Math.min(MAX_BACKOFF_MS, 500 * 2 ** this.#attempt)
    const delay = Math.max(
      1,
      Math.floor(Math.random() * Math.max(maximum, 500))
    )
    let reconnecting: Fiber.Fiber<void, unknown>
    reconnecting = forkAppEffect(
      "relay.connection.reconnect",
      Effect.sleep(delay).pipe(
        Effect.andThen(Effect.suspend(() => this.#connectEffect())),
        Effect.catch(() => Effect.void),
        Effect.ensuring(
          Effect.sync(() => {
            if (this.#reconnectFiber === reconnecting) {
              this.#reconnectFiber = null
              // A failed #openEffect tries to reschedule while this fiber is
              // still registered. Continue only after releasing that guard.
              if (!this.#closed && this.#state.status !== "authenticated") {
                this.#scheduleReconnect()
              }
            }
          })
        )
      )
    )
    this.#reconnectFiber = reconnecting
  }
}

function browserAuthorizationReadiness(): BrowserAuthorizationReadiness {
  let reject: (cause: Error) => void = () => undefined
  let resolve: (issuerGeneration: number) => void = () => undefined
  const promise = new Promise<number>((resolvePromise, rejectPromise) => {
    reject = rejectPromise
    resolve = resolvePromise
  })
  // Synchronization starts independently of capability issuance; retain a
  // rejection for future callers without creating an unhandled promise.
  forkPromise(() => promise)
  return { promise, reject, resolve }
}

function snapshotDeltaChangesDirectory(
  previous: RelaySnapshot,
  delta: RelaySnapshotDelta
): boolean {
  if (delta.deletedInstanceIds.length > 0) return true
  return delta.instances.some(
    (instance) =>
      !previous.instances.some((candidate) => candidate.id === instance.id)
  )
}

// Where Hearth asks Relays to open their own control connections, or null
// to stop them when no Relay could reach it.
function dialTarget(): { readonly url: string } | null {
  const url = hearthDialUrl()
  return url ? { url } : null
}

function asError(cause: unknown): Error {
  return cause instanceof Error ? cause : new Error("Relay connection failed")
}

function reverseRequestFailure(message: string): Effect.Effect<never, Error> {
  return Effect.fail(new Error(message))
}

function sendSocketEffect(
  socket: WebSocket,
  message: unknown
): Effect.Effect<void, Error> {
  return Effect.try({
    try: () => {
      socket.send(JSON.stringify(message))
    },
    catch: asError,
  })
}

type AuditWrite = (
  audit: typeof import("@/lib/hearth-audit.server")
) => Effect.Effect<void, unknown, Database>

/**
 * Records a change in Hearth's audit. `started` settles once its row is
 * written, or after `AUDIT_START_WAIT_MS` if the database is slow, so the
 * change goes ahead either way. Its outcome is written after its row, in the
 * background. Audit writes never fail the change they record.
 */
function auditChange(start: AuditWrite): {
  readonly finish: (write: AuditWrite) => void
  readonly started: Promise<void>
} {
  const starting = forkAppEffectInTrace("relay.audit.start", auditWrite(start))
  return {
    finish: (write) => {
      forkAppEffectInTrace(
        "relay.audit.finish",
        Fiber.await(starting).pipe(Effect.andThen(auditWrite(write)))
      )
    },
    started: runAppEffect(
      "relay.audit.wait",
      Fiber.await(starting).pipe(
        Effect.timeoutOption(AUDIT_START_WAIT_MS),
        Effect.asVoid
      )
    ),
  }
}

function auditWrite(write: AuditWrite): Effect.Effect<void, never, Database> {
  return promiseEffect(() => import("@/lib/hearth-audit.server")).pipe(
    Effect.flatMap(write),
    Effect.catch((cause) =>
      Effect.sync(() => {
        reportAppError(cause, { operation: "relay.audit" })
      })
    )
  )
}

type ConnectionLogAttributes = Readonly<
  Record<string, string | number | boolean | null>
>

interface PendingRequest {
  readonly deadline: number
  readonly operationId: string | undefined
  // The journal a change went to, which a lookup of it must ask.
  readonly journal: RelayJournal | undefined
  readonly resume: (
    effect: Effect.Effect<unknown, RelayUnavailableError>
  ) => void
  readonly sentAt: number
}

interface UnsettledChange {
  readonly deadline: number
  readonly journal: RelayJournal | undefined
  readonly resume: PendingRequest["resume"]
}

const UNSETTLED_CHANGE_POLL_MS = 1_000
// Past the longest change deadline, a pending audit row has no request left
// waiting for it in any Hearth process.
const AUDIT_IN_FLIGHT_MS = relayControlDeadlineMs("relay.update.apply") + 60_000
const AUDIT_RECONCILE_PASSES = 6
// How often a connection checks that the Relay has the pause it was told.
const PAUSE_RECHECK_MS = 30_000
const AUDIT_START_WAIT_MS = 2_000
// Hearth pings each Relay this often, and the Relay pings Hearth as often.
const LIVENESS_INTERVAL_MS = 15_000
// Intervals without a frame from the Relay before its socket is dropped, so a
// stalled Relay reads as unreachable within 30-45 seconds.
const LIVENESS_SILENT_INTERVALS = 3

function unknownOutcome(
  message: string
): Effect.Effect<never, RelayUnavailableError> {
  return Effect.fail(
    RelayUnavailableError.make({
      message,
      outcome: "unknown",
      retryable: false,
    })
  )
}

// Expected while a Relay restarts, and browsers ask again on their own: the
// connection dropping is logged as it does.
function browserAuthorizationNotConnected(): RelayUnavailableError {
  return RelayUnavailableError.make({
    code: "browser_authorization_not_connected",
    message: "Relay browser authorization is not connected",
    retryable: true,
  })
}

function relayConnectionFailure(
  message: string,
  cause?: unknown
): Effect.Effect<never, RelayUnavailableError> {
  return Effect.fail(
    RelayUnavailableError.make({
      message,
      ...(cause === undefined ? {} : { cause }),
    })
  )
}

const decodeRelayControlMessage = (
  text: string
): Option.Option<typeof RelayControlServerMessageSchema.Type> =>
  Option.flatMap(
    Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown))(text),
    Schema.decodeUnknownOption(RelayControlServerMessageSchema)
  )

function objectRecord(value: unknown): Readonly<Record<string, unknown>> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : {}
}
