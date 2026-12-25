import {
  InstanceId,
  newInstanceId,
  resourceKinds,
  type InstanceIdKind,
} from "@workspace/contracts"
import { Clock, Context, Effect, Layer, Option, Schema } from "effect"
import type { RowDataPacket } from "mysql2"

import { databaseTable } from "@/lib/database-config"

import { Database } from "./database"
import type { DatabaseError } from "./errors"

/**
 * What the directory reserves IDs for: every kind of instance; a group of
 * them, which has an ID of its own that no Relay ever holds; a backup
 * destination, which is no instance but shares their IDs so that it is
 * never one's, a Relay's least of all: a Relay's own disk is a destination
 * under the Relay's ID; and a workspace, which reserves its own as it's made
 * (`insertWorkspace`).
 */
export type DirectoryKind =
  InstanceIdKind | "group" | "destination" | "workspace"

/** An ID something else chose already belongs to another instance. */
export class InstanceIdTakenError extends Schema.TaggedError<InstanceIdTakenError>()(
  "InstanceIdTakenError",
  { id: Schema.String }
) {
  override get message() {
    return `Instance ID ${this.id} already belongs to another instance`
  }
}

/**
 * The directory places no instance under this ID: it is unknown, a group's,
 * a destination's or a workspace's, or reserved for a create that hasn't said where it
 * is. One deleted since is still found, and is its own kind's to report
 * gone.
 */
export class InstanceNotFoundError extends Schema.TaggedError<InstanceNotFoundError>()(
  "InstanceNotFoundError",
  { id: Schema.String }
) {
  override get message() {
    return "Instance not found"
  }
}

/**
 * What an ID names and where it is: a game server, an App, a database or a
 * tunnel's gateway on its Relay; a Relay, which is where it is; or a tunnel,
 * which is on no one Relay. An ID alone says all of it, since an instance
 * never changes kind and never moves: moving one makes a copy with an ID of
 * its own.
 */
export const InstanceLocation = Schema.Union([
  Schema.Struct({
    id: InstanceId,
    kind: Schema.Literals([...resourceKinds, "gateway", "relay"]),
    relayId: InstanceId,
  }),
  Schema.Struct({
    id: InstanceId,
    kind: Schema.Literal("tunnel"),
    relayId: Schema.Null,
  }),
])
export type InstanceLocation = typeof InstanceLocation.Type

const decodeLocation = Schema.decodeUnknownOption(InstanceLocation)

/** An ID and the Relay something claims it for. */
export interface InstancePlacement {
  readonly id: string
  readonly relayId: string
}

/**
 * Hearth's instance directory (`kiln_instance_id`, docs/instance-ids.md).
 *
 * It reserves every instance ID, for good: a deleted instance's ID is never
 * handed out again, so nothing that still names it can come to mean another
 * instance. And it says what each ID is and which Relay it is on, so
 * anything that is given an ID alone knows where to look for the instance.
 *
 * It says what an ID is, never that the instance is still there: IDs
 * outlive their instances, so a deleted App's still reads as an App on the
 * Relay it was on. Whether one exists, and what state it is in, is its own
 * record's and its Relay's to say. Nothing lists instances from here.
 */
export class InstanceDirectory extends Context.Service<
  InstanceDirectory,
  {
    /**
     * Reserves a new ID. One made for a request (`requestKey`, such as a
     * create's idempotency key) is the same however often that request is
     * retried. A random ID that's already taken is replaced by another.
     * One made for something on a Relay that is already known, as a
     * tunnel's gateway is, says so (`relayId`); otherwise `claim` says
     * where it is once something is made under it.
     */
    readonly reserve: (
      kind: DirectoryKind,
      requestKey?: string | null,
      relayId?: string | null,
      creatorCredentialId?: string | null
    ) => Effect.Effect<string, DatabaseError>
    /**
     * Reserves an ID something else chose, such as the one a Relay made for
     * itself, or records which Relay an ID Hearth reserved is on, once
     * something is made there under it. The first Relay to hold an ID keeps
     * it: another naming the same ID is refused, so it can't pass its
     * instance off as that one.
     */
    readonly claim: (
      kind: InstanceIdKind,
      id: string,
      relayId?: string | null
    ) => Effect.Effect<string, DatabaseError | InstanceIdTakenError>
    /**
     * Claims several IDs of one kind, each for its Relay, as a Relay
     * reporting everything it runs does. What is already held as asked
     * costs one read between them all. Returns the placements refused, each
     * as `claim` refuses one: an ID is refused for the Relay that doesn't
     * hold it, not for the one that does.
     */
    readonly claimEach: (
      kind: InstanceIdKind,
      placements: ReadonlyArray<InstancePlacement>
    ) => Effect.Effect<ReadonlyArray<InstancePlacement>, DatabaseError>
    /**
     * What an ID names and where it is, if it names an instance, whether
     * or not that instance still exists.
     */
    readonly find: (
      id: string
    ) => Effect.Effect<Option.Option<InstanceLocation>, DatabaseError>
    /**
     * What an ID names and where it is, whether or not that instance still
     * exists: whoever acts on it finds out from its own record or its Relay.
     */
    readonly locate: (
      id: string
    ) => Effect.Effect<InstanceLocation, DatabaseError | InstanceNotFoundError>
  }
>()("hearth/effect/InstanceDirectory") {
  static readonly layer = Layer.effect(
    InstanceDirectory,
    Effect.gen(function* () {
      const database = yield* Database
      const table = databaseTable("instance_id")

      const reservedFor = Effect.fn("InstanceDirectory.reservedFor")(function* (
        requestKey: string
      ) {
        const rows = yield* database.queryRows<RowDataPacket & { id: string }>(
          "instanceIds.reservedFor",
          `SELECT id FROM ${table} WHERE request_key = ?`,
          [requestKey]
        )
        return rows[0]?.id ?? null
      })

      const reserve = Effect.fn("InstanceDirectory.reserve")(function* (
        kind: DirectoryKind,
        requestKey: string | null = null,
        relayId: string | null = null,
        creatorCredentialId: string | null = null
      ) {
        if (requestKey !== null) {
          const existing = yield* reservedFor(requestKey)
          if (existing) return existing
        }
        for (let attempt = 0; attempt < 8; attempt += 1) {
          const id = newInstanceId()
          const result = yield* database.execute(
            "instanceIds.reserve",
            `INSERT IGNORE INTO ${table}
               (id, kind, relay_id, request_key, created_at,creator_credential_id)
             VALUES (?, ?, ?, ?, ?, ?)`,
            [
              id,
              kind,
              relayId,
              requestKey,
              yield* Clock.currentTimeMillis,
              creatorCredentialId,
            ]
          )
          if (result.affectedRows === 1) return id
          // Another reservation for this request may have won the race.
          if (requestKey !== null) {
            const existing = yield* reservedFor(requestKey)
            if (existing) return existing
          }
        }
        return yield* Effect.die(
          new Error("Couldn't reserve an unused instance ID")
        )
      })

      const claim = Effect.fn("InstanceDirectory.claim")(function* (
        kind: InstanceIdKind,
        id: string,
        relayId: string | null = null
      ) {
        yield* database.execute(
          "instanceIds.claim",
          `INSERT IGNORE INTO ${table}
             (id, kind, relay_id, request_key, created_at)
           VALUES (?, ?, ?, NULL, ?)`,
          [id, kind, relayId, yield* Clock.currentTimeMillis]
        )
        if (relayId !== null) {
          // Reserved for a create before its Relay was known.
          yield* database.execute(
            "instanceIds.claim.bind",
            `UPDATE ${table} SET relay_id = ?
              WHERE id = ? AND kind = ? AND relay_id IS NULL`,
            [relayId, id, kind]
          )
        }
        const rows = yield* database.queryRows<
          RowDataPacket & { kind: string; relay_id: string | null }
        >(
          "instanceIds.claim.read",
          `SELECT kind, relay_id FROM ${table} WHERE id = ?`,
          [id]
        )
        const holder = rows[0]
        if (
          holder?.kind !== kind ||
          (relayId !== null && holder.relay_id !== relayId)
        ) {
          return yield* new InstanceIdTakenError({ id })
        }
        return id
      })

      const claimEach = Effect.fn("InstanceDirectory.claimEach")(function* (
        kind: InstanceIdKind,
        placements: ReadonlyArray<InstancePlacement>
      ) {
        const refused: Array<InstancePlacement> = []
        if (placements.length === 0) return refused
        const rows = yield* database.queryRows<
          RowDataPacket & { id: string; kind: string; relay_id: string | null }
        >(
          "instanceIds.claimEach.read",
          `SELECT id, kind, relay_id FROM ${table}
            WHERE id IN (${placements.map(() => "?").join(", ")})`,
          placements.map(({ id }) => id)
        )
        const held = new Map(rows.map((row) => [row.id, row]))
        yield* Effect.forEach(
          placements.filter(({ id, relayId }) => {
            const holder = held.get(id)
            return holder?.kind !== kind || holder.relay_id !== relayId
          }),
          (placement) =>
            claim(kind, placement.id, placement.relayId).pipe(
              Effect.catchTag("InstanceIdTakenError", () =>
                Effect.sync(() => refused.push(placement))
              )
            ),
          { concurrency: 8, discard: true }
        )
        return refused
      })

      const find = Effect.fn("InstanceDirectory.find")(function* (id: string) {
        const rows = yield* database.queryRows<
          RowDataPacket & { kind: string; relay_id: string | null }
        >(
          "instanceIds.find",
          `SELECT kind, relay_id FROM ${table} WHERE id = ?`,
          [id]
        )
        // A group, a destination, a workspace, or one reserved that no Relay
        // has been named for yet is no instance to find. A tunnel is on no Relay,
        // and a gateway's Relay is known from its reservation, so each is
        // found as soon as its ID is reserved.
        return Option.fromNullishOr(rows[0]).pipe(
          Option.flatMap((row) =>
            decodeLocation({ id, kind: row.kind, relayId: row.relay_id })
          )
        )
      })

      const locate = Effect.fn("InstanceDirectory.locate")(function* (
        id: string
      ) {
        const found = yield* find(id)
        if (Option.isNone(found))
          return yield* new InstanceNotFoundError({ id })
        return found.value
      })

      return InstanceDirectory.of({ claim, claimEach, find, locate, reserve })
    })
  )
}

/** Reserves a new ID; see `InstanceDirectory.reserve`. */
export const reserveInstanceIdEffect = (
  kind: DirectoryKind,
  requestKey: string | null = null,
  relayId: string | null = null,
  creatorCredentialId: string | null = null
) =>
  InstanceDirectory.use((directory) =>
    directory.reserve(kind, requestKey, relayId, creatorCredentialId)
  )

/** Claims an ID for a Relay; see `InstanceDirectory.claim`. */
export const claimInstanceIdEffect = (
  kind: InstanceIdKind,
  id: string,
  relayId: string | null = null
) => InstanceDirectory.use((directory) => directory.claim(kind, id, relayId))

/** What an ID names and where it is; see `InstanceDirectory.locate`. */
export const locateInstanceEffect = (id: string) =>
  InstanceDirectory.use((directory) => directory.locate(id))
