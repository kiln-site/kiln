import {
  formatRelayInstanceStateReason,
  relayInstanceLifecycleEventTime as lifecycleEventTime,
  tunnelsSchema,
  type CliInstanceStatus,
} from "@workspace/contracts"
import { Cause, Clock, Effect, Exit, Option, Queue, Stream } from "effect"

import type { Database } from "@/effect/database"
import {
  InstanceNotFoundError,
  type InstanceDirectory,
  type InstanceLocation,
} from "@/effect/instance-ids"
import { promiseEffect } from "@/effect/promise"
import type { AuthenticatedUser } from "@/lib/auth-session"
import {
  subscribeRealtimeChanges,
  type RealtimeSourceEvent,
} from "@/lib/realtime-source.server"
import { getAppDirectoryHandler } from "@/server/app-access"
import {
  InstanceInventorySourceLive,
  readInstanceInventory,
} from "@/server/instance-inventory.server"
import {
  locateReadableInstance,
  observeApp,
} from "@/server/instance-reads.server"
import {
  databaseRpc,
  readManagedDatabaseDirectory,
  requiredRelay,
} from "@/server/managed-database-access"
import { readServerWorkspace } from "@/server/relay-snapshots.server"

// What an instance is doing, read again each time it may have changed, for
// the CLI's `kiln wait` and `kiln watch`. A game server's Relay pushes its
// changes, so one is read again when Hearth hears of one; an App, a
// database and a gateway are read from their Relay on demand, so they are
// read every few seconds, as their pages poll them.

/** The kinds a watch follows: each has one state of its own. */
export type WatchedLocation = InstanceLocation & {
  readonly kind: CliInstanceStatus["kind"]
}

export const isWatched = (
  target: InstanceLocation
): target is WatchedLocation =>
  target.kind === "server" ||
  target.kind === "app" ||
  target.kind === "database" ||
  target.kind === "gateway"

// How often what isn't pushed is read again, and how often a game server is
// read even without news of it, which also sees a lost permission.
const POLL_INTERVAL = "2 seconds"
const SERVER_RECHECK_INTERVAL = "15 seconds"
// A status that hasn't changed is sent again on the first read this long
// after the last, so the CLI can tell a quiet stream from a stalled one.
const HEARTBEAT_MS = 10_000
// One watch runs no longer than this; the CLI opens another, which
// authenticates its credential again.
const WATCH_LIFETIME = "5 minutes"

const unreachable = "Its Relay is unreachable"

const quiet = {
  desiredState: null,
  reason: null,
  startedAt: null,
  readyAt: null,
  deployment: null,
  containers: null,
}

/**
 * What one instance a person may read is doing now. One they may no longer
 * read is not found, as one that's gone. An App's or a database's name is
 * looked up once per watch, in `names`, rather than on every read.
 */
const readInstanceStatus = Effect.fn("Instances.status")(function* (
  user: AuthenticatedUser,
  id: string,
  names: Map<string, string>
) {
  const target = yield* locateReadableInstance(user, id)
  const notFound = new InstanceNotFoundError({ id })
  switch (target.kind) {
    case "server": {
      const workspace = yield* promiseEffect(() =>
        readServerWorkspace(user, id)
      )
      const server =
        workspace.status === "found" ? workspace.snapshot.instances[0] : null
      if (!server) return yield* notFound
      const connected = server.relayStatus === "connected"
      // One its Relay failed to create has failed for good, whatever it
      // was asked to do, and says why where its creation is kept.
      const creation =
        server.provisioning?.phase === "failed" ? server.provisioning : null
      return {
        ...quiet,
        kind: "server" as const,
        id,
        name: server.name,
        state: connected ? (creation ? "failed" : server.observedState) : null,
        desiredState: creation ? null : server.desiredState,
        reason: !connected
          ? unreachable
          : creation
            ? `Its Relay failed to create it${creation.error ? `: ${creation.error}` : ""}`
            : server.stateReason
              ? formatRelayInstanceStateReason(server.stateReason)
              : null,
        startedAt: lifecycleEventTime(server.lifecycle, "started"),
        readyAt: lifecycleEventTime(server.lifecycle, "ready"),
      } satisfies CliInstanceStatus
    }
    case "app": {
      const name =
        names.get(id) ??
        (yield* promiseEffect(() => getAppDirectoryHandler(user))).find(
          (row) => row.id === id
        )?.name
      if (name === undefined) return yield* notFound
      names.set(id, name)
      const { detail, relayApp: observed } = yield* observeApp(user, {
        id,
        relayId: target.relayId,
      })
      const relayApp = observed && "containers" in observed ? observed : null
      const state = detail && "value" in detail ? runtimeOf(detail) : null
      return {
        ...quiet,
        kind: "app" as const,
        id,
        name,
        state,
        reason: relayApp ? relayApp.status : unreachable,
        deployment: relayApp?.deployment
          ? {
              state: relayApp.deployment.state,
              startedAt: relayApp.deployment.startedAt,
              finishedAt: relayApp.deployment.finishedAt,
            }
          : null,
        containers: relayApp
          ? {
              total: relayApp.containers.length,
              running: relayApp.containers.filter(({ running }) => running)
                .length,
            }
          : null,
      } satisfies CliInstanceStatus
    }
    case "database": {
      const name =
        names.get(id) ??
        (yield* promiseEffect(() => readManagedDatabaseDirectory(user))).find(
          (row) => row.id === id
        )?.name
      if (name === undefined) return yield* notFound
      names.set(id, name)
      const [detail] = yield* readInstanceInventory(user, [
        {
          reference: { kind: "database", relayId: target.relayId, id },
          view: "detail",
        },
      ]).pipe(Effect.provide(InstanceInventorySourceLive))
      const relayDatabase =
        detail && "value" in detail && detail.value.kind === "database"
          ? detail.value.data
          : null
      return {
        ...quiet,
        kind: "database" as const,
        id,
        name,
        state: detail && "value" in detail ? runtimeOf(detail) : null,
        reason: relayDatabase ? relayDatabase.status : unreachable,
      } satisfies CliInstanceStatus
    }
    // Read from its own Relay alone, which the Relay calls a tunnel: one it
    // can't be asked of is unknown rather than gone.
    case "gateway": {
      const stacks = yield* promiseEffect(async () =>
        tunnelsSchema.parse(
          await databaseRpc(
            await requiredRelay(target.relayId),
            "tunnel.list",
            {},
            5_000
          )
        )
      ).pipe(Effect.option)
      if (Option.isNone(stacks)) {
        return {
          ...quiet,
          kind: "gateway" as const,
          id,
          name: id,
          state: null,
          reason: unreachable,
        } satisfies CliInstanceStatus
      }
      const gateway = stacks.value.find((candidate) => candidate.id === id)
      if (!gateway) return yield* notFound
      return {
        ...quiet,
        kind: "gateway" as const,
        id,
        name: gateway.name,
        state: gateway.observedState,
      } satisfies CliInstanceStatus
    }
    default:
      return yield* notFound
  }
})

const runtimeOf = (detail: {
  readonly value: { readonly observation: { readonly runtime: string | null } }
}) => detail.value.observation.runtime

// Whether Hearth heard something that may change a game server's status:
// its Relay's news of it, the Relay coming or going, or a change of
// someone's access.
const concernsServer =
  (target: WatchedLocation) => (event: RealtimeSourceEvent) => {
    switch (event.type) {
      case "relay.snapshot.delta":
        return (
          event.relayId === target.relayId &&
          (event.delta.deletedInstanceIds.includes(target.id) ||
            event.delta.instances.some(({ id }) => id === target.id))
        )
      case "instance.upsert":
        return (
          event.relayId === target.relayId && event.instance.id === target.id
        )
      case "instance.delete":
        return (
          event.relayId === target.relayId && event.instanceId === target.id
        )
      case "relay.snapshot.reset":
      case "relay.state":
        return event.relayId === target.relayId
      case "access.changed":
        return true
      default:
        return false
    }
  }

// Each time a game server may have changed, as Hearth hears of it.
const serverNews = (target: WatchedLocation) =>
  Stream.callback<void>(
    (queue) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const concerns = concernsServer(target)
          return subscribeRealtimeChanges((event) => {
            if (concerns(event)) Queue.offerUnsafe(queue, undefined)
          })
        }),
        (unsubscribe) => Effect.sync(unsubscribe)
      ),
    // Any number of changes meanwhile ask for one more read.
    { bufferSize: 1, strategy: "sliding" }
  )

/**
 * What a watched instance is doing: now, then each time that changes, and
 * the same again at least every 20 seconds while it doesn't. It ends when the
 * instance goes or the person may no longer read it, and after five
 * minutes; a read that fails meanwhile, such as while its Relay is away, is
 * skipped.
 */
export const watchInstanceStatus = Effect.fnUntraced(function* (
  user: AuthenticatedUser,
  target: WatchedLocation
) {
  // What its reads take, from the request that asked: the stream runs on
  // after the handler has answered.
  const context = yield* Effect.context<Database | InstanceDirectory>()
  const wakes =
    target.kind === "server"
      ? Stream.merge(serverNews(target), Stream.tick(SERVER_RECHECK_INTERVAL))
      : Stream.tick(POLL_INTERVAL)
  let last: string | null = null
  let sentAt = 0
  const names = new Map<string, string>()
  return wakes.pipe(
    Stream.mapEffect(() =>
      Effect.exit(readInstanceStatus(user, target.id, names)).pipe(
        Effect.flatMap((read) => decide(read))
      )
    ),
    Stream.takeWhile((step) => step._tag !== "Gone"),
    Stream.filter((step) => step._tag === "Send"),
    Stream.map((step) => step.status),
    Stream.interruptWhen(Effect.sleep(WATCH_LIFETIME)),
    Stream.provideContext(context)
  )

  function decide(
    read: Exit.Exit<CliInstanceStatus, unknown>
  ): Effect.Effect<Step> {
    return Effect.gen(function* () {
      if (Exit.isFailure(read)) {
        if (Cause.hasInterruptsOnly(read.cause)) {
          return yield* Effect.interrupt
        }
        if (Cause.squash(read.cause) instanceof InstanceNotFoundError) {
          return { _tag: "Gone" } as const
        }
        yield* Effect.logWarning(
          "An instance's status couldn't be read for a watch",
          read.cause
        )
        return { _tag: "Skip" } as const
      }
      const now = yield* Clock.currentTimeMillis
      const encoded = JSON.stringify(read.value)
      if (encoded === last && now - sentAt < HEARTBEAT_MS) {
        return { _tag: "Skip" } as const
      }
      last = encoded
      sentAt = now
      return { _tag: "Send", status: read.value } as const
    })
  }
})

type Step =
  | { readonly _tag: "Gone" }
  | { readonly _tag: "Skip" }
  | { readonly _tag: "Send"; readonly status: CliInstanceStatus }
