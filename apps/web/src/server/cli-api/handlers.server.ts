import {
  CliApi,
  CliInvalid,
  CliNotFound,
  appFileRootId,
  relaySubject,
  aNoun,
  instanceNouns,
  type CliLogEvent,
  type RelayConsoleResource,
  type RelayConsoleStreamEvent,
} from "@workspace/contracts"
import { Effect, Layer, Stream } from "effect"
import { HttpApiBuilder } from "effect/http-api"

import type { InstanceLocation } from "@/effect/instance-ids"
import { promiseEffect } from "@/effect/promise"
import { getActivityForUser } from "@/server/activity-data.server"
import { readBackupTargets } from "@/server/backup-targets.server"
import { getBackupRunsPageHandler } from "@/server/backups.server"
import {
  readConsoleHistory,
  readSftpConnection,
} from "@/server/game-server-reads.server"
import {
  locateReadableInstance,
  readInstanceInfo,
  readInstanceList,
} from "@/server/instance-reads.server"
import { openHearthRelayConsoleStream } from "@/server/relay-console-proxy"
import {
  readRelayDirectoryPage,
  readRelayFile,
  readRelayOverviews,
} from "@/server/relay-snapshots.server"
import type { Asker } from "@/operations/operation"

import { refusals } from "./errors.server"
import { cliPrincipal } from "./middleware.server"

// Each endpoint adapts the read or operation Hearth's pages use for the
// caller it authenticated: no permission check, Relay request or lane of
// its own (docs/cli-api.md).

const person = Effect.map(cliPrincipal, ({ user }) => user)

// The person, and how a Relay is told the CLI asked for them.
const asker = Effect.map(cliPrincipal, (principal): Asker => ({
  person: principal.user,
  subject: relaySubject(principal),
}))

const nounOf = (kind: InstanceLocation["kind"]) =>
  kind === "gateway" ? "gateway" : instanceNouns[kind]

// A verb this kind doesn't have, refused by name: the message is built from
// its noun as a sentence starts with it ("An App").
const lacks = (
  target: InstanceLocation,
  message: (subject: string) => string
) =>
  new CliInvalid({
    message: message(aNoun(nounOf(target.kind))),
    retryable: false,
  })

const located = (id: string) =>
  Effect.flatMap(person, (user) => locateReadableInstance(user, id))

const account = HttpApiBuilder.group(CliApi, "account", (handlers) =>
  handlers.handle("whoami", () =>
    Effect.map(cliPrincipal, ({ credentialId, mode, user }) => ({
      credential: { id: credentialId, mode },
      user: { email: user.email, id: user.id, name: user.name },
    }))
  )
)

type RelayOverview = Awaited<ReturnType<typeof readRelayOverviews>>[number]

const relaySummary = ({ node, relay, status }: RelayOverview) => ({
  id: relay.id,
  name: relay.name,
  status,
  version: node?.version ?? relay.nodeVersion,
  platform: node?.platform ?? relay.nodePlatform,
  arch: node?.arch ?? relay.nodeArch,
})

const relays = HttpApiBuilder.group(CliApi, "relays", (handlers) =>
  handlers
    .handle("list", () =>
      person.pipe(
        Effect.flatMap((user) => promiseEffect(() => readRelayOverviews(user))),
        Effect.map((overviews) => ({ relays: overviews.map(relaySummary) })),
        refusals
      )
    )
    .handle("info", ({ params }) =>
      Effect.gen(function* () {
        const user = yield* person
        const [overview] = yield* promiseEffect(() =>
          readRelayOverviews(user, params.relayId)
        )
        if (!overview) {
          return yield* new CliNotFound({
            message: "Relay not found.",
            retryable: false,
          })
        }
        const { node } = overview
        return {
          relay: relaySummary(overview),
          node: node
            ? {
                name: node.name,
                canProvisionServers: node.canProvisionInstances,
                cpuCores: node.cpu.cores,
                cpuLoadPercent: node.cpu.loadPercent,
                memory: {
                  totalBytes: node.memory.totalBytes,
                  usedBytes: node.memory.usedBytes,
                },
                storage: {
                  totalBytes: node.storage.totalBytes,
                  usedBytes: node.storage.usedBytes,
                },
                startedAt: node.startedAt,
                uptimeSeconds: node.uptimeSeconds,
              }
            : null,
        }
      }).pipe(refusals)
    )
)

const instances = HttpApiBuilder.group(CliApi, "instances", (handlers) =>
  handlers
    .handle("list", ({ query }) =>
      person.pipe(
        Effect.flatMap((user) =>
          readInstanceList(user, {
            ...(query.kind ? { kind: query.kind } : {}),
            ...(query.relay ? { relayId: query.relay } : {}),
          })
        ),
        Effect.map((rows) => ({ instances: rows })),
        refusals
      )
    )
    .handle("info", ({ params }) =>
      person.pipe(
        Effect.flatMap((user) => readInstanceInfo(user, params.id)),
        refusals
      )
    )
)

// Only a game server's files are served over SFTP.
const servers = HttpApiBuilder.group(CliApi, "servers", (handlers) =>
  handlers.handle("sftp", ({ params }) =>
    Effect.gen(function* () {
      const target = yield* located(params.id)
      if (target.kind !== "server") {
        return yield* lacks(
          target,
          (subject) => `${subject}'s files aren't served over SFTP`
        )
      }
      return yield* readSftpConnection(yield* asker, target)
    }).pipe(refusals)
  )
)

type RelayConsoleLine = Extract<
  RelayConsoleStreamEvent,
  { type: "line" }
>["line"]

const logLine = (line: RelayConsoleLine) => ({
  timestamp: line.timestamp,
  level: line.level,
  text: line.text,
})

type RelayLogEvent = Exclude<RelayConsoleStreamEvent, { type: "ready" }>

const logEvent = (event: RelayLogEvent): CliLogEvent =>
  event.type === "line"
    ? { type: "line", line: logLine(event.line) }
    : {
        type: event.type,
        lines: event.lines.map(logLine),
        truncated: event.truncated,
      }

// What follows each kind's log: a game server's console, an App's or a
// database's output, a gateway's as its Relay calls it, a tunnel.
const consoleResource = (
  target: InstanceLocation
): RelayConsoleResource | null => {
  switch (target.kind) {
    case "server":
      return { id: target.id, kind: "instance" }
    case "app":
    case "database":
      return { id: target.id, kind: target.kind }
    case "gateway":
      return { id: target.id, kind: "tunnel" }
    case "tunnel":
    case "relay":
      return null
  }
}

const logs = HttpApiBuilder.group(CliApi, "logs", (handlers) =>
  handlers
    .handle("history", ({ params, query }) =>
      Effect.gen(function* () {
        const target = yield* located(params.id)
        if (!consoleResource(target)) {
          return yield* lacks(
            target,
            (subject) => `${subject} has no log of its own; follow a gateway's`
          )
        }
        // Only a game server's Relay keeps a console history to read.
        if (target.kind !== "server") {
          return yield* lacks(
            target,
            (subject) =>
              `${subject}'s log has no history to read; follow it instead (--follow)`
          )
        }
        const history = yield* readConsoleHistory(
          yield* asker,
          target,
          query.limit
        )
        return {
          lines: history.lines.map(logLine),
          truncated: history.truncated,
        }
      }).pipe(refusals)
    )
    .handle("stream", ({ params }) =>
      Effect.gen(function* () {
        const target = yield* located(params.id)
        const resource = consoleResource(target)
        if (!resource || target.relayId === null) {
          return yield* lacks(
            target,
            (subject) => `${subject} has no log of its own; follow a gateway's`
          )
        }
        const relayId = target.relayId
        const principal = yield* cliPrincipal
        // The subscription belongs to the request: its scope closes it
        // however the request ends, the CLI hanging up included, whether
        // or not the answer was ever read.
        const iterator = yield* Effect.acquireRelease(
          Effect.sync(() => {
            const lifecycle = new AbortController()
            const events = openHearthRelayConsoleStream({
              credentialId: principal.credentialId,
              relayId,
              resource,
              signal: lifecycle.signal,
              user: principal.user,
            })
            return { events, lifecycle }
          }),
          ({ lifecycle }) => Effect.sync(() => lifecycle.abort())
        ).pipe(Effect.map(({ events }) => events))
        // Its first event comes once the Relay has let the caller in, so a
        // refusal is answered as one rather than ending the stream.
        const first = yield* promiseEffect(() => iterator.next())
        const rest: AsyncIterable<RelayConsoleStreamEvent> = {
          [Symbol.asyncIterator]: () => iterator,
        }
        return Stream.fromIterable(first.done ? [] : [first.value]).pipe(
          Stream.concat(Stream.fromAsyncIterable(rest, (cause) => cause)),
          // Its readiness says nothing the CLI shows.
          Stream.filter(
            (event): event is RelayLogEvent => event.type !== "ready"
          ),
          Stream.map(logEvent)
        )
      }).pipe(refusals)
    )
)

// Where each kind's files are, as file roots name them. A database has
// none to browse: its data is reached through its backups.
const fileRoot = (target: InstanceLocation) => {
  switch (target.kind) {
    case "server":
      return target.id
    case "app":
      return appFileRootId(target.id)
    default:
      return null
  }
}

const filesOf = (id: string) =>
  Effect.gen(function* () {
    const target = yield* located(id)
    if (target.kind === "database") {
      return yield* lacks(
        target,
        (subject) =>
          `${subject} has no files to browse; its data is reached through its backups`
      )
    }
    const root = fileRoot(target)
    if (!root || target.relayId === null) {
      return yield* lacks(
        target,
        (subject) => `${subject} has no files of its own`
      )
    }
    return { relayId: target.relayId, root }
  })

const files = HttpApiBuilder.group(CliApi, "files", (handlers) =>
  handlers
    .handle("list", ({ params, query }) =>
      Effect.gen(function* () {
        const { relayId, root } = yield* filesOf(params.id)
        const user = yield* person
        const page = yield* promiseEffect(() =>
          readRelayDirectoryPage(user, {
            ...(query.cursor ? { cursor: query.cursor } : {}),
            instanceId: root,
            path: query.path,
            relayId,
          })
        )
        return {
          path: page.directory,
          entries: page.entries,
          cursor: page.cursor,
        }
      }).pipe(refusals)
    )
    .handle("read", ({ params, query }) =>
      Effect.gen(function* () {
        const { relayId, root } = yield* filesOf(params.id)
        const user = yield* person
        const file = yield* promiseEffect(() =>
          readRelayFile(user, { instanceId: root, path: query.path, relayId })
        )
        return {
          path: file.path,
          content: file.content,
          encoding: file.encoding,
          size: file.size,
          modifiedAt: file.modifiedAt,
          readOnly: file.readOnly,
        }
      }).pipe(refusals)
    )
)

type BackupRun = Awaited<
  ReturnType<typeof getBackupRunsPageHandler>
>["items"][number]

const backupSummary = (backup: BackupRun) => ({
  id: backup.id,
  name: backup.name,
  status: backup.status,
  targetKind: backup.targetKind,
  targetId: backup.targetId,
  relayId: backup.relayId,
  artifactKind: backup.artifactKind,
  backupMode: backup.backupMode,
  bytes: backup.bytes,
  createdAt: backup.createdAt,
  completedAt: backup.completedAt,
  reason: backup.reason,
  destinations: [
    ...new Set(
      backup.artifacts.map(({ storageId }) =>
        storageId ? ("s3" as const) : ("local" as const)
      )
    ),
  ],
  taskKind: backup.taskKind,
  taskStatus: backup.taskStatus,
  taskError: backup.taskError,
})

const backups = HttpApiBuilder.group(CliApi, "backups", (handlers) =>
  handlers
    .handle("list", ({ query }) =>
      Effect.gen(function* () {
        const user = yield* person
        const found: Array<BackupRun> = []
        let cursor: string | null = null
        // The page reads 50 at a time, newest first.
        do {
          const page: Awaited<ReturnType<typeof getBackupRunsPageHandler>> =
            yield* Effect.tryPromise({
              try: (signal) =>
                getBackupRunsPageHandler(
                  user,
                  { cursor, direction: "desc", search: "", sort: "createdAt" },
                  signal
                ),
              catch: (cause) => cause,
            })
          found.push(...page.items)
          cursor = page.nextCursor
        } while (cursor !== null && found.length < query.limit)
        return { backups: found.slice(0, query.limit).map(backupSummary) }
      }).pipe(refusals)
    )
    .handle("targets", () =>
      person.pipe(
        Effect.flatMap(readBackupTargets),
        Effect.map((targets) => ({ targets })),
        refusals
      )
    )
)

const activity = HttpApiBuilder.group(CliApi, "activity", (handlers) =>
  handlers.handle("list", ({ query }) =>
    person.pipe(
      Effect.flatMap((user) =>
        promiseEffect(() => getActivityForUser(user, { limit: query.limit }))
      ),
      // Without the raw event, which is the Relay's own record.
      Effect.map(({ entries }) => ({
        entries: entries.slice(0, query.limit).map((entry) => ({
          id: entry.id,
          occurredAt: entry.occurredAt,
          label: entry.label,
          type: entry.type,
          source: entry.source,
          permission: entry.permission,
          actor: entry.actor,
          relay: { id: entry.relay.id, name: entry.relay.name },
          target: entry.target
            ? {
                id: entry.target.id,
                kind: entry.target.kind,
                name: entry.target.name,
              }
            : null,
        })),
      })),
      refusals
    )
  )
)

/** Every endpoint's handler. */
export const CliApiHandlersLive = Layer.mergeAll(
  account,
  relays,
  instances,
  servers,
  logs,
  files,
  backups,
  activity
)
