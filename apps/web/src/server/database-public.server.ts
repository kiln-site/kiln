import { relayDatabasePublicStatusSchema } from "@workspace/contracts"
import { Effect } from "effect"
import { z } from "zod"

import {
  listResourceAddressesEffect,
  listResourceWebHostnamesEffect,
  markAddressesRemovingEffect,
  type WebHostnameResource,
} from "@/effect/addresses"
import {
  HostnameInUseError,
  InvalidRequestError,
  ResourceNotFoundError,
  StateConflictError,
} from "@/effect/errors"
import { canonicalHostname } from "@/effect/hostname-claims"
import { promiseEffect } from "@/effect/promise"
import { dnsKey } from "@/lib/dns-operations"
import { requireRelayPermission } from "@/lib/access-control"
import { publishRealtimeChange } from "@/lib/realtime-source.server"
import { exclusive, partKey, resourceKey, shared } from "@/operations/lanes"
import { asking, operation, signedIn, type Asker } from "@/operations/operation"
import {
  generateAppHostnameEffect,
  publishWebHostnameChange,
  reconcileResourceAddressesEffect,
  saveWebRouteHostnamesEffect,
} from "@/server/addresses.server"
import { domainActor } from "@/server/domain-access.server"
import { explainHostnameInUseEffect } from "@/server/domain-resource-access.server"
import { databaseRpc, requiredRelay } from "@/server/managed-database-access"

// A database's public names are rows of its Domains table, as an App's are:
// added, renamed and deleted there one at a time (`database.names.add`,
// `database.names.update`, `webHostname.release`), from its Network page and
// the CLI alike, each held by it alone, with a record that points at its
// Relay and never goes through Cloudflare's proxy. One with a
// name is open to the internet at a port, the same for each; one without is
// closed. Its Relay's Traefik gets a certificate for each name, and its gate
// holds the port and serves them. The Relay keeps the port and the names it was given,
// and says how opening it stands in the database's listing.

interface DatabasePublicScope {
  databaseId: string
  relayId: string
}

const databaseResource = (scope: DatabasePublicScope): WebHostnameResource => ({
  relayId: scope.relayId,
  resourceId: scope.databaseId,
  resourceType: "database",
})

/**
 * What changing whether a database is public, or its names, holds: one
 * change at a time, beside the database's other everyday changes, with
 * deleting it turning them away, and its names' DNS records.
 */
export const databasePublicLocks = (scope: DatabasePublicScope) => [
  shared(resourceKey("database", scope.relayId, scope.databaseId)),
  exclusive(
    partKey(resourceKey("database", scope.relayId, scope.databaseId), "public")
  ),
  exclusive(dnsKey(databaseResource(scope))),
]

const authorizePublic = ({
  input,
  user,
}: {
  input: DatabasePublicScope
  user: Parameters<typeof signedIn>[0]
}) =>
  signedIn(user).pipe(
    Effect.tap((person) =>
      promiseEffect(() =>
        requireRelayPermission({
          databaseId: input.databaseId,
          permission: "database.network.public-port.write",
          relayId: input.relayId,
          user: person,
        })
      )
    )
  )

/** Tells the database's pages, and every Domains table, what changed. */
export const publishDatabasePublicChange = (scope: DatabasePublicScope) =>
  Effect.sync(() => {
    publishWebHostnameChange([scope.relayId])
    publishRealtimeChange({
      audience: { kind: "relays", relayIds: [scope.relayId] },
      scope: { relayId: scope.relayId },
      topics: ["databases"],
      type: "hearth.invalidate",
    })
  })

// Whether the database is open to the internet, or opening, on its Relay,
// and at which port.
async function publicNow(
  relay: Awaited<ReturnType<typeof requiredRelay>>,
  databaseId: string,
  subject: string
): Promise<{ hostnames: ReadonlyArray<string>; port: number } | null> {
  const [item] = z
    .array(
      z
        .object({
          database: z
            .object({ public: relayDatabasePublicStatusSchema.nullable() })
            .loose()
            .optional(),
        })
        .loose()
    )
    .parse(
      await databaseRpc(
        relay,
        "database.list",
        { requests: [{ id: databaseId, view: "detail" }] },
        30_000,
        subject
      )
    )
  if (!item?.database) {
    throw ResourceNotFoundError.make({
      message: "Database not found",
      resource: "database",
    })
  }
  return item.database.public
}

/** The port a database's names are reached at, or null while it's closed. */
export const databasePublicPortEffect = (
  scope: DatabasePublicScope,
  subject: string
) =>
  promiseEffect(async () => {
    const relay = await requiredRelay(scope.relayId)
    return (await publicNow(relay, scope.databaseId, subject))?.port ?? null
  })

// Tells its Relay its names and port, or that it's closed.
const writePublic = (
  relay: Awaited<ReturnType<typeof requiredRelay>>,
  databaseId: string,
  subject: string,
  value: { hostnames: Array<string>; port: number } | null
) =>
  promiseEffect(() =>
    databaseRpc(
      relay,
      "database.public.write",
      // In one order, so the same names are the same certificate.
      {
        databaseId,
        public: value && { ...value, hostnames: [...value.hostnames].sort() },
      },
      30_000,
      subject
    )
  )

// Its names, as its Domains table lists them.
const namesOf = (resource: WebHostnameResource) =>
  listResourceWebHostnamesEffect(resource).pipe(
    Effect.map((rows) =>
      rows.filter((row) => row.status !== "removing").map((row) => row.hostname)
    )
  )

/** A database's names as one change leaves them. */
export interface DatabaseNamesChange {
  // Also a name generated under its owner's default vanity domain, or
  // Kiln's, as an App's first address is.
  generate?: boolean
  hostnames: ReadonlyArray<string>
  // The port all its names are reached at; the one it has when left out.
  port?: number
  // The port it opens at when it's closed and no other is given; one
  // that's open keeps its own.
  opensAt?: number
}

/**
 * Gives a database these names, and the port they're reached at: the one
 * handler each change to one of its names saves through. A database with a name is open to the internet
 * and one without is closed: its first name opens it, and deleting its last
 * closes it. Each new name is claimed as a web route's is, and refused the
 * same way; one it no longer lists is let go, its record deleted. Its Relay
 * gets them first, for their certificates. A change its Relay
 * refuses leaves it as it was. Answers its names and the port they're
 * reached at, null once it's closed. The caller holds `databasePublicLocks`.
 */
export const saveDatabaseNamesEffect = Effect.fn("databases.names.save")(
  function* (
    scope: DatabasePublicScope,
    change: DatabaseNamesChange,
    { person, subject }: Asker
  ) {
    const resource = databaseResource(scope)
    const relay = yield* promiseEffect(() => requiredRelay(scope.relayId))
    const open = yield* promiseEffect(() =>
      publicNow(relay, scope.databaseId, subject)
    )
    const before = new Set(yield* namesOf(resource))
    const wanted = [...new Set(change.hostnames.map(canonicalHostname))]
    const write = (value: { hostnames: Array<string>; port: number } | null) =>
      writePublic(relay, scope.databaseId, subject, value)
    const save = <R>(
      hostnames: ReadonlyArray<string>,
      relayChange: Effect.Effect<unknown, unknown, R>
    ) =>
      saveWebRouteHostnamesEffect(
        { actor: domainActor(person), hostnames, resource },
        relayChange
      ).pipe(
        Effect.catchIf(
          (error): error is HostnameInUseError =>
            error instanceof HostnameInUseError,
          (error) => explainHostnameInUseEffect(person, error)
        )
      )

    let port: number | null = null
    if (wanted.length === 0 && !change.generate) {
      // Closed: its Relay removes its gate before its names go, so nothing
      // reaches it at a name another instance may take next.
      yield* save([], open ? write(null) : Effect.void)
    } else {
      const reachedAt = change.port ?? open?.port ?? change.opensAt
      if (reachedAt === undefined) {
        return yield* InvalidRequestError.make({
          message: "Choose the port it's reached at",
        })
      }
      port = reachedAt
      yield* Effect.gen(function* () {
        if (change.generate) {
          const generated = yield* generateAppHostnameEffect(resource)
          if (!generated) {
            return yield* StateConflictError.make({
              message:
                "Kiln has no vanity domain to name it under. Add one on the Domains page, or enter a domain.",
            })
          }
          if (!wanted.includes(generated)) wanted.push(generated)
        }
        yield* save(
          wanted,
          Effect.gen(function* () {
            // Only a name it holds: its certificate is asked for at each.
            const held = new Set(
              (yield* listResourceAddressesEffect(resource)).map(
                (row) => row.hostname
              )
            )
            const loose = wanted.find((hostname) => !held.has(hostname))
            if (loose) {
              return yield* InvalidRequestError.make({
                message: `${loose} isn't under a domain on the Domains page. Connect its Cloudflare zone, or add it as managed elsewhere.`,
              })
            }
            yield* write({ hostnames: wanted, port: reachedAt })
          })
        )
      }).pipe(
        // Refused, it stays as it was: its Relay is given back what it had,
        // in case it saved the change before its answer was lost, and only
        // then do the names this claimed go. Unsure, they stay claimed.
        Effect.tapError(() =>
          Effect.gen(function* () {
            yield* write(
              open ? { hostnames: [...open.hostnames], port: open.port } : null
            )
            yield* markAddressesRemovingEffect(
              (yield* listResourceAddressesEffect(resource))
                .filter(
                  (row) =>
                    row.status !== "removing" && !before.has(row.hostname)
                )
                .map((row) => row.id)
            )
            yield* reconcileResourceAddressesEffect(resource)
          }).pipe(Effect.ignore)
        )
      )
    }
    // A generated name goes too once it's no longer listed, as a web
    // route's doesn't.
    const set = new Set(wanted)
    yield* markAddressesRemovingEffect(
      (yield* listResourceAddressesEffect(resource))
        .filter(
          (row) =>
            row.generated && row.status !== "removing" && !set.has(row.hostname)
        )
        .map((row) => row.id)
    )
    yield* reconcileResourceAddressesEffect(resource).pipe(
      // Each name's row shows what failed; the DNS worker retries it.
      Effect.ignore
    )
    return { hostnames: wanted, port }
  }
)

/**
 * Adds one name to a database's, or one generated when none is given. Its
 * others are read once its lanes are held, so a change made meanwhile is
 * kept. Its first opens it, at the port given; given a port, every name is
 * reached at it.
 */
export const addDatabaseName = operation<
  DatabasePublicScope & {
    hostname?: string
    /** Moves every name to it, as well as opening it there. */
    port?: number
    /**
     * Where its first name opens it, as its form shows before anyone
     * changes it: read once its lanes are held, so one opened meanwhile
     * keeps the port it was opened at.
     */
    opensAt?: number
  }
>()({
  name: "database.names.add",
  doing: "Changing this database's domains",
  authorize: authorizePublic,
  locks: ({ input }) => databasePublicLocks(input),
  run: (args) =>
    Effect.gen(function* () {
      const { hostname, opensAt, port, ...scope } = args.input
      const names = yield* namesOf(databaseResource(scope))
      const saved = yield* saveDatabaseNamesEffect(
        scope,
        {
          ...(hostname === undefined
            ? { generate: true, hostnames: names }
            : { hostnames: [...names, hostname] }),
          ...(port === undefined ? {} : { port }),
          ...(opensAt === undefined ? {} : { opensAt }),
        },
        yield* asking(args)
      )
      // The one it gave, generated or as it's kept.
      const added =
        hostname === undefined
          ? saved.hostnames.find((name) => !names.includes(name))
          : canonicalHostname(hostname)
      return { hostname: added ?? "", port: saved.port }
    }),
  audit: ({ input }) => ({
    id: input.databaseId,
    kind: "database",
    relayId: input.relayId,
  }),
  publish: ({ input }) => publishDatabasePublicChange(input),
})

/** A change to one of a database's names: what it names changes. */
export interface DatabaseNameChange {
  /** Renames it: the new name is claimed and the old let go together. */
  hostname?: string
  /** The port all its names are reached at, as they share one. */
  port?: number
}

/**
 * Changes one of a database's names, as editing its row on the Domains
 * table does: renames it, or moves the port all its names are reached at.
 * Its names are read once its lanes are held, so one added or renamed
 * meanwhile is kept.
 */
export const updateDatabaseName = operation<
  DatabasePublicScope & { change: DatabaseNameChange; hostname: string }
>()({
  name: "database.names.update",
  doing: "Changing this database's domains",
  authorize: authorizePublic,
  locks: ({ input }) => databasePublicLocks(input),
  run: (args) =>
    Effect.gen(function* () {
      const { change, hostname, ...scope } = args.input
      if (change.hostname === undefined && change.port === undefined) {
        return yield* InvalidRequestError.make({
          message: "Name what of the domain changes: its name or its port",
        })
      }
      const names = yield* namesOf(databaseResource(scope))
      const name = canonicalHostname(hostname)
      if (!names.includes(name)) {
        return yield* ResourceNotFoundError.make({
          message: `${hostname} isn't one of this database's domains`,
          resource: "domain",
        })
      }
      const renamed =
        change.hostname === undefined
          ? name
          : canonicalHostname(change.hostname)
      if (renamed !== name && names.includes(renamed)) {
        return yield* InvalidRequestError.make({
          message: `${renamed} is already one of this database's domains`,
        })
      }
      const saved = yield* saveDatabaseNamesEffect(
        scope,
        {
          hostnames: names.map((other) => (other === name ? renamed : other)),
          ...(change.port === undefined ? {} : { port: change.port }),
        },
        yield* asking(args)
      )
      return { hostname: renamed, port: saved.port }
    }),
  audit: ({ input }) => ({
    id: input.databaseId,
    kind: "database",
    relayId: input.relayId,
  }),
  publish: ({ input }) => publishDatabasePublicChange(input),
})
