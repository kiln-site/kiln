import { createHash } from "node:crypto"

import {
  appIdFromFileRoot,
  appTailscaleMember,
  instanceKind,
  isRelayFileRoot,
  relayAuditRecordSchema,
  ResourceType,
} from "@workspace/contracts"
import type { RelayAuditRecord } from "@workspace/contracts"
import { Effect, Schema } from "effect"
import type { RowDataPacket } from "mysql2/promise"
import { z } from "zod"

import { recoverPromise } from "@/effect/promise"
import { runAppEffect } from "@/effect/runtime"
import {
  activityForOperation,
  describeConfiguration,
  activityLabelForAudit,
  activityPermissionForAudit,
  activitySourceForAudit,
  activityTypeForAudit,
  auditAppId,
  auditDatabaseId,
  auditInstanceId,
  auditUserId,
  isConfigurationAudit,
  scopeAllowsAudit,
} from "@/lib/activity"
import type {
  ActivityScope,
  ActivitySource,
  ActivityType,
} from "@/lib/activity"
import { isPlatformAdmin, listUserGrants } from "@/lib/access-control"
import { requireEligibleAccount } from "@/lib/account-policy"
import type {
  ActivityFilters,
  ActivityPageQuery,
  ActivityRange,
} from "@/lib/activity-query"
import type { AuthenticatedUser } from "@/lib/auth-session"
import { changeSummary } from "@/lib/configuration-history"
import { databasePool } from "@/lib/database"
import { databaseTable } from "@/lib/database-config"
import {
  findActivityRuns,
  listActivityAuditEvents,
  type ActivityAuditEvent,
  type AuditTarget,
} from "@/lib/hearth-audit.server"
import { grantHasPermission } from "@/lib/permissions"
import { listPersistedRelays, type PersistedRelay } from "@/lib/relay-registry"
import {
  decodeActivityCursor,
  encodeActivityCursor,
  type ActivityCursor,
} from "@/server/activity-cursor.server"

interface ResourceNameRow extends RowDataPacket {
  id: string
  name: string | null
  relay_id: string
}

interface UserRow extends RowDataPacket {
  email: string
  id: string
  name: string
}

// Who did what no person asked for.
const systemActor = { id: "system", name: "Kiln system" }

const pageSize = 50
// How much of each history a filtered page reads before it answers with what
// it found, and where to go on from.
const filteredReads = [500, 1_500]
const unfilteredReads = 4
// A Relay that's there answers within milliseconds, so one that takes this
// long doesn't hold up what the others have to show.
const relayAnswerMs = 2_000

/**
 * One page of the activity someone may see, newest first, and where the next
 * one starts. Every history is read back from there together: each Relay's
 * audit, Hearth's own records of the changes it owns on that Relay, and what
 * a copied server brought along from one the person can't see.
 *
 * A page is complete down to its end. A history that stopped short is only
 * known down to where it stopped, so what's older in the others waits until
 * it has been read as far. A page that found nothing it was asked for can
 * still have a next one.
 */
export async function getActivityPage(
  user: AuthenticatedUser,
  {
    cursor: encoded,
    limit = pageSize,
    ...filters
  }: ActivityPageQuery & { readonly limit?: number }
) {
  requireEligibleAccount(user)
  // Before anything is read, so everything up to then is on the page.
  const readAt = Date.now()
  const cursor = decodeActivityCursor(encoded)
  const relays = (await listPersistedRelays()).filter((relay) => relay.enabled)
  const relayById = new Map(relays.map((relay) => [relay.id, relay]))
  const scopes = await activityScopes(user, relays)
  const visibleRelays = relays.filter((relay) => scopes.has(relay.id))
  const [inherited, names] = await Promise.all([
    // A game server copied with its history includes what happened to the
    // server it came from until the copy finished. Whoever can see that
    // server sees those events as its, marked as the copy's history too;
    // whoever can see only the copy sees them as the copy's own. What
    // happens to the old server afterwards stays its own.
    listActivityLineage().then((lineage) =>
      inheritedActivity(lineage, (relayId, instanceId) => {
        const scope = scopes.get(relayId)
        return Boolean(
          scope && (scope.allInstances || scope.instanceIds.has(instanceId))
        )
      })
    ),
    listActivityNames(visibleRelays.map((relay) => relay.id)),
  ])
  const histories = activityHistories({
    filters,
    inherited,
    relayById,
    scopes,
    visibleRelays,
  }).map((history): HistoryRead => ({
    history,
    position: cursor ? historyStart(history.key, cursor) : undefined,
    records: [],
    state: "unread",
  }))
  const reader = await activityReader()
  reader.skipOutOfRange(histories)
  const people = new Map<string, UserRow>()
  const heirs = inheritedHeirs(inherited)

  const items: Array<ActivityEntry> = []
  const isFiltered = Object.entries(filters).some(
    ([name, value]) => name !== "from" && name !== "to" && Boolean(value)
  )
  let next: ActivityCursor | null = null
  for (let turn = 0; ; turn += 1) {
    await reader.readOn(
      histories,
      isFiltered ? filteredReads[turn]! : Math.min(limit + 10, 2_000)
    )
    // Known complete down to where the first of them stopped.
    const stopped = histories
      .flatMap(({ history, position, state }) =>
        (state === "open" || state === "interrupted") && position?.id
          ? [{ at: position.occurredAt, id: position.id, source: history.key }]
          : []
      )
      .sort(compareCursors)
      .at(0)
    const settled = histories
      .flatMap((read) => takeSettled(read, stopped))
      .sort((left, right) => compareCursors(left.cursor, right.cursor))
    const shown = settled.filter(
      ({ history, record }) => !reader.replaced(history.relay, record)
    )
    await loadPeople(
      people,
      shown.flatMap(({ record }) =>
        record.item.userId && record.item.userId !== user.id
          ? [record.item.userId]
          : []
      )
    )
    next = stopped ?? null
    for (const [index, { cursor: place, history, record }] of shown.entries()) {
      const entries = activityEntries({
        heirs,
        history,
        item: record.item,
        names,
        people,
        relayById,
        user,
      }).filter((entry) => activityMatches(entry, filters))
      items.push(...entries)
      if (items.length < limit) continue
      if (index < shown.length - 1 || stopped) next = place
      break
    }
    const isLastTurn =
      turn + 1 === (isFiltered ? filteredReads.length : unfilteredReads)
    const gaveUp = histories.some(({ state }) => state === "interrupted")
    if (items.length >= limit || !stopped || isLastTurn || gaveUp) break
  }

  const unread = histories.flatMap(({ history, state }) =>
    state === "unavailable" ? [history] : []
  )
  const away = new Set(unread.map(({ recordedBy }) => recordedBy))
  // A copy whose inherited history couldn't be read shows its Relay as
  // unavailable, as its own activity would.
  const unavailable = new Set(
    unread.flatMap(
      ({ copies, relay }) => copies?.map(({ relayId }) => relayId) ?? [relay.id]
    )
  )
  return {
    items,
    nextCursor: next && encodeActivityCursor(next),
    readAt,
    /** Every Relay it was read from, those of inherited histories included. */
    readFrom: [
      ...new Set([
        ...visibleRelays.map(({ id }) => id),
        ...histories.map(({ history }) => history.recordedBy),
      ]),
    ].map((id) => ({ id, unavailable: away.has(id) })),
    relays: visibleRelays.map((relay) => ({
      id: relay.id,
      name: relay.name,
      unavailable: unavailable.has(relay.id),
    })),
    /** Changes once what happened before may show that didn't, or no longer. */
    version: activityVersion(
      inherited,
      filters.q ? { names, relays: visibleRelays } : null
    ),
  }
}

export type ActivityPage = Awaited<ReturnType<typeof getActivityPage>>

/** The latest activity someone may see, on however many pages that is. */
export async function listLatestActivity(
  user: AuthenticatedUser,
  { limit, ...filters }: ActivityFilters & { readonly limit: number }
): Promise<Array<ActivityEntry>> {
  const items: Array<ActivityEntry> = []
  let cursor: string | null = null
  do {
    const page: ActivityPage = await getActivityPage(user, {
      ...filters,
      cursor,
      limit: limit - items.length,
    })
    items.push(...page.items)
    cursor = page.nextCursor
  } while (cursor !== null && items.length < limit)
  return items.slice(0, limit)
}

/** Who Activity can be narrowed to: the people behind what someone may see. */
export async function getActivityPeople(
  user: AuthenticatedUser,
  range: ActivityRange
): Promise<Array<{ id: string; name: string }>> {
  requireEligibleAccount(user)
  if (isPlatformAdmin(user)) {
    const [rows] = await databasePool.query<Array<UserRow>>(
      `SELECT id, name, email FROM ${databaseTable("user")}`
    )
    return [...rows, systemActor].map(({ id, name }) => ({ id, name }))
  }
  // Only people whose actions they can already see, the latest on each Relay
  // so a busy one can't crowd out another. The page adds whoever else is
  // behind what it has loaded.
  const relays = (await listPersistedRelays()).filter((relay) => relay.enabled)
  const scopes = await activityScopes(user, relays)
  const items = await Promise.all(
    [...scopes.keys()].map((relay) =>
      listLatestActivity(user, { ...range, limit: 1_000, relay })
    )
  )
  return [
    ...new Map(
      items.flat().map(({ actor: { id, name } }) => [id, { id, name }])
    ).values(),
  ]
}

type ActivityScopes = ReadonlyMap<
  string,
  ActivityScope & { readonly instanceIds: ReadonlySet<string> }
>

// What someone may see on each Relay.
async function activityScopes(
  user: AuthenticatedUser,
  relays: ReadonlyArray<PersistedRelay>
): Promise<ActivityScopes> {
  if (isPlatformAdmin(user)) {
    return new Map(
      relays.map((relay) => [
        relay.id,
        { allInstances: true, instanceIds: new Set(), relayAudit: true },
      ])
    )
  }
  const grants = await listUserGrants(user.id)
  return new Map(
    relays.flatMap((relay) => {
      const relayAudit = grants.some(
        (grant) =>
          grant.relayId === relay.id &&
          grant.resourceType === "relay" &&
          grantHasPermission(grant, "relay.audit.read")
      )
      const relayGrants = grants.filter(
        (grant) =>
          grant.relayId === relay.id &&
          grantHasPermission(grant, "instance.read")
      )
      const allInstances =
        relayAudit ||
        relayGrants.some((grant) => grant.resourceType === "relay")
      const instanceIds = new Set(
        relayGrants.flatMap((grant) =>
          grant.resourceType === "instance" ? [grant.resourceId] : []
        )
      )
      return allInstances || instanceIds.size > 0
        ? [[relay.id, { allInstances, instanceIds, relayAudit }] as const]
        : []
    })
  )
}

/**
 * One history a page reads back through: a Relay's audit, or Hearth's own
 * records of the changes it owns there. Its events are its Relay's, or those
 * of the copies that inherited them from a server the person can't see.
 */
interface ActivityHistory {
  /** Orders events of the same moment, the same way on every page. */
  readonly key: string
  readonly kind: "hearth" | "relay"
  readonly relay: PersistedRelay
  /** What the person knows its Relay by: its ID, if they can see it there. */
  readonly recordedBy: string
  readonly copies: ReadonlyArray<ActivityCopy> | null
  readonly from: number | undefined
  readonly to: number | undefined
  /** The only game servers it's read for, or everything the scope allows. */
  readonly instanceIds: ReadonlyArray<string> | null
  readonly scope: ActivityScope
}

type ActivityCopy = InheritedActivity["copies"][number]["copy"]

function activityHistories({
  filters,
  inherited,
  relayById,
  scopes,
  visibleRelays,
}: {
  filters: ActivityFilters
  inherited: ReadonlyMap<string, InheritedActivity>
  relayById: ReadonlyMap<string, PersistedRelay>
  scopes: ActivityScopes
  visibleRelays: ReadonlyArray<PersistedRelay>
}): Array<ActivityHistory> {
  const from = filters.from ? Date.parse(filters.from) : undefined
  const to = filters.to ? Date.parse(filters.to) : undefined
  const isWanted = (copy: ActivityCopy) =>
    (!filters.relay || copy.relayId === filters.relay) &&
    (!filters.server || copy.instanceId === filters.server)
  const both = (
    history: Omit<ActivityHistory, "key" | "kind" | "recordedBy">,
    key: string
  ) => {
    const { copies, relay } = history
    const recordedBy = copies ? hiddenRelayId(relay.id) : relay.id
    return (["hearth", "relay"] as const).map((kind) => ({
      ...history,
      key: `${key}/${kind}`,
      kind,
      recordedBy,
    }))
  }

  const ownHistories = visibleRelays.flatMap((relay) => {
    const scope = scopes.get(relay.id)
    if (!scope) return []
    const isRelayWanted = !filters.relay || relay.id === filters.relay
    if (!filters.server) {
      if (!isRelayWanted) return []
      const instanceIds = scope.allInstances ? null : [...scope.instanceIds]
      return both(
        { copies: null, from, instanceIds, relay, scope, to },
        relay.id
      )
    }
    // One server's own history, and that of servers here it was copied from,
    // which show as theirs.
    const instanceIds = [
      ...(isRelayWanted ? [filters.server] : []),
      ...[...inherited.values()].flatMap((source) =>
        source.visible &&
        source.relayId === relay.id &&
        source.copies.some(({ copy }) => isWanted(copy))
          ? [source.instanceId]
          : []
      ),
    ].filter((id) => scope.allInstances || scope.instanceIds.has(id))
    return instanceIds.length === 0
      ? []
      : both({ copies: null, from, instanceIds, relay, scope, to }, relay.id)
  })

  // A server someone can't see has its history, as its copies', asked for
  // apart: one per server and cutoff, so each copy's ends at its own.
  const inheritedHistories = [...inherited.values()].flatMap((source) => {
    const relay = relayById.get(source.relayId)
    if (source.visible || !relay) return []
    const cutoffs = new Map<number, Array<ActivityCopy>>()
    for (const { copy, until } of source.copies) {
      if (!isWanted(copy)) continue
      cutoffs.set(until, [...(cutoffs.get(until) ?? []), copy])
    }
    const scope = {
      allInstances: false,
      instanceIds: new Set([source.instanceId]),
      relayAudit: false,
    }
    return [...cutoffs].flatMap(([until, copies]) =>
      both(
        {
          copies,
          from,
          instanceIds: [source.instanceId],
          relay,
          scope,
          to: Math.min(to ?? until, until),
        },
        `${relay.id}/${source.instanceId}/${until}`
      )
    )
  })
  return [...ownHistories, ...inheritedHistories]
}

// Stands for the Relay of a server someone can't see, always the same one,
// without telling them which it is.
function hiddenRelayId(relayId: string): string {
  return createHash("sha256")
    .update(`hidden-relay:${relayId}`)
    .digest("base64url")
    .slice(0, 16)
}

interface HistoryRecord {
  readonly id: string
  readonly item: ActivityItem
  readonly occurredAt: number
  /** The Relay's record itself, which Hearth's may stand for. */
  readonly audit: RelayAuditRecord | null
}

interface HistoryRead {
  readonly history: ActivityHistory
  /** Where it goes on from: after this record, or before this time. */
  position:
    | { readonly id: string | null; readonly occurredAt: number }
    | undefined
  /** Read, and not yet known complete beside the others. */
  records: Array<HistoryRecord>
  /**
   * `ended` has nothing older. `unavailable` gave nothing, so the page does
   * without it; `interrupted` gave some, so the page ends where it stopped.
   */
  state: "ended" | "interrupted" | "open" | "unavailable" | "unread"
}

// Where one history goes on from a place in all of them.
function historyStart(
  key: string,
  cursor: ActivityCursor
): HistoryRead["position"] {
  if (key === cursor.source) return { id: cursor.id, occurredAt: cursor.at }
  // Its events of that same moment came before the cursor's, or come after.
  return {
    id: null,
    occurredAt: key < cursor.source ? cursor.at : cursor.at + 1,
  }
}

// Newest first, then by history. Places in the same history stay as read.
function compareCursors(left: ActivityCursor, right: ActivityCursor): number {
  if (left.at !== right.at) return right.at - left.at
  if (left.source === right.source) return 0
  return left.source < right.source ? -1 : 1
}

function takeSettled(read: HistoryRead, stopped: ActivityCursor | undefined) {
  const { history, records } = read
  const places = records.map((record) => ({
    cursor: { at: record.occurredAt, id: record.id, source: history.key },
    history,
    record,
  }))
  const end = stopped
    ? places.findIndex(({ cursor }) => compareCursors(cursor, stopped) > 0)
    : -1
  if (end === -1) {
    read.records = []
    return places
  }
  read.records = records.slice(end)
  return places.slice(0, end)
}

async function activityReader() {
  const { relayConnected, relayRpc } = await import("@/lib/relay-connection")
  // One request's time in all, connecting included.
  const budget = AbortSignal.timeout(10_000)

  // A change Hearth's record stands for is shown by it alone, wherever its
  // Relay's records of the requests its run sent fall: those name the run,
  // and are left out where they're about the same Relay and instance. The
  // runs looked up are those the records the person may see name, whatever
  // Activity names now, as they're read; Hearth's histories are read only
  // after, so a record of a run written meanwhile is in them, and the runs
  // they hold are matched too.
  const runs = new Map<
    string,
    { readonly relayId: string; readonly target: AuditTarget }
  >()
  const lookedUp = new Set<string>()
  const lookUpRuns = async (reads: ReadonlyArray<HistoryRead>) => {
    const ids = reads.flatMap(({ records }) =>
      records.flatMap(({ audit }) => {
        const runId = audit?.details.hearthOperationId
        return typeof runId === "string" && !lookedUp.has(runId) ? [runId] : []
      })
    )
    for (const id of ids) lookedUp.add(id)
    if (ids.length === 0) return
    const found = await runAppEffect(
      "activity.hearth.runs",
      findActivityRuns(ids)
    )
    for (const [id, run] of found) runs.set(id, run)
  }

  const keep = (
    read: HistoryRead,
    batch: ReadonlyArray<{ readonly id: string; readonly occurredAt: number }>,
    limit: number,
    records: ReadonlyArray<HistoryRecord>
  ) => {
    read.records.push(...records)
    const last = batch.at(-1)
    if (batch.length < limit || !last) read.state = "ended"
    else {
      read.position = { id: last.id, occurredAt: last.occurredAt }
      read.state = "open"
    }
  }

  const readRelay = async (read: HistoryRead, limit: number) => {
    const { from, instanceIds, relay, scope, to } = read.history
    const batch = await recoverPromise(
      () =>
        relayRpc(
          relay,
          "relay.audit.list",
          {
            ...(read.position ? { before: read.position } : {}),
            ...(from === undefined ? {} : { from }),
            // Kept from its pages, since they'd fill with what isn't shown.
            ...(instanceIds
              ? { instanceIds }
              : scope.relayAudit
                ? {}
                : { gameServersOnly: true }),
            limit,
            ...(to === undefined ? {} : { to }),
          },
          relayAnswerMs,
          undefined,
          AbortSignal.any([budget, AbortSignal.timeout(relayAnswerMs)])
        ).then((value) => z.array(relayAuditRecordSchema).parse(value)),
      () => null
    )
    if (!batch) return false
    keep(
      read,
      batch,
      limit,
      batch.flatMap((audit) => {
        if (!scopeAllowsAudit(scope, audit)) return []
        const { id, occurredAt } = audit
        return [{ audit, id, item: relayItem(audit), occurredAt }]
      })
    )
    return true
  }

  // A Relay's inherited histories are asked for one at a time, beside its
  // own. Once it fails, the rest are unavailable rather than waited for.
  const readRelays = async (
    reads: ReadonlyArray<HistoryRead>,
    limit: number
  ) => {
    const queues = new Map<string, Array<HistoryRead>>()
    for (const read of reads) {
      const { copies, relay } = read.history
      const queue = `${relay.id}/${copies ? "inherited" : "own"}`
      queues.set(queue, [...(queues.get(queue) ?? []), read])
    }
    await Promise.all(
      [...queues.values()].map(async (queue) => {
        let isReachable = true
        for (const read of queue) {
          isReachable &&= !budget.aborted && (await readRelay(read, limit))
          if (isReachable) continue
          read.state = read.state === "unread" ? "unavailable" : "interrupted"
        }
      })
    )
  }

  const readHearth = (reads: ReadonlyArray<HistoryRead>, limit: number) =>
    runAppEffect(
      "activity.hearth",
      Effect.forEach(
        reads,
        (read) => {
          const { from, instanceIds, relay, scope, to } = read.history
          return listActivityAuditEvents({
            before: read.position,
            from,
            limit,
            reach: instanceIds
              ? { ids: instanceIds, kind: "server" }
              : { kind: scope.relayAudit ? "relay" : "servers" },
            relayId: relay.id,
            to,
          }).pipe(
            Effect.map((events) => {
              for (const event of events) {
                if (!event.operationId) continue
                runs.set(event.operationId, {
                  relayId: event.relayId,
                  target: event.target,
                })
              }
              keep(
                read,
                events,
                limit,
                events.map((event) => ({
                  audit: null,
                  id: event.id,
                  item: hearthItem(event),
                  occurredAt: event.occurredAt,
                }))
              )
            })
          )
        },
        { concurrency: "unbounded", discard: true }
      )
    )

  return {
    // What's asked for can all be since a copy was made, so what it inherited
    // isn't read. A list that went without it still learns if it's back.
    skipOutOfRange: (reads: ReadonlyArray<HistoryRead>) => {
      for (const read of reads) {
        const { from, relay, to } = read.history
        if (from === undefined || to === undefined || from <= to) continue
        read.state = relayConnected(relay.id) ? "ended" : "unavailable"
      }
    },
    readOn: async (reads: ReadonlyArray<HistoryRead>, limit: number) => {
      const open = reads.filter(
        ({ state }) => state === "unread" || state === "open"
      )
      const relayReads = open.filter(({ history }) => history.kind === "relay")
      await readRelays(relayReads, limit)
      await lookUpRuns(relayReads)
      await readHearth(
        open.filter(({ history }) => history.kind === "hearth"),
        limit
      )
    },
    replaced: (relay: PersistedRelay, { audit }: HistoryRecord) => {
      const runId = audit?.details.hearthOperationId
      const run = typeof runId === "string" ? runs.get(runId) : undefined
      return Boolean(
        audit &&
        run &&
        run.relayId === relay.id &&
        sameTarget(audit, run.target)
      )
    },
  }
}

interface ActivityNames {
  readonly app: ReadonlyMap<string, string>
  readonly database: ReadonlyMap<string, string>
  readonly server: ReadonlyMap<string, string>
}

async function listActivityNames(
  relayIds: Array<string>
): Promise<ActivityNames> {
  const [app, database, server] = await Promise.all([
    listResourceNames("app", "app_id", "name", relayIds),
    listResourceNames("database", "database_id", "name", relayIds),
    listResourceNames(
      "instance",
      "instance_id",
      "COALESCE(display_name, source_name)",
      relayIds
    ),
  ])
  return { app, database, server }
}

// A copy that finishes brings its history along, and a search finds what
// happened by what it's named now.
function activityVersion(
  inherited: ReadonlyMap<string, InheritedActivity>,
  search: {
    readonly names: ActivityNames
    readonly relays: ReadonlyArray<PersistedRelay>
  } | null
): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        [...inherited],
        search && [
          search.relays.map(({ id, name }) => [id, name]),
          [...search.names.app],
          [...search.names.database],
          [...search.names.server],
        ],
      ])
    )
    .digest("base64url")
}

async function loadPeople(
  known: Map<string, UserRow>,
  ids: ReadonlyArray<string>
): Promise<void> {
  const missing = [...new Set(ids)].filter((id) => !known.has(id))
  if (missing.length === 0) return
  const [rows] = await databasePool.query<Array<UserRow>>(
    `SELECT id, name, email FROM ${databaseTable("user")} WHERE id IN (?)`,
    [missing]
  )
  for (const row of rows) known.set(row.id, row)
}

type ActivityHeirs = ReadonlyMap<string, InheritedActivity["copies"]>

// The copies of servers someone can see, whose events show once, as the
// server's own, with each copy they're history of.
function inheritedHeirs(
  inherited: ReadonlyMap<string, InheritedActivity>
): ActivityHeirs {
  return new Map(
    [...inherited].flatMap(([key, { copies, visible }]) =>
      visible ? [[key, copies] as const] : []
    )
  )
}

interface ActivityEntryContext {
  readonly heirs: ActivityHeirs
  readonly history: ActivityHistory
  readonly item: ActivityItem
  readonly names: ActivityNames
  readonly people: ReadonlyMap<string, UserRow>
  readonly relayById: ReadonlyMap<string, PersistedRelay>
  readonly user: AuthenticatedUser
}

// An event as it's shown: once as its own, or once for each copy it's the
// history of, as that copy's.
function activityEntries(context: ActivityEntryContext) {
  const { heirs, history, item, names, people, relayById, user } = context
  const actorId = item.userId
  const actor =
    actorId === user.id ? user : actorId ? people.get(actorId) : undefined
  const base = {
    actor: actorId
      ? {
          email: actor?.email ?? null,
          id: actorId,
          name: actor?.name ?? "Former user",
        }
      : { email: null, ...systemActor },
    // Kept beside the target: connecting a database to a game server
    // targets the server but belongs in the database's activity too.
    databaseId: item.databaseId,
    label: item.label,
    configuration: item.configuration,
    recordedBy: history.recordedBy,
    summary: item.summary ?? null,
    occurredAt: item.occurredAt,
    permission: item.permission,
    rawEvent: item.rawEvent,
    source: item.source,
    type: item.type,
  }
  const id = `${history.recordedBy}:${item.key}`
  if (!history.copies) {
    const copies = item.instanceId
      ? heirs.get(instanceKey(history.relay.id, item.instanceId))
      : undefined
    return [
      {
        ...base,
        id,
        // The copies this event is history of, besides its own server.
        inheritedBy: (copies ?? []).flatMap(({ copy, until }) =>
          item.occurredAt <= until ? [copy] : []
        ),
        revision: item.revision ?? null,
        relay: { id: history.relay.id, name: history.relay.name },
        target: activityTarget(names, history.relay.id, item),
      },
    ]
  }
  return history.copies.map((copy) => {
    const relay = relayById.get(copy.relayId) ?? history.relay
    return {
      ...base,
      id: `${id}:${copy.relayId}:${copy.instanceId}`,
      inheritedBy: [],
      revision: null,
      relay: { id: relay.id, name: relay.name },
      target: {
        id: copy.instanceId,
        kind: "server" as const,
        name:
          names.server.get(instanceKey(copy.relayId, copy.instanceId)) ??
          `Server ${copy.instanceId}`,
      },
    }
  })
}

export type ActivityEntry = ReturnType<typeof activityEntries>[number]

// What an event acted on. Apps and Relays can take a game server's place:
// an app runs as a Relay instance, its files are `app:<id>`, and its
// Tailscale members `app:<id>:<service>`; a Relay's host files are
// `relay:<id>`. A game server wins over a database it was linked to.
function activityTarget(
  names: ActivityNames,
  relayId: string,
  item: ActivityItem
) {
  const recordedId = item.instanceId
  const instanceAppId = recordedId
    ? (appIdFromFileRoot(recordedId) ??
      appTailscaleMember(recordedId)?.appId ??
      (names.app.has(instanceKey(relayId, recordedId)) ? recordedId : null))
    : null
  const instanceId =
    recordedId && !instanceAppId && !isRelayFileRoot(recordedId)
      ? recordedId
      : null
  const appId = item.appId ?? instanceAppId
  if (appId) {
    return {
      id: appId,
      kind: "app" as const,
      name: names.app.get(instanceKey(relayId, appId)) ?? `App ${appId}`,
    }
  }
  if (instanceId) {
    return {
      id: instanceId,
      kind: "server" as const,
      name:
        names.server.get(instanceKey(relayId, instanceId)) ??
        `Server ${instanceId}`,
    }
  }
  const { databaseId } = item
  if (databaseId) {
    return {
      id: databaseId,
      kind: "database" as const,
      name:
        names.database.get(instanceKey(relayId, databaseId)) ??
        `Database ${databaseId}`,
    }
  }
  return null
}

// Its time range is part of what each history is read for.
function activityMatches(
  entry: ActivityEntry,
  filters: ActivityFilters
): boolean {
  const { target } = entry
  if (filters.configuration && !entry.configuration) return false
  if (filters.type && entry.type !== filters.type) return false
  if (filters.user && entry.actor.id !== filters.user) return false
  if (filters.source && entry.source !== filters.source) return false
  // A server's activity includes the history it was copied with, which
  // happened to the server it came from, maybe on another Relay.
  const isInherited =
    filters.server !== undefined &&
    entry.inheritedBy.some(
      (copy) =>
        copy.instanceId === filters.server &&
        (!filters.relay || copy.relayId === filters.relay)
    )
  const isTarget = (kind: NonNullable<typeof target>["kind"], id: string) =>
    target?.kind === kind && target.id === id
  if (!isInherited) {
    if (filters.relay && entry.relay.id !== filters.relay) return false
    if (filters.server && !isTarget("server", filters.server)) return false
  }
  if (filters.app && !isTarget("app", filters.app)) return false
  if (filters.database && entry.databaseId !== filters.database) return false
  // The Relay kind is activity on the Relay itself, not on an instance.
  if (filters.scope === "relay" && target !== null) return false
  if (filters.scope === "database" && entry.databaseId === null) return false
  if (
    (filters.scope === "app" || filters.scope === "server") &&
    target?.kind !== filters.scope
  ) {
    return false
  }
  return (
    !filters.q || activitySearchText(entry).includes(filters.q.toLowerCase())
  )
}

function activitySearchText(entry: ActivityEntry): string {
  return [
    entry.label,
    entry.summary,
    entry.revision && changeSummary(entry.revision.changes),
    entry.rawEvent,
    entry.actor.name,
    entry.actor.email,
    entry.relay.name,
    entry.target?.name,
    entry.target?.id,
    entry.permission,
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase()
}

interface LineageRow extends RowDataPacket {
  destination_instance_id: string
  destination_relay_id: string
  finished_at: number | string
  source_instance_id: string
  source_relay_id: string
}

/**
 * One thing Activity shows, from either source: a Relay's audit record, or
 * Hearth's of a change it owns (`activityForOperation`).
 */
interface ActivityItem {
  readonly configuration: boolean
  readonly summary?: string
  readonly revision?: ActivityAuditEvent["revision"]
  /** Unique on its Relay: a Relay record's ID, or `hearth:` and Hearth's. */
  readonly key: string
  readonly occurredAt: number
  /** A game server or a file root, as a Relay's records name them. */
  readonly instanceId: string | null
  readonly appId: string | null
  readonly databaseId: string | null
  readonly userId: string | null
  readonly source: ActivitySource
  readonly label: string
  readonly type: ActivityType
  readonly permission: string | null
  readonly rawEvent: string
}

function relayItem(record: RelayAuditRecord): ActivityItem {
  return {
    key: record.id,
    configuration: isConfigurationAudit(record),
    occurredAt: record.occurredAt,
    instanceId: auditInstanceId(record),
    appId: auditAppId(record),
    databaseId: auditDatabaseId(record),
    userId: auditUserId(record),
    source: activitySourceForAudit(record),
    label: activityLabelForAudit(record),
    type: activityTypeForAudit(record),
    permission: activityPermissionForAudit(record),
    rawEvent: record.event,
  }
}

// Whether a Relay's record is about the instance Hearth's record is.
function sameTarget(record: RelayAuditRecord, target: AuditTarget): boolean {
  if (target.kind === "relay")
    return (
      record.event === "relay.renamed" ||
      record.details.operation === "relay.rename"
    )
  if (!Schema.is(ResourceType)(target.kind)) return false
  const kind = instanceKind(target.kind)
  const id =
    kind === "server"
      ? auditInstanceId(record)
      : kind === "app"
        ? auditAppId(record)
        : auditDatabaseId(record)
  return id === target.id
}

// Its target as the Relay's records of the requests it sent name it, at
// when its operation ended, whatever range it's read in. It names no
// permission a Relay checked: Hearth checked who may.
function hearthItem(event: ActivityAuditEvent): ActivityItem {
  const kind = Schema.is(ResourceType)(event.target.kind)
    ? instanceKind(event.target.kind)
    : null
  const shown = activityForOperation(event.action, kind ?? "server")
  const summary = event.summary ? describeConfiguration(event.summary) : ""
  return {
    revision: event.revision,
    configuration: shown.configuration,
    key: `hearth:${event.id}`,
    occurredAt: event.occurredAt,
    instanceId: kind === "server" ? event.target.id : null,
    appId: kind === "app" ? event.target.id : null,
    databaseId: kind === "database" ? event.target.id : null,
    userId: event.actor.userId,
    source: event.actor.kind === "cli" ? "cli" : "web",
    label: shown.label,
    summary,
    type: shown.type,
    permission: null,
    rawEvent: event.action,
  }
}

interface InheritedActivity {
  readonly instanceId: string
  readonly relayId: string
  /** Whether the person can see this server itself. */
  readonly visible: boolean
  /** The copies its events show as, each up to when it was made. */
  readonly copies: ReadonlyArray<{
    readonly copy: { readonly instanceId: string; readonly relayId: string }
    readonly until: number
  }>
}

// Servers copied with their history, from the server each came from. Only
// a game server's copy carries its history.
async function listActivityLineage(): Promise<Array<LineageRow>> {
  const [rows] = await databasePool.query<Array<LineageRow>>(
    `SELECT source_relay_id, source_id AS source_instance_id,
            destination_relay_id, destination_id AS destination_instance_id,
            finished_at
       FROM ${databaseTable("resource_migration")}
      WHERE kind = 'instance' AND state = 'completed'
        AND finished_at IS NOT NULL
        AND JSON_UNQUOTE(JSON_EXTRACT(options, '$.keepActivity')) = 'true'
      ORDER BY finished_at, id`
  )
  return rows
}

// The servers whose history someone sees through copies they can see,
// keyed by server, with each such copy: up to when it finished, or the
// earliest such time along a copy of a copy. Whether they can see the
// server itself decides whose events they're shown as.
function inheritedActivity(
  lineage: ReadonlyArray<LineageRow>,
  canSee: (relayId: string, instanceId: string) => boolean
): Map<string, InheritedActivity> {
  const sources = new Map(
    lineage.map((row) => [
      instanceKey(row.destination_relay_id, row.destination_instance_id),
      {
        instanceId: row.source_instance_id,
        relayId: row.source_relay_id,
        until: Number(row.finished_at),
      },
    ])
  )
  const inherited = new Map<string, InheritedActivity>()
  for (const row of lineage) {
    const copy = {
      instanceId: row.destination_instance_id,
      relayId: row.destination_relay_id,
    }
    if (!canSee(copy.relayId, copy.instanceId)) continue
    let current = copy
    let until = Number.POSITIVE_INFINITY
    const seen = new Set<string>()
    while (true) {
      const key = instanceKey(current.relayId, current.instanceId)
      const source = sources.get(key)
      if (!source || seen.has(key)) break
      seen.add(key)
      until = Math.min(until, source.until)
      const sourceKey = instanceKey(source.relayId, source.instanceId)
      const known = inherited.get(sourceKey)
      inherited.set(sourceKey, {
        copies: [...(known?.copies ?? []), { copy, until }],
        instanceId: source.instanceId,
        relayId: source.relayId,
        visible: canSee(source.relayId, source.instanceId),
      })
      current = source
    }
  }
  return inherited
}

async function listResourceNames(
  table: "app" | "database" | "instance",
  id: string,
  name: string,
  relayIds: Array<string>
): Promise<ReadonlyMap<string, string>> {
  if (relayIds.length === 0) return new Map()
  const [rows] = await databasePool.query<Array<ResourceNameRow>>(
    `SELECT relay_id, ${id} AS id, ${name} AS name
       FROM ${databaseTable(table)}
      WHERE relay_id IN (?)
      ORDER BY relay_id, ${id}`,
    [relayIds]
  )
  return new Map(
    rows.flatMap((row) =>
      row.name === null ? [] : [[instanceKey(row.relay_id, row.id), row.name]]
    )
  )
}

function instanceKey(relayId: string, instanceId: string): string {
  return `${relayId}:${instanceId}`
}
