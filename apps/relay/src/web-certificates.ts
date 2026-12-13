/**
 * Certificates for the web routes the bundled Traefik serves.
 *
 * Only a fresh DNS check or an explicit override admits a missing name.
 * Once an attempt fails the next configuration excludes it, so unrelated
 * route edits and retries cannot keep placing orders. Defer and cooldown
 * state lives beside the ACME store, under the same routes lane.
 *
 * Traefik says why an ask failed only in its logs, so a failed name carries
 * what Traefik last logged for it, read before the routes lane is taken, and
 * read on, less and less often, until it says; a read that fails backs off
 * the same way and keeps what it didn't read. Each name's log is read from
 * its own ask on, by Docker's time for each line, so a line from an earlier
 * ask, as from before the name was removed and added again, never explains
 * it.
 *
 * A refused ACME account may need a proxy restart. That interrupts
 * every route, so only an administrator can confirm it, within the same
 * retry limit. The refusal stays until Docker confirms the restart.
 */
import { X509Certificate } from "node:crypto"
import { promises as dns } from "node:dns"
import { readFile, stat } from "node:fs/promises"
import { isIP } from "node:net"
import { join } from "node:path"

import {
  webRouteHostnames,
  type RelayPendingCertificate,
} from "@workspace/contracts"
import { Effect, Predicate, Result } from "effect"
import { z } from "zod"

import type { RelayConfig } from "./config.js"
import { writeFileAtomic } from "./effect/atomic-file.js"
import { recoverPromise } from "./effect/promise.js"
import type { RelayStoredWebRoute } from "./effect/state.js"
import { appIdFromRouteOwner } from "./relay-resources.js"

/** A complete set of records, or just whether the name resolves. */
export type NameAnswer =
  | { readonly records: string; readonly elsewhere?: string }
  | "found"
  | "missing"
  | "unknown"
  | "elsewhere"
  | "propagating"

interface NameLookup {
  readonly answer: NameAnswer
  readonly started: number
  readonly generation: number
  /** The same pending name and ask must still be current in the routes lane. */
  readonly pending: Readonly<Pending>
  readonly since: number
}

/** What Traefik's file configuration asks of its certificate resolver. */
export interface TraefikCertificateGate {
  /** Whether Traefik should ask for a certificate naming `hostname`. */
  readonly requests: (hostname: string) => boolean
  /** Raised to have Traefik ask again for every certificate it lacks. */
  readonly retry: number
  /** Which state this is, for `wrote`. */
  readonly version: number
}

/**
 * A public database's names, each needing a certificate of its own, as a
 * route's do: its gate serves each name's.
 */
export interface DatabaseCertificateName {
  readonly databaseId: string
  readonly hostnames: ReadonlyArray<string>
}

/**
 * A certificate Traefik holds, as PEM: its chain, leaf first, and key, and
 * when it runs out, in milliseconds.
 */
export interface HeldCertificate {
  readonly chain: string
  readonly expiresAt: number
  readonly key: string
}

/** A hostname checked by hand, and the resource Hearth authorized. */
export interface ByHand {
  readonly action: "check" | "retry" | "force" | "restart"
  readonly hostname: string
  readonly owner: RelayPendingCertificate["owner"]
}

/**
 * What Traefik's log said for one name's ask, which started at `ask`: null
 * when it said nothing, or couldn't be read.
 */
export interface LoggedAsk {
  readonly ask: number
  readonly failure: TraefikFailure | null
}

/** What looking up names found, for `apply`. */
export interface NameLookups {
  readonly answers: ReadonlyMap<string, NameLookup>
  /** Whether `apply` has anything to do. */
  readonly due: boolean
  /**
   * What Traefik logged for each name whose certificate failed, or is due
   * to, and null for one it logged nothing for, with when that ask started.
   */
  readonly failures: ReadonlyMap<string, LoggedAsk>
  /** Whether Traefik's log could be read for `failures`. */
  readonly logRead: boolean
  /** Up to when Traefik's log was read for `failures`. */
  readonly loggedUntil: number
}

export interface CertificateCheck {
  /** Traefik was set asking for the hostname checked by hand. */
  readonly asked: boolean
  /** What's pending changed, for the snapshot. */
  readonly changed: boolean
  /**
   * Traefik must start again to ask for the hostname checked by hand: Let's
   * Encrypt refused its account, and the Traefik that holds it keeps asking
   * with it. Call `restarted` once Docker has restarted it.
   */
  readonly restart: boolean
  /** Traefik's routes must be written again. */
  readonly rewrite: boolean
}

/**
 * Hands each line Traefik logged since `since`, in milliseconds, to `onLine`,
 * with Docker's RFC 3339 time and a space ahead of it.
 */
export type TraefikLogReader = (
  since: number,
  onLine: (line: string) => void
) => Promise<void>

interface Pending {
  checkedAt: number | null
  generation: number
  proxy: Policy["proxy"]
  dns: RelayPendingCertificate["dns"]
  retryAt: number | null
  deferred: boolean
  /** DNS checks that found it missing, for their backoff. */
  attempts: number
  failed: boolean
  /** Why Traefik's last ask failed, as it logged it. */
  failure: TraefikFailure | null
  /**
   * Where Traefik's log is next read from for why this ask failed; how many
   * reads found nothing or failed, and when the last was, for their backoff.
   */
  logFrom: number
  logReads: number
  logReadAt: number
  nextCheckAt: number
  owner: RelayPendingCertificate["owner"]
  /** When Traefik last started asking for it. */
  since: number
  waitingFor: RelayPendingCertificate["waitingFor"]
  watch?: {
    records: string | null
    candidate: string | null
    retries: number
    readonly until: number
  }
}

const second = 1_000
const minute = 60 * second
const hour = 60 * minute
// DNS checks cost nothing at Let's Encrypt; see `backoff`.
const dnsDelays = [15 * second, 30 * second, minute, 2 * minute, 5 * minute]
const dnsDelayCap = 10 * minute
// A staged route may still point elsewhere long after the initial asks
// fail. Allow separate IPv4 and IPv6 corrections within the first day.
const watchDuration = 24 * hour
const watchInterval = 5 * minute
const confirmChangeAfter = 2 * minute
// Issuance takes seconds; still missing after this, it most likely failed.
const issueTime = 2 * minute
// Let's Encrypt allows five failed validations per hostname an hour, and the
// first ask was one. Share a conservative retry budget across the Relay.
// A single scheduled config change can retry several eligible names.
const asksPerHour = 4
// How long a record just changed is given before its certificate is asked
// for, then how long each ask is given before the next.
const settleTime = 15 * second
const movedRetries = [issueTime, 3 * minute, 10 * minute]
// What Let's Encrypt answers for an account it doesn't know.
const accountMissing = "accountDoesNotExist"
// Traefik's log is read again a little before where it was last read up
// to, for a line Docker hadn't written yet.
const logOverlap = 15 * second
// Longer than any reason Let's Encrypt gives.
const errorLength = 500

// Traefik's acme.json; only the certificates' names matter.
const acmeStoreSchema = z.record(
  z.string(),
  z
    .object({
      Certificates: z
        .array(
          z.object({
            domain: z.object({
              main: z.string(),
              sans: z.array(z.string()).nullish(),
            }),
          })
        )
        .nullish(),
    })
    .nullable()
)

// The same, with each certificate's chain and key, base64 PEM as Traefik
// keeps them, read only for a public database's name.
const acmeCertificatesSchema = z.record(
  z.string(),
  z
    .object({
      Certificates: z
        .array(
          z.object({
            certificate: z.string(),
            domain: z.object({
              main: z.string(),
              sans: z.array(z.string()).nullish(),
            }),
            key: z.string(),
          })
        )
        .nullish(),
    })
    .nullable()
)

const policySchema = z.array(
  z.object({
    hostname: z.string(),
    owner: z.string(),
    deferred: z.boolean(),
    retryAt: z.number().nullable(),
    proxy: z
      .object({
        target: z.string(),
        records: z.string().nullable(),
        until: z.number(),
        since: z.number(),
        retries: z.number().int().nonnegative(),
      })
      .nullable(),
  })
)
type Policy = z.infer<typeof policySchema>[number]
export const certificateTarget = (host: string) =>
  host.toLowerCase().replace(/\.$/u, "")
const ownerKey = (owner: Pending["owner"]) => owner.kind + ":" + owner.id

export class WebCertificates {
  #policies: Map<string, Policy> | undefined
  #saved = "[]"
  #policyBroken = false

  async #loadPolicies() {
    if (this.#policies) return this.#policies
    const raw = await recoverPromise(
      () => readFile(this.#storePath + ".kiln", "utf8"),
      (cause) => (hasCode(cause, "ENOENT") ? "[]" : null)
    )
    const result = policySchema.safeParse(
      raw === null
        ? null
        : Result.getOrNull(Result.try(() => JSON.parse(raw) as unknown))
    )
    if (!result.success) {
      // Keep serving existing routes but never erase unreadable holds.
      console.error(
        "Certificate policy unreadable. Repair acme.json.kiln and restart the Relay to resume issuance."
      )
      this.#policyBroken = true
    }
    this.#saved = raw ?? ""
    this.#policies = new Map(
      (result.data ?? []).map((row) => [row.hostname, row])
    )
    return this.#policies
  }

  async #savePolicies(policies: Map<string, Policy>) {
    const value = JSON.stringify([...policies.values()])
    if (value !== this.#saved) {
      await Effect.runPromise(
        writeFileAtomic(this.#storePath + ".kiln", value, 0o600)
      )
      this.#saved = value
    }
    this.#policies = policies
  }

  // Save before installing a new route so even a restart cannot order early.
  async defer(names: ReadonlyArray<string>, owner: Pending["owner"]) {
    const policies = new Map(await this.#loadPolicies())
    if (this.#policyBroken)
      throw new Error(
        "The Relay cannot save a certificate deferral. Repair acme.json.kiln and restart it."
      )
    for (const hostname of names) {
      policies.set(hostname, {
        hostname,
        owner: ownerKey(owner),
        deferred: true,
        retryAt: policies.get(hostname)?.retryAt ?? null,
        proxy: null,
      })
    }
    await this.#savePolicies(policies)
  }

  async #persist() {
    if (this.#policyBroken) return
    const policies = new Map<string, Policy>()
    // A route removed and re-added during a cooldown still owes the wait.
    for (const [name, row] of this.#policies ?? []) {
      if (
        !this.#served.has(name) &&
        row.retryAt !== null &&
        row.retryAt > Date.now()
      )
        policies.set(name, { ...row, deferred: false, proxy: null })
    }
    for (const [
      hostname,
      { owner, deferred, retryAt, proxy },
    ] of this.#pending) {
      if (deferred || retryAt !== null || proxy)
        policies.set(hostname, {
          hostname,
          proxy,
          owner: ownerKey(owner),
          deferred,
          retryAt,
        })
    }
    await this.#savePolicies(policies)
  }

  readonly #pending = new Map<string, Pending>()
  readonly #resolve: (hostname: string) => Promise<NameAnswer>
  readonly #readLog: TraefikLogReader
  readonly #storePath: string
  // Names with a certificate; null (all count) until acme.json reads.
  #issued: ReadonlySet<string> | null = null
  // Names that resolve, but not here yet.
  readonly #held = new Set<string>()
  // Names with scheduled retries left after a move, and how many ran.
  readonly #moved = new Map<string, number>()
  // Retries, both automatic and by hand, within the last hour.
  #asks: Array<number> = []
  #retry = 0
  #served: ReadonlyMap<string, Pending["owner"]> = new Map()
  #storeVersion: string | null = null
  // A rewrite stays owed until one is written, as when a paused Relay turns
  // it away.
  #version = 0
  #written = 0
  #wake: (() => void) | null = null

  constructor(options: {
    /** Traefik's logs, for why an ask failed. */
    readonly readLog: TraefikLogReader
    readonly resolve: (hostname: string) => Promise<NameAnswer>
    /** Traefik's acme.json. */
    readonly storePath: string
  }) {
    this.#readLog = options.readLog
    this.#resolve = options.resolve
    this.#storePath = options.storePath
  }

  /**
   * Follows the routes the bundled Traefik serves, and public databases'
   * names; none without it.
   */
  async track(
    routes: ReadonlyArray<RelayStoredWebRoute>,
    databases: ReadonlyArray<DatabaseCertificateName> = []
  ): Promise<void> {
    const served = new Map<string, Pending["owner"]>()
    for (const { databaseId, hostnames } of databases) {
      for (const hostname of hostnames) {
        served.set(hostname.toLowerCase(), { id: databaseId, kind: "database" })
      }
    }
    for (const route of routes) {
      const appId = appIdFromRouteOwner(route.instanceId)
      const owner = appId
        ? { id: appId, kind: "app" as const }
        : { id: route.instanceId, kind: "server" as const }
      for (const hostname of webRouteHostnames(route)) {
        served.set(hostname.toLowerCase(), owner)
      }
    }
    this.#served = served
    for (const hostname of this.#pending.keys()) {
      if (!served.has(hostname)) this.#pending.delete(hostname)
    }
    for (const hostname of this.#held) {
      if (!served.has(hostname)) this.#held.delete(hostname)
    }
    for (const hostname of this.#moved.keys()) {
      if (!served.has(hostname)) this.#moved.delete(hostname)
    }
    const policies = await this.#loadPolicies()
    if (served.size === 0) {
      await this.#persist()
      return
    }
    await this.#readStore()
    let added = false
    const now = Date.now()
    for (const [hostname, owner] of served) {
      const pending = this.#pending.get(hostname)
      const policy = policies.get(hostname)
      if (pending && ownerKey(pending.owner) === ownerKey(owner)) {
        pending.owner = owner
      } else if (!this.#hasCertificate(hostname)) {
        const proxy =
          policy?.owner === ownerKey(owner) &&
          policy.proxy &&
          policy.proxy.until > now &&
          !this.#held.has(hostname)
            ? policy.proxy
            : null
        this.#moved.delete(hostname)
        if (proxy) this.#moved.set(hostname, proxy.retries)
        this.#pending.set(hostname, {
          generation: 0,
          proxy,
          dns: null,
          checkedAt: null,
          deferred:
            this.#policyBroken ||
            (policy?.owner === ownerKey(owner) && policy.deferred),
          retryAt: policy?.retryAt ?? null,
          attempts: 0,
          failed: Boolean(proxy?.since),
          failure: null,
          logFrom: 0,
          logReadAt: 0,
          logReads: 0,
          nextCheckAt: now,
          owner,
          since: proxy?.since ?? 0,
          waitingFor: proxy?.since ? "certificate" : "dns",
        })
        added = true
      }
    }
    await this.#persist()
    if (added) this.#wake?.()
  }

  /** Asks for no certificate naming these until they're released. */
  hold(hostnames: Iterable<string>): void {
    for (const hostname of hostnames) {
      const name = hostname.toLowerCase()
      this.#held.add(name)
      const pending = this.#pending.get(name)
      if (pending) {
        pending.proxy = null
        pending.generation++
      }
    }
  }

  // Leave persisted deferrals intact when another proxy takes over.
  suspend() {
    this.#served = new Map()
    this.#pending.clear()
    this.#held.clear()
    this.#moved.clear()
  }

  /**
   * Asks for these soon, held or not, now that their records point here. One
   * asked for already, as by a Relay that restarted meanwhile, failed while
   * they pointed elsewhere.
   */
  async release(
    hostnames: Iterable<string>,
    target?: string | null
  ): Promise<void> {
    const now = Date.now()
    for (const hostname of hostnames) {
      const name = hostname.toLowerCase()
      this.#held.delete(name)
      const pending = this.#pending.get(name)
      if (!pending) continue
      // A generic move completion can follow a confirmed proxy write.
      if (
        pending.proxy &&
        (target === undefined ||
          (target !== null &&
            pending.proxy.until > now &&
            pending.proxy.target === certificateTarget(target)))
      )
        continue
      pending.proxy = target
        ? {
            target: certificateTarget(target),
            records: null,
            retries: 0,
            since: 0,
            until: now + watchDuration,
          }
        : null
      this.#moved.set(name, 0)
      pending.attempts = 0
      pending.generation++
      // Never release into a second order while the first is in flight.
      if (pending.waitingFor === "certificate" && !pending.failed) continue
      pending.waitingFor = "dns"
      pending.dns = null
      pending.checkedAt = null
      pending.failed = false
      this.#version++
      pending.nextCheckAt = now + settleTime
    }
    if (this.#pending.size > 0) await this.#persist()
  }

  /** For writing Traefik's routes as things stand now. */
  gate(): TraefikCertificateGate {
    const unresolved = new Set(
      [...this.#pending]
        .filter(
          ([name, pending]) =>
            pending.waitingFor === "dns" ||
            pending.failed ||
            pending.deferred ||
            this.#held.has(name) ||
            pending.retryAt !== null
        )
        .map(([hostname]) => hostname)
    )
    return {
      requests: (hostname) => !unresolved.has(hostname.toLowerCase()),
      retry: this.#retry,
      version: this.#version,
    }
  }

  /** Notes that Traefik's routes were written as `gate` had them. */
  wrote(gate: TraefikCertificateGate): void {
    this.#written = Math.max(this.#written, gate.version)
  }

  /** The hostnames still waiting, for the Relay's snapshot. */
  pending(): Array<RelayPendingCertificate> {
    return [...this.#pending]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([hostname, pending]) => ({
        checkedAt: pending.checkedAt,
        dns: pending.dns,
        deferred: pending.deferred,
        retryAt:
          pending.retryAt && pending.retryAt > Date.now()
            ? pending.retryAt
            : null,
        accountRefused: pending.failure?.type === accountMissing,
        error: this.#policyBroken
          ? "Repair acme.json.kiln and restart the Relay before requesting certificates."
          : (pending.failure?.error ?? null),
        failed: pending.failed,
        hostname,
        owner: pending.owner,
        waitingFor: pending.waitingFor,
      }))
  }

  /** `lookUp` then `apply`, for a check by hand under the routes lock. */
  async check(byHand?: ByHand): Promise<CertificateCheck> {
    if (byHand) this.#ownedHostname(byHand)
    return this.apply(await this.lookUp(byHand), byHand)
  }

  /**
   * Looks up the due names, or the one checked by hand. Changes nothing,
   * so it needs no lock.
   */
  async lookUp(byHand?: ByHand): Promise<NameLookups> {
    const hostname = byHand?.hostname.toLowerCase()
    const answers = new Map<string, NameLookup>()
    const now = Date.now()
    const dueNames = [...this.#pending].filter(([name, pending]) =>
      hostname === undefined
        ? this.#dnsDue(name, pending, now)
        : name === hostname
    )
    // Bound fanout. Rotate slow lookups so a stalled zone cannot starve
    // the rest, and cap each sample's age again under the routes lane.
    dueNames.sort((a, b) => a[1].nextCheckAt - b[1].nextCheckAt)
    await Promise.all(
      dueNames.slice(0, 16).map(async ([name, pending]) => {
        const { since, generation } = pending
        const started = Date.now()
        answers.set(name, {
          pending,
          since,
          generation,
          started,
          answer: await this.#resolve(name),
        })
      })
    )
    // Waiting hostnames may also have their certificate now, or be due to
    // show as failed; applying finds out.
    const due =
      answers.size > 0 ||
      this.#version !== this.#written ||
      [...this.#pending.values()].some(
        (pending) =>
          pending.waitingFor === "certificate" &&
          !pending.failed &&
          now - pending.since >= issueTime
      ) ||
      (this.#pending.size > 0 && (await this.#storeChanged()))
    const { failures, read } = await this.#readFailures(now)
    return {
      answers,
      due: due || failures.size > 0,
      failures,
      logRead: read,
      loggedUntil: now,
    }
  }

  // What Traefik logged for each name whose certificate failed, or is due
  // to, and that it hasn't said why for yet, since its log was last read
  // for it, and whether it could be read. Changes nothing.
  async #readFailures(
    now: number
  ): Promise<{ failures: Map<string, LoggedAsk>; read: boolean }> {
    // Each name's ask, and where its log is read from: never before it.
    const asks = new Map(
      [...this.#pending]
        .filter(
          ([, pending]) =>
            pending.waitingFor === "certificate" &&
            pending.failure === null &&
            now >= nextLogRead(pending)
        )
        .map(([name, pending]) => [
          name,
          {
            ask: pending.since,
            from: Math.max(pending.since, pending.logFrom - logOverlap),
          },
        ])
    )
    const failures = new Map<string, LoggedAsk>()
    if (asks.size === 0) return { failures, read: true }
    const since = Math.min(...[...asks.values()].map(({ from }) => from))
    const logged = new Map<string, TraefikFailure>()
    const read = await recoverPromise(
      async () => {
        await this.#readLog(since, (line) => {
          const failure = traefikFailure(line)
          if (!failure) return
          for (const domain of failure.domains) {
            const from = asks.get(domain)?.from
            if (from !== undefined && failure.at >= from) {
              logged.set(domain, failure)
            }
          }
        })
        return true
      },
      () => false
    )
    // One that couldn't be read says nothing, and is read again later.
    for (const [name, { ask }] of asks) {
      failures.set(name, {
        ask,
        failure: read ? (logged.get(name) ?? null) : null,
      })
    }
    return { failures, read }
  }

  /** Applies what `lookUp` found, under the routes lock. */
  async apply(
    lookups: NameLookups,
    byHand?: ByHand
  ): Promise<CertificateCheck> {
    const hostname = byHand ? this.#ownedHostname(byHand) : undefined
    const result = { asked: false, changed: false, restart: false }
    if (this.#pending.size > 0) {
      await this.#readStore()
      const now = Date.now()
      for (const pending of this.#pending.values()) {
        if (
          pending.waitingFor === "certificate" &&
          !pending.failed &&
          now - pending.since >= issueTime
        ) {
          pending.failed = true
          result.changed = true
          this.#version++
        }
      }
      this.#explain(result, lookups)
      this.#applyLookups(result, lookups.answers, hostname, byHand?.action)
      await this.#persist()
    }
    return { ...result, rewrite: this.#version !== this.#written }
  }

  // Gives each name that failed what Traefik logged for it, or notes how
  // far its log was read for one it logged nothing for yet, or that it
  // couldn't be read.
  #explain(
    result: { changed: boolean },
    { failures, logRead, loggedUntil }: NameLookups
  ): void {
    for (const [name, { ask, failure }] of failures) {
      const pending = this.#pending.get(name)
      // One asked for again, or added again, since its log was read, or
      // explained already.
      if (
        pending?.waitingFor !== "certificate" ||
        pending.since !== ask ||
        !pending.failed ||
        pending.failure !== null
      ) {
        continue
      }
      if (!failure) {
        if (logRead) pending.logFrom = Math.max(pending.logFrom, loggedUntil)
        pending.logReadAt = Math.max(pending.logReadAt, loggedUntil)
        pending.logReads += 1
        continue
      }
      pending.failure = failure
      if (failure.type === "rateLimited") {
        const date =
          /retry after (\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d) UTC/iu.exec(
            failure.error
          )
        const time = date ? Date.parse(date[1] + "T" + date[2] + "Z") : NaN
        pending.retryAt = Number.isFinite(time) ? time : failure.at + hour
        pending.nextCheckAt = pending.retryAt
      }
      result.changed = true
    }
  }

  /** Only re-enable the requested name after Docker confirms the restart. */
  restarted(hostname: string): void {
    const pending = this.#pending.get(hostname)
    if (!pending) return
    for (const other of this.#pending.values()) {
      if (other.failure?.type === accountMissing) {
        other.failure = null
        other.logFrom = Date.now() + logOverlap
        other.generation++
      }
    }
    this.#ask(Date.now(), pending, true)
  }

  #ownedHostname(byHand: ByHand): string {
    const hostname = byHand.hostname.toLowerCase()
    const owner = this.#served.get(hostname)
    if (owner?.kind !== byHand.owner.kind || owner.id !== byHand.owner.id) {
      throw new Error(
        byHand.owner.kind === "database"
          ? `This database isn't public at ${hostname}`
          : `No route of this ${byHand.owner.kind === "app" ? "App" : "game server"} serves ${hostname}`
      )
    }
    return hostname
  }

  // Once Traefik is asking, let the existing move retries finish first.
  #dnsDue(name: string, pending: Pending, now: number): boolean {
    if (this.#held.has(name) || pending.deferred || pending.nextCheckAt > now)
      return false
    if (pending.retryAt !== null) return now >= pending.retryAt
    if (this.#askAgain(name, pending, now)) return true
    if (pending.waitingFor === "dns") return true
    return (
      pending.watch !== undefined &&
      now < pending.watch.until &&
      now - pending.since >= issueTime &&
      !this.#moved.has(name)
    )
  }

  // A partial answer, a timeout or a name briefly disappearing must never
  // look like a move. Require the same new records on two successive checks.
  #dnsChanged(pending: Pending, answer: NameAnswer, now: number): boolean {
    const watch = pending.watch
    pending.nextCheckAt = now + watchInterval
    if (!watch) return false
    const records = typeof answer === "object" ? answer.records : null
    watch.records ??= records
    if (records === null || records === watch.records) {
      watch.candidate = null
      return false
    }
    if (records === watch.candidate) return true
    watch.candidate = records
    pending.nextCheckAt = now + confirmChangeAfter
    return false
  }

  // Whether a moved name is due to be asked for again.
  #askAgain(name: string, pending: Pending, now: number): boolean {
    const retry = movedRetries[this.#moved.get(name) ?? movedRetries.length]
    return (
      retry !== undefined &&
      pending.waitingFor === "certificate" &&
      now - pending.since >= retry
    )
  }

  // Whether the Relay may ask Let's Encrypt again for what it lacks.
  #mayAsk(now: number): boolean {
    this.#asks = this.#asks.filter((ask) => ask > now - hour)
    return this.#asks.length < asksPerHour
  }

  #ask(now: number, pending: Pending, spend: boolean) {
    if (spend) {
      this.#asks.push(now)
      this.#retry++
    }
    pending.waitingFor = "certificate"
    pending.retryAt = null
    pending.deferred = false
    startAsk(pending, now)
    this.#version++
  }

  #applyLookups(
    result: { asked: boolean; changed: boolean; restart: boolean },
    answers: ReadonlyMap<string, NameLookup>,
    hostname: string | undefined,
    action: ByHand["action"] | undefined
  ) {
    const now = Date.now()
    // All eligible retries on this pass share a single config write.
    let batched = false
    for (const [name, pending] of this.#pending) {
      if (this.#hasCertificate(name)) {
        this.#pending.delete(name)
        this.#moved.delete(name)
        result.changed = true
        this.#version++
        continue
      }
      const lookup = answers.get(name)
      if (
        lookup?.pending !== pending ||
        lookup.generation !== pending.generation ||
        lookup.since !== pending.since
      )
        continue
      const manual = name === hostname
      if (!manual && !this.#dnsDue(name, pending, now)) continue
      // Discard answers delayed by other DNS work or waiting for the routes lane.
      if (now - lookup.started > 30 * second) {
        pending.nextCheckAt = now + 15 * second
        pending.dns = "unknown"
        pending.checkedAt = null
        result.changed = true
        continue
      }
      const { answer } = lookup
      pending.checkedAt = now
      pending.generation++
      pending.dns =
        typeof answer === "object"
          ? answer.elsewhere
            ? "elsewhere"
            : "ready"
          : answer === "found"
            ? "ready"
            : answer
      result.changed = true
      if (
        this.#policyBroken ||
        this.#held.has(name) ||
        action === "check" ||
        (!manual && pending.deferred)
      )
        continue
      if (pending.retryAt !== null && now < pending.retryAt) continue
      if (pending.waitingFor === "certificate" && !pending.failed) continue
      // A confirmed restart replaces a shared failed account. A restart
      // for a name hidden by a proxy also needs an explicit override.
      if (action === "restart") {
        if (pending.failure?.type === accountMissing && this.#mayAsk(now)) {
          result.asked = true
          result.restart = true
        }
        continue
      }
      if (pending.failure?.type === accountMissing) {
        pending.nextCheckAt = now + watchInterval
        continue
      }
      // Bind Hearth's confirmation to the first consistent public answer.
      // Propagation can take longer than the first few scheduled retries.
      if (pending.proxy) {
        const proxy = pending.proxy
        if (now >= proxy.until || pending.dns === "ready") pending.proxy = null
        else if (typeof answer === "object" && answer.elsewhere) {
          if (
            answer.elsewhere !== proxy.target ||
            (proxy.records !== null && proxy.records !== answer.records)
          ) {
            pending.proxy = null
          } else proxy.records = answer.records
        }
      }
      const ready =
        pending.dns === "ready" ||
        (typeof answer === "object" &&
          !!answer.elsewhere &&
          pending.proxy !== null)
      if (!ready && action !== "force") {
        pending.failed = true
        pending.nextCheckAt = now + backoff(++pending.attempts)
        if (pending.watch) pending.watch.candidate = null
        continue
      }
      const records = typeof answer === "object" ? answer.records : null
      const released = pending.waitingFor === "dns" && this.#moved.has(name)
      const moved = this.#askAgain(name, pending, now)
      const first = pending.since === 0 && pending.retryAt === null
      const changed =
        !first && !manual && !moved && !released && pending.retryAt === null
      if (changed && !this.#dnsChanged(pending, answer, now)) continue
      if (!first && !batched && !this.#mayAsk(now)) {
        pending.nextCheckAt = this.#asks[0]! + hour
        continue
      }
      if (!pending.watch && (first || released || pending.retryAt !== null)) {
        pending.watch = {
          records,
          candidate: null,
          retries: 0,
          until: now + watchDuration,
        }
      } else if (pending.watch) {
        pending.watch.records = records
        pending.watch.candidate = null
        if (changed && ++pending.watch.retries >= 2) delete pending.watch
      }
      if (moved) {
        const retries = (this.#moved.get(name) ?? 0) + 1
        if (retries < movedRetries.length) this.#moved.set(name, retries)
        else this.#moved.delete(name)
      }
      if (first) {
        pending.waitingFor = "certificate"
        pending.deferred = false
        startAsk(pending, now)
        this.#version++
      } else {
        this.#ask(now, pending, !batched)
        batched = true
      }
      if (pending.proxy) {
        const retries = this.#moved.get(name)
        if (retries === undefined) pending.proxy = null
        else {
          pending.proxy.since = now
          pending.proxy.retries = retries
        }
      }
      if (manual) result.asked = true
    }
  }

  woken(): Promise<void> {
    return new Promise((resolve) => {
      this.#wake = () => {
        this.#wake = null
        resolve()
      }
    })
  }

  /**
   * The certificates Traefik holds for a public database's names, read
   * afresh, one for each name or null: the one that runs out last of those
   * whose leaf names it. Their keys go into the database's gate, which the
   * Relay keeps, never the database, so one naming more, or a wildcard's,
   * serves a name as one serves a route. Null while the store can't be
   * read, as while Traefik writes it, which says nothing of what it holds.
   */
  async certificates(
    hostnames: ReadonlyArray<string>
  ): Promise<Array<HeldCertificate | null> | null> {
    const now = Date.now()
    const stored = await this.#heldCertificates()
    if (!stored) return null
    const held = stored
      .filter(({ expiresAt }) => expiresAt > now)
      .sort((left, right) => right.expiresAt - left.expiresAt)
    return hostnames.map(
      (hostname) =>
        held.find(({ leaf }) => leaf.checkHost(hostname) !== undefined) ?? null
    )
  }

  // Each certificate in Traefik's store, as PEM, with its leaf parsed; one
  // that doesn't parse is left out. Null when the store can't be read, or
  // is empty or partway written, as before Traefik first writes it.
  async #heldCertificates(): Promise<Array<
    HeldCertificate & { readonly leaf: X509Certificate }
  > | null> {
    const text = await recoverPromise(
      () => readFile(this.#storePath, "utf8"),
      () => null
    )
    if (!text?.trim()) return null
    const parsed = acmeCertificatesSchema.safeParse(
      Result.getOrNull(Result.try(() => JSON.parse(text) as unknown))
    )
    if (!parsed.success) return null
    return Object.values(parsed.data).flatMap((resolver) =>
      (resolver?.Certificates ?? []).flatMap((stored) => {
        const chain = Buffer.from(stored.certificate, "base64").toString("utf8")
        const key = Buffer.from(stored.key, "base64").toString("utf8")
        if (!key.includes("PRIVATE KEY")) return []
        const leaf = Result.getOrNull(
          Result.try(() => new X509Certificate(chain))
        )
        if (!leaf) return []
        return [{ chain, expiresAt: Date.parse(leaf.validTo), key, leaf }]
      })
    )
  }

  #hasCertificate(hostname: string): boolean {
    if (isIP(hostname) !== 0) return true
    if (this.#issued === null) return false
    if (this.#issued.has(hostname)) return true
    const dot = hostname.indexOf(".")
    return dot > 0 && this.#issued.has(`*${hostname.slice(dot)}`)
  }

  async #storeChanged(): Promise<boolean> {
    const before = this.#storeVersion
    await this.#readStore()
    return this.#storeVersion !== before
  }

  // Rereads acme.json when it changes, keeping what it had while Traefik is
  // partway through writing it.
  async #readStore(): Promise<void> {
    const version = await recoverPromise(
      async () => {
        const stats = await stat(this.#storePath)
        return `${stats.mtimeMs}:${stats.size}`
      },
      (cause) => (hasCode(cause, "ENOENT") ? "missing" : null)
    )
    if (version === null || version === this.#storeVersion) return
    const text =
      version === "missing"
        ? ""
        : await recoverPromise(
            () => readFile(this.#storePath, "utf8"),
            () => null
          )
    if (text === null) return
    // Missing or empty before Traefik first writes it: no certificates.
    if (text.trim() === "") {
      this.#issued = new Set()
      this.#storeVersion = version
      return
    }
    const parsed = acmeStoreSchema.safeParse(
      Result.getOrNull(Result.try(() => JSON.parse(text) as unknown))
    )
    if (!parsed.success) return
    const issued = new Set<string>()
    for (const resolver of Object.values(parsed.data)) {
      for (const certificate of resolver?.Certificates ?? []) {
        issued.add(certificate.domain.main.toLowerCase())
        for (const san of certificate.domain.sans ?? []) {
          issued.add(san.toLowerCase())
        }
      }
    }
    this.#issued = issued
    this.#storeVersion = version
  }
}

// Traefik asks for a waiting name again from `now`.
function startAsk(pending: Pending, now: number): void {
  pending.nextCheckAt = now + issueTime
  pending.failed = false
  pending.failure = null
  pending.logFrom = now
  pending.logReadAt = now
  pending.logReads = 0
  pending.since = now
}

// How long after the last of `tries` in a row that came to nothing the next
// is made, as DNS checks are.
function backoff(tries: number): number {
  return dnsDelays[tries - 1] ?? dnsDelayCap
}

// When Traefik's log is next read for why a name's ask failed: once it
// most likely has, then backing off while it says nothing or can't be read.
function nextLogRead(pending: Pending): number {
  return pending.logReads === 0
    ? pending.since + issueTime
    : pending.logReadAt + backoff(pending.logReads)
}

export interface TraefikFailure {
  /** When Docker took the line, in milliseconds. */
  readonly at: number
  readonly domains: ReadonlyArray<string>
  readonly error: string
  /** Let's Encrypt's error type, such as `accountDoesNotExist`. */
  readonly type: string | null
}

// Traefik's error for a certificate it couldn't get, one JSON object a line
// of its log, after Docker's timestamp:
//   <time> {"level":"error","error":"...","domains":["a.example"],...,
//   "message":"Unable to obtain ACME certificate for domains"}
// Only a whole object at Traefik's error level counts. The access log, on
// the same output, is JSON at info level, where what visitors send is only
// ever a value.
const traefikFailureSchema = z.object({
  domains: z.array(z.string()),
  error: z.string(),
  level: z.literal("error"),
  message: z.enum([
    "Unable to obtain ACME certificate for domains",
    // For the default certificate, which Kiln doesn't ask for by name.
    "Unable to obtain ACME certificate for domain",
  ]),
})
// Its type, and its detail up to the end of the line: lego puts each
// domain's problem on a line of its own.
const acmeProblem = /urn:ietf:params:acme:error:(\w+)(?: :: (.*))?/u

/** A certificate Traefik failed to get, from one line of its log. */
function traefikFailure(line: string): TraefikFailure | null {
  const space = line.indexOf(" ")
  // Docker's time, ahead of anything Traefik wrote.
  const at = Date.parse(line.slice(0, space))
  const logged = line.slice(space + 1)
  if (Number.isNaN(at) || !logged.startsWith("{")) return null
  const parsed = traefikFailureSchema.safeParse(
    Result.getOrNull(Result.try(() => JSON.parse(logged) as unknown))
  )
  if (!parsed.success) return null
  const { domains, error: message } = parsed.data
  const problem = acmeProblem.exec(message)
  // Traefik wraps the problem in `[domain: …]`, whose bracket ends the line.
  const detail = problem?.[2]?.trim().replace(/\]+$/u, "").trim()
  const type = problem?.[1] ?? null
  const error = problem ? `Let's Encrypt: ${detail || type} (${type})` : message
  return {
    at,
    domains: domains.map((domain) => domain.toLowerCase()),
    error: error.replace(/\s+/gu, " ").trim().slice(0, errorLength),
    type,
  }
}

/** Where the bundled Traefik keeps its certificates. */
export function webCertificateStorePath(
  config: Pick<RelayConfig, "dataDirectory">
): string {
  return join(
    config.dataDirectory,
    "infrastructure",
    "traefik",
    "state",
    "acme.json"
  )
}

/** The DNS queries a name check makes. */
export interface DnsQueries {
  /** NS records, from the Relay's resolver. */
  readonly nameservers: (name: string) => Promise<ReadonlyArray<string>>
  /** A nameserver's addresses, from the Relay's resolver. */
  readonly addresses: (host: string) => Promise<ReadonlyArray<string>>
  /** Records asked of `servers` directly. */
  readonly records: (
    servers: ReadonlyArray<string>,
    name: string,
    type: "A" | "AAAA" | "CNAME"
  ) => Promise<ReadonlyArray<string>>
}

const lookupTimeout = { timeout: 2_000, tries: 2 }
const relayResolver = new dns.Resolver(lookupTimeout)

/** Over the network, each giving up within a few seconds. */
export const networkDnsQueries: DnsQueries = {
  addresses: (host) => relayResolver.resolve4(host),
  nameservers: (name) => relayResolver.resolveNs(name),
  records: (servers, name, type) => {
    const resolver = new dns.Resolver(lookupTimeout)
    resolver.setServers([...servers])
    return type === "A"
      ? resolver.resolve4(name)
      : type === "AAAA"
        ? resolver.resolve6(name)
        : resolver.resolveCname(name)
  },
}

/**
 * Whether a hostname resolves, asked of its zone's own nameservers: a
 * resolver asked too early would remember it as missing. `unknown` when
 * they can't be reached.
 */
export function authoritativeNameResolver(
  queries: DnsQueries
): (hostname: string) => Promise<NameAnswer> {
  // Its own nameservers' addresses; null when they can't be found.
  const serversOf = async (
    name: string
  ): Promise<ReadonlyArray<string> | null> => {
    const names = await recoverPromise(
      () => queries.nameservers(name),
      (cause): ReadonlyArray<string> | null =>
        hasCode(cause, dns.NODATA) || hasCode(cause, dns.NOTFOUND) ? [] : null
    )
    if (names === null || names.length === 0) return names
    const addresses = await Promise.all(
      names.map((host) =>
        recoverPromise(
          () => queries.addresses(host),
          (): ReadonlyArray<string> => []
        )
      )
    )
    const unique = [...new Set(addresses.flat())]
    return unique.length > 0 ? unique : null
  }
  // `nodata`: it exists without an address, or `servers` only refer to its
  // own nameservers.
  const addressAnswer = async (
    servers: ReadonlyArray<string>,
    name: string
  ): Promise<NameAnswer | "nodata"> => {
    // An unchanged A can hide a changed AAAA. Compare complete answers,
    // ignoring record order, duplicates and the spelling of a CNAME.
    const answers = await Promise.all(
      (["A", "AAAA", "CNAME"] as const).map((type) =>
        recoverPromise(
          async () =>
            (await queries.records(servers, name, type)).map(
              (value) => `${type}:${value.toLowerCase().replace(/\.$/u, "")}`
            ),
          (cause): [] | "missing" | "unknown" =>
            hasCode(cause, dns.NODATA)
              ? []
              : hasCode(cause, dns.NOTFOUND)
                ? "missing"
                : "unknown"
        )
      )
    )
    const records = answers.flatMap((answer) =>
      typeof answer === "string" ? [] : answer
    )
    if (records.length === 0) {
      if (answers.includes("missing")) return "missing"
      return answers.includes("unknown") ? "unknown" : "nodata"
    }
    // Bun can report ENOTFOUND for an absent family even on a name
    // with valid A records. A timeout is still an incomplete answer.
    if (answers.includes("unknown")) return "unknown"
    return { records: JSON.stringify([...new Set(records)].sort()) }
  }
  return async (hostname) => {
    // Its zone, searched from its parent so the name never reaches a
    // resolver before it exists.
    const labels = hostname.split(".")
    let servers: ReadonlyArray<string> | null = []
    for (
      let index = labels.length > 2 ? 1 : 0;
      index < labels.length - 1 && servers?.length === 0;
      index++
    ) {
      servers = await serversOf(labels.slice(index).join("."))
    }
    if (!servers || servers.length === 0) return "unknown"
    const answer = await addressAnswer(servers, hostname)
    if (answer !== "nodata") return answer
    // It exists, so asking a resolver for its own nameservers is safe. With
    // none it has no address yet; with some, it's its own zone (as under a
    // two-label suffix) and they answer.
    const own = await serversOf(hostname)
    if (own === null) return "unknown"
    if (own.length === 0) return "missing"
    const delegated = await addressAnswer(own, hostname)
    return delegated === "nodata" ? "missing" : delegated
  }
}

// Follow CNAME targets at their own authoritative servers. Compare the
// resulting addresses with a fresh recursive view and the Relay's public
// target. No answer is retained between calls. Proxies and split DNS can
// hide that target, so an operator can explicitly override this check.
export function nameResolver(queries: DnsQueries, target: () => string) {
  const authority = authoritativeNameResolver(queries)
  const direct = async (host: string): Promise<NameAnswer> => {
    const seen = new Set<string>()
    const chain: string[] = []
    for (let name = host; seen.size < 8 && !seen.has(name);) {
      seen.add(name)
      const answer = await authority(name)
      if (typeof answer !== "object")
        return answer === "missing" ? "missing" : "unknown"
      const records = z.array(z.string()).parse(JSON.parse(answer.records))
      const alias = records.find((record) => record.startsWith("CNAME:"))
      if (!alias) return { records: JSON.stringify([...chain, ...records]) }
      chain.push(alias)
      name = alias.slice(6)
    }
    return "unknown"
  }
  const recursive = async (name: string) => {
    const answers = await Promise.all(
      (["A", "AAAA"] as const).map((type) =>
        recoverPromise(
          () => queries.records(["1.1.1.1", "8.8.8.8"], name, type),
          (cause) => {
            if (hasCode(cause, dns.NODATA) || hasCode(cause, dns.NOTFOUND))
              return []
            throw cause
          }
        )
      )
    )
    return new Set(answers.flat())
  }
  const addresses = (answer: { records: string }) =>
    z
      .array(z.string())
      .parse(JSON.parse(answer.records))
      .filter((record) => !record.startsWith("CNAME:"))
      .map((record) => record.slice(record.indexOf(":") + 1))
  return (hostname: string): Promise<NameAnswer> =>
    recoverPromise(
      async (): Promise<NameAnswer> => {
        const answer = await direct(hostname)
        if (typeof answer !== "object") return answer
        const host = certificateTarget(target())
        const targetAnswer = isIP(host) ? null : await direct(host)
        if (typeof targetAnswer === "string") return "unknown"
        const expected = new Set(
          targetAnswer ? addresses(targetAnswer) : [host]
        )
        const actual = addresses(answer)
        if (!actual.length || !expected.size) return "unknown"
        const observed = await recursive(hostname)
        if (
          !observed.size ||
          [...observed].some((ip) => !actual.includes(ip)) ||
          actual.some((ip) => !observed.has(ip))
        )
          return "propagating"
        if (actual.some((ip) => !expected.has(ip)))
          return { ...answer, elsewhere: host }
        return answer
      },
      () => "unknown" as const
    )
}

function hasCode(cause: unknown, code: string): boolean {
  return Predicate.hasProperty(cause, "code") && cause.code === code
}
