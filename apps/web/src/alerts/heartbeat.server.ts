import { kilnSettingValue, relayDialIssue } from "@workspace/contracts"
import { Clock, Effect, Latch, Option, Redacted, Result } from "effect"
import type { Duration } from "effect"

import { lastAlertLookAt } from "@/alerts/worker.server"
import { promiseEffect } from "@/effect/promise"
import { forkAppWorker } from "@/effect/runtime"
import { publishRealtimeChange } from "@/lib/realtime-source.server"
import { hearthSettings, readHearthSetting } from "@/lib/settings"

// Kiln can't say itself that it's down, so while it works it says so, every
// minute, to a monitor outside it, which tells someone once that stops. See
// docs/heartbeat.md.

const EVERY: Duration.Input = "1 minute"
// Hearth has just started, and the first look at the alerts isn't over.
const UNTIL_FIRST_LOOK: Duration.Input = "5 seconds"
const TIMEOUT_MS = 10_000
// Alerts are looked for several times a minute. One source that keeps
// failing doesn't hold the heartbeat back; all of them failing does, as they
// do while the database is down.
const LOOKED_WITHIN_MS = 5 * 60_000

export interface HeartbeatState {
  /**
   * Where it goes, without the rest of the address, which is a secret. Null
   * for one that isn't an address.
   */
  readonly host: string | null
  /** Why the last one didn't get there, if it didn't. */
  readonly problem: string | null
  /** When one last got there. */
  readonly sentAt: number | null
  readonly state: "failing" | "off" | "sent" | "waiting"
}

const off: HeartbeatState = {
  host: null,
  problem: null,
  sentAt: null,
  state: "off",
}

// Process-wide, so a reloaded module neither starts a second worker nor
// loses track of the one that runs.
const shared = globalThis as typeof globalThis & {
  __kilnHeartbeat?: {
    readonly changed: Latch.Latch
    started: boolean
    state: HeartbeatState
    url: string | null
  }
}
const heartbeat = (shared.__kilnHeartbeat ??= {
  changed: Latch.makeUnsafe(false),
  started: false,
  state: off,
  url: null,
})

export const heartbeatState = (): HeartbeatState => heartbeat.state

/** Has the address read again now, as when someone just changed it. */
export function wakeHeartbeat(): void {
  heartbeat.changed.openUnsafe()
}

const problems = {
  dns: "Its host can’t be found.",
  refused: "It refused the connection.",
  timeout: `It didn’t answer in ${TIMEOUT_MS / 1000} seconds.`,
  tls: "Its certificate isn’t trusted.",
  unreachable: "It couldn’t be reached.",
}

// Why it couldn't be asked. Never the error itself, which can name the
// address, and that's a secret.
function problemOf(cause: unknown): string {
  const error =
    cause instanceof Error && cause.cause instanceof Error ? cause.cause : cause
  if (!(error instanceof Error)) return problems.unreachable
  return problems[
    error.name === "TimeoutError" ? "timeout" : relayDialIssue(error)
  ]
}

/** Asks for the address once, answering with what went wrong, if anything. */
const ask = (url: string) =>
  promiseEffect(async () => {
    const response = await fetch(url, {
      headers: { "user-agent": "Kiln" },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    await response.body?.cancel()
    return response.ok ? null : `It answered HTTP ${response.status}.`
  }).pipe(Effect.catch((cause) => Effect.succeed(problemOf(cause))))

const take = Effect.fnUntraced(function* (next: HeartbeatState) {
  const last = heartbeat.state
  heartbeat.state = next
  if (
    last.state === next.state &&
    last.problem === next.problem &&
    last.host === next.host
  )
    return
  publishRealtimeChange({
    audience: { kind: "platform-admins" },
    topics: ["kiln-settings"],
    type: "hearth.invalidate",
  })
  if (next.state === "failing") {
    yield* Effect.logWarning("The heartbeat isn't sent", {
      host: next.host,
      problem: next.problem,
    })
  } else if (last.state === "failing" && next.state === "sent") {
    yield* Effect.logInfo("The heartbeat is sent again", { host: next.host })
  }
})

/** Sends one if it should, and says how long to wait for the next. */
const beat = Effect.fnUntraced(function* () {
  const url = Option.getOrNull(
    Option.map(readHearthSetting(hearthSettings.heartbeatUrl), Redacted.value)
  )
  if (!url) {
    heartbeat.url = null
    yield* take(off)
    return EVERY
  }
  // One saved in Kiln was checked. One in Hearth's environment may be anything,
  // and what's wrong with it is said without repeating it.
  const checked = Result.try(() => kilnSettingValue("KILN_HEARTBEAT_URL", url))
  if (Result.isFailure(checked)) {
    const { failure } = checked
    heartbeat.url = null
    yield* take({
      host: null,
      problem: failure instanceof Error ? failure.message : String(failure),
      sentAt: null,
      state: "failing",
    })
    return EVERY
  }
  const host = new URL(url).host
  // What another address was sent says nothing of this one.
  const sentAt = heartbeat.url === url ? heartbeat.state.sentAt : null
  heartbeat.url = url
  const now = yield* Clock.currentTimeMillis
  const lookedAt = lastAlertLookAt()
  if (lookedAt === null) {
    yield* take({ host, problem: null, sentAt, state: "waiting" })
    return UNTIL_FIRST_LOOK
  }
  if (now - lookedAt > LOOKED_WITHIN_MS) {
    yield* take({
      host,
      problem:
        "Held back, because Kiln hasn’t been able to look for problems for five minutes.",
      sentAt,
      state: "failing",
    })
    return EVERY
  }
  const problem = yield* ask(url)
  yield* take(
    problem === null
      ? {
          host,
          problem,
          sentAt: yield* Clock.currentTimeMillis,
          state: "sent",
        }
      : { host, problem, sentAt, state: "failing" }
  )
  return EVERY
})

/** Starts sending the heartbeat, while Hearth runs and an address is set. */
export function startHeartbeat(): void {
  if (heartbeat.started) return
  heartbeat.started = true
  forkAppWorker(
    Effect.suspend(() => {
      heartbeat.changed.closeUnsafe()
      return beat()
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Could not send the heartbeat", cause).pipe(
          Effect.as(EVERY)
        )
      ),
      // Quiet, so an idle Hearth exports no traces.
      Effect.withTracerEnabled(false),
      Effect.flatMap((wait) =>
        Effect.raceFirst(Effect.sleep(wait), heartbeat.changed.await)
      ),
      Effect.forever
    )
  )
}
