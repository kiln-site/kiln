import {
  LOKI_PORT,
  type LogDrain,
  type LogDrainWrite,
  type RelayLogDrain,
} from "@workspace/contracts/log-drain"
import { brickSourceLineage } from "@workspace/contracts/brick-recipe"

// How each Relay reaches the log drain, worked out from the drain and the
// App it names. See docs/log-drain.md.

/** What on an App takes logs, and how. */
export interface LogListener {
  readonly port: number
  readonly protocol: RelayLogDrain["protocol"]
  readonly service: string
  /** The variable of its environment that holds the bearer token it wants. */
  readonly tokenVariable: string | null
}

// Kiln's own Bricks that take logs, by their recipe. The collector takes
// them for the Observability stack, with a token, so it's the one that can
// be public and every Relay can reach.
const BRICK_LISTENERS: ReadonlyArray<readonly [string, LogListener]> = [
  [
    "apps/bricks/bricks/otel-collector.yml",
    {
      port: 4318,
      protocol: "otlp",
      service: "collector",
      tokenVariable: "INGEST_TOKEN",
    },
  ],
  [
    "apps/bricks/bricks/loki.yml",
    {
      port: LOKI_PORT,
      protocol: "loki",
      service: "loki",
      tokenVariable: null,
    },
  ],
]

/** How an App from a Brick takes logs, or null for a Brick not known to. */
export function brickLogListener(source: string): LogListener | null {
  const recipe = brickSourceLineage(source)
  return BRICK_LISTENERS.find(([path]) => recipe.endsWith(path))?.[1] ?? null
}

/** The App a drain names, as it is now. */
export interface LogDrainApp {
  readonly id: string
  readonly listener: LogListener
  readonly name: string
  /** Why nothing can send there, whichever Relay it's on. */
  readonly problem: string | null
  readonly relayId: string
  readonly relayName: string
  readonly token: string | null
  /**
   * The public address of what takes its logs: null when it has none, and
   * undefined while its Relay can't say.
   */
  readonly url: string | null | undefined
}

export type RelayTarget =
  | {
      readonly kind: "send"
      readonly target: Pick<
        RelayLogDrain,
        "address" | "auth" | "protocol" | "tenantId"
      >
    }
  /** Nothing to send there yet, and why. The Relay is told of no drain. */
  | { readonly kind: "unreachable"; readonly problem: string }
  /** Not known now, so the Relay goes on with what it was last told. */
  | { readonly kind: "unknown"; readonly problem: string }

export const APP_GONE = "The App it sent logs to was deleted. Choose another."

/** How one Relay reaches the drain. `app` is null for one that's gone. */
export function relayTarget(
  drain: LogDrain,
  app: LogDrainApp | null,
  relayId: string
): RelayTarget {
  const { destination } = drain
  if (destination.kind === "loki") {
    return {
      kind: "send",
      target: {
        address: { kind: "url", url: destination.url },
        auth: destination.auth,
        protocol: "loki",
        tenantId: destination.tenantId,
      },
    }
  }
  if (!app) return { kind: "unreachable", problem: APP_GONE }
  if (app.problem !== null) {
    return { kind: "unreachable", problem: app.problem }
  }
  const { listener } = app
  const target = {
    auth:
      app.token === null
        ? { kind: "none" as const }
        : { kind: "bearer" as const, token: app.token },
    protocol: listener.protocol,
    tenantId: null,
  }
  if (app.relayId === relayId) {
    return {
      kind: "send",
      target: {
        ...target,
        address: {
          appId: app.id,
          kind: "app",
          port: listener.port,
          service: listener.service,
        },
      },
    }
  }
  if (app.url === undefined) {
    return {
      kind: "unknown",
      problem: `${app.relayName}, which runs ${app.name}, isn't connected`,
    }
  }
  if (app.url === null) {
    return {
      kind: "unreachable",
      problem:
        app.token === null
          ? // A public address would let anyone write to it.
            `Only ${app.relayName} can reach ${app.name}, which asks for no credentials. For other Relays, choose the Observability stack’s OpenTelemetry Collector.`
          : `Only ${app.relayName} can reach ${app.name}. Give it a web route to port ${listener.port} for other Relays to send there.`,
    }
  }
  return {
    kind: "send",
    target: { ...target, address: { kind: "url", url: app.url } },
  }
}

/**
 * A change with the secrets it left out filled in from the saved drain. One
 * is only kept for the address it was given for: sent anywhere else, it
 * would hand a credential nobody can read to whoever is there. Null when
 * there's none to keep.
 */
export function withSavedSecrets(
  write: LogDrainWrite,
  saved: LogDrain | null
): LogDrain | null {
  const { destination, systemLogs } = write
  if (destination.kind === "app") return { destination, systemLogs }
  const { auth, ...rest } = destination
  if (auth.kind === "none")
    return { destination: { ...rest, auth }, systemLogs }
  const before =
    saved?.destination.kind === "loki" &&
    new URL(saved.destination.url).origin === new URL(destination.url).origin
      ? saved.destination.auth
      : null
  if (auth.kind === "basic") {
    const password =
      auth.password ?? (before?.kind === "basic" ? before.password : null)
    return password === null
      ? null
      : { destination: { ...rest, auth: { ...auth, password } }, systemLogs }
  }
  const token = auth.token ?? (before?.kind === "bearer" ? before.token : null)
  return token === null
    ? null
    : { destination: { ...rest, auth: { ...auth, token } }, systemLogs }
}

/** A drain as the browser may have it: without its secrets. */
export function withoutSecrets(drain: LogDrain): LogDrainWrite {
  const { destination, systemLogs } = drain
  if (destination.kind === "app") return { destination, systemLogs }
  const { auth } = destination
  return {
    destination: {
      ...destination,
      auth:
        auth.kind === "basic"
          ? { ...auth, password: null }
          : auth.kind === "bearer"
            ? { ...auth, token: null }
            : auth,
    },
    systemLogs,
  }
}
