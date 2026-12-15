import {
  projectRelayInstanceOverview,
  relayIdSchema,
  relayInstancePortInputsSchema,
  relayInstancePortLeaseReleaseSchema,
  relayInstancePortLeaseRequestSchema,
  relayInstancePortLeaseSchema,
  relayInstancePortNameSchema,
  relayInstancePortsWriteResultSchema,
  type RelayInstance,
  type RelayInstancePendingPrimaryPort,
  type RelayInstancePortAllocation,
  type RelayInstancePortInput,
  type RelayInstancePortProtocol,
  type RelayInstancePortsState,
} from "@workspace/contracts"
import { Effect } from "effect"
import { z } from "zod"

import { hostPort } from "@/components/network/ports"
import {
  InvalidRequestError,
  RelayUnavailableError,
  ResourceNotFoundError,
  StateConflictError,
} from "@/effect/errors"
import { promiseEffect } from "@/effect/promise"
import { runAppEffect } from "@/effect/runtime"
import {
  hasPlatformPermission,
  requireRelayPermissionEffect,
} from "@/lib/access-control"
import type { AuthenticatedUser } from "@/lib/auth-session"
import type { PortLease } from "@/lib/instance-verbs/kind.server"
import { publishRealtimeChange } from "@/lib/realtime-source.server"
import { invalidateRelayCache, relayCachePolicy } from "@/lib/relay-client"
import { provisionInstanceDomainBestEffort } from "@/server/addresses.server"
import { requiredRelayInstance } from "@/server/bricks.server"
import {
  instanceRelay,
  readServerWorkspace,
  relayFetch,
} from "@/server/relay-snapshots.server"
import { resourceOperation } from "@/server/resource-operation.server"

// A game server's ports: the public port its Network page reserves while
// its dialog is open, an operation the page's server functions
// (`server/relay.ts`) run in their handlers; and one port added, changed or
// removed at a time, which the game server's verbs
// (`lib/instance-verbs/servers.server.ts`) run for the operations every
// kind with ports has (`server/instance-verbs.server.ts`), from its page
// and the CLI alike.

const instanceInputSchema = z.object({
  instanceId: z.string().min(1),
  relayId: relayIdSchema,
})

export const portLeaseInputSchema = instanceInputSchema.extend(
  relayInstancePortLeaseRequestSchema.omit({ overridePortRange: true }).shape
)

export const portLeaseReleaseInputSchema = instanceInputSchema.extend(
  relayInstancePortLeaseReleaseSchema.shape
)

type ServerInput = z.infer<typeof instanceInputSchema>

async function relayInstanceRequest(
  subject: string,
  relayId: string,
  path: string,
  init: RequestInit,
  timeoutMs?: number
): Promise<unknown> {
  const relay = await instanceRelay(relayId)
  const response = await relayFetch(relay, path, init, timeoutMs, subject)
  return response.json()
}

const portsPath = (input: ServerInput) =>
  `/v1/instances/${encodeURIComponent(input.instanceId)}/ports`

// Saves a list of ports derived from a read, and answers with the server
// as its Relay left it and what the save did, as the Relay says.
async function updateInstancePortsHandler(
  data: ServerInput & {
    readonly ports: ReadonlyArray<RelayInstancePortInput>
    // The ports the list was derived from, which the Relay checks inside
    // its lane.
    readonly expected: RelayInstancePortsState
    /**
     * The caller named the game port's public port. Its addresses follow
     * it even when this save changed nothing: an earlier save may have
     * moved it without Hearth hearing back, and so without telling DNS.
     */
    readonly gamePublicPortNamed?: boolean
  },
  subject: string
) {
  const value = await relayInstanceRequest(
    subject,
    data.relayId,
    portsPath(data),
    {
      body: JSON.stringify({ expected: data.expected, ports: data.ports }),
      headers: { "Content-Type": "application/json" },
      method: "PUT",
    },
    240_000
  )
  const { changed, instance, recreated } =
    relayInstancePortsWriteResultSchema.parse(value)
  // Its addresses follow its game port's public port.
  const movedGamePort =
    changed &&
    data.ports.some(
      (port) => port.id === "primary" && port.externalPort !== undefined
    )
  if (movedGamePort || data.gamePublicPortNamed) {
    await provisionInstanceDomainBestEffort(instance, data.relayId)
  }
  if (changed) {
    await runAppEffect(
      "relay.snapshot.invalidate",
      invalidateRelayCache(relayCachePolicy.snapshot(data.relayId))
    )
    publishRealtimeChange({
      instance,
      relayId: data.relayId,
      type: "instance.upsert",
    })
  }
  return {
    server: {
      ...projectRelayInstanceOverview(instance),
      relayId: data.relayId,
    },
    changed,
    recreated,
  }
}

/**
 * Has the Relay reserve a public port for a game server, the one asked for
 * or one it picks, until it's saved or the reservation lapses.
 */
export const leaseInstancePort = resourceOperation({
  kind: "instance",
  id: (input: z.infer<typeof portLeaseInputSchema>) => input.instanceId,
  name: "instance.port.reserve",
  lock: "shared",
  doing: "Changing this game server's ports",
  permission: (input) =>
    input.externalPort === undefined
      ? "instance.network.write"
      : "instance.network.public-port.write",
  run: reserveInstancePortHandler,
})

async function reserveInstancePortHandler(
  user: AuthenticatedUser,
  data: z.infer<typeof portLeaseInputSchema>,
  subject: string
) {
  const relay = await instanceRelay(data.relayId)
  const response = await relayFetch(
    relay,
    portsPath(data),
    {
      body: JSON.stringify({
        externalPort: data.externalPort,
        leaseId: data.leaseId,
        overridePortRange: hasPlatformPermission(
          user,
          "platform.network.override-public-port-range"
        ),
        protocol: data.protocol,
      }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    },
    undefined,
    subject
  )
  const value = await response.json()
  return relayInstancePortLeaseSchema.parse(value)
}

/** Gives back a public port reserved and not saved. */
export const releaseInstancePortLease = resourceOperation({
  kind: "instance",
  id: (input: z.infer<typeof portLeaseReleaseInputSchema>) => input.instanceId,
  name: "instance.port.release",
  lock: "shared",
  doing: "Changing this game server's ports",
  permission: () => "instance.network.write",
  run: async (_user, data, subject) => {
    await releaseInstancePortHandler(data, subject)
    return { released: true as const }
  },
})

async function releaseInstancePortHandler(
  data: z.infer<typeof portLeaseReleaseInputSchema>,
  subject: string
) {
  await relayInstanceRequest(subject, data.relayId, portsPath(data), {
    body: JSON.stringify({ leaseId: data.leaseId }),
    headers: { "Content-Type": "application/json" },
    method: "DELETE",
  })
}

/** One of a game server's ports, as its Network page's Routes table shows it. */
export interface ServerPort {
  /** Its allocation ID: `primary`, `brick-…`, or eight hex digits. */
  readonly id: string
  readonly name: string
  /** Its game port, one its Brick opens, or one added to it. */
  readonly kind: RelayInstancePortAllocation["kind"]
  /** Null for a game port that isn't configured. */
  readonly internalPort: number | null
  /** Null until it has one: a game port pending a restart has none yet. */
  readonly externalPort: number | null
  readonly protocol: RelayInstancePortProtocol | null
  /**
   * Open while its container runs, stopped otherwise; a game port assigned
   * while it ran opens when it next restarts.
   */
  readonly status: "open" | "stopped" | "pending-restart" | "not-configured"
}

const DEFAULT_SERVER = "Default Server"

/**
 * Its ports as its Network page lists them: its game port first, as a row
 * of its own while it has none, pending a restart or not configured.
 */
function serverPorts(server: {
  readonly observedState: string
  readonly pendingPrimaryPort?: RelayInstancePendingPrimaryPort | undefined
  readonly ports: ReadonlyArray<RelayInstancePortAllocation>
}): Array<ServerPort> {
  const pending = server.pendingPrimaryPort
  const unassigned: Array<ServerPort> = server.ports.some(
    ({ kind }) => kind === "primary"
  )
    ? []
    : [
        {
          id: "primary",
          name: DEFAULT_SERVER,
          kind: "primary",
          internalPort: pending?.internalPort ?? null,
          externalPort: null,
          protocol: pending?.protocol ?? null,
          status: pending ? "pending-restart" : "not-configured",
        },
      ]
  const status = server.observedState === "running" ? "open" : "stopped"
  return [
    ...unassigned,
    ...server.ports.map((port): ServerPort => ({
      id: port.id,
      name: port.name,
      kind: port.kind,
      internalPort: port.internalPort,
      externalPort: port.externalPort,
      protocol: port.protocol,
      status,
    })),
  ]
}

/** Where players reach a port, from the address its Relay publishes. */
export const portAddress = (
  publicHost: string | null | undefined,
  port: ServerPort
) =>
  publicHost && port.externalPort !== null
    ? hostPort(publicHost, port.externalPort)
    : null

/**
 * A game server's ports, for someone who may read its network, as its
 * Network page reads them.
 */
export const readServerPorts = Effect.fn("Servers.ports")(function* (
  user: AuthenticatedUser,
  server: { readonly id: string; readonly relayId: string }
) {
  yield* requireRelayPermissionEffect({
    user,
    relayId: server.relayId,
    permission: "instance.network.read",
    instanceId: server.id,
  })
  const workspace = yield* promiseEffect(() =>
    readServerWorkspace(user, server.id)
  )
  const found =
    workspace.status === "found" ? workspace.snapshot.instances[0] : undefined
  if (!found) {
    return yield* ResourceNotFoundError.make({
      message: "Game server not found",
      resource: "instance",
    })
  }
  return {
    publicHost: found.publicHost ?? null,
    ports: serverPorts(found),
  }
})

/** A game server's ports changed, and how the one changed stands now. */
export interface PortChange {
  readonly server: SavedPorts["server"]
  /** None once it's removed. */
  readonly port: ServerPort | null
  /** Its game port was assigned while it ran, and opens when it restarts. */
  readonly restartRequired: boolean
  /**
   * The change made its container again and started it, so it's restarting
   * now; unlike `restartRequired`, nothing is left for anyone to do.
   */
  readonly restarting: boolean
  /** False when it already stood as asked, and nothing was saved. */
  readonly changed: boolean
}

type SavedPorts = Awaited<ReturnType<typeof updateInstancePortsHandler>>

/**
 * A port to add: its public port is the one asked for, one already
 * reserved for it, or one picked.
 */
export interface AddPortInput extends ServerInput {
  readonly name: string
  readonly internalPort: number
  readonly protocol: RelayInstancePortProtocol
  readonly externalPort?: number | undefined
  readonly lease?: PortLease | undefined
}

/**
 * One port, by its ID or its name, and what changes of it: a public port
 * asked for, or one already reserved for it, moves the game port.
 */
export interface UpdatePortInput extends ServerInput {
  readonly port: string
  readonly name?: string | undefined
  readonly internalPort?: number | undefined
  readonly protocol?: RelayInstancePortProtocol | undefined
  readonly externalPort?: number | undefined
  readonly lease?: PortLease | undefined
}

/** One port to remove, by its ID or its name. */
export interface RemovePortInput extends ServerInput {
  readonly port: string
}

const refused = (message: string) => InvalidRequestError.make({ message })

// A public port is asked for, or handed over already reserved, not both.
function oneLease(input: {
  readonly externalPort?: number | undefined
  readonly lease?: PortLease | undefined
}) {
  if (input.externalPort !== undefined && input.lease !== undefined) {
    throw refused(
      "Ask for a public port or give one already reserved, not both"
    )
  }
}

// Its ports as its Relay has them now, read once their lane is held, so a
// change someone else saved meanwhile is kept. A container Kiln didn't
// create keeps its own: which made it never changes, and the Relay refuses
// such a save anyway, so it isn't part of what a save expects.
async function portsNow(input: ServerInput): Promise<RelayInstance> {
  const instance = await requiredRelayInstance(
    await instanceRelay(input.relayId),
    input.instanceId
  )
  if (!instance.managedByRelay) {
    throw StateConflictError.make({
      message:
        "Kiln didn't create this game server's container, so its ports can't be changed",
    })
  }
  return instance
}

// A port as a save sends it back unchanged.
const kept = ({
  id,
  internalPort,
  name,
  protocol,
}: RelayInstancePortAllocation): RelayInstancePortInput => ({
  id,
  internalPort,
  name,
  protocol,
})

// Everything a change decides from what it read: every allocation in full,
// public port included, and the game port set aside for its next restart.
// The Relay accepts the save only while they stand so.
const expectedState = (current: RelayInstance): RelayInstancePortsState => ({
  allocations: current.ports,
  pendingPrimaryPort: current.pendingPrimaryPort ?? null,
})

// The list a save would send, or refused as the page's form refuses it.
function checkedPorts(ports: ReadonlyArray<RelayInstancePortInput>) {
  const parsed = relayInstancePortInputsSchema.safeParse(ports)
  if (parsed.success) return parsed.data
  const issue = parsed.error.issues[0]
  const field = issue?.path[1]
  throw refused(
    issue?.path.length === 0 && issue.code === "too_big"
      ? "A game server has at most 16 ports"
      : field === "name"
        ? "Name the port."
        : field === "internalPort" && issue?.code !== "custom"
          ? "Enter an internal port from 1 to 65535."
          : (issue?.message ?? "That port can't be saved.")
  )
}

// A name as the Relay keeps it, trimmed.
function portName(name: string) {
  const parsed = relayInstancePortNameSchema.safeParse(name)
  if (parsed.success) return parsed.data
  throw refused(
    name.trim() === ""
      ? "Name the port."
      : "A port's name is at most 32 characters."
  )
}

/** The port a request names, among a game server's as its Relay has them. */
type NamedPort =
  | { readonly kind: "allocated"; readonly port: RelayInstancePortAllocation }
  // Its game port while it has none: the page's Default Server row.
  | {
      readonly kind: "unassigned"
      readonly pending: RelayInstancePendingPrimaryPort | undefined
    }

// By its allocation ID, else by its name where only one has it: the
// Default Server row a game server without its game port lists is one of
// those named Default Server.
function namedPort(instance: RelayInstance, named: string): NamedPort {
  const byId = instance.ports.find(({ id }) => id === named)
  if (byId) return { kind: "allocated", port: byId }
  const hasPrimary = instance.ports.some(({ kind }) => kind === "primary")
  const unassigned: NamedPort = {
    kind: "unassigned",
    pending: instance.pendingPrimaryPort,
  }
  if (!hasPrimary && named === "primary") return unassigned
  const byName: Array<NamedPort & { readonly id: string }> = [
    ...(!hasPrimary && named === DEFAULT_SERVER
      ? [{ ...unassigned, id: "primary" }]
      : []),
    ...instance.ports
      .filter(({ name }) => name === named)
      .map((port) => ({ kind: "allocated" as const, port, id: port.id })),
  ]
  if (byName.length > 1) {
    throw refused(
      `Several ports are named ${named}. Name one by its ID: ${byName
        .map(({ id }) => id)
        .join(", ")}`
    )
  }
  const [port] = byName
  if (port) return port
  throw ResourceNotFoundError.make({
    message: `This game server has no port named ${named} or with that ID`,
    resource: "port",
  })
}

// The public port one being saved takes. One already reserved for it, as
// the page's dialog holds, is saved with as it is and left to whoever
// reserved it: the dialog gives it back when it closes, and keeps it
// meanwhile so a save that failed can be tried again. Otherwise one is
// reserved here, and given back if the save fails, so a port is never held
// for a change that didn't happen. One the save took is already the
// server's, and giving it back does nothing. A reservation whose answer
// was lost can't be given back, since its ID never arrived; like one that
// can't be given back, it lapses on its own once its lease expires, two
// minutes after it's made (`PORT_LEASE_TTL_MS` in the Relay's
// `lifecycle.ts`).
async function withLease<A>(
  user: AuthenticatedUser,
  input: ServerInput & {
    readonly externalPort?: number | undefined
    readonly lease?: PortLease | undefined
    readonly protocol: RelayInstancePortProtocol
  },
  subject: string,
  save: (lease: PortLease) => Promise<A>
) {
  if (input.lease)
    return save(await heldLease(user, input, input.lease, subject))
  const lease = await reserveInstancePortHandler(
    user,
    {
      instanceId: input.instanceId,
      protocol: input.protocol,
      relayId: input.relayId,
      ...(input.externalPort === undefined
        ? {}
        : { externalPort: input.externalPort }),
    },
    subject
  )
  const release = promiseEffect(() =>
    releaseInstancePortHandler(
      {
        instanceId: input.instanceId,
        leaseId: lease.id,
        relayId: input.relayId,
      },
      subject
    )
  ).pipe(
    Effect.catch((cause) =>
      Effect.logWarning(
        `Port ${lease.externalPort} reserved for game server ${input.instanceId} could not be given back; it lapses on its own`,
        cause
      )
    )
  )
  return runAppEffect(
    "Servers.ports.lease",
    // However the save ends without taking it, an interruption too.
    promiseEffect(() => save(lease)).pipe(Effect.onError(() => release))
  )
}

// A reservation someone hands over, as its Relay holds it. A Relay asked
// to save with one it doesn't hold, lapsed or never made, reserves the port
// it names instead, which would let whoever names one choose a public port
// without the permission that takes. So for anyone who may not choose one
// it's asked for again by its ID alone first: the Relay renews one it
// holds, at the port it has, and answers anything else with another, which
// is given back and refused. Someone who may choose one is naming a port
// they could have asked for outright.
async function heldLease(
  user: AuthenticatedUser,
  input: ServerInput & { readonly protocol: RelayInstancePortProtocol },
  held: PortLease,
  subject: string
): Promise<PortLease> {
  const mayChoose = await runAppEffect(
    "Servers.ports.lease.mayChoose",
    requireRelayPermissionEffect({
      user,
      relayId: input.relayId,
      permission: "instance.network.public-port.write",
      instanceId: input.instanceId,
    }).pipe(
      Effect.as(true),
      Effect.catchTag("PermissionDeniedError", () => Effect.succeed(false))
    )
  )
  if (mayChoose) return held
  const renewed = await reserveInstancePortHandler(
    user,
    {
      instanceId: input.instanceId,
      leaseId: held.id,
      protocol: input.protocol,
      relayId: input.relayId,
    },
    subject
  )
  if (renewed.id === held.id && renewed.externalPort === held.externalPort) {
    return held
  }
  await runAppEffect(
    "Servers.ports.lease.stray",
    promiseEffect(() =>
      releaseInstancePortHandler(
        {
          instanceId: input.instanceId,
          leaseId: renewed.id,
          relayId: input.relayId,
        },
        subject
      )
    ).pipe(
      Effect.catch((cause) =>
        Effect.logWarning(
          `Port ${renewed.externalPort} reserved for game server ${input.instanceId} could not be given back; it lapses on its own`,
          cause
        )
      )
    )
  )
  throw StateConflictError.make({
    message:
      "That public port is no longer reserved for this port. Close this and open it again to reserve another.",
  })
}

// How many times one port's change reads the ports and saves, while a save
// that outlived Hearth's deadline still changes them on the Relay.
const PORT_CHANGE_TRIES = 3

// The Relay refused a save derived from ports it no longer has.
const portsChangedMeanwhile = (error: unknown) =>
  error instanceof RelayUnavailableError && error.code === "state_conflict"

// One port's change: reads the ports as the Relay has them, and saves a
// list derived from them, telling the Relay what they were. Hearth's lane
// keeps its own changes apart, but one whose answer never came frees it
// while the Relay may still be saving, and answering reads with the ports
// it had: the Relay then refuses a list derived from those, inside its own
// lane, and the change reads them again and is made again. Even a change
// that would leave them as they are is sent: only the Relay can say it
// already stands so, once whatever was still saving is done.
function changingOnePort<A>(
  input: ServerInput,
  subject: string,
  change: (
    current: RelayInstance,
    save: (
      ports: ReadonlyArray<RelayInstancePortInput>,
      gamePublicPortNamed?: boolean
    ) => Promise<SavedPorts>
  ) => Promise<A>
): Promise<A> {
  return runAppEffect(
    "Servers.ports.change",
    promiseEffect(async () => {
      const current = await portsNow(input)
      const expected = expectedState(current)
      return change(current, (ports, gamePublicPortNamed) =>
        updateInstancePortsHandler(
          {
            expected,
            ...(gamePublicPortNamed ? { gamePublicPortNamed } : {}),
            instanceId: input.instanceId,
            ports: checkedPorts(ports),
            relayId: input.relayId,
          },
          subject
        )
      )
    }).pipe(
      Effect.retry({
        times: PORT_CHANGE_TRIES - 1,
        while: portsChangedMeanwhile,
      }),
      Effect.catchIf(portsChangedMeanwhile, () =>
        StateConflictError.make({
          message:
            "This game server's ports kept changing while this change was being made, so it wasn't saved. List them and try again.",
        })
      )
    )
  )
}

// The change's answer, as its Relay says the save went: the server as it
// left it, and the port. A save that made its container again and left it
// desired running restarted it; one that only set aside a game port for
// its next restart, or asked for nothing new, left the container as it
// was.
function answered(saved: SavedPorts, id: string | undefined): PortChange {
  return {
    server: saved.server,
    port: serverPorts(saved.server).find((port) => port.id === id) ?? null,
    restartRequired: saved.server.pendingPrimaryPort !== undefined,
    restarting: saved.recreated && saved.server.desiredState === "running",
    changed: saved.changed,
  }
}

/**
 * Adds a port to a game server, as the page's Add Route dialog does: at the
 * public port its dialog reserved, or one reserved first, the one asked for
 * or one its Relay picks; its other ports are read once their lane is held.
 */
export async function addServerPort(
  user: AuthenticatedUser,
  input: AddPortInput,
  subject: string
): Promise<PortChange> {
  oneLease(input)
  const port = {
    internalPort: input.internalPort,
    name: portName(input.name),
    protocol: input.protocol,
  }
  return changingOnePort(input, subject, async (current, save) => {
    const others = current.ports.map(kept)
    // Refused before anything is reserved.
    checkedPorts([...others, port])
    const saved = await withLease(user, input, subject, (lease) =>
      save([
        ...others,
        { ...port, externalPort: lease.externalPort, leaseId: lease.id },
      ])
    )
    // The Relay names a new port; it's the one that wasn't there.
    const added = saved.server.ports.find(
      ({ id }) => !current.ports.some((existing) => existing.id === id)
    )
    return answered(saved, added?.id)
  })
}

/**
 * Changes one of a game server's ports, as editing its row on the page
 * does. The game port keeps its name, and only its public port may move;
 * a game port assigned while the server runs opens when it next restarts.
 * One left as it is saves nothing, so its container isn't made again.
 */
export async function updateServerPort(
  user: AuthenticatedUser,
  input: UpdatePortInput,
  subject: string
): Promise<PortChange> {
  oneLease(input)
  if (
    input.name === undefined &&
    input.internalPort === undefined &&
    input.protocol === undefined &&
    input.externalPort === undefined &&
    input.lease === undefined
  ) {
    throw refused(
      "Say what to change of the port: its name, internal port, protocol or public port."
    )
  }
  return changingOnePort(input, subject, async (current, save) => {
    const named = namedPort(current, input.port)
    const others = current.ports.map(kept)
    const gamePortName = (name: string | undefined) => {
      if (name !== undefined && name.trim() !== DEFAULT_SERVER) {
        throw refused("The game port is always named Default Server")
      }
    }

    if (named.kind === "unassigned") {
      // Assigning it, as its row does: its Relay picks its public port.
      // One already set aside as asked is the Relay's to answer
      // unchanged.
      gamePortName(input.name)
      if (input.externalPort !== undefined || input.lease !== undefined) {
        throw refused(
          "Its Relay picks the game port's public port as it's assigned"
        )
      }
      const internalPort = input.internalPort ?? named.pending?.internalPort
      if (internalPort === undefined) {
        throw refused("Give the game port's internal port")
      }
      const protocol = input.protocol ?? named.pending?.protocol ?? "tcp"
      const saved = await save([
        { id: "primary", internalPort, name: DEFAULT_SERVER, protocol },
        ...others,
      ])
      return answered(saved, "primary")
    }

    const { port } = named
    if (port.kind === "primary") gamePortName(input.name)
    const next = {
      id: port.id,
      internalPort: input.internalPort ?? port.internalPort,
      name:
        port.kind === "primary"
          ? DEFAULT_SERVER
          : input.name === undefined
            ? port.name
            : portName(input.name),
      protocol: input.protocol ?? port.protocol,
    }
    const replaced = (with_: RelayInstancePortInput) =>
      others.map((existing) => (existing.id === port.id ? with_ : existing))
    // A public port named as the one it has moves nothing and reserves
    // nothing; the Relay still checks that it has that one, and the game
    // port's addresses are brought in line with it. One already reserved
    // is always another.
    if (
      input.lease === undefined &&
      (input.externalPort === undefined ||
        input.externalPort === port.externalPort)
    ) {
      return answered(
        await save(
          replaced(next),
          input.externalPort !== undefined && port.kind === "primary"
        ),
        port.id
      )
    }
    if (port.kind !== "primary") {
      throw refused(
        "Only the game port's public port can be changed. Remove this port and add it again to move it."
      )
    }
    checkedPorts(replaced(next))
    const saved = await withLease(
      user,
      { ...input, protocol: next.protocol },
      subject,
      (lease) =>
        save(
          replaced({
            ...next,
            externalPort: lease.externalPort,
            leaseId: lease.id,
          })
        )
    )
    return answered(saved, port.id)
  })
}

/**
 * Removes one of a game server's ports, as its row's Remove does: only one
 * added to it. Its game port, and one its Brick opens, stay.
 */
export const removeServerPort = (
  input: RemovePortInput,
  subject: string
): Promise<PortChange> =>
  changingOnePort(input, subject, async (current, save) => {
    const named = namedPort(current, input.port)
    if (named.kind === "unassigned" || named.port.kind === "primary") {
      throw refused(
        "The Default Server can't be removed: a game server can't go without its game port"
      )
    }
    const { port } = named
    if (port.kind === "brick") {
      throw refused(`${port.name} can't be removed: its Brick opens this port`)
    }
    const saved = await save(
      current.ports.map(kept).filter(({ id }) => id !== port.id)
    )
    return answered(saved, undefined)
  })
