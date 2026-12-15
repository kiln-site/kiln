import {
  appIdFromFileRoot,
  appTailscaleMember,
  instanceKind,
  isRelayFileRoot,
  relayAuditRecordSchema,
  relayIdSchema,
  relaySnapshotSchema,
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
import type { AuthenticatedUser } from "@/lib/auth-session"
import { databasePool } from "@/lib/database"
import { databaseTable } from "@/lib/database-config"
import {
  findActivityRuns,
  listActivityAuditEvents,
  type ActivityAuditEvent,
  type ActivityAuditQuery,
  type AuditTarget,
} from "@/lib/hearth-audit.server"
import { grantHasPermission } from "@/lib/permissions"
import { listPersistedRelays, type PersistedRelay } from "@/lib/relay-registry"

interface InstanceRow extends RowDataPacket {
  display_name: string | null
  instance_id: string
  relay_id: string
}

interface ActivityInstance {
  displayName: string | null
  instanceId: string
  relayId: string
}

interface ResourceNameRow extends RowDataPacket {
  id: string
  name: string
  relay_id: string
}

interface UserRow extends RowDataPacket {
  email: string
  id: string
  name: string
}

const systemActorId = "system"

export async function getActivityForUser(
  user: AuthenticatedUser,
  data: { from?: string; limit?: number; to?: string }
) {
  requireEligibleAccount(user)
  const relays = (await listPersistedRelays()).filter((relay) => relay.enabled)
  const platformAdmin = isPlatformAdmin(user)
  const grants = platformAdmin ? [] : await listUserGrants(user.id)
  const scopes = new Map<string, ActivityScope & { instanceIds: Set<string> }>()

  for (const relay of relays) {
    if (platformAdmin) {
      scopes.set(relay.id, {
        relayAudit: true,
        allInstances: true,
        instanceIds: new Set(),
      })
      continue
    }
    const relayAudit = grants.some(
      (grant) =>
        grant.relayId === relay.id &&
        grant.resourceType === "relay" &&
        grantHasPermission(grant, "relay.audit.read")
    )
    const relayGrants = grants.filter(
      (grant) =>
        grant.relayId === relay.id && grantHasPermission(grant, "instance.read")
    )
    const allInstances =
      relayAudit || relayGrants.some((grant) => grant.resourceType === "relay")
    const instanceIds = new Set(
      relayGrants.flatMap((grant) =>
        grant.resourceType === "instance" ? [grant.resourceId] : []
      )
    )
    if (allInstances || instanceIds.size > 0) {
      scopes.set(relay.id, { relayAudit, allInstances, instanceIds })
    }
  }

  // A game server copied with its history includes what happened to the
  // server it came from until the copy finished. Whoever can see that server
  // sees those events as its, marked as the copy's history too; whoever can
  // see only the copy sees them as the copy's own. What happens to the old
  // server afterwards stays its own.
  const inherited = inheritedActivity(
    await listActivityLineage(),
    (relayId, instanceId) => {
      const scope = scopes.get(relayId)
      return Boolean(
        scope && (scope.allInstances || scope.instanceIds.has(instanceId))
      )
    }
  )

  const visibleRelays = relays.filter((relay) => scopes.has(relay.id))
  const baseQuery = {
    ...(data.from ? { from: Date.parse(data.from) } : {}),
    limit: Math.min(Math.max(data.limit ?? 2_000, 1), 2_000),
    ...(data.to ? { to: Date.parse(data.to) } : {}),
  }
  const { relayRpc } = await import("@/lib/relay-connection")
  const listAudits = (
    relay: PersistedRelay,
    query: object,
    signal?: AbortSignal
  ) =>
    relayRpc(relay, "relay.audit.list", query, 10_000, undefined, signal).then(
      (value) => z.array(relayAuditRecordSchema).parse(value)
    )
  const relayById = new Map(relays.map((relay) => [relay.id, relay]))
  // A server someone can't see has its history, as its copies', asked for
  // apart: one query per server and cutoff, so each copy's history is asked
  // for up to its own cutoff and later activity can't crowd it out. A
  // Relay's are asked one at a time, beside its other requests. A server
  // they can see needs none, its events being in its Relay's answer.
  const inheritedQueries = new Map<
    string,
    Map<
      string,
      {
        copies: Array<InheritedActivity["copies"][number]>
        instanceId: string
        until: number
      }
    >
  >()
  for (const source of inherited.values()) {
    if (source.visible || !relayById.has(source.relayId)) continue
    const queries = inheritedQueries.get(source.relayId) ?? new Map()
    for (const copy of source.copies) {
      const key = `${source.instanceId}:${copy.until}`
      const query = queries.get(key)
      if (query) query.copies.push(copy)
      else {
        queries.set(key, {
          copies: [copy],
          instanceId: source.instanceId,
          until: copy.until,
        })
      }
    }
    inheritedQueries.set(source.relayId, queries)
  }
  // Hearth's own records of the changes it owns, read as each Relay's
  // audit is: what the person may see on each Relay, in the same range and
  // up to the same limit, and the history a copy they can see carries of a
  // server they can't, one server and cutoff at a time.
  const hearthReach = (relayId: string): ActivityAuditQuery["reach"] => {
    const scope = scopes.get(relayId)
    if (scope?.relayAudit) return { kind: "relay" }
    if (scope?.allInstances) return { kind: "servers" }
    return { kind: "server", ids: [...(scope?.instanceIds ?? [])] }
  }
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
  const lookUpRuns = async (records: ReadonlyArray<RelayAuditRecord>) => {
    const ids = records.flatMap((record) => {
      const runId = record.details.hearthOperationId
      return typeof runId === "string" && !lookedUp.has(runId) ? [runId] : []
    })
    for (const id of ids) lookedUp.add(id)
    if (ids.length === 0) return
    const found = await runAppEffect(
      "activity.hearth.runs",
      findActivityRuns(ids)
    )
    for (const [id, run] of found) runs.set(id, run)
  }
  const replaced = (relay: PersistedRelay, record: RelayAuditRecord) => {
    const runId = record.details.hearthOperationId
    const run = typeof runId === "string" ? runs.get(runId) : undefined
    return Boolean(
      run && run.relayId === relay.id && sameTarget(record, run.target)
    )
  }
  // A Relay's audit newest first up to the limit, of what the person is
  // shown of it (`shows`). What Hearth's records stand for takes none of the
  // limit: a full page some of which they replace is followed by a few
  // more, from where it stopped, for as many as they replaced. Where it
  // still stopped short, nothing older is known complete (`cut`). Within
  // the time it's given (`budget`): a page after the first that fails or
  // runs out of it leaves what was read, cut where it stopped.
  const readRelayAudit = async (
    relay: PersistedRelay,
    query: {
      readonly instanceIds?: ReadonlyArray<string>
      readonly limit: number
      readonly to?: number
    },
    shows: (record: RelayAuditRecord) => boolean,
    budget: AbortSignal
  ) => {
    const records: Array<RelayAuditRecord> = []
    const seen = new Set<string>()
    let page = query
    let cut: number | null = null
    for (let turn = 0; turn < 4; turn += 1) {
      const read = () => listAudits(relay, page, budget)
      const batch =
        turn === 0 ? await read() : await recoverPromise(read, () => null)
      if (!batch) break
      const fresh = batch.filter((record) => !seen.has(record.id))
      for (const record of fresh) seen.add(record.id)
      records.push(...fresh)
      const last = batch.at(-1)
      if (batch.length < page.limit || !last) {
        cut = null
        break
      }
      cut = last.occurredAt
      const shown = fresh.filter(shows)
      await lookUpRuns(shown)
      const standIns = shown.filter((record) => replaced(relay, record)).length
      if (standIns === 0) break
      // From where it stopped, which it asks for again: those it has.
      const repeated = batch.filter(
        (record) => record.occurredAt === last.occurredAt
      ).length
      page = {
        ...query,
        limit: Math.min(standIns + repeated, 2_000),
        to: last.occurredAt,
      }
    }
    return { cut, records }
  }
  const [results, inheritedResults] = await Promise.all([
    Promise.all(
      visibleRelays.map(async (relay) => {
        const scope = scopes.get(relay.id)
        const query =
          scope?.allInstances === false
            ? { ...baseQuery, instanceIds: [...scope.instanceIds] }
            : baseQuery
        const [auditResult, snapshotResult] = await Promise.allSettled([
          readRelayAudit(
            relay,
            query,
            (record) => Boolean(scope && scopeAllowsAudit(scope, record)),
            AbortSignal.timeout(10_000)
          ),
          relayRpc(relay, "relay.snapshot", {}, 5_000).then((value) =>
            relaySnapshotSchema.parse(value)
          ),
        ])
        return { auditResult, relay, snapshotResult }
      })
    ),
    Promise.all(
      [...inheritedQueries].map(async ([relayId, queries]) => {
        const relay = relayById.get(relayId)
        const answered: Array<{
          copies: Array<InheritedActivity["copies"][number]>
          cut: number | null
          instanceId: string
          records: Array<RelayAuditRecord> | null
          relay: PersistedRelay
          until: number
        }> = []
        if (!relay) return answered
        // Within one request's time in all, connecting included: once a
        // Relay fails or the time is up, the rest count as unavailable
        // rather than holding up the whole answer.
        const budget = AbortSignal.timeout(10_000)
        let reachable = true
        for (const query of queries.values()) {
          const [read] =
            reachable && !budget.aborted
              ? await Promise.allSettled([
                  readRelayAudit(
                    relay,
                    {
                      ...baseQuery,
                      instanceIds: [query.instanceId],
                      to: Math.min(baseQuery.to ?? query.until, query.until),
                    },
                    (record) => auditInstanceId(record) === query.instanceId,
                    budget
                  ),
                ])
              : [null]
          if (read?.status !== "fulfilled") reachable = false
          answered.push({
            copies: query.copies,
            cut: read?.status === "fulfilled" ? read.value.cut : null,
            instanceId: query.instanceId,
            records: read?.status === "fulfilled" ? read.value.records : null,
            relay,
            until: query.until,
          })
        }
        return answered
      })
    ).then((answers) => answers.flat()),
  ])
  const available = results.flatMap((result) =>
    result.auditResult.status === "fulfilled"
      ? [{ ...result.auditResult.value, relay: result.relay }]
      : []
  )
  // A copy whose inherited history couldn't be read shows its Relay as
  // unavailable, as its own activity would.
  const unavailableRelayIds = new Set([
    ...results.flatMap((result) =>
      result.auditResult.status === "rejected" ? [result.relay.id] : []
    ),
    ...inheritedResults.flatMap((result) =>
      result.records === null
        ? result.copies.map((copy) => copy.copy.relayId)
        : []
    ),
  ])
  const snapshotInstances: Array<ActivityInstance> = results.flatMap(
    ({ relay, snapshotResult }) =>
      snapshotResult.status === "fulfilled"
        ? snapshotResult.value.instances.map((instance) => ({
            displayName: instance.name,
            instanceId: instance.id,
            relayId: relay.id,
          }))
        : []
  )

  const visibleRelayRecords = available.map(({ records, relay }) => {
    const scope = scopes.get(relay.id)
    return {
      records: scope
        ? records.filter((record) => scopeAllowsAudit(scope, record))
        : [],
      relay,
    }
  })
  const inheritedRelayRecords = inheritedResults.map((result) => ({
    ...result,
    shown: (result.records ?? []).filter(
      (record) => auditInstanceId(record) === result.instanceId
    ),
  }))
  await lookUpRuns([
    ...visibleRelayRecords.flatMap(({ records }) => records),
    ...inheritedRelayRecords.flatMap(({ shown }) => shown),
  ])
  const [hearthEvents, inheritedHearthEvents] = await Promise.all([
    runAppEffect(
      "activity.hearth",
      Effect.forEach(
        visibleRelays,
        (relay) =>
          listActivityAuditEvents({
            ...baseQuery,
            reach: hearthReach(relay.id),
            relayId: relay.id,
          }).pipe(Effect.map((events) => ({ events, relay }))),
        { concurrency: "unbounded" }
      )
    ),
    runAppEffect(
      "activity.hearth.inherited",
      Effect.forEach(
        [...inheritedQueries].flatMap(([relayId, queries]) =>
          [...queries.values()].map((query) => ({ query, relayId }))
        ),
        ({ query, relayId }) =>
          listActivityAuditEvents({
            ...baseQuery,
            reach: { kind: "server", ids: [query.instanceId] },
            relayId,
            to: Math.min(baseQuery.to ?? query.until, query.until),
          }).pipe(Effect.map((events) => ({ events, query, relayId }))),
        { concurrency: "unbounded" }
      )
    ),
  ])
  for (const { events } of [...hearthEvents, ...inheritedHearthEvents]) {
    for (const event of events) {
      if (event.operationId) {
        runs.set(event.operationId, {
          relayId: event.relayId,
          target: event.target,
        })
      }
    }
  }
  const fromRelay = (
    relay: PersistedRelay,
    records: ReadonlyArray<RelayAuditRecord>
  ) => records.filter((record) => !replaced(relay, record)).map(relayItem)

  // Each source is read newest first up to the limit, a Relay's and each
  // copy's history apart, so where one was cut short what's older than
  // where it stopped is left out of the other too: what's shown of each
  // is everything since then, with no gap.
  const oldest = (
    items: ReadonlyArray<{ readonly occurredAt: number }>
  ): number | null =>
    items.length >= baseQuery.limit ? (items.at(-1)?.occurredAt ?? null) : null
  const since = (...cuts: Array<number | null | undefined>) =>
    Math.max(...cuts.map((cut) => cut ?? Number.NEGATIVE_INFINITY))
  const relayCuts = new Map(available.map(({ cut, relay }) => [relay.id, cut]))
  const hearthCuts = new Map(
    hearthEvents.map(({ events, relay }) => [relay.id, oldest(events)])
  )
  const cutRelayIds = new Set(
    visibleRelays.flatMap((relay) =>
      since(relayCuts.get(relay.id), hearthCuts.get(relay.id)) >
      Number.NEGATIVE_INFINITY
        ? [relay.id]
        : []
    )
  )

  const visibleAudits: Array<VisibleAudit> = [
    ...visibleRelayRecords.flatMap(({ records, relay }) =>
      fromRelay(relay, records)
        .filter(
          (item) =>
            item.occurredAt >=
            since(relayCuts.get(relay.id), hearthCuts.get(relay.id))
        )
        .map((item) => ({ copy: null, heirs: [], item, relay }))
    ),
    ...hearthEvents.flatMap(({ events, relay }) =>
      events
        .map(hearthItem)
        .filter(
          (item) =>
            item.occurredAt >=
            since(relayCuts.get(relay.id), hearthCuts.get(relay.id))
        )
        .map((item) => ({ copy: null, heirs: [], item, relay }))
    ),
  ]
  // An event of a server someone can see is shown once, as its, with each
  // copy it's history of.
  const audits = new Map<string, Array<VisibleAudit>>()
  for (const audit of visibleAudits) {
    const instanceId = audit.item.instanceId
    if (!instanceId) continue
    const key = instanceKey(audit.relay.id, instanceId)
    const known = audits.get(key)
    if (known) known.push(audit)
    else audits.set(key, [audit])
  }
  for (const source of inherited.values()) {
    if (!source.visible) continue
    for (const audit of audits.get(
      instanceKey(source.relayId, source.instanceId)
    ) ?? []) {
      for (const copy of source.copies) {
        if (audit.item.occurredAt <= copy.until) audit.heirs.push(copy.copy)
      }
    }
  }
  // One of a server they can't see is shown once for each copy, as its,
  // each server and cutoff's two sources cut where either stopped.
  const inheritedHearth = new Map(
    inheritedHearthEvents.map(({ events, query, relayId }) => [
      `${relayId}:${query.instanceId}:${query.until}`,
      events,
    ])
  )
  for (const {
    copies,
    cut: relayCut,
    instanceId,
    relay,
    shown,
    until,
  } of inheritedRelayRecords) {
    const relayRecords = fromRelay(relay, shown)
    const hearthRecords =
      inheritedHearth.get(`${relay.id}:${instanceId}:${until}`) ?? []
    const cut = since(relayCut, oldest(hearthRecords))
    for (const item of [...relayRecords, ...hearthRecords.map(hearthItem)]) {
      if (item.occurredAt < cut) continue
      for (const copy of copies) {
        if (item.occurredAt <= copy.until) {
          visibleAudits.push({ copy: copy.copy, heirs: [], item, relay })
        }
      }
    }
    if (cut > Number.NEGATIVE_INFINITY) {
      for (const copy of copies) cutRelayIds.add(copy.copy.relayId)
    }
  }

  const visibleRelayIds = visibleRelays.map((relay) => relay.id)
  const [instanceRows, userRows, appRows, databaseRows] = await Promise.all([
    listActivityInstances(visibleRelayIds),
    listActivityUsers(
      visibleAudits.flatMap(({ item }) => (item.userId ? [item.userId] : []))
    ),
    listActivityResourceNames("app", visibleRelayIds),
    listActivityResourceNames("database", visibleRelayIds),
  ])
  const appNames = resourceNames(appRows)
  const databaseNames = resourceNames(databaseRows)
  const instanceByKey = new Map<string, ActivityInstance>(
    instanceRows.map((instance) => [
      instanceKey(instance.relay_id, instance.instance_id),
      {
        displayName: instance.display_name,
        instanceId: instance.instance_id,
        relayId: instance.relay_id,
      },
    ])
  )
  for (const instance of snapshotInstances) {
    instanceByKey.set(
      instanceKey(instance.relayId, instance.instanceId),
      instance
    )
  }
  const userById = new Map(userRows.map((actor) => [actor.id, actor]))

  // What an event acted on. Apps and Relays can take a game server's place:
  // an app runs as a Relay instance, its files are `app:<id>`, and its
  // Tailscale members `app:<id>:<service>`; a Relay's host files are
  // `relay:<id>`. A game server wins over a database it was linked to.
  const activityTarget = (relayId: string, item: ActivityItem) => {
    const recordedId = item.instanceId
    const instanceAppId = recordedId
      ? (appIdFromFileRoot(recordedId) ??
        appTailscaleMember(recordedId)?.appId ??
        (appNames.has(instanceKey(relayId, recordedId)) ? recordedId : null))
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
        name: appNames.get(instanceKey(relayId, appId)) ?? `App ${appId}`,
      }
    }
    if (instanceId) {
      return {
        id: instanceId,
        kind: "server" as const,
        name:
          instanceByKey.get(instanceKey(relayId, instanceId))?.displayName ??
          `Server ${instanceId}`,
      }
    }
    const databaseId = item.databaseId
    if (databaseId) {
      return {
        id: databaseId,
        kind: "database" as const,
        name:
          databaseNames.get(instanceKey(relayId, databaseId)) ??
          `Database ${databaseId}`,
      }
    }
    return null
  }

  const entries = visibleAudits
    .map(({ copy, heirs, item, relay: recordedRelay }) => {
      // An event of the server a copy came from, shown as the copy's.
      const relay = copy
        ? (relayById.get(copy.relayId) ?? recordedRelay)
        : recordedRelay
      const actorId = item.userId
      const actor =
        actorId === user.id ? user : actorId ? userById.get(actorId) : undefined
      return {
        actor: actorId
          ? {
              email: actor?.email ?? null,
              id: actorId,
              name: actor?.name ?? "Former user",
            }
          : {
              email: null,
              id: systemActorId,
              name: "Kiln system",
            },
        // Kept beside the target: connecting a database to a game server
        // targets the server but belongs in the database's activity too.
        databaseId: item.databaseId,
        id: copy
          ? `${recordedRelay.id}:${item.key}:${copy.relayId}:${copy.instanceId}`
          : `${recordedRelay.id}:${item.key}`,
        // The copies this event is history of, besides its own server.
        inheritedBy: heirs,
        revision: copy ? null : (item.revision ?? null),
        label: item.label,
        configuration: item.configuration,
        summary: item.summary ?? null,
        occurredAt: item.occurredAt,
        permission: item.permission,
        rawEvent: item.rawEvent,
        relay: {
          id: relay.id,
          name: relay.name,
          unavailable: unavailableRelayIds.has(relay.id),
        },
        source: item.source,
        target: copy
          ? {
              id: copy.instanceId,
              kind: "server" as const,
              name:
                instanceByKey.get(instanceKey(copy.relayId, copy.instanceId))
                  ?.displayName ?? `Server ${copy.instanceId}`,
            }
          : activityTarget(relay.id, item),
        type: item.type,
      }
    })
    .sort((left, right) => right.occurredAt - left.occurredAt)

  return {
    entries,
    relays: visibleRelays.map((relay) => ({
      id: relay.id,
      name: relay.name,
      unavailable: unavailableRelayIds.has(relay.id),
    })),
    truncatedRelayIds: visibleRelayIds.filter((relayId) =>
      cutRelayIds.has(relayId)
    ),
  }
}

interface LineageRow extends RowDataPacket {
  destination_instance_id: string
  destination_relay_id: string
  finished_at: number | string
  source_instance_id: string
  source_relay_id: string
}

interface VisibleAudit {
  /** Set for an event shown as a copy's, from the server it came from. */
  readonly copy: InheritedActivity["copies"][number]["copy"] | null
  /** Copies whose history an event shown as its own server's is. */
  readonly heirs: Array<InheritedActivity["copies"][number]["copy"]>
  readonly item: ActivityItem
  readonly relay: PersistedRelay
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
        AND JSON_UNQUOTE(JSON_EXTRACT(options, '$.keepActivity')) = 'true'`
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

async function listActivityInstances(
  relayIds: Array<z.infer<typeof relayIdSchema>>
): Promise<Array<InstanceRow>> {
  if (relayIds.length === 0) return []
  const [rows] = await databasePool.query<Array<InstanceRow>>(
    `SELECT relay_id, instance_id, display_name
       FROM ${databaseTable("instance")}
      WHERE relay_id IN (?)
      ORDER BY display_name ASC, instance_id ASC`,
    [relayIds]
  )
  return rows
}

async function listActivityResourceNames(
  table: "app" | "database",
  relayIds: Array<z.infer<typeof relayIdSchema>>
): Promise<Array<ResourceNameRow>> {
  if (relayIds.length === 0) return []
  const [rows] = await databasePool.query<Array<ResourceNameRow>>(
    `SELECT relay_id, ${table}_id AS id, name
       FROM ${databaseTable(table)}
      WHERE relay_id IN (?)`,
    [relayIds]
  )
  return rows
}

function resourceNames(rows: Array<ResourceNameRow>): Map<string, string> {
  return new Map(
    rows.map((row) => [instanceKey(row.relay_id, row.id), row.name])
  )
}

async function listActivityUsers(
  userIds: Array<string>
): Promise<Array<UserRow>> {
  const uniqueIds = [...new Set(userIds)]
  if (uniqueIds.length === 0) return []
  const [rows] = await databasePool.query<Array<UserRow>>(
    `SELECT id, name, email
       FROM ${databaseTable("user")}
      WHERE id IN (?)`,
    [uniqueIds]
  )
  return rows
}

function instanceKey(relayId: string, instanceId: string): string {
  return `${relayId}:${instanceId}`
}
