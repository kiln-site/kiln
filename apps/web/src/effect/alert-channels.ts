import { createHash } from "node:crypto"

import { instanceKind } from "@workspace/contracts/instance-kind"
import type { RowDataPacket } from "mysql2/promise"
import { Clock, Effect, Metric, Option, Schema } from "effect"

import {
  AlertChannelError,
  type AlertMentions,
} from "@/alerts/channels/connector"
import { alertConnector } from "@/alerts/channels/connectors.server"
import { Database, type DatabaseTransaction } from "@/effect/database"
import {
  CredentialError,
  InvalidRequestError,
  ResourceNotFoundError,
  StateConflictError,
} from "@/effect/errors"
import { retryDeadlocks } from "@/effect/database-deadlocks"
import { getIconImageEffect } from "@/effect/icons"
import { decodeNotificationContent } from "@/effect/notifications"
import {
  readChannelUrl,
  type AddAlertChannel,
  type AddedAlertChannel,
  type AlertChannelList,
  type AlertChannelProblem,
  type AlertChannelType,
  type AlertChannelView,
  type AlertMention,
  type ChangeAlertChannel,
} from "@/lib/alert-channels"
import {
  alertResource,
  alertScope,
  alertSeverity,
  type AlertScope,
  type AlertSeverity,
} from "@/lib/alerts"
import { databaseTable } from "@/lib/database-config"
import { betterAuthSecrets } from "@/lib/environment"
import { isAlertContent, type AlertContent } from "@/lib/notifications"
import { publishRealtimeChange } from "@/lib/realtime-source.server"

import { decryptWithKeyring, encryptWithKeyring } from "../../keyring.mjs"

// Alert channels, and what each still has to be told. A channel has no inbox
// behind it as a person does, so what it should hear is queued with the change
// to the alert, and tried again until it arrives (docs/alerts.md).

const channels = () => databaseTable("alert_channel")
const deliveries = () => databaseTable("alert_delivery")

const purpose = (id: string) => `kiln-alert-channel:${id}`

const seal = (id: string, address: string) =>
  encryptWithKeyring(address, betterAuthSecrets(), purpose(id))

interface ChannelRow extends RowDataPacket {
  address_ciphertext: string
  id: string
  type: AlertChannelType
}

type Mentions = Record<AlertSeverity, Array<AlertMention>>
const noMentions: AlertMentions = { critical: [], warning: [] }

const mentionTable = () => databaseTable("alert_mention")
const channelMentions = () => databaseTable("alert_channel_mention")

/** Whom each of these channels mentions. */
const loadMentions = Effect.fnUntraced(function* (ids: ReadonlyArray<string>) {
  const byChannel = new Map<string, Mentions>()
  if (!ids.length) return byChannel
  const database = yield* Database
  const rows = yield* database.queryRows<
    RowDataPacket &
      AlertMention & { channel_id: string; severity: AlertSeverity }
  >(
    "alertChannels.mentions",
    `SELECT chosen.channel_id, chosen.severity, mention.id, mention.kind,
            mention.name
       FROM ${channelMentions()} chosen
       JOIN ${mentionTable()} mention ON mention.id = chosen.mention_id
      WHERE chosen.channel_id IN (${ids.map(() => "?").join(", ")})
      ORDER BY mention.name, mention.id`,
    [...ids]
  )
  for (const { channel_id, id, kind, name, severity } of rows) {
    const mentions = byChannel.get(channel_id) ?? { critical: [], warning: [] }
    mentions[severity].push({ id, kind, name })
    byChannel.set(channel_id, mentions)
  }
  return byChannel
})

export function publishAlertChannelChange() {
  publishRealtimeChange({
    audience: { kind: "platform-admins" },
    topics: ["alert-channels"],
    type: "hearth.invalidate",
  })
}

export const listAlertChannelsEffect = Effect.fn("alertChannels.list")(
  function* () {
    const database = yield* Database
    const rows = yield* database.queryRows<
      ChannelRow & {
        failed_at: number | string | null
        failure: string | null
        problem: AlertChannelProblem | null
        last_sent_at: number | string | null
        name: string
        scope: AlertScope | null
      }
    >(
      "alertChannels.list",
      `SELECT id, type, name, scope, last_sent_at, problem, failure,
              failed_at
         FROM ${channels()} ORDER BY created_at, id`
    )
    const [chosen, mentions] = yield* Effect.all([
      loadMentions(rows.map(({ id }) => id)),
      database.queryRows<RowDataPacket & AlertMention>(
        "alertChannels.savedMentions",
        `SELECT id, kind, name FROM ${mentionTable()} ORDER BY name, id`
      ),
    ])
    const channelView = (row: (typeof rows)[number]): AlertChannelView => {
      const { critical, warning } = chosen.get(row.id) ?? noMentions
      return {
        failure:
          row.failure === null || row.problem === null
            ? null
            : {
                at: Number(row.failed_at),
                message: row.failure,
                problem: row.problem,
              },
        id: row.id,
        lastSentAt: row.last_sent_at === null ? null : Number(row.last_sent_at),
        mentions: {
          critical: critical.map(({ id }) => id),
          warning: warning.map(({ id }) => id),
        },
        name: row.name,
        scope: row.scope,
        type: row.type,
      }
    }
    return {
      channels: rows.map(channelView),
      mentions: mentions.map(({ id, kind, name }) => ({ id, kind, name })),
    } satisfies AlertChannelList
  }
)

/** Reaches the address, and saves it as a channel once something got there. */
export const addAlertChannelEffect = Effect.fn("alertChannels.add")(function* (
  id: string,
  userId: string,
  { name, scope, url }: AddAlertChannel
) {
  const read = readChannelUrl(url)
  if ("problem" in read)
    return yield* new InvalidRequestError({ message: read.problem })
  const database = yield* Database
  const connector = alertConnector(read.type)
  const hash = createHash("sha256")
    .update(`${read.type}:${connector.identity(read.url)}`)
    .digest("hex")
  // Before saying hello there. Adding one waits for another being added.
  const [known] = yield* database.queryRows<RowDataPacket>(
    "alertChannels.known",
    `SELECT 1 FROM ${channels()} WHERE address_hash = ?`,
    [hash]
  )
  if (known)
    return yield* new StateConflictError({
      message: "Alerts are already sent there.",
    })
  const connected = yield* connector.connect(read.url)
  const now = yield* Clock.currentTimeMillis
  const { refusal } = connected
  const saved: AddedAlertChannel = {
    accepted: !refusal,
    id,
    name: (name || connected.name).slice(0, 100),
    signingSecret: connected.signingSecret,
  }
  const encoded = yield* Schema.encodeUnknownEffect(connector.address)(
    connected.address
  ).pipe(Effect.orDie)
  const sealed = yield* Effect.try({
    try: () => seal(id, JSON.stringify(encoded)),
    catch: (cause) =>
      CredentialError.make({ cause, operation: "encrypt_alert_channel" }),
  })
  yield* database.execute(
    "alertChannels.add",
    `INSERT INTO ${channels()}
       (id, type, name, scope, address_ciphertext, address_hash, last_sent_at,
        created_by, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      read.type,
      saved.name,
      scope,
      sealed,
      hash,
      refusal ? null : now,
      userId,
      now,
    ]
  )
  if (refusal) yield* recordFailure(id, refusal)
  return saved
})

export const changeAlertChannelEffect = Effect.fn("alertChannels.change")(
  function* ({ id, mentions, name, scope }: ChangeAlertChannel) {
    const chosen = (["critical", "warning"] as const).flatMap((severity) =>
      [...new Set(mentions[severity])].map((mention) => [severity, mention])
    )
    const database = yield* Database
    yield* database.transaction("alertChannels.change", (tx) =>
      Effect.gen(function* () {
        yield* tx.execute(
          `UPDATE ${channels()} SET name = ?, scope = ? WHERE id = ?`,
          [name, scope, id]
        )
        // What it was told and no longer gets is over there, and what it still
        // had to be told of that is never sent.
        if (scope)
          yield* endDeliveries(
            tx,
            `channel_id = ? AND alert_id IN (
               SELECT id FROM ${databaseTable("alert")} WHERE scope <> ?)`,
            [id, scope]
          )
        yield* tx.execute(
          `DELETE FROM ${channelMentions()} WHERE channel_id = ?`,
          [id]
        )
        // Only onto a channel, and from mentions, that are still there.
        for (const [severity, mention] of chosen)
          yield* tx.execute(
            `INSERT INTO ${channelMentions()} (channel_id, severity, mention_id)
             SELECT channel.id, ?, mention.id
               FROM ${channels()} channel JOIN ${mentionTable()} mention
              WHERE channel.id = ? AND mention.id = ?`,
            [severity, id, mention]
          )
      })
    )
  }
)

/** Saves a role or person for every channel, or what it's called. */
export const saveAlertMentionEffect = Effect.fn("alertMentions.save")(
  function* ({ id, kind, name }: AlertMention) {
    const database = yield* Database
    yield* database.execute(
      "alertMentions.save",
      `INSERT INTO ${mentionTable()} (id, kind, name, created_at)
       VALUES (?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE kind = VALUES(kind), name = VALUES(name)`,
      [id, kind, name, yield* Clock.currentTimeMillis]
    )
  }
)

/** Forgets a role or person, which no channel mentions from then on. */
export const deleteAlertMentionEffect = Effect.fn("alertMentions.delete")(
  function* (id: string) {
    const database = yield* Database
    yield* database.execute(
      "alertMentions.delete",
      `DELETE FROM ${mentionTable()} WHERE id = ?`,
      [id]
    )
  }
)

export const deleteAlertChannelEffect = Effect.fn("alertChannels.delete")(
  function* (id: string) {
    const database = yield* Database
    yield* database.execute(
      "alertChannels.delete",
      `DELETE FROM ${channels()} WHERE id = ?`,
      [id]
    )
  }
)

const openAddress = Effect.fnUntraced(
  function* (row: ChannelRow) {
    const opened = yield* Effect.try(() =>
      decryptWithKeyring(
        row.address_ciphertext,
        betterAuthSecrets(),
        purpose(row.id)
      )
    )
    const address = yield* Schema.decodeUnknownEffect(
      Schema.fromJsonString(alertConnector(row.type).address)
    )(opened.plaintext)
    // Under the keyring's newest secret, once an older one opened it.
    if (opened.needsRotation) {
      const database = yield* Database
      yield* database.execute(
        "alertChannels.reencrypt",
        `UPDATE ${channels()} SET address_ciphertext = ?
          WHERE id = ? AND address_ciphertext = ?`,
        [seal(row.id, opened.plaintext), row.id, row.address_ciphertext]
      )
    }
    return address
  },
  // Not the cause, which could quote the address.
  Effect.mapError(() =>
    AlertChannelError.make({
      message:
        "Hearth can't decrypt this channel's address, as when its auth secret was replaced. Delete the channel and add it again.",
      permanent: true,
      problem: "unreadable",
    })
  )
)

/** Sends something to a channel to look at. */
export const testAlertChannelEffect = Effect.fn("alertChannels.test")(
  function* (id: string) {
    const database = yield* Database
    const [row] = yield* database.queryRows<ChannelRow>(
      "alertChannels.load",
      `SELECT id, type, address_ciphertext FROM ${channels()} WHERE id = ?`,
      [id]
    )
    if (!row)
      return yield* new ResourceNotFoundError({
        message: "This channel no longer exists.",
        resource: "alert-channel",
      })
    const mentions = (yield* loadMentions([id])).get(id) ?? noMentions
    yield* openAddress(row).pipe(
      Effect.flatMap((address) =>
        alertConnector(row.type).test(address, mentions)
      ),
      Effect.tapError((error) =>
        recordFailure(id, error).pipe(Effect.andThen(keepQuiet(id, error)))
      )
    )
    // Seen to work, so one that was gone starts hearing of alerts again.
    yield* database.execute(
      "alertChannels.tested",
      `UPDATE ${channels()}
          SET last_sent_at = ?, quiet_until = NULL, problem = NULL,
              failure = NULL, failed_at = NULL
        WHERE id = ?`,
      [yield* Clock.currentTimeMillis, id]
    )
  }
)

/** An address its service says is gone. Only a test that gets through ends it. */
const isGone = "problem <=> 'deleted'"

/** Queues an alert that just opened for every channel that should hear. */
export const queueOpenedAlert = Effect.fnUntraced(function* (
  tx: DatabaseTransaction,
  alert: AlertContent,
  /** The alerts that explain it: a channel told of one isn't told again. */
  toldBy: ReadonlyArray<string>
) {
  yield* tx.execute(
    `INSERT INTO ${deliveries()} (channel_id, alert_id, kind, content, due_at)
     SELECT channel.id, ?, ?, ?, ? FROM ${channels()} channel
      WHERE (channel.scope IS NULL OR channel.scope = ?)
        AND NOT (${isGone})
      ${
        toldBy.length
          ? `AND NOT EXISTS (
               SELECT 1 FROM ${deliveries()} told
                 JOIN ${databaseTable("alert")} alert ON alert.id = told.alert_id
                WHERE told.channel_id = channel.id
                  AND told.outcome IS NULL
                  AND told.told IS NOT NULL
                  AND alert.open_key IN (${toldBy.map(() => "?").join(", ")}))`
          : ""
      }`,
    [
      alert.alertId,
      alert.kind,
      JSON.stringify(alert),
      alert.openedAt,
      alertScope(alert),
      ...toldBy,
    ]
  )
})

/**
 * Has the channels told of an alert hear what it says now, or that it's over.
 * One that ended there stays so, even for a source that read it before.
 */
export const queueAlertChange = Effect.fnUntraced(function* (
  tx: Pick<DatabaseTransaction, "execute">,
  alert: AlertContent,
  outcome: "ended" | "recovered" | null
) {
  yield* tx.execute(
    `UPDATE ${deliveries()}
        SET content = ?, outcome = ?, revision = revision + 1, attempts = 0,
            due_at = ?
      WHERE alert_id = ? AND outcome IS NULL`,
    [
      JSON.stringify(alert),
      outcome,
      yield* Clock.currentTimeMillis,
      alert.alertId,
    ]
  )
})

/**
 * Closes what channels were told of these alerts, as it was said, once they
 * were deleted, or for the channels limited to another scope than theirs now.
 */
export const queueEndedAlerts = (
  tx: Pick<DatabaseTransaction, "execute">,
  alertIds: ReadonlyArray<string>,
  movedTo?: AlertScope
) =>
  endDeliveries(
    tx,
    `alert_id IN (${alertIds.map(() => "?").join(", ")})
     ${
       movedTo
         ? `AND channel_id IN (SELECT id FROM ${channels()} WHERE scope <> ?)`
         : ""
     }`,
    [...alertIds, ...(movedTo ? [movedTo] : [])]
  )

const endDeliveries = Effect.fnUntraced(function* (
  tx: Pick<DatabaseTransaction, "execute">,
  which: string,
  values: ReadonlyArray<string>
) {
  const now = yield* Clock.currentTimeMillis
  // Its end may already wait to be sent, saying more than was ever told.
  yield* tx.execute(
    `UPDATE ${deliveries()}
        SET content = JSON_SET(told, '$.resolvedAt',
              CAST(JSON_EXTRACT(content, '$.resolvedAt') AS UNSIGNED)),
            revision = revision + 1
      WHERE outcome IS NOT NULL AND told IS NOT NULL AND ${which}`,
    [...values]
  )
  yield* tx.execute(
    `UPDATE ${deliveries()}
        SET content = JSON_SET(COALESCE(told, content), '$.resolvedAt', ?),
            outcome = 'ended',
            revision = revision + 1, attempts = 0, due_at = ?
      WHERE outcome IS NULL AND ${which}`,
    [now, now, ...values]
  )
})

/** When the next delivery is due, or null when none waits. */
export const nextAlertDeliveryEffect = Effect.fnUntraced(function* () {
  const database = yield* Database
  const [row] = yield* database.queryRows<
    RowDataPacket & { due: number | string | null }
  >(
    "alertChannels.next",
    `SELECT MIN(GREATEST(due_at, COALESCE(channel.quiet_until, 0))) AS due
       FROM ${deliveries()} delivery
       JOIN ${channels()} channel ON channel.id = delivery.channel_id
      WHERE due_at IS NOT NULL`
  )
  return row?.due == null ? null : Number(row.due)
})

interface DeliveryRow extends RowDataPacket {
  alert_id: string
  attempts: number
  channel_id: string
  content: unknown
  kind: string
  message_id: string | null
  outcome: "ended" | "recovered" | null
  revision: number
  told: unknown
}

// How much of what's due each channel gets in a pass, so one with a lot to hear
// from a slow service doesn't keep others waiting.
const channelTurn = 10
const channelTurnMs = 10_000

// The wait after each failed attempt, for about a day and a half in all.
const retryAfter = [
  10_000,
  60_000,
  5 * 60_000,
  30 * 60_000,
  2 * 3_600_000,
  6 * 3_600_000,
  12 * 3_600_000,
  12 * 3_600_000,
]

const longestQuietMs = 24 * 3_600_000

const attempted = Metric.counter("hearth.alert.deliveries", {
  attributes: { unit: "{delivery}" },
  description: "Attempts to send alert channels what's new, by outcome",
  incremental: true,
})

/**
 * Sends every channel what's due, oldest first. Each channel is on its own, so
 * one that's slow or failing holds up no other. Only one of these runs at a
 * time (`Alerts.deliver` in `lib/polling-worker.ts`).
 */
export const deliverAlertsEffect = Effect.fn("alertChannels.deliver")(
  function* () {
    const database = yield* Database
    const now = yield* Clock.currentTimeMillis
    const rows = yield* database.queryRows<DeliveryRow>(
      "alertChannels.due",
      `SELECT channel_id, alert_id, kind, content, outcome, told, message_id,
              revision, attempts
         FROM (
           SELECT delivery.*, ROW_NUMBER() OVER (
                    PARTITION BY channel_id ORDER BY due_at, alert_id
                  ) AS turn
             FROM ${deliveries()} delivery
             JOIN ${channels()} channel ON channel.id = delivery.channel_id
            WHERE due_at <= ?
              AND (channel.quiet_until IS NULL OR channel.quiet_until <= ?)
         ) due
        WHERE turn <= ${channelTurn}
        ORDER BY channel_id, turn`,
      [now, now]
    )
    if (!rows.length) return
    const ids = [...new Set(rows.map((row) => row.channel_id))]
    const [targets, relays] = yield* Effect.all([
      database.queryRows<ChannelRow>(
        "alertChannels.targets",
        `SELECT id, type, address_ciphertext FROM ${channels()}
          WHERE id IN (${ids.map(() => "?").join(", ")})`,
        ids
      ),
      database.queryRows<RowDataPacket & { id: string; name: string }>(
        "alertChannels.relays",
        `SELECT id, name FROM ${databaseTable("relay")}`
      ),
    ])
    const relayNames = new Map(relays.map(({ id, name }) => [id, name]))
    yield* Effect.forEach(
      targets,
      (target) =>
        deliverTo(
          target,
          rows.filter((row) => row.channel_id === target.id),
          relayNames
        ),
      { concurrency: 16, discard: true }
    )
    publishAlertChannelChange()
  }
)

const deliverTo = Effect.fnUntraced(function* (
  channel: ChannelRow,
  rows: ReadonlyArray<DeliveryRow>,
  relayNames: ReadonlyMap<string, string>
) {
  const until = (yield* Clock.currentTimeMillis) + channelTurnMs
  for (const row of rows) {
    if ((yield* Clock.currentTimeMillis) > until) return
    const waits = yield* stillWaits(row)
    if (waits === "paused") return
    if (waits === "changed") continue
    // Read each time, as whoever was just taken off mustn't be notified.
    const mentions =
      (yield* loadMentions([channel.id])).get(channel.id) ?? noMentions
    const failure = yield* openAddress(channel).pipe(
      Effect.flatMap((address) =>
        deliverOne(channel, address, row, relayNames, mentions)
      ),
      Effect.as(null),
      Effect.catchTag("AlertChannelError", (error) => Effect.succeed(error))
    )
    yield* Metric.update(
      Metric.withAttributes(attempted, {
        "kiln.alert.channel": channel.type,
        outcome: failure ? "failed" : "delivered",
      }),
      1
    )
    if (!failure) continue
    yield* Effect.logWarning(`Alert not delivered: ${failure.message}`).pipe(
      Effect.annotateLogs({
        "kiln.alert.channel": channel.type,
        "kiln.alert.id": row.alert_id,
      })
    )
    // Several alerts at once can meet a service's limit for a moment, which is
    // only worth showing once waiting as asked didn't help.
    if (failure.problem !== "rate-limited" || row.attempts)
      yield* recordFailure(channel.id, failure)
    yield* keepQuiet(channel.id, failure)
    if (failure.problem === "deleted") return
    // What's wrong with one message needn't be wrong with the next, but what
    // the service can't take now it can't take from any of them.
    if ((yield* retryLater(row, failure)) || failure.retryAfterMs) return
  }
})

// Those before it can take a while, in which its channel may be deleted, or its
// alert end or change. One that changed is still due, for the next pass. A test
// meanwhile can have its service ask for quiet.
const stillWaits = Effect.fnUntraced(function* (row: DeliveryRow) {
  const database = yield* Database
  const [found] = yield* database.queryRows<
    RowDataPacket & { quiet_until: number | string | null }
  >(
    "alertChannels.stillWaits",
    `SELECT channel.quiet_until FROM ${deliveries()} delivery
       JOIN ${channels()} channel ON channel.id = delivery.channel_id
      WHERE channel_id = ? AND alert_id = ? AND revision = ?`,
    [row.channel_id, row.alert_id, row.revision]
  )
  if (!found) return "changed"
  const now = yield* Clock.currentTimeMillis
  return Number(found.quiet_until ?? 0) > now ? "paused" : "due"
})

const deliverOne = Effect.fn("alertChannels.send")(function* (
  channel: ChannelRow,
  address: unknown,
  row: DeliveryRow,
  relayNames: ReadonlyMap<string, string>,
  mentions: AlertMentions
) {
  yield* Effect.annotateCurrentSpan({
    "kiln.alert.channel": channel.type,
    "kiln.alert.id": row.alert_id,
    "kiln.alert.kind": row.kind,
  })
  const alert = storedAlert(row)
  // One this version can't show, or that was over before it was ever told.
  if (!alert || (row.told === null && alert.resolvedAt !== null))
    return yield* forget(row)
  const connector = alertConnector(channel.type)
  const resource = alertResource(alert)
  const relayId = resource?.relayId
  const report = {
    alert,
    icon:
      resource && resource.type !== "relay"
        ? yield* getIconImageEffect({
            id: resource.id,
            kind: instanceKind(resource.type),
            relayId: resource.relayId,
          })
        : null,
    mentions: mentions[alertSeverity(alert.kind)],
    outcome: row.outcome,
    relayName: relayId ? (relayNames.get(relayId) ?? null) : null,
  }
  let messageId = row.message_id
  let told = row.told
  if (told === null || (!connector.revise && alert.resolvedAt !== null)) {
    messageId = yield* connector.send(address, report)
    told = row.content
    yield* recordSent(channel.id)
    // Now, so if the rest fails it's only the rest that's tried again.
    if (connector.revise) yield* keepTold(row, messageId)
  }
  if (connector.revise && messageId !== null) {
    yield* connector.revise(address, messageId, report)
    told = row.content
    yield* recordSent(channel.id)
  }
  yield* alert.resolvedAt === null ? settle(row, messageId, told) : forget(row)
})

const keepTold = Effect.fnUntraced(function* (
  row: DeliveryRow,
  messageId: string | null
) {
  const database = yield* Database
  yield* database.execute(
    "alertChannels.told",
    `UPDATE ${deliveries()} SET told = ?, message_id = ?
      WHERE channel_id = ? AND alert_id = ?`,
    [jsonText(row.content), messageId, row.channel_id, row.alert_id]
  )
})

const jsonText = (value: unknown) =>
  typeof value === "string" ? value : JSON.stringify(value)

// Kept while its alert is open, to change what it said. One that changed
// while it was being sent stays due.
const settle = Effect.fnUntraced(function* (
  row: DeliveryRow,
  messageId: string | null,
  told: unknown
) {
  const database = yield* Database
  yield* database.execute(
    "alertChannels.settle",
    `UPDATE ${deliveries()}
        SET told = ?, message_id = ?, attempts = 0,
            due_at = IF(revision = ?, NULL, due_at)
      WHERE channel_id = ? AND alert_id = ?`,
    [jsonText(told), messageId, row.revision, row.channel_id, row.alert_id]
  )
})

const forget = Effect.fnUntraced(function* (row: DeliveryRow) {
  const database = yield* Database
  yield* database.execute(
    "alertChannels.forget",
    `DELETE FROM ${deliveries()}
      WHERE channel_id = ? AND alert_id = ? AND revision = ?`,
    [row.channel_id, row.alert_id, row.revision]
  )
})

// Answers whether to leave the whole channel alone until then.
const retryLater = Effect.fnUntraced(function* (
  row: DeliveryRow,
  failure: AlertChannelError
) {
  const database = yield* Database
  const wait = retryAfter[row.attempts]
  if (failure.permanent || wait === undefined) {
    // Its end was the last there was to say.
    if (row.outcome !== null) {
      yield* forget(row)
      return false
    }
    // Kept without being due: if it was sent, its end is still worth a try.
    yield* database.execute(
      "alertChannels.giveUp",
      `UPDATE ${deliveries()} SET due_at = IF(revision = ?, NULL, due_at)
        WHERE channel_id = ? AND alert_id = ?`,
      [row.revision, row.channel_id, row.alert_id]
    )
    return false
  }
  const at = (yield* Clock.currentTimeMillis) + wait
  yield* database
    .transaction("alertChannels.retry", (tx) =>
      Effect.gen(function* () {
        yield* tx.execute(
          `UPDATE ${deliveries()} SET attempts = attempts + 1
          WHERE channel_id = ? AND alert_id = ? AND revision = ?`,
          [row.channel_id, row.alert_id, row.revision]
        )
        yield* tx.execute(
          `UPDATE ${deliveries()} SET due_at = ?
          WHERE channel_id = ? AND due_at < ?`,
          [at, row.channel_id, at]
        )
      })
    )
    .pipe(retryDeadlocks)
  return true
})

// Alerts that open meanwhile wait too when the service asked for it, but not
// for Kiln's own guess, as it may be back by then.
const keepQuiet = Effect.fnUntraced(function* (
  id: string,
  { retryAfterMs }: AlertChannelError
) {
  if (!retryAfterMs) return
  const database = yield* Database
  const until =
    (yield* Clock.currentTimeMillis) + Math.min(retryAfterMs, longestQuietMs)
  yield* database.execute(
    "alertChannels.quiet",
    `UPDATE ${channels()}
        SET quiet_until = GREATEST(COALESCE(quiet_until, 0), ?)
      WHERE id = ?`,
    [until, id]
  )
})

const recordSent = Effect.fnUntraced(function* (id: string) {
  const database = yield* Database
  yield* database.execute(
    "alertChannels.sent",
    `UPDATE ${channels()}
        SET last_sent_at = ?, problem = NULL, failure = NULL, failed_at = NULL
      WHERE id = ? AND NOT (${isGone})`,
    [yield* Clock.currentTimeMillis, id]
  )
})

const recordFailure = Effect.fnUntraced(function* (
  id: string,
  { message, problem }: AlertChannelError
) {
  const database = yield* Database
  const now = yield* Clock.currentTimeMillis
  yield* database
    .transaction("alertChannels.failed", (tx) =>
      Effect.gen(function* () {
        yield* tx.execute(
          `UPDATE ${channels()} SET problem = ?, failure = ?, failed_at = ?
          WHERE id = ? AND NOT (${isGone})`,
          [problem, message.slice(0, 500), now, id]
        )
        if (problem === "deleted")
          yield* tx.execute(
            `DELETE FROM ${deliveries()} WHERE channel_id = ?`,
            [id]
          )
      })
    )
    .pipe(retryDeadlocks)
})

function storedAlert({ content, kind }: DeliveryRow): AlertContent | null {
  const data = typeof content === "string" ? JSON.parse(content) : content
  return Option.getOrNull(
    decodeNotificationContent(kind, data).pipe(Option.filter(isAlertContent))
  )
}
