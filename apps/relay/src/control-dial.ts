import {
  RelayDialHelloSchema,
  relayDialIssue,
  type RelayDialIssue,
  relayControlDialPath,
  relayControlMaxFrameBytes,
  relayControlProtocol,
  relayDialCloseCodes,
  relayDialGraceMs,
} from "@workspace/contracts"
import type { RelayDialBinding } from "@workspace/contracts"
import { Deferred, Effect, Fiber, Option, Schema } from "effect"
import { WebSocket } from "ws"

import { listenForDialWake } from "./dial-wake.js"
import type { RelayClientRecord, RelayStateStore } from "./effect/state.js"

// Dialing: besides answering the control connections Hearth opens, a Relay
// opens one to each Hearth that asked it to (`auth.response`'s `dial`, or
// the answer that paired it through a join). It's the same session, so a
// Relay Hearth can't reach, such as one behind a home router, is managed
// like any other. Hearth keeps one connection per Relay and closes extras
// (`relayDialCloseCodes`), so dialing stands by while Hearth's own
// connection holds and takes over when it can't.

const DIAL_METADATA_PREFIX = "control_dial:"
const RECONCILE_INTERVAL_MS = 15_000
const HANDSHAKE_TIMEOUT_MS = 10_000
const HELLO_TIMEOUT_MS = 10_000
const MIN_RETRY_MS = 1_000
const MAX_RETRY_MS = 60_000
// A session that lasted this long starts its retries over.
const STABLE_SESSION_MS = 60_000
// Hearth kept another connection to this Relay.
const DUPLICATE_RETRY_MS = 2 * 60_000
// Hearth doesn't know this Relay, as when it was removed there. A few tries
// back off as usual first: one that just paired can dial before Hearth has
// saved it.
const REFUSED_RETRY_MS = 30 * 60_000
const REFUSALS_BEFORE_WAITING = 5

const decodeHello = Schema.decodeUnknownOption(
  Schema.fromJsonString(RelayDialHelloSchema)
)

export interface ControlDialOptions {
  /** Serves a connection the Relay opened, once Hearth said hello. */
  readonly adopt: (
    socket: WebSocket,
    binding: RelayDialBinding,
    peerAddress: string | undefined,
    // The `cf-ray` header Hearth's answer came with, through Cloudflare.
    cfRay: string | undefined
  ) => void
  readonly state: RelayStateStore["Service"]
  /**
   * The local socket another process, such as `kiln-relay pair join`, opens
   * to have the Relay dial a Hearth it just saved (dial-wake.ts).
   */
  readonly wakePath?: string
}

export interface ControlDials {
  readonly close: () => Promise<void>
  readonly issueFor: (clientId: string) => RelayDialIssue
  /** An authenticated connection this Hearth opened has ended. */
  readonly hearthDisconnected: (clientId: string) => void
  /** Saves where a Hearth client asked to be dialed, or forgets it. */
  readonly save: (clientId: string, url: string | null) => void
  /** Where the Relay dials a Hearth client, as a WebSocket URL, if it does. */
  readonly urlFor: (clientId: string) => Promise<URL | null>
  /**
   * Dials any Hearth saved since the last pass now, without the spread a
   * pass gives new dials: one that just paired is waiting for it.
   */
  readonly wake: () => void
}

/**
 * Where a Hearth asked to be dialed, as a WebSocket URL, or null when it
 * isn't one the Relay dials: only Hearth's control path, over HTTP(S),
 * without credentials.
 */
export function relayDialUrl(value: string): URL | null {
  if (value.length > 512 || !URL.canParse(value)) return null
  const url = new URL(value)
  if (
    (url.protocol !== "https:" && url.protocol !== "http:") ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== relayControlDialPath
  ) {
    return null
  }
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:"
  return url
}

interface Dial {
  // A duplicate waits only while the session Hearth kept is still open.
  hearthDisconnected: Deferred.Deferred<void>
  // Whether the log says when it first reaches Hearth, as for a Relay that
  // just joined.
  announce: boolean
  fiber: Fiber.Fiber<void> | null
  // While a session it opened is open, which ends on its own once Hearth no
  // longer wants it.
  inSession: boolean
  // Whether the log already says Hearth can't be reached, once a streak, so
  // it says when Hearth is reached again.
  issue: RelayDialIssue
  unreachable: boolean
  readonly url: string
}

/**
 * Saves where to dial a Hearth client, as the Relay's dialer reads it: a
 * running Relay picks it up within its next pass, even when another
 * process, such as `kiln-relay pair join`, saved it, or at once when that
 * process wakes it (`ControlDials.wake`).
 */
export const saveControlDial = (
  state: Pick<RelayStateStore["Service"], "setMetadata">,
  clientId: string,
  url: string | null
) =>
  state.setMetadata(
    `${DIAL_METADATA_PREFIX}${clientId}`,
    url && relayDialUrl(url) ? url : ""
  )

/**
 * Follows a Hearth of the Relay's installation to Kiln's new address: where
 * its pages open terminals and files from, and where the Relay dials it.
 * Each only where it was Kiln's old address, so a dial address set apart
 * from Kiln's stays. Pages at the old address are still accepted, since
 * Hearth is there until it restarts.
 */
export const followKilnAddress = Effect.fn("Relay.controlDial.follow")(
  function* (
    state: Pick<
      RelayStateStore["Service"],
      "getMetadata" | "setClientOrigins" | "setMetadata"
    >,
    client: Pick<RelayClientRecord, "id" | "origins">,
    from: string,
    to: string
  ) {
    if (from === to) return
    if (client.origins.includes(from)) {
      yield* state.setClientOrigins(client.id, [to, from])
    }
    const dial = yield* state.getMetadata(`${DIAL_METADATA_PREFIX}${client.id}`)
    if (dial && URL.canParse(dial) && new URL(dial).origin === from) {
      yield* saveControlDial(
        state,
        client.id,
        new URL(relayControlDialPath, to).href
      )
    }
  }
)

export function startControlDials(options: ControlDialOptions): ControlDials {
  const dials = new Map<string, Dial>()
  let closed = false

  const reconcile = (woken: boolean) =>
    Effect.gen(function* () {
      const clients = yield* options.state.listClients()
      const wanted = new Map<string, string>()
      for (const client of clients) {
        const saved = yield* options.state.getMetadata(
          `${DIAL_METADATA_PREFIX}${client.id}`
        )
        const url = saved ? relayDialUrl(saved) : null
        if (url) wanted.set(client.id, url.href)
      }
      if (closed) return
      for (const [clientId, dial] of dials) {
        if (wanted.get(clientId) === dial.url) continue
        dials.delete(clientId)
        if (!dial.inSession && dial.fiber) yield* Fiber.interrupt(dial.fiber)
      }
      for (const [clientId, url] of wanted) {
        if (dials.has(clientId)) continue
        const dial: Dial = {
          announce: woken,
          hearthDisconnected: Deferred.makeUnsafe<void>(),
          fiber: null,
          inSession: false,
          issue: null,
          unreachable: false,
          url,
        }
        dials.set(clientId, dial)
        dial.fiber = Effect.runFork(
          dialLoop(
            options,
            clientId,
            dial,
            () => dials.get(clientId) === dial,
            woken
          )
        )
      }
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Couldn't read which Hearths to dial", cause)
      )
    )

  const reconcileFiber = Effect.runFork(
    reconcile(false).pipe(
      Effect.andThen(Effect.sleep(RECONCILE_INTERVAL_MS)),
      Effect.forever
    )
  )

  const wake = () => {
    if (!closed) Effect.runFork(reconcile(true))
  }
  // Listens for as long as the dialer runs.
  const wakeFiber = options.wakePath
    ? Effect.runFork(
        listenForDialWake(options.wakePath, wake).pipe(
          Effect.andThen(Effect.never),
          Effect.scoped,
          Effect.catch((error) =>
            Effect.logWarning(
              "Couldn't listen for joins finishing, so the Relay finds them within 15 seconds instead",
              error
            )
          )
        )
      )
    : null

  return {
    close: () =>
      Effect.runPromise(
        Effect.suspend(() => {
          closed = true
          const fibers = [
            reconcileFiber,
            ...(wakeFiber ? [wakeFiber] : []),
            ...[...dials.values()].flatMap((dial) =>
              dial.fiber ? [dial.fiber] : []
            ),
          ]
          dials.clear()
          return Fiber.interruptAll(fibers)
        })
      ),
    issueFor: (clientId) => dials.get(clientId)?.issue ?? null,
    hearthDisconnected: (clientId) => {
      const dial = dials.get(clientId)
      if (dial) Deferred.doneUnsafe(dial.hearthDisconnected, Effect.void)
    },
    urlFor: (clientId) =>
      Effect.runPromise(
        options.state
          .getMetadata(`${DIAL_METADATA_PREFIX}${clientId}`)
          .pipe(Effect.map((saved) => (saved ? relayDialUrl(saved) : null)))
      ),
    save: (clientId, url) => {
      const key = `${DIAL_METADATA_PREFIX}${clientId}`
      const value = url && relayDialUrl(url) ? url : ""
      Effect.runFork(
        options.state.getMetadata(key).pipe(
          Effect.flatMap((saved) =>
            (saved ?? "") === value
              ? Effect.void
              : saveControlDial(options.state, clientId, value).pipe(
                  Effect.andThen(reconcile(false))
                )
          ),
          Effect.catchCause((cause) =>
            Effect.logWarning("Couldn't save where to dial Hearth", cause)
          )
        )
      )
    },
    wake,
  }
}

// Dials one Hearth client for as long as it wants it, waiting longer
// between attempts the more of them fail.
const dialLoop = (
  options: ControlDialOptions,
  clientId: string,
  dial: Dial,
  wanted: () => boolean,
  woken: boolean
) =>
  Effect.gen(function* () {
    let failures = 0
    let refusals = 0
    const origin = hearthOrigin(dial.url)
    // Spread out, so Relays don't all arrive at once after Hearth restarts;
    // not one that was woken, which Hearth is waiting for.
    if (!woken) yield* Effect.sleep(Math.floor(Math.random() * 2_000))
    while (wanted()) {
      const startedAt = Date.now()
      const ended = yield* dialOnce(options, clientId, dial)
      if (!wanted()) return
      // Hearth answered but kept its own connection, as it does while that
      // one holds: the dial stands by, which isn't Hearth being unreachable.
      const standingBy =
        ended.code === relayDialCloseCodes.duplicate ||
        ended.code === relayDialCloseCodes.connecting
      dial.issue =
        standingBy || ended.reached ? null : (ended.issue ?? "unreachable")
      if (standingBy && dial.unreachable) {
        dial.unreachable = false
        console.log(`Reached Hearth at ${origin} again.`)
      } else if (!ended.reached && !standingBy && !dial.unreachable) {
        dial.unreachable = true
        console.log(
          `Couldn't reach Hearth at ${origin}: ${ended.error ?? "no answer"}. Trying again.`
        )
      }
      refusals =
        ended.code === relayDialCloseCodes.unknownRelay ? refusals + 1 : 0
      if (refusals === REFUSALS_BEFORE_WAITING) {
        console.log(
          `Hearth at ${origin} doesn't know this Relay. Trying again in a while.`
        )
      }
      // Reset for a planned disconnect or an established standby. A 1013
      // means Hearth is still connecting, so repeated attempts back off.
      if (
        ended.code === relayDialCloseCodes.duplicate ||
        (ended.reached && ended.code === 1000) ||
        Date.now() - startedAt >= STABLE_SESSION_MS
      )
        failures = 0
      failures += 1
      const delay = Effect.sleep(retryDelay(ended.code, failures, refusals))
      if (ended.code === relayDialCloseCodes.duplicate) {
        yield* Effect.raceFirst(delay, Deferred.await(dial.hearthDisconnected))
      } else {
        yield* delay
      }
      dial.hearthDisconnected = Deferred.makeUnsafe<void>()
    }
  })

function retryDelay(
  code: number | null,
  failures: number,
  refusals: number
): number {
  // Leave time for jitter and the handshake when Hearth is still trying
  // higher-priority routes. Other failures keep their normal backoff.
  const limit =
    code === relayDialCloseCodes.connecting
      ? relayDialGraceMs / 2
      : MAX_RETRY_MS
  const base =
    code === relayDialCloseCodes.duplicate
      ? DUPLICATE_RETRY_MS
      : refusals >= REFUSALS_BEFORE_WAITING
        ? REFUSED_RETRY_MS
        : Math.min(MIN_RETRY_MS * 2 ** (failures - 1), limit)
  return Math.round(base * (0.75 + Math.random() * 0.5))
}

// One connection, from dialing to its close. Ends with how it closed (null
// when it never opened), whether Hearth answered, and why it couldn't be
// reached.
const dialOnce = (options: ControlDialOptions, clientId: string, dial: Dial) =>
  Effect.callback<{
    readonly code: number | null
    readonly error: string | null
    readonly issue: RelayDialIssue
    readonly reached: boolean
  }>((resume) => {
    let issue: RelayDialIssue = null
    let adopted = false
    let error: string | null = null
    let cfRay: string | undefined
    const socket = new WebSocket(dial.url, relayControlProtocol, {
      handshakeTimeout: HANDSHAKE_TIMEOUT_MS,
      maxPayload: relayControlMaxFrameBytes,
      perMessageDeflate: false,
    })
    // Names the Cloudflare request the session went through, if it did.
    socket.once("upgrade", (response) => {
      const ray = response.headers["cf-ray"]
      cfRay = typeof ray === "string" ? ray : undefined
    })
    const helloTimer = setTimeout(() => {
      socket.close(4408, "Hearth didn't say hello")
    }, HANDSHAKE_TIMEOUT_MS + HELLO_TIMEOUT_MS)
    helloTimer.unref()
    socket.once("message", (data, binary) => {
      clearTimeout(helloTimer)
      const hello = binary ? Option.none() : decodeHello(data.toString())
      if (Option.isNone(hello)) {
        socket.close(4400, "Expected Hearth's hello")
        return
      }
      dial.issue = null
      adopted = true
      dial.inSession = true
      if (dial.announce) {
        dial.announce = false
        console.log(`Connected to Hearth at ${hearthOrigin(dial.url)}.`)
      } else if (dial.unreachable) {
        console.log(`Reached Hearth at ${hearthOrigin(dial.url)} again.`)
      }
      dial.unreachable = false
      options.adopt(
        socket,
        {
          clientId,
          hearthNonce: hello.value.nonce,
          hearthOrigin: hearthOrigin(dial.url),
        },
        (socket as WebSocket & { _socket?: { remoteAddress?: string } })._socket
          ?.remoteAddress,
        cfRay
      )
    })
    socket.on("error", (cause) => {
      issue ??= relayDialIssue(cause)
      error ??= cause.message
    })
    socket.once("close", (code, reason) => {
      clearTimeout(helloTimer)
      dial.inSession = false
      const closed = adopted || code !== 1006 ? code : null
      resume(
        Effect.succeed({
          code: closed,
          issue,
          // It opened and then closed: say how, rather than "no answer".
          error:
            error ??
            (closed === null
              ? null
              : `connection closed (${closed}${reason.length ? `: ${reason.toString()}` : ""})`),
          reached: adopted,
        })
      )
    })
    return Effect.sync(() => {
      clearTimeout(helloTimer)
      socket.terminate()
    })
  })

// The Hearth origin a challenge names: the one the Relay dialed.
function hearthOrigin(url: string): string {
  const dialed = new URL(url)
  dialed.protocol = dialed.protocol === "wss:" ? "https:" : "http:"
  return dialed.origin
}
