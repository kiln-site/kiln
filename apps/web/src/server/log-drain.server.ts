import { createHash } from "node:crypto"

import {
  appEnvironmentVariables,
  appVariableReference,
  relayInstallationSchema,
  relayLogDrainStatusSchema,
  relayLogDrainWriteSchema,
  relayProxyConfigurationSchema,
  type LogDrain,
  type LogDrainWrite,
  type RelayLogDrainStatus,
  type RelayLogDrainWrite,
} from "@workspace/contracts"
import { APP_SERVICE } from "@workspace/contracts/app-keys"
import { LOKI_PORT } from "@workspace/contracts/log-drain"
import { webRouteUrl } from "@workspace/contracts/web-routes"
import type { RowDataPacket } from "mysql2/promise"
import { Effect } from "effect"

import { appRunsComposeEffect } from "@/effect/app-deployments"
import { Database } from "@/effect/database"
import { kilnInstallationId } from "@/effect/installation"
import {
  deleteLogDrainEffect,
  loadLogDrainEffect,
  saveLogDrainEffect,
} from "@/effect/log-drain"
import {
  listAppRecordsEffect,
  listAppsWithBrickSourceEffect,
  loadAppConfigEffect,
} from "@/effect/managed-apps"
import { promiseEffect } from "@/effect/promise"
import { forkAppEffect, forkAppWorker, runAppEffect } from "@/effect/runtime"
import { resourceDirectorySql } from "@/lib/instance-directory"
import {
  brickLogListener,
  relayTarget,
  withoutSecrets,
  withSavedSecrets,
  type LogDrainApp,
  type LogListener,
} from "@/lib/log-drain"
import { publishRealtimeChange } from "@/lib/realtime-source.server"
import type { PersistedRelay } from "@/lib/relay-registry"
import { outsideOperation } from "@/operations/current"
import { exclusive, logDrainKey } from "@/operations/lanes"
import {
  operation,
  platformAdministrator,
  runOperation,
  runOperationPromise,
} from "@/operations/operation"
import { requireEligibleResourceUser } from "@/server/auth"
import { requirePlatformAdministrator } from "@/server/platform-access.server"

// The installation's log drain: Hearth keeps it, and tells each Relay how to
// reach it. A Relay is told as it connects, when someone saves it, and, from
// a worker, when what it comes to for that Relay has changed: an App's token
// or web route, or what an instance is called. See docs/log-drain.md.

const REFRESH_EVERY = "30 seconds"
const REQUEST_TIMEOUT_MS = 10_000

/** The drain as the Settings page has it. */
export interface LogDrainState {
  /** Without its secrets: null in place of each one that's saved. */
  readonly drain: LogDrainWrite | null
  /** The App it sends logs to, if it still exists. */
  readonly app: { readonly id: string; readonly name: string } | null
  /** Why Hearth can't use the one that's saved, if it can't. */
  readonly unreadable: string | null
}

/** Where one Relay stands with it. */
export interface LogDrainRelay extends Omit<RelayLogDrainStatus, "state"> {
  readonly id: string
  readonly name: string
  readonly state: RelayLogDrainStatus["state"] | "apart" | "away" | "paused"
}

/** An App the drain could be. */
export interface LogDrainAppChoice {
  readonly id: string
  readonly name: string
  readonly relayId: string
  readonly relayName: string
  /** What its Brick takes logs on, or null when someone has to say. */
  readonly listener: Pick<LogListener, "port" | "protocol" | "service"> | null
  /** Whether it has services to choose from. */
  readonly compose: boolean
}

/** The Relays a change isn't on. */
export interface LogDrainSent {
  /** Those that wouldn't take it, each with why. */
  readonly refused: ReadonlyArray<string>
  /** Those that go on as they were until they're back, each with when. */
  readonly waiting: ReadonlyArray<string>
}

const listRelays = () =>
  promiseEffect(async () => {
    const { listPersistedRelays } = await import("@/lib/relay-registry")
    return listPersistedRelays()
  })

const connections = () => promiseEffect(() => import("@/lib/relay-connection"))

// Why a Relay's log drain isn't this Hearth's to set, or null when it is.
const setElsewhere = ({ id, role }: PersistedRelay) =>
  role !== "full_access"
    ? "Hearth doesn’t have full access to it, so it can’t set its log drain."
    : foreign.has(id)
      ? "It belongs to another Kiln installation, which sets its log drain."
      : null

const ourRelays = () =>
  listRelays().pipe(
    Effect.map((relays) => relays.filter((relay) => !setElsewhere(relay)))
  )

const connectedRelays = Effect.fnUntraced(function* () {
  const { relayConnected } = yield* connections()
  return (yield* ourRelays()).filter(
    (relay) => relay.enabled && relayConnected(relay.id)
  )
})

// The public address of what takes an App's logs, asked of its Relay, which
// keeps the routes. Undefined when it can't be asked.
const publicUrl = Effect.fnUntraced(function* (
  relay: PersistedRelay | undefined,
  appId: string,
  listener: LogListener
) {
  const { relayConnected, relayRpc } = yield* connections()
  if (!relay?.enabled || !relayConnected(relay.id)) return undefined
  const configuration = yield* promiseEffect(async () =>
    relayProxyConfigurationSchema.parse(
      await relayRpc(relay, "relay.proxy.config.read", {}, REQUEST_TIMEOUT_MS)
    )
  ).pipe(Effect.orElseSucceed(() => null))
  if (!configuration) return undefined
  const route = configuration.routes.find(
    ({ owner, redirect, targetPort }) =>
      owner.kind === "app" &&
      owner.id === appId &&
      (owner.service ?? APP_SERVICE) === listener.service &&
      targetPort === listener.port &&
      !redirect
  )
  return route ? webRouteUrl(route) : null
})

const loadApp = Effect.fnUntraced(function* (
  destination: Extract<LogDrain["destination"], { kind: "app" }>,
  relays: ReadonlyArray<PersistedRelay>
) {
  const record = (yield* listAppRecordsEffect()).find(
    ({ appId }) => appId === destination.appId
  )
  const app =
    record && (yield* loadAppConfigEffect(record.relayId, record.appId))
  if (!record || !app) return null
  const known = app.brick ? brickLogListener(app.brick.source) : null
  const listener: LogListener | null = destination.listener
    ? { ...destination.listener, protocol: "loki", tokenVariable: null }
    : known
  const relay = relays.find(({ id }) => id === record.relayId)
  const base = {
    id: record.appId,
    name: record.name,
    relayId: record.relayId,
    relayName: relay?.name ?? "Its Relay",
  }
  if (!listener) {
    return {
      ...base,
      listener: {
        port: LOKI_PORT,
        protocol: "loki",
        service: APP_SERVICE,
        tokenVariable: null,
      },
      problem: `${record.name} no longer follows a Brick Kiln knows takes logs. Set which port does.`,
      token: null,
      url: undefined,
    } satisfies LogDrainApp
  }
  const token =
    listener.tokenVariable === null
      ? null
      : (appEnvironmentVariables(app.config.environment).get(
          listener.tokenVariable
        ) ?? "")
  return {
    ...base,
    listener,
    problem:
      token === "" || appVariableReference(token ?? undefined) !== undefined
        ? `Set ${record.name}'s ${listener.tokenVariable} to a value of its own, which Relays send logs with.`
        : null,
    token,
    url: yield* publicUrl(relay, record.appId, listener),
  } satisfies LogDrainApp
})

// What instances are called, by their Relay.
const instanceNames = Effect.fnUntraced(function* () {
  const database = yield* Database
  const rows = yield* database.queryRows<
    RowDataPacket & { id: string; name: string; relayId: string }
  >(
    "logDrain.instances",
    `SELECT id, name, relayId FROM (${resourceDirectorySql()}) directory
      ORDER BY id`
  )
  const names = new Map<string, Array<{ id: string; name: string }>>()
  for (const { id, name, relayId } of rows) {
    const list = names.get(relayId) ?? []
    names.set(relayId, list)
    list.push({ id, name })
  }
  return names
})

/** How each Relay reaches the drain now, and what it's to be told. */
const planFor = Effect.fn("LogDrain.plan")(function* (
  relays: ReadonlyArray<PersistedRelay>
) {
  const installationId = kilnInstallationId()
  const drain = yield* loadLogDrainEffect()
  if (!drain) {
    return new Map(
      relays.map(({ id }) => [
        id,
        { problem: null, write: { drain: null, installationId, keep: null } },
      ])
    ) as ReadonlyMap<string, RelayPlan>
  }
  const [app, names] = yield* Effect.all([
    drain.destination.kind === "app"
      ? loadApp(drain.destination, yield* listRelays())
      : Effect.succeed(null),
    instanceNames(),
  ])
  const configuration = createHash("sha256")
    .update(JSON.stringify(withoutSecrets(drain)))
    .digest("base64")
  return new Map(
    relays.map(({ id }): [string, RelayPlan] => {
      const reached = relayTarget(drain, app, id)
      if (reached.kind !== "send") {
        return [
          id,
          {
            problem: reached.problem,
            write: {
              drain: null,
              installationId,
              keep: reached.kind === "unknown" ? configuration : null,
            },
          },
        ]
      }
      return [
        id,
        {
          problem: null,
          write: {
            drain: {
              ...reached.target,
              configuration,
              instances: names.get(id) ?? [],
              otherContainers: drain.otherContainers,
              systemLogs: drain.systemLogs,
            },
            installationId,
            keep: null,
          },
        },
      ]
    })
  ) as ReadonlyMap<string, RelayPlan>
})

interface RelayPlan {
  /** Why it isn't sending, when that's not the Relay's own to say. */
  readonly problem: string | null
  /** What it's to be told. */
  readonly write: RelayLogDrainWrite
}

// What each Relay last took, so one is told again only when it changes.
// Process-wide, so a reloaded module doesn't tell them all again.
const state = globalThis as typeof globalThis & {
  __kilnLogDrainForeign?: Set<string>
  __kilnLogDrainSent?: Map<string, string>
  __kilnLogDrainStarted?: boolean
}
const sent = (state.__kilnLogDrainSent ??= new Map<string, string>())
// Those of another installation, as they said since they last connected,
// which one does again once it changes hands.
const foreign = (state.__kilnLogDrainForeign ??= new Set<string>())

const digest = (write: RelayLogDrainWrite) =>
  createHash("sha256").update(JSON.stringify(write)).digest("base64")

// A Relay of another installation is told nothing: the drain holds
// credentials.
const sendTo = Effect.fn("LogDrain.send")(function* (
  relay: PersistedRelay,
  write: RelayLogDrainWrite,
  subject: string | undefined
) {
  const { relayRpc } = yield* connections()
  const theirs = relayInstallationSchema.parse(
    yield* promiseEffect(() =>
      relayRpc(
        relay,
        "relay.installation.read",
        {},
        REQUEST_TIMEOUT_MS,
        subject
      )
    )
  )
  if (theirs.installationId !== write.installationId) {
    foreign.add(relay.id)
    return
  }
  // It may take this and its answer be lost, so until it has answered there's
  // no saying what it has.
  sent.delete(relay.id)
  yield* promiseEffect(() =>
    relayRpc(
      relay,
      "relay.log-drain.write",
      relayLogDrainWriteSchema.parse(write),
      REQUEST_TIMEOUT_MS,
      subject
    )
  )
  sent.set(relay.id, digest(write))
})

const outdated = (
  plans: ReadonlyMap<string, RelayPlan>,
  relays: ReadonlyArray<PersistedRelay>
) =>
  relays.flatMap((relay) => {
    const write = plans.get(relay.id)?.write
    return write && sent.get(relay.id) !== digest(write)
      ? [{ relay, write }]
      : []
  })

const sendToEach = (
  each: ReadonlyArray<{ relay: PersistedRelay; write: RelayLogDrainWrite }>,
  subject: string | undefined
) =>
  Effect.forEach(
    each,
    ({ relay, write }) =>
      sendTo(relay, write, subject).pipe(
        Effect.as<string | null>(null),
        Effect.catch((cause) =>
          Effect.succeed(
            `${relay.name}: ${cause instanceof Error ? cause.message : "It didn't answer"}`
          )
        )
      ),
    { concurrency: "unbounded" }
  ).pipe(Effect.map((answers) => answers.filter((refusal) => refusal !== null)))

/** Sends every Relay it can what changed, and says which it couldn't. */
const sendChange = Effect.fnUntraced(function* (subject: string | undefined) {
  const connected = yield* connectedRelays()
  const reached = new Set(connected.map(({ id }) => id))
  return {
    refused: yield* sendToEach(
      outdated(yield* planFor(connected), connected),
      subject
    ),
    waiting: (yield* ourRelays())
      .filter(({ id }) => !reached.has(id))
      .map(({ enabled, name }) =>
        enabled ? `${name} once it connects` : `${name} once it’s resumed`
      ),
  } satisfies LogDrainSent as LogDrainSent
})

/** Tells open Settings pages to read the drain again. */
function publishLogDrain(): void {
  publishRealtimeChange({
    audience: { kind: "platform-admins" },
    topics: ["log-drain"],
    type: "hearth.invalidate",
  })
}

// The audit says that it changed, never what to: it holds credentials.
const audit = () => ({ id: "log-drain", kind: "platform" })

const save = operation<LogDrainWrite>()({
  name: "log-drain.save",
  doing: "Changing the log drain",
  authorize: ({ user }) => platformAdministrator(user),
  locks: () => [exclusive(logDrainKey)],
  run: ({ input, subject }) =>
    Effect.gen(function* () {
      // One that can't be read has no secrets to keep, and is replaced.
      const saved = yield* loadLogDrainEffect().pipe(
        Effect.catchTag("LogDrainUnreadableError", () => Effect.succeed(null))
      )
      const drain = withSavedSecrets(input, saved)
      if (!drain) {
        return yield* Effect.fail(
          new Error("Enter the credentials for this address")
        )
      }
      if (drain.destination.kind === "app") {
        const app = yield* loadApp(drain.destination, yield* listRelays())
        if (!app) return yield* Effect.fail(new Error("That App is gone"))
        if (app.problem !== null) {
          return yield* Effect.fail(new Error(app.problem))
        }
      }
      yield* saveLogDrainEffect(drain)
      return yield* sendChange(subject)
    }),
  audit,
  publish: publishLogDrain,
})

/** Sends the installation's logs somewhere, or somewhere else. */
export async function saveLogDrain(
  input: LogDrainWrite
): Promise<LogDrainSent> {
  return runOperationPromise(save, input, {
    user: await requireEligibleResourceUser(),
  })
}

const remove = operation<void>()({
  name: "log-drain.remove",
  doing: "Turning off the log drain",
  authorize: ({ user }) => platformAdministrator(user),
  locks: () => [exclusive(logDrainKey)],
  run: ({ subject }) =>
    Effect.gen(function* () {
      yield* deleteLogDrainEffect()
      return yield* sendChange(subject)
    }),
  audit,
  publish: publishLogDrain,
})

/** Stops sending logs. What was sent stays where it is. */
export async function removeLogDrain(): Promise<LogDrainSent> {
  return runOperationPromise(remove, undefined, {
    user: await requireEligibleResourceUser(),
  })
}

// Tells the Relays given, or every connected one, what has changed for them.
const refresh = operation<ReadonlyArray<string> | null>()({
  name: "log-drain.refresh",
  doing: "Sending Relays the log drain",
  locks: () => [exclusive(logDrainKey)],
  run: ({ input }) =>
    Effect.gen(function* () {
      const relays = (yield* connectedRelays()).filter(
        ({ id }) => input === null || input.includes(id)
      )
      const refused = yield* sendToEach(
        outdated(yield* planFor(relays), relays),
        undefined
      )
      if (refused.length > 0) {
        yield* Effect.logWarning("Relays didn't take the log drain", {
          refused,
        })
      }
    }),
  publish: publishLogDrain,
})

/**
 * Starts telling one Relay of the drain, as it joins or is resumed, without
 * waiting for it. It may have missed changes, or be another machine under
 * the same name, so it's told whatever it last took.
 */
export function offerLogDrain(relayId: string): void {
  sent.delete(relayId)
  foreign.delete(relayId)
  outsideOperation(() =>
    forkAppEffect(
      "logDrain.offer",
      runOperation(refresh, [relayId], { user: null }).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("A Relay wasn't sent the log drain", {
            cause,
            relayId,
          })
        )
      )
    )
  )
}

/** Tells every connected Relay again, after an import replaced the drain. */
export const logDrainReplaced = Effect.fn("LogDrain.replaced")(function* () {
  for (const { id } of yield* connectedRelays()) offerLogDrain(id)
  publishLogDrain()
})

// What a Relay is told rests on things that change elsewhere, so it's worked
// out again now and then, and an operation runs only when it came out new.
const refreshOutdated = Effect.fn("LogDrain.refreshOutdated")(function* () {
  const relays = yield* connectedRelays()
  if (outdated(yield* planFor(relays), relays).length === 0) return
  yield* runOperation(refresh, null, { user: null })
})

/** Starts keeping Relays up to date with the drain, while Hearth runs. */
export function startLogDrain(): void {
  if (state.__kilnLogDrainStarted) return
  state.__kilnLogDrainStarted = true
  forkAppWorker(
    Effect.sleep(REFRESH_EVERY).pipe(
      Effect.andThen(
        refreshOutdated().pipe(
          Effect.catch((cause) =>
            Effect.logWarning("Could not refresh the log drain", cause)
          )
        )
      ),
      Effect.forever
    )
  )
}

/** The drain, for a platform administrator. */
export async function logDrainState(): Promise<LogDrainState> {
  await requirePlatformAdministrator()
  return runAppEffect(
    "logDrain.read",
    loadLogDrainEffect().pipe(
      Effect.flatMap(
        Effect.fnUntraced(function* (drain) {
          const destination = drain?.destination
          const app =
            destination?.kind === "app"
              ? (yield* listAppRecordsEffect()).find(
                  ({ appId }) => appId === destination.appId
                )
              : undefined
          return {
            app: app ? { id: app.appId, name: app.name } : null,
            drain: drain && withoutSecrets(drain),
            unreadable: null,
          } satisfies LogDrainState as LogDrainState
        })
      ),
      Effect.catchTag("LogDrainUnreadableError", ({ message }) =>
        Effect.succeed<LogDrainState>({
          app: null,
          drain: null,
          unreadable: message,
        })
      )
    )
  )
}

/** How each Relay's logs are getting there, for a platform administrator. */
export async function logDrainRelays(): Promise<Array<LogDrainRelay>> {
  await requirePlatformAdministrator()
  return runAppEffect(
    "logDrain.relays",
    Effect.gen(function* () {
      const { relayConnected, relayRpc } = yield* connections()
      const relays = yield* listRelays()
      const plans = yield* planFor(relays)
      return yield* Effect.forEach(
        relays,
        (relay) => {
          const base = {
            dropped: 0,
            id: relay.id,
            name: relay.name,
            problem: null,
            sent: 0,
            systemLogs: "off" as const,
          }
          const answer = (
            state: LogDrainRelay["state"],
            problem: string | null = null
          ): Effect.Effect<LogDrainRelay> =>
            Effect.succeed({ ...base, problem, state })
          const elsewhere = setElsewhere(relay)
          if (elsewhere) return answer("apart", elsewhere)
          if (!relay.enabled) return answer("paused")
          if (!relayConnected(relay.id)) return answer("away")
          const problem = plans.get(relay.id)?.problem
          if (problem) return answer("failing", problem)
          return promiseEffect(async () =>
            relayLogDrainStatusSchema.parse(
              await relayRpc(
                relay,
                "relay.log-drain.read",
                {},
                REQUEST_TIMEOUT_MS
              )
            )
          ).pipe(
            Effect.map((status): LogDrainRelay => ({ ...base, ...status })),
            Effect.catch((cause) =>
              answer(
                "failing",
                cause instanceof Error ? cause.message : "It didn't answer"
              )
            )
          )
        },
        { concurrency: "unbounded" }
      )
    })
  )
}

/** The Apps the drain could be, those Kiln knows take logs first. */
export async function logDrainApps(): Promise<Array<LogDrainAppChoice>> {
  await requirePlatformAdministrator()
  return runAppEffect(
    "logDrain.apps",
    Effect.gen(function* () {
      const [records, bricks, relays] = yield* Effect.all([
        listAppRecordsEffect(),
        listAppsWithBrickSourceEffect(),
        listRelays(),
      ])
      const sources = new Map(
        bricks.map(({ appId, source }) => [appId, source])
      )
      const relayNames = new Map(relays.map(({ id, name }) => [id, name]))
      const rank = ({ listener }: LogDrainAppChoice) =>
        listener === null ? 2 : listener.protocol === "otlp" ? 0 : 1
      const choice = Effect.fnUntraced(function* (
        record: (typeof records)[number]
      ) {
        const source = sources.get(record.appId)
        const known = source === undefined ? null : brickLogListener(source)
        // One Kiln knows says which service itself.
        const config = known
          ? null
          : yield* loadAppConfigEffect(record.relayId, record.appId)
        return {
          compose:
            config !== null &&
            (yield* appRunsComposeEffect(record.appId, config.config)),
          id: record.appId,
          listener: known && {
            port: known.port,
            protocol: known.protocol,
            service: known.service,
          },
          name: record.name,
          relayId: record.relayId,
          relayName: relayNames.get(record.relayId) ?? "",
        } satisfies LogDrainAppChoice as LogDrainAppChoice
      })
      const choices = yield* Effect.forEach(
        records,
        (record) =>
          choice(record).pipe(
            Effect.map((found) => [found]),
            // One that can't be read couldn't be sent logs either.
            Effect.catchCause(() => Effect.succeed([]))
          ),
        { concurrency: 4 }
      )
      return choices
        .flat()
        .sort(
          (one, other) =>
            rank(one) - rank(other) || one.name.localeCompare(other.name)
        )
    })
  )
}
