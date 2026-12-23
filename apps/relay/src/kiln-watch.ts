/**
 * The Relay's side of watching Kiln: it looks whether Hearth works, and once
 * it hasn't for a while, sends the messages Hearth left with it for that.
 * See docs/kiln-watch.md.
 */
import { createHash, randomUUID } from "node:crypto"
import { readFile } from "node:fs/promises"
import { join } from "node:path"

import {
  kilnOutageKindSchema,
  kilnOutageSchema,
  relayKilnWatchWriteSchema,
  type KilnSealedPush,
  type KilnWatch as Watch,
  type RelayKilnWatchHold,
  type RelayKilnWatchRead,
  type RelayKilnWatchStatus,
  type RelayKilnWatchTest,
  type RelayKilnWatchWrite,
} from "@workspace/contracts"
import { Clock, Effect, Result } from "effect"
import { z } from "zod"

import type { RelayConfig } from "./config.js"
import { writeFileAtomic } from "./effect/atomic-file.js"
import { RelayRefusalError } from "./effect/errors.js"
import {
  followKiln,
  judgeKiln,
  type KilnLook,
  type KilnVerdict,
  type KilnWatchProgress,
} from "./kiln-watch-decisions.js"
import type { KilnPushResult } from "./kiln-watch-looks.js"

const LOOK_EVERY = "30 seconds"
// An update of Hearth, with its backup and migrations, is over by then.
const HOLD_MS = 10 * 60_000
// As the host starts, Hearth may take longer than the Relay.
const STARTING_MS = 5 * 60_000
// The machine slept, or the Relay was paused: what it saw before is old.
const STALE_LOOK_MS = 2 * 60_000
// Hearth asks what each watcher sees twice a minute, for as long as it runs.
const HEARTH_ASKED_MS = 90_000

// Written only as Hearth asks, so only in the watch's lane.
const orderedSchema = relayKilnWatchWriteSchema.extend({
  quietUntil: z.number().default(0),
})
type Ordered = z.infer<typeof orderedSchema>

// Written only by the Relay's own looks.
const seenSchema = z.object({
  /** What it saw of another installation's Kiln says nothing of this one. */
  installationId: z.string(),
  /** The address that has answered, or null. */
  known: z.string().nullable(),
  last: kilnOutageSchema.nullable(),
  /** The devices told of the trouble there is, hashed. */
  told: z.array(z.string()),
  trouble: z
    .object({
      certain: z.boolean(),
      detail: z.string(),
      id: z.string(),
      kind: kilnOutageKindSchema,
      since: z.number(),
      telling: z.boolean(),
      workingSince: z.number().nullable(),
    })
    .nullable(),
})
type Seen = z.infer<typeof seenSchema>

const nothingSeen = (installationId: string): Seen => ({
  installationId,
  known: null,
  last: null,
  told: [],
  trouble: null,
})

type Config = Pick<RelayConfig, "dataDirectory" | "installationId">

export interface KilnWatchOptions {
  readonly lookAtAddress: (url: string) => Effect.Effect<KilnLook>
  readonly lookAtHearth: () => Effect.Effect<KilnLook>
  readonly paused: () => boolean
  readonly send: (
    push: KilnSealedPush & { readonly endpoint: string }
  ) => Effect.Effect<KilnPushResult>
}

const deviceKey = (endpoint: string) =>
  createHash("sha256").update(endpoint).digest("base64url")

export class KilnWatch {
  readonly #config: Config
  readonly #options: KilnWatchOptions
  readonly #orderedPath: string
  readonly #seenPath: string

  /** Undefined until they're read from the Relay's data folder. */
  #ordered: Ordered | null | undefined
  #seen: Seen | undefined
  #savedSeen = ""
  #verdict: KilnVerdict | null = null
  #startedAt: number | null = null
  #lookedAt = 0
  /** When Hearth last asked what this Relay sees, or had it watch. */
  #askedAt: number | null = null

  constructor(config: Config, options: KilnWatchOptions) {
    this.#config = config
    this.#options = options
    this.#orderedPath = join(config.dataDirectory, "kiln-watch.json")
    this.#seenPath = join(config.dataDirectory, "kiln-watch-seen.json")
  }

  /**
   * Keeps what Hearth has it watch. Hearth is up to send it, so whatever
   * restart it was holding back for is over.
   */
  readonly write = Effect.fn("KilnWatch.write")(
    { self: this },
    function* (this: KilnWatch, input: RelayKilnWatchWrite) {
      yield* this.#ours(input.installationId)
      // It ends a hold, and Hearth is yet to ask again.
      this.#askedAt = yield* Clock.currentTimeMillis
      yield* this.#order({ ...input, quietUntil: 0 })
    }
  )

  /** Holds back while Hearth is replaced or restarts. */
  readonly hold = Effect.fn("KilnWatch.hold")(
    { self: this },
    function* (this: KilnWatch, input: RelayKilnWatchHold) {
      yield* this.#ours(input.installationId)
      const ordered = yield* this.#readOrdered()
      if (!ordered?.watch) return
      const now = yield* Clock.currentTimeMillis
      yield* this.#order({ ...ordered, quietUntil: now + HOLD_MS })
    }
  )

  /** Sends messages now, answering with how many were taken. */
  readonly test = Effect.fn("KilnWatch.test")(
    { self: this },
    function* (this: KilnWatch, input: RelayKilnWatchTest) {
      yield* this.#ours(input.installationId)
      const results = yield* Effect.forEach(input.pushes, this.#options.send, {
        concurrency: 8,
      })
      return {
        delivered: results.filter((result) => result === "delivered").length,
      }
    }
  )

  readonly status = Effect.fn("KilnWatch.status")(
    { self: this },
    function* (this: KilnWatch, input: RelayKilnWatchRead) {
      // Another Hearth may still be connected, and its asking says nothing of
      // whether this one runs.
      yield* this.#ours(input.installationId)
      const at = yield* Clock.currentTimeMillis
      this.#askedAt = at
      const watch = (yield* this.#readOrdered())?.watch
      const { known, last, trouble } = yield* this.#readSeen()
      const verdict = this.#verdict
      return {
        addressKnown: watch != null && known === watch.url,
        at,
        outage: trouble?.telling
          ? {
              detail: trouble.detail,
              id: trouble.id,
              kind: trouble.kind,
              since: trouble.since,
              until: null,
            }
          : last,
        problem:
          watch && verdict && verdict.state !== "working"
            ? verdict.detail
            : null,
        state: !watch
          ? "off"
          : !verdict
            ? "waiting"
            : verdict.state === "working"
              ? trouble?.telling
                ? "recovering"
                : "watching"
              : verdict.state === "unknown"
                ? "blind"
                : "down",
      } satisfies RelayKilnWatchStatus as RelayKilnWatchStatus
    }
  )

  /** Watches for as long as the Relay runs. */
  readonly run = (): Effect.Effect<never> =>
    this.look().pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Could not look after Kiln", cause)
      ),
      Effect.andThen(Effect.sleep(LOOK_EVERY)),
      Effect.forever
    )

  /** Looks once, and tells of what has gone on for long enough. */
  look(): Effect.Effect<void, unknown> {
    return Effect.gen({ self: this }, function* () {
      const watch = (yield* this.#readOrdered())?.watch
      if (!watch) {
        this.#verdict = null
        return
      }
      if (this.#options.paused()) return
      const [address, hearth] = yield* Effect.all(
        [
          this.#options.lookAtAddress(watch.url),
          watch.besideHearth
            ? this.#options.lookAtHearth()
            : Effect.succeed(null),
        ],
        { concurrency: "unbounded" }
      )
      const now = yield* Clock.currentTimeMillis
      this.#startedAt ??= now
      let seen = yield* this.#readSeen()
      if (address.state === "working" && seen.known !== watch.url)
        seen = { ...seen, known: watch.url }
      if (now - this.#lookedAt > STALE_LOOK_MS && !seen.trouble?.telling)
        seen = { ...seen, trouble: null }
      this.#lookedAt = now
      const verdict = judgeKiln({
        address,
        hearth,
        known: seen.known === watch.url,
      })
      this.#verdict = verdict
      // Hearth runs, so it hears of this from every watcher, and can tell a
      // broken address from one Relay's own network.
      const leftToHearth =
        verdict.state === "failing" &&
        verdict.kind === "unreachable" &&
        this.#askedAt !== null &&
        now - this.#askedAt < HEARTH_ASKED_MS
      // Read again: Hearth may have said it's stopping meanwhile.
      const quietUntil = Math.max(
        (yield* this.#readOrdered())?.quietUntil ?? 0,
        this.#startedAt + STARTING_MS
      )
      const before: KilnWatchProgress = seen
      const after = followKiln({
        newId: randomUUID,
        now,
        progress: before,
        quietUntil,
        verdict: leftToHearth ? { ...verdict, certain: false } : verdict,
      })
      seen = {
        ...seen,
        ...after,
        told: before.trouble?.id === after.trouble?.id ? seen.told : [],
      }
      const telling =
        verdict.state === "failing" && seen.trouble?.telling === true
      if (telling && !before.trouble?.telling) {
        yield* Effect.logWarning("Kiln isn't working", {
          detail: seen.trouble?.detail,
          kind: seen.trouble?.kind,
        })
      } else if (before.trouble?.telling && !after.trouble) {
        yield* Effect.logInfo("Kiln works again")
      }
      // Before anything is sent, so a Relay that stops meanwhile goes on.
      yield* this.#keepSeen(seen)
      // An outage Hearth knew of already may go on while it restarts.
      if (telling && !leftToHearth && now >= quietUntil)
        yield* this.#tell(watch, seen, now)
    })
  }

  // Tells each device once. One whose push service can't be reached, as when
  // this Relay's own network is what's down, is tried again next time.
  #tell(watch: Watch, seen: Seen, now: number) {
    return Effect.gen({ self: this }, function* () {
      const { trouble } = seen
      if (!trouble) return
      const told = new Set(seen.told)
      const waiting = watch.devices.filter(
        ({ endpoint }) => !told.has(deviceKey(endpoint))
      )
      if (waiting.length === 0 || now >= watch.expiresAt) return
      const sent = yield* Effect.forEach(
        waiting,
        (device) =>
          Effect.map(
            this.#options.send({
              ...device[trouble.kind],
              endpoint: device.endpoint,
            }),
            (result) => ({ device, result })
          ),
        { concurrency: 8 }
      )
      const settled = sent.filter(({ result }) => result !== "failed")
      if (settled.length === 0) return
      yield* this.#keepSeen({
        ...seen,
        told: [
          ...seen.told,
          ...settled.map(({ device }) => deviceKey(device.endpoint)),
        ],
        // A push service answered, so this Relay's own network works.
        trouble: { ...trouble, certain: true },
      })
    })
  }

  // The messages speak for this installation, so nobody else sets them.
  #ours(installationId: string) {
    return installationId === this.#config.installationId
      ? Effect.void
      : Effect.fail(
          new RelayRefusalError({
            code: "operation_refused",
            message:
              "Only a Hearth of this Relay's installation can have it watch Kiln",
          })
        )
  }

  #order(ordered: Ordered) {
    return writeFileAtomic(
      this.#orderedPath,
      `${JSON.stringify(ordered)}\n`,
      0o600
    ).pipe(
      Effect.andThen(
        Effect.sync(() => {
          this.#ordered = ordered
        })
      )
    )
  }

  #keepSeen(seen: Seen) {
    return Effect.gen({ self: this }, function* () {
      this.#seen = seen
      // One that hasn't lasted yet starts over with the Relay.
      const kept = JSON.stringify(
        seen.trouble?.telling ? seen : { ...seen, trouble: null }
      )
      if (kept === this.#savedSeen) return
      yield* writeFileAtomic(this.#seenPath, `${kept}\n`, 0o600)
      this.#savedSeen = kept
    })
  }

  #readOrdered(): Effect.Effect<Ordered | null> {
    return Effect.gen({ self: this }, function* () {
      this.#ordered ??= yield* readSaved(this.#orderedPath, orderedSchema)
      // One left from another installation isn't this one's to go on with.
      return this.#ordered?.installationId === this.#config.installationId
        ? this.#ordered
        : null
    })
  }

  #readSeen(): Effect.Effect<Seen> {
    return Effect.gen({ self: this }, function* () {
      // A Relay can be given to another installation while it runs.
      const installationId = this.#config.installationId ?? ""
      if (this.#seen?.installationId === installationId) return this.#seen
      const saved = yield* readSaved(this.#seenPath, seenSchema)
      const ours = saved?.installationId === installationId ? saved : null
      if (this.#seen) {
        this.#verdict = null
        this.#askedAt = null
      }
      this.#savedSeen = ours ? JSON.stringify(ours) : ""
      return (this.#seen = ours ?? nothingSeen(installationId))
    })
  }
}

// Hearth sends the watch again as it connects, and the rest is seen again,
// so a file that can't be read is as good as none.
const readSaved = <T>(path: string, schema: z.ZodType<T>) =>
  Effect.gen(function* () {
    const read = yield* Effect.result(
      Effect.tryPromise(() => readFile(path, "utf8"))
    )
    if (Result.isFailure(read)) return null
    const parsed = yield* Effect.result(
      Effect.try(() => schema.parse(JSON.parse(read.success)))
    )
    if (Result.isSuccess(parsed)) return parsed.success
    yield* Effect.logWarning(
      "Could not read what was saved of the watch over Kiln",
      parsed.failure
    )
    return null
  })
