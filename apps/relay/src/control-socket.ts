import {
  createHash,
  createPublicKey,
  randomBytes,
  randomUUID,
  sign,
  verify,
} from "node:crypto"
import {
  Cause,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Option,
  Result,
  Schedule,
  Schema,
} from "effect"
import { cloudflareRayAttributes } from "@workspace/telemetry"
import type { Effect as EffectType } from "effect"
import { WebSocket, WebSocketServer } from "ws"

import {
  RelayControlClientMessageSchema,
  relayAuthenticationWindowMs,
  relayAuthChallengeTranscript,
  relayAuthResponseTranscript,
  relayHearthContainerTranscript,
  relayControlDeadlineMs,
  relayControlMaxFrameBytes,
  relayControlRequestTimeoutMs,
  relayControlProtocol,
  peerTransferAction,
  isAuditedRelayControlOperation,
  relayControlOperationChanges,
  relayControlOperationRefusedWhilePaused,
  relayAuditSubject,
  type HostedScopeType,
} from "@workspace/contracts"
import type {
  RelayAuthChallenge,
  RelayAuthReady,
  RelayControlError,
  RelayControlEvent,
  RelayControlRequest,
  RelayControlResponse,
  RelayControlOperation,
  RelayDialBinding,
  RelayDialIssue,
  RelayOperationLookup,
  RelaySnapshot,
} from "@workspace/contracts"

import {
  BrickRecipeError,
  ProvisioningConflictError,
  RelayDatabaseBrowserError,
  RelayFilesystemError,
  RelayNotFoundError,
  RelayRefusalError,
} from "./effect/errors.js"
import { promiseEffect } from "./effect/promise.js"
import {
  logRelayEvent,
  reportRelayError,
  traceParentSpan,
  traceRelayEffect,
  traceRelayPromise,
} from "./effect/runtime.js"
import {
  actionsForRole,
  fileMutationAction,
  fileRootAction,
  isActionAllowed,
} from "./permissions.js"
import { relayBuildLabel } from "./build-info.js"
import { isSourceAllowed } from "./source-policy.js"
import { createRelaySnapshotDelta } from "./snapshot-delta.js"
import { requestUrl } from "./request-url.js"
import type { RelayAction } from "./permissions.js"
import {
  LaneRejectedError,
  type LaneLock,
  type LaneTicket,
  type OperationLanes,
} from "./operation-lanes.js"
import type { RelayIdentity } from "./effect/identity.js"
import { countRelayRefusal, type ControlCapacity } from "./relay-capacity.js"
import { InstallationReplaceError } from "./installation.js"
import type {
  RelayClientGrant,
  RelayOperationRecord,
  RelayStateStore,
} from "./effect/state.js"
import type { Server } from "node:http"

const HEARTBEAT_INTERVAL_MS = 15_000
// Slow-consumer bound. Allows one full-size control frame to be in flight so
// a large (but accepted) response does not look like a stuck peer.
const MAX_BUFFERED_BYTES = 2 * relayControlMaxFrameBytes
const MAX_IN_FLIGHT_REQUESTS = 32
const MAX_CONTROL_SESSIONS = 128
const MAX_CONTROL_SESSIONS_PER_CLIENT = 4

export interface HearthContainerClaim {
  readonly clientId: string
  readonly containerId: string
  readonly installationId: string
  readonly proof: string
  readonly transcript: string
}

export interface ControlSocketOptions {
  // Saves the installation ID a full-access Hearth authenticated with. The
  // session is ready only once this settles; it reports its own failures.
  readonly adoptInstallationId?: (installationId: string) => Promise<void>
  // Saves the name a full-access Hearth calls this Relay, the same way.
  readonly adoptRelayName?: (name: string) => Promise<void>
  /**
   * Checks, in the background, the container a full-access Hearth says it
   * runs in: `proof` must be an HMAC of `transcript` keyed by that
   * container's BETTER_AUTH_SECRETS.
   */
  readonly identifyHearth?: (claim: HearthContainerClaim) => void
  /**
   * Runs once an authorized request has its place in line, before it waits
   * for its locks: a delete stops a running deployment here, so it doesn't
   * wait for the build it is about to remove.
   */
  readonly beforeRun?: (request: RelayControlRequest) => void
  /**
   * Runs as a Hearth's control connection authenticates, before it takes
   * requests, with an ID that connection alone has; `execute` gets it with
   * each request the connection sent.
   */
  readonly clientConnected?: (clientId: string, connectionId: string) => void
  readonly execute: (
    request: RelayControlRequest,
    client: RelayClientGrant,
    signal: AbortSignal,
    requestHearth: (
      operation: RelayControlOperation,
      payload: unknown,
      timeoutMs: number
    ) => Promise<unknown>,
    /** The control connection the request came on (`clientConnected`). */
    connectionId: string
  ) => Promise<unknown>
  readonly identity: RelayIdentity
  readonly initialSnapshot: () => Promise<unknown>
  /** This Relay's journal of changes (`RelayStateStore.operationJournalId`). */
  readonly journalId: string
  /** The lanes every Relay mutation waits in. */
  readonly lanes: OperationLanes
  /**
   * The locks a request holds while it runs, or null for one that needs
   * none. Requests take their place in line as they arrive.
   */
  readonly requestLocks: (
    request: RelayControlRequest
  ) => ReadonlyArray<LaneLock> | Promise<ReadonlyArray<LaneLock>> | null
  readonly subscribeSnapshots: (
    listener: (snapshot: unknown) => void
  ) => () => void
  readonly runEffect: <T, E>(effect: EffectType.Effect<T, E>) => Promise<T>
  /**
   * Keeps where an authenticated Hearth asked the Relay to open its own
   * control connection (`auth.response`'s `dial`), or forgets it on null.
   */
  readonly saveDial?: (clientId: string, url: string | null) => void
  readonly dialIssue?: (clientId: string) => RelayDialIssue
  readonly hearthDisconnected?: (clientId: string) => void
  readonly server: Server
  readonly state: RelayStateStore["Service"]
}

export interface ControlSocketServer {
  /**
   * Serves a control connection the Relay opened to a Hearth, once Hearth
   * said hello: the same session as one Hearth opened, but its challenge
   * is bound to `binding` and only that Hearth client may answer it.
   */
  readonly adoptDialed: (
    socket: WebSocket,
    binding: RelayDialBinding,
    peerAddress: string | undefined,
    cfRay: string | undefined
  ) => void
  /** How full the control sessions are, across every Hearth session. */
  readonly capacity: () => ControlCapacity
  readonly close: () => Promise<void>
  /** Control websockets open, authenticated or not. */
  readonly connections: () => number
  readonly requestClients: (
    operation: RelayControlOperation,
    payload: unknown,
    timeoutMs?: number
  ) => Promise<ReadonlyArray<{ clientId: string; payload: unknown }>>
  readonly refreshClient: (clientId: string) => void
  readonly revokeClient: (clientId: string) => void
  readonly sessions: ReadonlyMap<string, RelayClientGrant>
}

export function attachControlSocket(
  options: ControlSocketOptions
): ControlSocketServer {
  const sessions = new Map<string, RelayClientGrant>()
  // Changes under an operation ID, by client and ID, so a lookup or a
  // repeated request from any of the client's sessions sees them.
  const operations: OperationRegistry = {
    finished: new Map(),
    running: new Map(),
    writes: new Set(),
  }
  const capacity: CapacityTracking = {
    orphanedWork: new Set(),
    sessions: new Set(),
  }
  const sockets = new Set<WebSocket>()
  const socketSessions = new WeakMap<WebSocket, string>()
  const authenticatedSockets = new Map<WebSocket, RelayClientGrant>()
  const reverseRequesters = new Map<
    WebSocket,
    (
      operation: RelayControlOperation,
      payload: unknown,
      timeoutMs: number
    ) => Promise<unknown>
  >()
  const wss = new WebSocketServer({
    clientTracking: false,
    maxPayload: relayControlMaxFrameBytes,
    noServer: true,
    perMessageDeflate: false,
    handleProtocols: (protocols) =>
      protocols.has(relayControlProtocol) ? relayControlProtocol : false,
  })

  options.server.on("upgrade", (request, socket, head) => {
    if (requestUrl(request)?.pathname !== "/v1/socket") return
    const protocols = parseProtocols(request.headers["sec-websocket-protocol"])
    if (!protocols.includes(relayControlProtocol)) {
      socket.write("HTTP/1.1 426 Upgrade Required\r\nConnection: close\r\n\r\n")
      socket.destroy()
      return
    }
    wss.handleUpgrade(request, socket, head, (webSocket) => {
      wss.emit("connection", webSocket, request)
    })
  })

  // Every control connection, whichever side opened it.
  const serve = (
    socket: WebSocket,
    peerAddress: string | undefined,
    cfRay: string | undefined,
    dial: RelayDialBinding | null
  ) => {
    if (sockets.size >= MAX_CONTROL_SESSIONS) {
      socket.close(1013, "Relay control session capacity reached")
      return
    }
    sockets.add(socket)
    authenticateSocket(
      socket,
      options,
      sessions,
      socketSessions,
      authenticatedSockets,
      reverseRequesters,
      operations,
      capacity,
      peerAddress,
      cfRay,
      dial
    )
    socket.once("close", () => {
      sockets.delete(socket)
      const sessionId = socketSessions.get(socket)
      if (sessionId) sessions.delete(sessionId)
      authenticatedSockets.delete(socket)
      reverseRequesters.delete(socket)
    })
  }

  wss.on("connection", (socket, request) => {
    const cfRay = request.headers["cf-ray"]
    serve(
      socket,
      request.socket.remoteAddress,
      typeof cfRay === "string" ? cfRay : undefined,
      null
    )
  })

  const heartbeatFiber = Effect.runFork(
    Effect.sleep(HEARTBEAT_INTERVAL_MS).pipe(
      Effect.andThen(
        Effect.sync(() => {
          for (const socket of sockets) {
            const tracked = socket as TrackedWebSocket
            if (tracked.kilnAlive === false) {
              tracked.kilnUnresponsive = true
              socket.terminate()
              continue
            }
            tracked.kilnAlive = false
            socket.ping()
          }
        })
      ),
      Effect.forever
    )
  )

  return {
    adoptDialed: (socket, binding, peerAddress, cfRay) => {
      serve(socket, peerAddress, cfRay, binding)
    },
    capacity: () => {
      const now = Date.now()
      let inFlight = 0
      let reversePending = 0
      let oldestReceivedAt = now
      for (const session of capacity.sessions) {
        inFlight += session.inFlight.size
        reversePending += session.reversePending.size
        for (const request of session.inFlight.values()) {
          oldestReceivedAt = Math.min(oldestReceivedAt, request.receivedAt)
        }
      }
      let oldestWorkStartedAt = now
      for (const work of capacity.orphanedWork) {
        oldestWorkStartedAt = Math.min(oldestWorkStartedAt, work.startedAt)
      }
      return {
        inFlight,
        oldestInFlightMs: now - oldestReceivedAt,
        orphanedWork: capacity.orphanedWork.size,
        oldestOrphanedWorkMs: now - oldestWorkStartedAt,
        reversePending,
      }
    },
    connections: () => sockets.size,
    close: () =>
      Effect.runPromise(
        Effect.gen(function* () {
          yield* Fiber.interrupt(heartbeatFiber)
          yield* Effect.sync(() => {
            for (const socket of sockets) {
              socket.close(1001, "Relay shutting down")
            }
          })
          yield* closeWebSocketServerEffect(wss)
          // Changes that already answered keep their journal outcome.
          yield* Effect.forEach([...operations.writes], Fiber.await, {
            discard: true,
          }).pipe(Effect.timeoutOption(OUTCOME_WRITE_DRAIN))
        })
      ),
    requestClients: (operation, payload, timeoutMs = 5_000) =>
      Effect.runPromise(
        Effect.forEach(
          [...reverseRequesters.entries()],
          ([socket, request]) =>
            Effect.tryPromise({
              try: () => request(operation, payload, timeoutMs),
              catch: (cause) => cause,
            }).pipe(
              Effect.map((payload) => ({
                clientId: authenticatedSockets.get(socket)?.id ?? "unknown",
                payload,
              })),
              Effect.catch(() => Effect.succeed(null))
            ),
          { concurrency: 16 }
        ).pipe(
          Effect.map((results) =>
            results.filter(
              (result): result is { clientId: string; payload: unknown } =>
                result !== null
            )
          )
        )
      ),
    refreshClient: (clientId) => {
      closeClientSockets(
        authenticatedSockets,
        clientId,
        "Hearth client policy changed"
      )
    },
    revokeClient: (clientId) => {
      closeClientSockets(
        authenticatedSockets,
        clientId,
        "Hearth client was revoked"
      )
    },
    sessions,
  }
}

interface TrackedWebSocket extends WebSocket {
  kilnAlive?: boolean
  // Set when the heartbeat dropped it for not answering a ping.
  kilnUnresponsive?: boolean
}

interface InFlightRequest {
  readonly controller: AbortController
  fiber: Fiber.Fiber<void, unknown> | null
  readonly receivedAt: number
  readonly ticket: LaneTicket | null
  /** The request's work while it runs, so it's seen if it outlives it. */
  work: RunningWork | null
}

interface RunningWork {
  readonly startedAt: number
}

// What every session is running, read for the Relay's capacity metrics.
interface CapacityTracking {
  readonly orphanedWork: Set<RunningWork>
  readonly sessions: Set<{
    readonly inFlight: ReadonlyMap<string, InFlightRequest>
    readonly reversePending: ReadonlyMap<string, unknown>
  }>
}

function authenticateSocket(
  socket: WebSocket,
  options: ControlSocketOptions,
  sessions: Map<string, RelayClientGrant>,
  socketSessions: WeakMap<WebSocket, string>,
  authenticatedSockets: Map<WebSocket, RelayClientGrant>,
  reverseRequesters: Map<
    WebSocket,
    (
      operation: RelayControlOperation,
      payload: unknown,
      timeoutMs: number
    ) => Promise<unknown>
  >,
  operations: OperationRegistry,
  capacity: CapacityTracking,
  peerAddress: string | undefined,
  // The Cloudflare request the connection came through, if it did.
  cfRay: string | undefined,
  dial: RelayDialBinding | null
): void {
  const unsignedChallenge = {
    ...(dial ? { dial } : {}),
    expiresAt: Date.now() + relayAuthenticationWindowMs,
    nonce: randomBytes(32).toString("base64url"),
    relayId: options.identity.id,
    sessionId: randomUUID(),
    type: "auth.challenge" as const,
    v: 1 as const,
  }
  const challenge: RelayAuthChallenge = {
    ...unsignedChallenge,
    signature: sign(
      null,
      Buffer.from(relayAuthChallengeTranscript(unsignedChallenge)),
      options.identity.privateKeyPem
    ).toString("base64url"),
  }
  send(socket, challenge)

  let authenticatedClient: RelayClientGrant | null = null
  const connectionId = randomUUID()
  let unsubscribeSnapshots: (() => void) | null = null
  let eventSequence = 0
  let previousSnapshot: RelaySnapshot | null = null
  const inFlight = new Map<string, InFlightRequest>()
  const reversePending = new Map<string, Deferred.Deferred<unknown, Error>>()
  const tracked = { inFlight, reversePending }
  capacity.sessions.add(tracked)
  let authenticationAttempt: Fiber.Fiber<void, unknown> | null = null
  const authenticationTimeoutFiber = Effect.runFork(
    Effect.sleep(relayAuthenticationWindowMs).pipe(
      Effect.andThen(
        Effect.sync(() => {
          if (!authenticatedClient) {
            socket.close(4401, "Authentication timed out")
          }
        })
      )
    )
  )

  // What the log says about this session when it closes.
  const openedAt = Date.now()
  let authenticatedAt: number | null = null
  let lastPongAt = openedAt
  let socketError: string | null = null
  socket.on("error", (cause) => {
    socketError ??= cause.message
  })

  socket.on("pong", () => {
    lastPongAt = Date.now()
    ;(socket as TrackedWebSocket).kilnAlive = true
  })
  ;(socket as TrackedWebSocket).kilnAlive = true

  socket.on("message", (data, binary) => {
    if (binary) {
      socket.close(4400, "Binary control frames are not supported")
      return
    }
    const decoded = decodeControlClientMessage(data.toString())
    if (Option.isNone(decoded)) {
      sendError(socket, null, "invalid_message", "Invalid control message")
      return
    }
    const message = decoded.value

    if (!authenticatedClient) {
      if (message.type !== "auth.response") {
        socket.close(4401, "Authentication required")
        return
      }
      if (authenticationAttempt) {
        socket.close(4401, "Authentication is already in progress")
        return
      }
      authenticationAttempt = Effect.runFork(
        authenticateClientEffect(
          message.clientId,
          message.signature,
          message.installationId,
          message.relayName,
          message.hearthContainer
        ).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              if (message.dial === undefined || !authenticatedClient) return
              options.saveDial?.(
                authenticatedClient.id,
                message.dial?.url ?? null
              )
            })
          ),
          Effect.catch(() =>
            Effect.sync(() => {
              socket.close(4401, "Authentication failed")
            })
          ),
          Effect.ensuring(
            Effect.sync(() => {
              authenticationAttempt = null
            })
          )
        )
      )
      return
    }

    if (message.type === "auth.response") {
      socket.close(4400, "Session is already authenticated")
      return
    }
    if (message.type === "cancel") {
      const request = inFlight.get(message.replyTo)
      request?.ticket?.cancel()
      request?.controller.abort()
      // A change withdrawn from its lane answers that it was cancelled, and
      // one already running answers with how it went, so Hearth learns
      // which. Requests outside the lanes stop here.
      if (!request?.ticket) request?.fiber?.interruptUnsafe()
      return
    }
    if (message.type === "response" || message.type === "error") {
      const pending = message.replyTo
        ? reversePending.get(message.replyTo)
        : undefined
      if (!pending) return
      reversePending.delete(message.replyTo as string)
      Effect.runFork(
        message.type === "response"
          ? Deferred.succeed(pending, message.payload)
          : Deferred.fail(pending, new Error(message.message))
      )
      return
    }
    if (inFlight.size >= MAX_IN_FLIGHT_REQUESTS) {
      Effect.runFork(countRelayRefusal(options.identity.id, "in_flight_limit"))
      sendError(
        socket,
        message.id,
        "too_many_requests",
        "Too many requests are in flight",
        true
      )
      return
    }
    if (inFlight.has(message.id)) {
      sendError(
        socket,
        message.id,
        "duplicate_request",
        "A request with this ID is already in flight"
      )
      return
    }
    // Sent for a journal this Relay no longer keeps: the change, or the
    // outcome asked about, may be one it forgot when its state was rebuilt.
    if (
      message.journalId !== undefined &&
      message.journalId !== options.journalId
    ) {
      sendError(
        socket,
        message.id,
        "journal_changed",
        "This Relay's state was rebuilt since that change was sent"
      )
      return
    }
    const client = authenticatedClient
    const receivedAt = Date.now()
    const controller = new AbortController()
    // Take the request's place in line before any asynchronous work, so
    // requests that conflict run in the order they arrived.
    const planned = Result.try(() => options.requestLocks(message))
    if (Result.isFailure(planned)) {
      reportRelayError(planned.failure, relayControlErrorContext(message))
      sendError(
        socket,
        message.id,
        "invalid_message",
        "Invalid control request"
      )
      return
    }
    const locks = planned.success
    const ticket =
      locks === null
        ? null
        : options.lanes.admit({
            label: message.operation,
            locks,
          })
    const request: InFlightRequest = {
      controller,
      fiber: null,
      receivedAt,
      ticket,
      work: null,
    }
    const onWork = (running: Promise<unknown>) => {
      const work = { startedAt: Date.now() }
      request.work = work
      // A change can start after its session closed; nothing waits for it.
      if (inFlight.get(message.id) !== request) capacity.orphanedWork.add(work)
      const settled = () => {
        if (request.work === work) request.work = null
        capacity.orphanedWork.delete(work)
      }
      Effect.runFork(
        promiseEffect(() => running).pipe(
          Effect.ensuring(Effect.sync(settled)),
          Effect.ignore
        )
      )
    }
    controller.signal.addEventListener("abort", () => ticket?.cancel(), {
      once: true,
    })
    inFlight.set(message.id, request)
    // The request keeps its slot until this fiber ends, however it ends. A
    // cancel read in the same batch of frames interrupts it at the yield,
    // before the request itself has started.
    request.fiber = Effect.runFork(
      Effect.yieldNow.pipe(
        Effect.andThen(
          Effect.suspend(() =>
            executeRequestEffect(
              message,
              client,
              controller,
              ticket,
              receivedAt,
              onWork
            )
          )
        ),
        Effect.ensuring(
          Effect.sync(() => {
            if (inFlight.get(message.id) === request) {
              inFlight.delete(message.id)
            }
            // Work its request no longer waits for keeps running; it's
            // counted until it settles.
            if (request.work) capacity.orphanedWork.add(request.work)
            // A request refused before it ran gives up its place in line.
            ticket?.cancel()
          })
        )
      )
    )
  })

  socket.once("close", (code, reason) => {
    if (authenticatedClient) {
      logSessionClosed(code, reason.toString())
      if (!dial) options.hearthDisconnected?.(authenticatedClient.id)
    }
    authenticationTimeoutFiber.interruptUnsafe()
    authenticationAttempt?.interruptUnsafe()
    authenticationAttempt = null
    unsubscribeSnapshots?.()
    unsubscribeSnapshots = null
    // Requests still waiting are withdrawn, so none runs after Hearth has
    // gone. Ones already running finish and keep their locks until they do.
    for (const request of inFlight.values()) {
      request.ticket?.cancel()
      request.controller.abort()
      request.fiber?.interruptUnsafe()
      // A change can't be interrupted, so its request may only finish once
      // its work does; until then the work is orphaned.
      if (request.work) capacity.orphanedWork.add(request.work)
    }
    inFlight.clear()
    capacity.sessions.delete(tracked)
    for (const pending of reversePending.values()) {
      Effect.runFork(
        Deferred.fail(pending, new Error("Hearth control connection closed"))
      )
    }
    reversePending.clear()
  })

  // One line for every session that authenticated, so a brief drop leaves
  // a record on the Relay of who closed it and why. Hearth logs its side
  // under the same session ID, and the same Cloudflare request.
  const ingress = cloudflareRayAttributes(cfRay)
  function sessionLogAttributes() {
    return {
      ...ingress,
      "kiln.hearth.client_id": authenticatedClient?.id ?? null,
      "kiln.relay.connection_id": connectionId,
      "kiln.relay.control.opener": dial ? "relay" : "hearth",
      "kiln.relay.session_id": challenge.sessionId,
    }
  }

  function logSessionClosed(code: number, reason: string): void {
    const now = Date.now()
    const unresponsive = (socket as TrackedWebSocket).kilnUnresponsive === true
    // Ones that closed cleanly, such as Hearth moving to another socket or
    // the Relay shutting down, aren't drops.
    const clean = !unresponsive && (code === 1000 || code === 1001)
    logRelayEvent(
      clean ? "info" : "warning",
      unresponsive
        ? "Dropped Hearth's control connection: it stopped answering pings"
        : "Hearth's control connection closed",
      {
        ...sessionLogAttributes(),
        "kiln.relay.control.close_cause": unresponsive
          ? "heartbeat"
          : socketError
            ? "error"
            : "closed",
        "kiln.relay.control.error": socketError,
        "kiln.relay.control.in_flight": inFlight.size,
        "kiln.relay.control.last_pong_ms": now - lastPongAt,
        "kiln.relay.control.session_ms": now - (authenticatedAt ?? openedAt),
        "websocket.close.code": code,
        "websocket.close.reason": reason || null,
      }
    )
  }

  function authenticateClientEffect(
    clientId: string,
    signature: string,
    installationId: string | undefined,
    relayName: string | undefined,
    hearthContainer: { readonly id: string; readonly proof: string } | undefined
  ): EffectType.Effect<void, Error> {
    return Effect.gen(function* () {
      if (Date.now() > challenge.expiresAt || authenticatedClient) {
        return yield* controlFailure(
          "Expired or consumed authentication challenge"
        )
      }
      // On a connection the Relay opened, only the client it opened it for.
      if (dial && dial.clientId !== clientId) {
        return yield* controlFailure("Invalid Hearth identity proof")
      }
      const client = yield* promiseOperation(() =>
        options.runEffect(options.state.findClientById(clientId))
      )
      if (
        !client ||
        !isSourceAllowed(peerAddress, client.sourceCidrs) ||
        !authenticationVerifier({
          challenge: unsignedChallenge,
          client,
          signature,
        })
      ) {
        return yield* controlFailure("Invalid Hearth identity proof")
      }
      yield* completedAuthenticationEffect(
        client,
        installationId,
        relayName,
        hearthContainer
      )
    })
  }

  function executeRequestEffect(
    request: RelayControlRequest,
    sessionClient: RelayClientGrant,
    controller: AbortController,
    ticket: LaneTicket | null,
    receivedAt: number,
    onWork: (running: Promise<unknown>) => void
  ): EffectType.Effect<void> {
    const duration = relayControlRequestTimeoutMs(request, receivedAt)
    if (duration === null) {
      return Effect.sync(() => {
        sendError(
          socket,
          request.id,
          "invalid_timeout",
          "Request timeout is invalid"
        )
      })
    }
    const operation = Effect.acquireUseRelease(
      Effect.sync(() =>
        Effect.runFork(
          Effect.sleep(duration).pipe(
            Effect.andThen(
              Effect.sync(() => {
                controller.abort()
              })
            )
          )
        )
      ),
      () =>
        Effect.gen(function* () {
          const currentClient = yield* promiseOperation(() =>
            options.runEffect(options.state.findClientById(sessionClient.id))
          )
          if (controller.signal.aborted) {
            return yield* controlFailure("Request timed out")
          }
          if (!currentClient) {
            yield* Effect.sync(() => {
              socket.close(4403, "Hearth client was revoked")
            })
            return
          }
          if (request.operation === "operation.get") {
            const lookup = yield* lookupOperation(
              currentClient.id,
              objectString(request.payload, "operationId") ?? ""
            )
            yield* Effect.sync(() => sendResponse(request, lookup))
            return
          }
          if (!requestAllowed(request, currentClient)) {
            yield* Effect.sync(() => {
              sendError(
                socket,
                request.id,
                "forbidden",
                "Relay permission denied"
              )
            })
            return
          }
          const execute = (client: RelayClientGrant) =>
            promiseOperation(() => {
              const running = traceRelayPromise(
                "relay.control.execute",
                () =>
                  options.execute(
                    request,
                    client,
                    controller.signal,
                    (operation, requestPayload, timeoutMs) =>
                      requestClient(
                        operation,
                        requestPayload,
                        timeoutMs,
                        request.subject
                      ),
                    connectionId
                  ),
                { "relay.operation": request.operation }
              )
              onWork(running)
              return running
            })
          // One that waited its turn is checked again as it starts, so a
          // client revoked, or stripped of the action, while it waited
          // changes nothing.
          const execution =
            ticket?.grantedAtOnce === false
              ? promiseOperation(() =>
                  options.runEffect(
                    options.state.findClientById(sessionClient.id)
                  )
                ).pipe(
                  Effect.flatMap((client) =>
                    client && requestAllowed(request, client)
                      ? execute(client)
                      : Effect.fail(
                          new RecordedFailure(
                            "forbidden",
                            "Relay permission denied",
                            false
                          )
                        )
                  )
                )
              : execute(currentClient)
          if (
            options.lanes.paused &&
            relayControlOperationRefusedWhilePaused(request.operation)
          ) {
            ticket?.cancel()
            yield* Effect.sync(() =>
              sendError(
                socket,
                request.id,
                "relay_paused",
                "This Relay is paused",
                false
              )
            )
            return
          }
          const operationId = relayControlOperationChanges(request.operation)
            ? request.operationId
            : undefined
          if (operationId === undefined) options.beforeRun?.(request)
          const { payload, ran } =
            operationId === undefined
              ? {
                  payload: yield* runInLane(ticket, execution),
                  ran: true,
                }
              : yield* journaled(
                  currentClient.id,
                  operationId,
                  request,
                  ticket,
                  execution
                )
          if (ran && isAuditedRelayControlOperation(request.operation)) {
            Effect.runFork(
              promiseOperation(() =>
                options.runEffect(
                  options.state.appendAudit({
                    clientId: currentClient.id,
                    details: auditDetailsForRequest(request, payload),
                    event: "control.mutation",
                    id: randomUUID(),
                    occurredAt: Date.now(),
                    requestId: request.id,
                  })
                )
              ).pipe(
                Effect.catch((cause) =>
                  Effect.sync(() => {
                    reportRelayError(cause, {
                      operation: "relay.control.audit",
                    })
                  })
                )
              )
            )
          }
          yield* Effect.sync(() => sendResponse(request, payload))
        }),
      (timeoutFiber) => Fiber.interrupt(timeoutFiber)
    )
    // The whole request, from its client check through its journal, its turn
    // in the lanes, and its reply, joins the trace of the Hearth that sent it.
    const traced = traceRelayEffect(
      "relay.control.request",
      operation,
      {
        "relay.operation": request.operation,
        ...(request.operationId
          ? { "relay.operation_id": request.operationId }
          : {}),
        ...(request.parent
          ? {
              "kiln.operation.id": request.parent.operationId,
              "kiln.operation.name": request.parent.name,
              "kiln.operation.step": request.parent.step,
            }
          : {}),
      },
      traceParentSpan(request.traceparent)
    )
    return traced.pipe(
      Effect.catch((cause) =>
        Effect.suspend(() => {
          const failure = controlFailureFor(
            request,
            cause,
            controller.signal.aborted
          )
          sendError(
            socket,
            request.id,
            failure.code,
            failure.message,
            failure.retryable
          )
          // Too many changes were already waiting in the lanes.
          return failure.code === "too_many_requests"
            ? countRelayRefusal(options.identity.id, "lanes_full")
            : Effect.void
        })
      )
    )
  }

  function sendResponse(request: RelayControlRequest, payload: unknown) {
    const response: RelayControlResponse = {
      id: randomUUID(),
      payload,
      replyTo: request.id,
      type: "response",
      v: 1,
    }
    const serialized = JSON.stringify(response)
    if (Buffer.byteLength(serialized) > relayControlMaxFrameBytes) {
      sendError(
        socket,
        request.id,
        "response_too_large",
        `${request.operation} produced a ${(Buffer.byteLength(serialized) / (1024 * 1024)).toFixed(1)} MiB response, over the ${relayControlMaxFrameBytes / (1024 * 1024)} MiB control message limit`
      )
      return
    }
    sendSerialized(socket, serialized)
  }

  function lookupOperation(
    clientId: string,
    operationId: string
  ): EffectType.Effect<RelayOperationLookup, Error> {
    const key = operationKey(clientId, operationId)
    if (operations.running.has(key)) {
      return Effect.succeed({ status: "running" })
    }
    const recent = recentOperation(operations, key)
    if (recent) return Effect.succeed(lookupFor(recent.outcome))
    return promiseOperation(() =>
      options.runEffect(options.state.getOperation(clientId, operationId))
    ).pipe(
      Effect.map((record): RelayOperationLookup =>
        record ? lookupFor(recordedOutcome(record)) : { status: "unknown" }
      )
    )
  }

  /**
   * Runs a change under its operation ID. It's claimed at once, so a repeat
   * from any session waits for it; and recorded as accepted before anything
   * it does, including `beforeRun`. Its outcome is kept in memory as soon as
   * it finishes, and written to the journal without holding up the reply. A
   * repeat of a change this Relay already took gets that change's answer
   * instead, and `ran: false`.
   */
  function journaled(
    clientId: string,
    operationId: string,
    request: RelayControlRequest,
    ticket: LaneTicket | null,
    execution: EffectType.Effect<unknown, unknown>
  ): EffectType.Effect<{ payload: unknown; ran: boolean }, unknown> {
    const key = operationKey(clientId, operationId)
    const digest = payloadDigest(request)
    const repeat = (earlier: SettledOperation) =>
      Effect.gen(function* () {
        ticket?.cancel()
        const settled =
          earlier.digest === digest ? earlier.outcome : conflictingOutcome
        return { payload: yield* settleRecorded(settled), ran: false }
      })
    const live = operations.running.get(key)
    if (live) {
      // A repeat gives up its place in line before waiting: the change may
      // be waiting behind it.
      ticket?.cancel()
      // Until the journal is read, the request that claimed the ID may not
      // be the one that made the change under it.
      return live.digest !== null && live.digest !== digest
        ? repeat({ digest: live.digest, outcome: conflictingOutcome })
        : Deferred.await(live.settled).pipe(Effect.flatMap(repeat))
    }
    const recent = recentOperation(operations, key)
    if (recent) return repeat(recent)

    const claim: LiveOperation = {
      digest: null,
      settled: Deferred.makeUnsafe<SettledOperation>(),
    }
    operations.running.set(key, claim)
    let settled = false
    // Remembers how the change under this ID went, as the request that made
    // it sent it (`madeWith`).
    const settle = (outcome: RecordedOutcome, madeWith = digest) =>
      Effect.sync(() => {
        if (settled) return
        settled = true
        operations.running.delete(key)
        rememberOperation(operations, key, madeWith, outcome)
        Deferred.doneUnsafe(
          claim.settled,
          Exit.succeed({ digest: madeWith, outcome })
        )
      })
    const run = Effect.gen(function* () {
      const prior = yield* promiseOperation(() =>
        options.runEffect(options.state.getOperation(clientId, operationId))
      )
      if (prior) {
        // Taken before this Relay last restarted, or before its memory of
        // it lapsed.
        ticket?.cancel()
        // The change made under this ID keeps its own outcome; a request
        // reusing the ID for something else only learns of the conflict.
        const outcome = recordedOutcome(prior)
        yield* settle(outcome, prior.payloadSha256)
        return {
          payload: yield* settleRecorded(
            prior.payloadSha256 === digest ? outcome : conflictingOutcome
          ),
          ran: false,
        }
      }
      claim.digest = digest
      yield* promiseOperation(() =>
        options.runEffect(
          options.state.startOperation({
            clientId,
            operation: request.operation,
            operationId,
            payloadSha256: digest,
            startedAt: Date.now(),
          })
        )
      )
      options.beforeRun?.(request)
      const exit = yield* Effect.exit(runInLane(ticket, execution))
      const outcome: RecordedOutcome = Exit.isSuccess(exit)
        ? { kept: true, payload: exit.value, status: "succeeded" }
        : {
            ...controlFailureFor(request, Cause.squash(exit.cause), false),
            status: "failed",
          }
      yield* settle(outcome)
      // Lookups find the outcome in memory first, so the reply doesn't wait
      // for the journal. Closing the socket waits for the write.
      const write = yield* Effect.forkDetach(
        recordOutcome(clientId, operationId, outcome)
      )
      operations.writes.add(write)
      write.addObserver(() => {
        operations.writes.delete(write)
      })
      return { payload: yield* exit, ran: true }
    })
    // Once claimed, it always settles, even if Hearth stops waiting: nothing
    // may wait on it forever.
    return Effect.uninterruptible(
      run.pipe(
        Effect.onExit((exit) =>
          Exit.isSuccess(exit)
            ? Effect.void
            : settle({
                ...controlFailureFor(request, Cause.squash(exit.cause), false),
                status: "failed",
              })
        )
      )
    )
  }

  // Records how a change went. It already ran, so a failed write is retried,
  // in the background once the first attempts fail, and never raised; the
  // outcome stays in memory for lookups meanwhile.
  function recordOutcome(
    clientId: string,
    operationId: string,
    outcome: RecordedOutcome
  ): EffectType.Effect<void> {
    // Only the outcome, never the reply, so retries hold nothing large.
    const finished = {
      clientId,
      errorCode: outcome.status === "failed" ? outcome.code : null,
      errorMessage: outcome.status === "failed" ? outcome.message : null,
      finishedAt: Date.now(),
      operationId,
      retryable: outcome.status === "failed" && outcome.retryable,
      status:
        outcome.status === "succeeded"
          ? ("succeeded" as const)
          : ("failed" as const),
    }
    const write = promiseOperation(() =>
      options.runEffect(options.state.finishOperation(finished))
    )
    return write.pipe(
      Effect.retry({ schedule: Schedule.spaced("1 second"), times: 3 }),
      Effect.catch((cause) =>
        Effect.sync(() => {
          reportRelayError(cause, {
            operation: "relay.control.operation.record",
          })
        }).pipe(
          Effect.andThen(
            write.pipe(
              Effect.retry({
                schedule: Schedule.spaced("30 seconds"),
                times: 120,
              }),
              Effect.ignore,
              Effect.forkDetach
            )
          ),
          Effect.asVoid
        )
      )
    )
  }

  function completedAuthenticationEffect(
    client: RelayClientGrant,
    installationId: string | undefined,
    relayName: string | undefined,
    hearthContainer: { readonly id: string; readonly proof: string } | undefined
  ): EffectType.Effect<void, Error> {
    return Effect.gen(function* () {
      const clientSessionCount = [...authenticatedSockets.values()].filter(
        (authenticated) => authenticated.id === client.id
      ).length
      if (clientSessionCount >= MAX_CONTROL_SESSIONS_PER_CLIENT) {
        yield* Effect.sync(() => {
          socket.close(4429, "Hearth client session capacity reached")
        })
        return
      }
      sessions.set(challenge.sessionId, client)
      socketSessions.set(socket, challenge.sessionId)
      authenticatedSockets.set(socket, client)
      reverseRequesters.set(socket, requestClient)
      // Before the session accepts requests, so none of them, such as a
      // platform backup or an update, runs under the previous ID.
      const adopt = options.adoptInstallationId
      if (adopt && installationId && client.role === "full_access") {
        yield* promiseOperation(() => adopt(installationId)).pipe(Effect.ignore)
      }
      const adoptName = options.adoptRelayName
      if (adoptName && relayName && client.role === "full_access") {
        yield* promiseOperation(() => adoptName(relayName)).pipe(Effect.ignore)
      }
      if (
        options.identifyHearth &&
        hearthContainer &&
        installationId &&
        client.role === "full_access"
      ) {
        options.identifyHearth({
          clientId: client.id,
          containerId: hearthContainer.id,
          installationId,
          proof: hearthContainer.proof,
          transcript: relayHearthContainerTranscript(
            unsignedChallenge,
            client.id,
            hearthContainer.id
          ),
        })
      }
      authenticatedClient = client
      authenticatedAt = Date.now()
      logRelayEvent(
        "info",
        "Hearth's control connection opened",
        sessionLogAttributes()
      )
      yield* Fiber.interrupt(authenticationTimeoutFiber)
      yield* promiseOperation(() =>
        options.runEffect(
          options.state.touchClient(client.id, Date.now(), peerAddress ?? null)
        )
      )
      const browserAuthorization = yield* promiseOperation(() =>
        options.runEffect(
          options.state.reviseBrowserAuthorization(
            client.id,
            [],
            undefined,
            Date.now()
          )
        )
      )
      const ready: RelayAuthReady = {
        actions: actionsForRole(client.role, client.actions),
        browserIssuerGeneration: browserAuthorization.issuerGeneration,
        clientId: client.id,
        journalId: options.journalId,
        protocol: relayControlProtocol,
        relayBuild: relayBuildLabel(),
        role: client.role,
        type: "auth.ready",
        v: 1,
      }
      options.clientConnected?.(client.id, connectionId)
      send(socket, ready)
      const initialSnapshot = (yield* promiseOperation(
        options.initialSnapshot
      )) as RelaySnapshot
      previousSnapshot = initialSnapshot
      const snapshot: RelayControlEvent = {
        event: "relay.snapshot",
        id: randomUUID(),
        payload: initialSnapshot,
        seq: ++eventSequence,
        type: "event",
        v: 1,
      }
      send(socket, snapshot)
      if (socket.readyState !== WebSocket.OPEN) return
      // Reuse the snapshot cadence, keeping this client's reachability out
      // of the node snapshot shared with other Hearths.
      let lastIssue: RelayDialIssue | undefined
      const reportDial = () => {
        const issue = options.dialIssue?.(client.id)
        if (issue === undefined || issue === lastIssue) return
        lastIssue = issue
        const event: RelayControlEvent = {
          event: "relay.dial",
          id: randomUUID(),
          payload: issue,
          seq: ++eventSequence,
          type: "event",
          v: 1,
        }
        send(socket, event)
      }
      reportDial()
      unsubscribeSnapshots = options.subscribeSnapshots((payload) => {
        reportDial()
        const previous = previousSnapshot
        const next = payload as RelaySnapshot
        previousSnapshot = next
        if (!previous) return
        const delta = createRelaySnapshotDelta(previous, next, {
          nodeResources: true,
        })
        if (!delta) return
        const update: RelayControlEvent = {
          event: "relay.snapshot.delta",
          id: randomUUID(),
          payload: delta,
          seq: ++eventSequence,
          type: "event",
          v: 1,
        }
        send(socket, update)
      })
    })
  }

  function requestClient(
    operation: RelayControlOperation,
    payload: unknown,
    timeoutMs: number,
    subject?: string
  ): Promise<unknown> {
    if (!authenticatedClient || socket.readyState !== WebSocket.OPEN) {
      return Effect.runPromise(
        controlFailure("Hearth control connection is unavailable")
      )
    }
    const duration = Math.min(
      Math.max(timeoutMs, 1),
      relayControlDeadlineMs(operation)
    )
    const id = randomUUID()
    const request: RelayControlRequest = {
      deadline: Date.now() + duration,
      id,
      operation,
      payload,
      ...(subject ? { subject } : {}),
      timeoutMs: duration,
      type: "request",
      v: 1,
    }
    return Effect.runPromise(
      Effect.gen(function* () {
        const response = yield* Deferred.make<unknown, Error>()
        reversePending.set(id, response)
        send(socket, request)
        const initial = yield* Deferred.await(response).pipe(
          Effect.timeoutOption(duration)
        )
        if (Option.isSome(initial)) return initial.value
        send(socket, {
          id: randomUUID(),
          replyTo: id,
          type: "cancel",
          v: 1,
        })
        return yield* Deferred.await(response).pipe(
          Effect.timeout(1_000),
          Effect.catchTag("TimeoutError", () =>
            controlFailure(
              `Hearth request timed out after ${duration}ms and did not confirm cancellation`
            )
          )
        )
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            reversePending.delete(id)
          })
        )
      )
    )
  }
}

// Whether the client's grant lets it send the request: checked as the
// request arrives, and again once it has waited its turn.
function requestAllowed(
  request: RelayControlRequest,
  client: RelayClientGrant
): boolean {
  if (anyClientOperations.has(request.operation)) return true
  const action = actionForRequest(request)
  const actions = actionsForRole(client.role, client.actions)
  const memberActions = memberActionsForRequest(request)
  return (
    action !== null &&
    isActionAllowed(actions, action) &&
    memberActions !== null &&
    memberActions.every((member) => isActionAllowed(actions, member))
  )
}

// Runs a request in its lane; the lane notes on the request's span how long
// it waited for its turn.
function runInLane<A, E>(
  ticket: LaneTicket | null,
  execution: EffectType.Effect<A, E>
): EffectType.Effect<A, E | LaneRejectedError> {
  return ticket ? ticket.run(execution) : execution
}

function auditDetailsForRequest(
  request: RelayControlRequest,
  result: unknown
): Readonly<Record<string, unknown>> {
  const details: Record<string, unknown> = { operation: request.operation }
  // The Hearth operation run it was sent for: Activity shows Hearth's own
  // record of a change it owns in place of the requests its run sent, as
  // an App's port change reaches its Relay only as the volumes its
  // configuration names (`app.volumes.write`).
  if (request.parent) {
    details.hearthOperation = request.parent.name
    details.hearthOperationId = request.parent.operationId
    details.hearthOperationStep = request.parent.step
  }
  const permission = actionForRequest(request)
  if (permission) {
    details.permission = permission
  }
  if (request.subject) {
    Object.assign(details, relayAuditSubject(request.subject))
  }
  if (
    !request.payload ||
    typeof request.payload !== "object" ||
    Array.isArray(request.payload)
  ) {
    return details
  }
  const payload = Object.fromEntries(Object.entries(request.payload))
  if (typeof payload.instanceId === "string") {
    details.instanceId = payload.instanceId
  }
  if (typeof payload.databaseId === "string") {
    details.databaseId = payload.databaseId
  }
  if (typeof payload.appId === "string") {
    details.appId = payload.appId
  }
  if (
    request.operation === "app.provision.prepare" &&
    typeof payload.id === "string"
  ) {
    details.appId = payload.id
  }
  if (
    request.operation === "database.provision.prepare" &&
    typeof payload.id === "string"
  ) {
    details.databaseId = payload.id
  }
  if (request.operation === "instance.action") {
    // Its target under the name each kind's records go by.
    const target = kindAuditTarget(payload.kind)
    if (target && typeof payload.id === "string") details[target] = payload.id
    if (typeof payload.action === "string") details.action = payload.action
  }
  if (
    request.operation === "instance.deploy" ||
    request.operation === "instance.limits.write" ||
    request.operation === "instance.network.routes.write"
  ) {
    const target = kindAuditTarget(payload.kind)
    if (target && typeof payload.id === "string") details[target] = payload.id
  }
  if (
    request.operation === "terminal.attach" ||
    request.operation === "terminal.restart"
  ) {
    // Its target under the name each kind's records go by.
    const target = objectRecord(payload, "target")
    const kind = objectString(target, "kind")
    const id = objectString(target, "id")
    const record = kindAuditTarget(kind)
    if (record && id) details[record] = id
  }
  if (
    (request.operation === "instance.create" ||
      request.operation === "instance.provision.prepare") &&
    result &&
    typeof result === "object" &&
    !Array.isArray(result)
  ) {
    const response = Object.fromEntries(Object.entries(result))
    if (typeof response.id === "string") {
      details.instanceId = response.id
    }
  }
  return details
}

function closeClientSockets(
  authenticatedSockets: ReadonlyMap<WebSocket, RelayClientGrant>,
  clientId: string,
  reason: string
): void {
  for (const [socket, client] of authenticatedSockets) {
    if (client.id === clientId) socket.close(4403, reason)
  }
}

function authenticationVerifier(options: {
  readonly challenge: Omit<RelayAuthChallenge, "signature">
  readonly client: RelayClientGrant
  readonly signature: string
}): boolean {
  return Effect.runSync(
    Effect.try(() =>
      verify(
        null,
        Buffer.from(
          relayAuthResponseTranscript(options.challenge, options.client.id)
        ),
        createPublicKey(options.client.publicKey),
        Buffer.from(options.signature, "base64url")
      )
    ).pipe(
      Effect.match({
        onFailure: () => false,
        onSuccess: (verified) => verified,
      })
    )
  )
}

// The one place that says which action a power request takes: the same one
// for a game server, a database and an App, and none for anything else.
function powerAction(
  kind: string | null,
  action: string | null
): RelayAction | null {
  if (!isInstanceKind(kind)) return null
  if (action === "start") return "instance.power.start"
  if (action === "stop") return "instance.power.stop"
  if (action === "restart") return "instance.power.restart"
  if (action === "kill") return "instance.power.kill"
  return null
}

// The one place that says which action a deploy takes: the same one for
// every kind that deploys, and none for anything else.
function deployAction(kind: string | null): RelayAction | null {
  return isInstanceKind(kind) ? "instance.deploy" : null
}

// The one place that says which action a terminal takes, by what its shell
// runs in. Null refuses a target it doesn't know.
function terminalAction(target: object | null): RelayAction | null {
  switch (objectString(target, "kind")) {
    // A shell in any kind of instance takes the same action.
    case "instance":
    case "database":
    case "app":
    case "tunnel":
      return "instance.terminal"
    // Kiln's own containers are as much as the host's shell.
    case "relay":
    case "platform":
      return "relay.terminal"
    default:
      return null
  }
}

// The one place that says which action reading an instance takes: each
// kind's own, and none for anything else.
function readAction(kind: string | null): RelayAction | null {
  return kind === "instance"
    ? "instance.read"
    : kind === "database"
      ? "database.read"
      : kind === "app"
        ? "app.read"
        : null
}

// The kinds of instance that have web routes.
function routeKind(kind: string | null): kind is "app" | "instance" {
  return kind === "instance" || kind === "app"
}

// The kinds of instance a request that names its kind can be for.
function isInstanceKind(kind: string | null): kind is HostedScopeType {
  return (
    kind === "instance" ||
    kind === "database" ||
    kind === "app" ||
    kind === "tunnel"
  )
}

function kindAuditTarget(
  kind: unknown
): "appId" | "databaseId" | "instanceId" | "tunnelId" | null {
  return kind === "instance"
    ? "instanceId"
    : kind === "app"
      ? "appId"
      : kind === "database"
        ? "databaseId"
        : kind === "tunnel"
          ? "tunnelId"
          : null
}

// Whether a file operation only reads, for roots with one action to read and
// one to change.
function fileOperationAccess(
  operation: RelayControlOperation
): "read" | "write" {
  switch (operation) {
    case "instance.files.list":
    case "instance.files.directory.list":
    case "instance.files.directory.sizes":
    case "instance.files.search":
    case "instance.files.stat":
    case "instance.files.read":
    case "instance.files.database.read":
      return "read"
    default:
      return "write"
  }
}

/**
 * What a request needs besides its action, of the other resource it
 * changes: a database connection changes its member as well as the
 * database. Null refuses a request that doesn't say what it changes.
 */
function memberActionsForRequest(
  request: RelayControlRequest
): ReadonlyArray<RelayAction> | null {
  switch (request.operation) {
    case "database.network.write": {
      const member =
        request.payload && typeof request.payload === "object"
          ? (request.payload as Record<string, unknown>).member
          : undefined
      switch (objectString(member, "kind")) {
        case "instance":
          return ["instance.network.write"]
        case "app":
          return ["app.manage"]
        case "database":
          return ["database.network.write"]
        default:
          return null
      }
    }
    // It connects Apps.
    case "database.network.import":
      return ["app.manage"]
    // An App's deploy carries the configuration it deploys.
    case "instance.deploy":
      return objectString(request.payload, "kind") === "app"
        ? ["app.manage"]
        : []
    // A new App connected to databases changes their connections too.
    case "app.provision.prepare": {
      const databaseIds =
        request.payload && typeof request.payload === "object"
          ? (request.payload as Record<string, unknown>).databaseIds
          : undefined
      return Array.isArray(databaseIds) && databaseIds.length > 0
        ? ["database.network.write"]
        : []
    }
    default:
      return []
  }
}

// Requests any paired Hearth may send, whatever its grant: revising browser
// authority it issued, and saying which volumes its own Apps' configurations
// name, or that what it said no longer counts, which only adds protection
// or replaces what it said before.
const anyClientOperations = new Set<RelayControlOperation>([
  "browser.authorization.revise",
  "relay.volumes.references.import",
  "relay.volumes.references.hold",
  "app.volumes.write",
])

function actionForRequest(request: RelayControlRequest): RelayAction | null {
  // The host's files are served by the same file operations as a game
  // server's and an App's, under actions of their own.
  if (request.operation.startsWith("instance.files.")) {
    const action = fileRootAction(
      objectString(request.payload, "instanceId") ?? "",
      fileOperationAccess(request.operation)
    )
    if (action) return action
  }
  switch (request.operation) {
    case "relay.snapshot":
    // A tunnel reaches only the Relay's listener, which checks every
    // request it carries for itself.
    case "relay.tunnel.open":
    case "relay.system.inspect":
    case "relay.update.status":
    case "relay.resources.read":
    case "relay.capacity.read":
    case "relay.kiln-watch.read":
    case "relay.log-drain.read":
      return "relay.read"
    case "relay.update.apply":
      return "relay.update"
    // Updating already restarts the Relay.
    case "relay.restart":
      return "relay.update"
    // Whatever asking for what waits takes.
    case "relay.restart.wait.end":
      return objectString(request.payload, "before") === "hostRestart"
        ? "relay.terminal"
        : "relay.update"
    case "relay.rename":
      return "relay.rename"
    // Holding the Relay paused freezes it for every Hearth.
    case "relay.pause.write":
      return "relay.configure"
    // Only a Hearth of the Relay's installation, which the handler checks.
    case "relay.settings.write":
    case "relay.kiln-watch.write":
    case "relay.kiln-watch.hold":
    case "relay.kiln-watch.test":
    case "relay.log-drain.write":
      return "relay.configure"
    case "relay.audit.list":
      return "relay.audit.read"
    case "tunnel.list":
    case "tunnel.state":
      return "instance.network.read"
    case "tunnel.apply":
      return "instance.create"
    case "tunnel.dns":
      return "instance.network.write"
    case "tunnel.remove":
      return "instance.delete"
    // Every terminal request takes what its target's shell is as much as.
    case "terminal.attach":
    case "terminal.heartbeat":
    case "terminal.detach":
    case "terminal.write":
    case "terminal.claim":
    case "terminal.restart":
      return terminalAction(objectRecord(request.payload, "target"))
    // Watching and driving the node's desktop is as much as a host shell.
    case "relay.desktop.read":
    case "relay.desktop.attach":
    case "relay.desktop.heartbeat":
    case "relay.desktop.detach":
      return "relay.terminal"
    // These actions use the same root access as the host terminal.
    case "relay.host.restart":
    case "relay.host.filesystem.inspect":
    case "relay.host.filesystem.expand":
    case "relay.host.packages.read":
    case "relay.host.packages.update":
      return "relay.terminal"
    case "relay.host.read":
    case "relay.proxy.read":
    case "relay.web.reach":
    case "relay.uptime.check":
    case "relay.security.targets":
    case "relay.security.inventory":
      return "relay.read"
    // What acting on the host's vulnerabilities takes.
    case "relay.security.cancel":
      return "relay.update"
    case "relay.host.files.mount":
      return "relay.files.mount"
    case "relay.proxy.config.read":
      return "instance.network.read"
    case "relay.proxy.write":
    case "relay.proxy.trial":
      return "relay.configure"
    // Has Traefik ask again for a route's certificate: what changing that
    // route takes. Hearth checks the person may.
    case "relay.certificates.check": {
      const kind = objectString(objectRecord(request.payload, "owner"), "kind")
      // A database's one name is its public address.
      return kind === "app" || kind === "server"
        ? "instance.network.write"
        : kind === "database"
          ? "database.network.public-port.write"
          : null
    }
    case "relay.certificates.release":
      return "relay.configure"
    case "relay.volumes.read":
    case "relay.docker.storage":
      return "relay.read"
    case "relay.storage.sync":
    case "relay.volumes.create":
    case "relay.volumes.rename":
    case "relay.volumes.delete":
    case "relay.docker.policy.read":
    case "relay.docker.policy.write":
    case "relay.docker.cleanup":
      return "relay.configure"
    case "relay.volumes.references.import":
    case "relay.volumes.references.hold":
      return null
    case "relay.pairing.create":
      return "relay.pairing.create"
    case "relay.pairing.list":
      return "relay.pairing.list"
    case "relay.pairing.revoke":
      return "relay.pairing.revoke"
    case "relay.clients.list":
      return "relay.clients.list"
    // Hearth's logs can hold anything it printed. Only the Hearth this
    // Relay installed may restart or repair it; the Relay checks that too.
    case "relay.platform.read":
      return "relay.read"
    case "relay.platform.action":
      return "relay.update"
    // Hearth's own database holds everything Hearth knows, and the recovery
    // code opens every backup of it.
    case "relay.platform.database.read":
    case "relay.platform.database.write":
    case "relay.platform.recovery.read":
      return "relay.update"
    // Only full access, which the handler checks too.
    case "relay.installation.read":
    case "relay.installation.replace":
      return "relay.update"
    case "relay.clients.update":
      return "relay.clients.update"
    case "relay.clients.revoke":
      return "relay.clients.revoke"
    case "browser.authorization.revise":
      return null
    case "brick.catalog":
    case "brick.recipe":
      return "brick.read"
    case "database.list":
    case "database.inspect":
    case "database.resources.read":
      return "database.read"
    case "database.provision.prepare":
    case "database.provision.claim":
      return "database.create"
    // Changing resource limits takes one action, whatever kind's they are.
    case "instance.limits.write":
      return isInstanceKind(objectString(request.payload, "kind"))
        ? "instance.limits.write"
        : null
    // Wiping deletes all of a database's data, so it takes deletion.
    case "database.provision.cancel":
    case "database.delete":
    case "database.wipe":
      return "database.delete"
    case "database.credentials.rotate":
      return "database.credentials.rotate"
    case "database.network.write":
    // Hearth hands over the connections it kept for Apps.
    case "database.network.import":
      return "database.network.write"
    // Opening one to the internet is never part of changing its networks.
    case "database.public.write":
      return "database.network.public-port.write"
    case "database.dump.export":
      return "database.dump.export"
    case "database.dump.import":
      return "database.dump.import"
    // Reading or editing rows is reading or writing the data a dump carries.
    case "database.data.read":
      return "database.dump.export"
    case "database.data.write":
      return "database.dump.import"
    case "app.list":
    case "app.resources.read":
      return "app.read"
    case "app.provision.prepare":
    case "app.provision.claim":
    // Making a new App's volumes is part of making it.
    case "app.volumes.keep":
      return "app.create"
    case "app.provision.cancel":
    case "app.delete":
    // Stopping its build is the first step of deleting it.
    case "app.deployment.abort":
      return "app.delete"
    // Freezing a resource, or letting it go, is part of deleting it.
    case "resource.freeze":
    case "resource.unfreeze": {
      const kind = objectString(request.payload, "kind")
      return kind === "instance"
        ? "instance.delete"
        : kind === "database"
          ? "database.delete"
          : kind === "app"
            ? "app.delete"
            : // A Kiln volume, as deleting it takes.
              kind === "volume"
              ? "relay.configure"
              : null
    }
    case "app.volumes.write":
      return null
    case "backup.task.enqueue": {
      const kind = objectString(request.payload, "kind")
      if (kind === "create") return "backup.create"
      if (kind === "restore") return "backup.restore"
      if (kind === "delete") return "backup.delete"
      if (kind === "export") return "backup.download"
      return null
    }
    case "backup.task.cancel":
      return "backup.create"
    // Finishing a restore writes its target as the restore would.
    case "backup.restore.resolve":
      return "backup.restore"
    case "backup.task.list":
    case "backup.restore.unfinished":
      return "backup.read"
    // Copying files between Relays is downloading them from the source and
    // uploading them to the destination; copying a database is backing it
    // up and restoring it. Serving what was packed is checked where it's
    // fetched, against whoever signed the grant.
    case "transfer.source.prepare":
    case "transfer.source.get":
    case "transfer.source.discard":
      return peerTransferAction(
        objectString(request.payload, "rootId") ?? "",
        "pack"
      )
    // Free disk is the Relay's state; measuring a root reads what packing
    // it would.
    case "transfer.space": {
      const rootId = objectString(request.payload, "rootId")
      return rootId === null ? "relay.read" : peerTransferAction(rootId, "pack")
    }
    case "transfer.pull.start":
      return peerTransferAction(
        objectString(objectRecord(request.payload, "target") ?? {}, "rootId") ??
          "",
        "install"
      )
    case "transfer.pull.get":
    case "transfer.pull.cancel":
      return peerTransferAction(
        objectString(request.payload, "rootId") ?? "",
        "install"
      )
    case "schedule.apply":
    case "schedule.run":
    case "schedule.remove":
      return "schedule.write"
    case "schedule.overview":
    case "schedule.outcomes":
      return "schedule.read"
    case "instance.create":
    case "instance.provision.prepare":
    case "instance.provision.claim":
    case "instance.startup.write":
      return "instance.create"
    case "instance.provision.cancel":
      return "instance.delete"
    case "instance.resources.read":
      return "instance.read"
    case "instance.rename":
      return "instance.rename"
    case "instance.delete":
      return "instance.delete"
    case "instance.action":
      return powerAction(
        objectString(request.payload, "kind"),
        objectString(request.payload, "action")
      )
    case "instance.deploy":
      return deployAction(objectString(request.payload, "kind"))
    case "instance.image.check":
      return readAction(objectString(request.payload, "kind"))
    case "instance.files.list":
    case "instance.files.directory.list":
    case "instance.files.directory.sizes":
    case "instance.files.search":
      return "instance.files.list"
    case "instance.files.stat":
      return "instance.files.read"
    case "instance.files.read":
      return "instance.files.read"
    case "instance.files.write":
    case "instance.files.put":
      return "instance.files.write"
    case "instance.files.mutate.result":
      return fileMutationAction(objectString(request.payload, "operation"))
    case "instance.files.upload-url":
      return "instance.files.upload-url"
    case "instance.files.database.read":
      return "instance.files.read"
    // An icon is read like a file under its root. One inside an app's
    // container takes reading the app's files; the Relay returns only
    // images from either.
    case "instance.icon.read": {
      if (objectString(request.payload, "appId")) return "instance.files.read"
      return (
        fileRootAction(
          objectString(request.payload, "instanceId") ?? "",
          "read"
        ) ?? "instance.files.read"
      )
    }
    case "instance.files.database.write":
      return "instance.files.write"
    case "instance.console.history":
      return "instance.console.read"
    case "instance.console.write":
      return "instance.console.write"
    case "instance.console.complete":
      return "instance.console.read"
    case "instance.logs.share":
      return "instance.logs.share"
    // Any kind's deployment log takes reading its logs.
    case "instance.deployment.read":
      return "instance.logs.read"
    case "instance.network.ports.reserve":
    case "instance.network.ports.release":
    case "instance.network.ports.write":
      return "instance.network.write"
    case "instance.network.databases.remove":
      return "instance.network.write"
    // A game server's web routes are read with its network. Where an App
    // is served is read with the App itself.
    case "instance.network.routes.read":
    case "instance.network.routes.check":
      switch (objectString(request.payload, "kind")) {
        case "instance":
          return "instance.network.read"
        case "app":
          return "app.read"
        default:
          return null
      }
    // Hearth taking the primary routes a Relay kept before it kept them.
    case "instance.network.primaries.carried":
      return "instance.network.read"
    case "instance.network.primaries.forget":
      return "instance.network.write"
    // Saving web routes takes one action, whatever kind's they are.
    case "instance.network.routes.write":
      return routeKind(objectString(request.payload, "kind"))
        ? "instance.network.write"
        : null
    case "sftp.authorization.resolve":
      return "instance.sftp.connect"
  }
  return null
}

function objectRecord(value: unknown, key: string): object | null {
  if (!value || typeof value !== "object" || !(key in value)) return null
  const field = (value as Record<string, unknown>)[key]
  return field && typeof field === "object" ? field : null
}

function objectString(value: unknown, key: string): string | null {
  if (!value || typeof value !== "object" || !(key in value)) return null
  const field = (value as Record<string, unknown>)[key]
  return typeof field === "string" ? field : null
}

function parseProtocols(value: string | undefined): ReadonlyArray<string> {
  return value?.split(",").map((protocol) => protocol.trim()) ?? []
}

const decodeControlClientMessage = (
  text: string
): Option.Option<typeof RelayControlClientMessageSchema.Type> =>
  Option.flatMap(
    Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown))(text),
    Schema.decodeUnknownOption(RelayControlClientMessageSchema)
  )

function promiseOperation<TResult>(
  run: () => Promise<TResult>
): EffectType.Effect<TResult, Error> {
  return Effect.tryPromise({
    try: run,
    catch: (cause) =>
      cause instanceof Error
        ? cause
        : new Error("Relay control operation failed"),
  })
}

function controlFailure(message: string): EffectType.Effect<never, Error> {
  return Effect.fail(new Error(message))
}

function closeWebSocketServerEffect(
  server: WebSocketServer
): EffectType.Effect<void> {
  return Effect.callback<void>((resume) => {
    server.close(() => {
      resume(Effect.void)
    })
  })
}

function send(socket: WebSocket, message: unknown): void {
  sendSerialized(socket, JSON.stringify(message))
}

function sendSerialized(socket: WebSocket, serialized: string): void {
  if (socket.readyState !== WebSocket.OPEN) return
  if (socket.bufferedAmount > MAX_BUFFERED_BYTES) {
    socket.close(1013, "Control socket is not consuming messages")
    return
  }
  socket.send(serialized)
}

function sendError(
  socket: WebSocket,
  replyTo: string | null,
  code: string,
  message: string,
  retryable = false
): void {
  const error: RelayControlError = {
    code,
    id: randomUUID(),
    message,
    replyTo,
    retryable,
    type: "error",
    v: 1,
  }
  send(socket, error)
}

/** How a change run under an operation ID went, as later lookups see it. */
type RecordedOutcome =
  | {
      /** False once the reply itself is no longer kept. */
      readonly kept: boolean
      readonly payload: unknown
      readonly status: "succeeded"
    }
  | {
      readonly code: string
      readonly message: string
      readonly retryable: boolean
      readonly status: "failed"
    }
  | { readonly status: "interrupted" }

/** A recorded failure, answered with its own code. */
class RecordedFailure extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly retryable: boolean
  ) {
    super(message)
  }
}

const conflictingOutcome: RecordedOutcome = {
  code: "operation_conflict",
  message: "A different request already used this operation ID",
  retryable: false,
  status: "failed",
}

function operationKey(clientId: string, operationId: string): string {
  return `${clientId}\u0000${operationId}`
}

function payloadDigest(request: RelayControlRequest): string {
  return createHash("sha256")
    .update(JSON.stringify([request.operation, request.payload ?? null]))
    .digest("hex")
}

/** How a change under an ID went, and the request that made it (`digest`). */
interface SettledOperation {
  readonly digest: string
  readonly outcome: RecordedOutcome
}

interface LiveOperation {
  /** The request making the change, once the journal shows it's this one. */
  digest: string | null
  readonly settled: Deferred.Deferred<SettledOperation>
}

interface FinishedOperation extends SettledOperation {
  readonly expiresAt: number
}

interface OperationRegistry {
  /** Recently finished changes, with their replies, held only in memory. */
  readonly finished: Map<string, FinishedOperation>
  readonly running: Map<string, LiveOperation>
  /** Journal writes of finished changes' outcomes still under way. */
  readonly writes: Set<Fiber.Fiber<void, unknown>>
}

// How long closing waits for outcome writes; each normally takes well under
// a millisecond, and its first retries last about three seconds.
const OUTCOME_WRITE_DRAIN = "5 seconds"

// Long enough for Hearth to look up any change whose reply it lost: past the
// longest change deadline.
const RECENT_OPERATION_MS = 20 * 60_000
const MAX_RECENT_OPERATIONS = 500
// Larger replies are dropped from memory; lookups report the outcome alone.
const MAX_RECENT_RESULT_BYTES = 64 * 1024

function rememberOperation(
  operations: OperationRegistry,
  key: string,
  digest: string,
  outcome: RecordedOutcome
) {
  const now = Date.now()
  for (const [oldest, entry] of operations.finished) {
    if (
      entry.expiresAt > now &&
      operations.finished.size < MAX_RECENT_OPERATIONS
    ) {
      break
    }
    operations.finished.delete(oldest)
  }
  const kept =
    outcome.status !== "succeeded" ||
    Buffer.byteLength(JSON.stringify(outcome.payload) ?? "") <=
      MAX_RECENT_RESULT_BYTES
  operations.finished.set(key, {
    digest,
    expiresAt: now + RECENT_OPERATION_MS,
    outcome: kept
      ? outcome
      : { kept: false, payload: null, status: "succeeded" },
  })
}

function recentOperation(
  operations: OperationRegistry,
  key: string
): FinishedOperation | null {
  const entry = operations.finished.get(key)
  if (!entry) return null
  if (entry.expiresAt > Date.now()) return entry
  operations.finished.delete(key)
  return null
}

function lookupFor(outcome: RecordedOutcome): RelayOperationLookup {
  if (outcome.status === "succeeded") {
    return outcome.kept
      ? { result: outcome.payload, status: "succeeded" }
      : { status: "succeeded" }
  }
  if (outcome.status === "interrupted") return { status: "interrupted" }
  return {
    code: outcome.code,
    message: outcome.message,
    retryable: outcome.retryable,
    status: "failed",
  }
}

// What the journal says of a change. It keeps outcomes, never replies,
// which can carry secrets such as pairing tokens.
function recordedOutcome(record: RelayOperationRecord): RecordedOutcome {
  if (record.status === "succeeded") {
    return { kept: false, payload: null, status: "succeeded" }
  }
  if (record.status === "failed") {
    return {
      code: record.errorCode ?? "operation_failed",
      message: record.errorMessage ?? "Relay operation failed",
      retryable: record.retryable,
      status: "failed",
    }
  }
  // Running in the journal but not in this process: a restart cut it off.
  return { status: "interrupted" }
}

// The reply for a change that ran before, or is running, under the same ID.
function settleRecorded(
  earlier: Deferred.Deferred<RecordedOutcome> | RecordedOutcome
): EffectType.Effect<unknown, RecordedFailure> {
  const outcome: EffectType.Effect<RecordedOutcome> = Deferred.isDeferred(
    earlier
  )
    ? Deferred.await(earlier as Deferred.Deferred<RecordedOutcome>)
    : Effect.succeed(earlier as RecordedOutcome)
  return outcome.pipe(
    Effect.flatMap((outcome) =>
      outcome.status === "succeeded"
        ? outcome.kept
          ? Effect.succeed(outcome.payload)
          : Effect.fail(
              new RecordedFailure(
                "result_unavailable",
                "The change went through, but the Relay no longer has its reply. Refresh to see the result.",
                false
              )
            )
        : Effect.fail(
            outcome.status === "failed"
              ? new RecordedFailure(
                  outcome.code,
                  outcome.message,
                  outcome.retryable
                )
              : new RecordedFailure(
                  "operation_interrupted",
                  "The Relay restarted while this change ran; check whether it took effect",
                  false
                )
          )
    )
  )
}

// The error code, message, and retryability a failed request answers with.
function controlFailureFor(
  request: RelayControlRequest,
  cause: unknown,
  aborted: boolean
): {
  readonly code: string
  readonly message: string
  readonly retryable: boolean
} {
  if (cause instanceof RecordedFailure) {
    return {
      code: cause.code,
      message: cause.message,
      retryable: cause.retryable,
    }
  }
  if (cause instanceof LaneRejectedError && cause.reason === "paused") {
    return { code: "relay_paused", message: cause.message, retryable: false }
  }
  // Refused while something the Relay keeps says it mustn't run, such as an
  // unfinished restore or the resource's deletion: expected, not an error to
  // report.
  if (cause instanceof LaneRejectedError && cause.reason === "refused") {
    return {
      code: "operation_refused",
      message: cause.message,
      retryable: false,
    }
  }
  // Withdrawn from its lane before it ran, as when Hearth disconnected.
  if (cause instanceof LaneRejectedError && cause.reason === "cancelled") {
    return {
      code: "operation_withdrawn",
      message: "The change was withdrawn before it ran",
      retryable: true,
    }
  }
  if (aborted) {
    return {
      code: "request_cancelled",
      message: "Relay request was cancelled",
      retryable: false,
    }
  }
  if (cause instanceof RelayNotFoundError) {
    return { code: "not_found", message: cause.message, retryable: false }
  }
  // Another request's provisioning job holds the key or the instance; it
  // stays, so Hearth leaves it alone.
  if (cause instanceof ProvisioningConflictError) {
    return { code: "state_conflict", message: cause.message, retryable: false }
  }
  if (cause instanceof RelayRefusalError) {
    return { code: cause.code, message: cause.message, retryable: false }
  }
  // A Brick's answers or a file request that can't be done as asked, in
  // words the Relay wrote for whoever asked (`refusal`), which Hearth may
  // pass on. A parser's, a remote's or the system's own text is a failure.
  if (cause instanceof BrickRecipeError && cause.refusal) {
    return { code: "invalid_input", message: cause.message, retryable: false }
  }
  if (cause instanceof RelayFilesystemError && cause.refusal) {
    return {
      code: filesystemRefusal(cause.code),
      message: cause.message,
      retryable: false,
    }
  }
  // The database's own answer to SQL someone ran, such as a syntax error,
  // or a reason the Relay wrote for them: theirs to read, not a failure.
  if (cause instanceof RelayDatabaseBrowserError && cause.refusal) {
    return { code: cause.refusal, message: cause.reason, retryable: false }
  }
  if (cause instanceof InstallationReplaceError) {
    return { code: cause.code, message: cause.message, retryable: false }
  }
  if (cause instanceof LaneRejectedError && cause.reason === "busy") {
    return {
      code: "too_many_requests",
      message: cause.message,
      retryable: true,
    }
  }
  reportRelayError(cause, relayControlErrorContext(request))
  return {
    code: "operation_failed",
    message: relayControlErrorMessage(cause),
    retryable: false,
  }
}

// The control code of a file refusal the Relay worded for whoever asked.
function filesystemRefusal(
  code: string
): "file_too_large" | "invalid_input" | "not_found" | "state_conflict" {
  switch (code) {
    case "not_found":
      return "not_found"
    case "file_too_large":
      return "file_too_large"
    case "file_changed":
    case "target_exists":
    case "directory_not_empty":
      return "state_conflict"
    default:
      return "invalid_input"
  }
}

function relayControlErrorMessage(cause: unknown): string {
  if (!cause || typeof cause !== "object" || !("message" in cause)) {
    return "Relay operation failed"
  }
  const message = (cause as { message?: unknown }).message
  if (typeof message !== "string") return "Relay operation failed"
  const normalized = message.trim()
  if (normalized.length <= 240) return normalized
  const detail = normalized
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean)
    .at(-1)
  return detail && detail.length <= 240 ? detail : "Relay operation failed"
}

function relayControlErrorContext(
  request: Pick<RelayControlRequest, "id" | "operation">
) {
  return {
    operation: request.operation,
    attributes: {
      "kiln.request_id": request.id,
      "kiln.transport": "control-socket",
    },
  }
}
